/**
 * Starts the real HTTP app against a dedicated test database. The database schema is dropped and recreated.
 * Only use test databases here: this drops the public schema.
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { Server } from 'node:http';

export interface Session { cookie: string; csrf: string }
export interface TestApp {
  base: string;
  pool: { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>; end: () => Promise<void> };
  call: (method: string, p: string, body?: unknown, s?: Session, headers?: Record<string, string>) => Promise<{ status: number; json: any; text: string; headers: Headers }>;
  login: (email: string, password: string) => Promise<Session | null>;
  close: () => Promise<void>;
  dataDir: string;
}

export async function startTestApp(dbUrl: string, env: Record<string, string> = {}): Promise<TestApp> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'barg-app-'));
  process.env.DATABASE_URL = dbUrl;
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 5).toString('base64');
  process.env.DATA_DIR = dataDir;
  process.env.FVU_JAR_PATH = '';
  process.env.REDIS_URL = '';
  Object.assign(process.env, env);

  const pg = await import('pg');
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await client.end();

  const { migrate } = await import('../../src/db/migrate');
  await migrate();
  const { createUser } = await import('../../src/routes/auth');
  await createUser('admin@example.test', 'Test Admin', 'Synthetic-Pass-12345', true);
  const { createApp } = await import('../../src/server');
  const { pool: p } = await import('../../src/db/pool');
  const server: Server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const call: TestApp['call'] = async (method, pth, body, s, headers = {}) => {
    const h: Record<string, string> = { ...headers };
    if (body !== undefined && !(body instanceof Buffer) && typeof body !== 'string') h['content-type'] = 'application/json';
    if (s) { h.cookie = s.cookie; if (method !== 'GET') h['x-csrf-token'] = s.csrf; }
    const payload = body === undefined ? undefined : body instanceof Buffer || typeof body === 'string' ? body : JSON.stringify(body);
    const res = await fetch(base + pth, { method, headers: h, body: payload as BodyInit | undefined });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, json, text, headers: res.headers };
  };
  const login = async (email: string, password: string): Promise<Session | null> => {
    const r = await call('POST', '/api/auth/login', { email, password });
    if (r.status !== 200) return null;
    return { cookie: (r.headers.get('set-cookie') ?? '').split(';')[0], csrf: r.json.csrfToken };
  };
  return {
    base, pool: p as unknown as TestApp['pool'], call, login, dataDir,
    close: async () => { server.close(); await p.end(); fs.rmSync(dataDir, { recursive: true, force: true }); },
  };
}

export const COMPANY = {
  name: 'Synthetic Co A', tan: 'HYDC16217F', financialYear: '2025-26', stateCode: '36', pinCode: '500081', email: 'a@example.test',
  phone: '04000000000', mobile: '9876543210', addressLine1: 'Street 1', city: 'Hyderabad', responsiblePersonName: 'Person',
  responsiblePersonPan: 'ABCPD1234E', designation: 'Director', responsibleAddress: 'Street 1',
};

/** Standard synthetic fixture: one individual deductee, one 194C payment, one challan fully allocated (Q2). */
export async function seedQuarter(app: TestApp, admin: Session): Promise<{ companyId: string; raviId: string; txId: string; challanId: string }> {
  const c = await app.call('POST', '/api/companies', COMPANY, admin);
  const companyId = c.json.id as string;
  const d = await app.call('POST', `/api/companies/${companyId}/deductees`, { name: 'Ravi Traders', pan: 'ABCPR1234K', deducteeType: 'individual' }, admin);
  const raviId = d.json.id as string;
  const t = await app.call('POST', `/api/companies/${companyId}/transactions`, { deducteeId: raviId, section: '194C', invoiceNo: 'INV-1', paymentDate: '2025-07-10', deductionDate: '2025-07-10', grossAmount: '50000' }, admin);
  const txId = t.json.id as string;
  const ch = await app.call('POST', `/api/companies/${companyId}/challans`, { bsrCode: '0510001', serialNo: '777', depositDate: '2025-08-07', tdsPrincipal: '500' }, admin);
  const challanId = ch.json.id as string;
  await app.call('POST', `/api/companies/${companyId}/challans/${challanId}/allocations`, { transactionId: txId, amount: '500' }, admin);
  return { companyId, raviId, txId, challanId };
}
