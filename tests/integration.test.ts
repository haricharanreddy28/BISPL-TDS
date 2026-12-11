/**
 * HTTP-level integration tests against a real PostgreSQL database (TEST_DATABASE_URL).
 * The database is reset at the start of the run. Never point this at production data.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';

const dbUrl = process.env.TEST_DATABASE_URL ?? 'postgres://barg:barg@localhost:5432/barg_tds_test';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'barg-int-'));
process.env.DATABASE_URL = dbUrl;
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 3).toString('base64');
process.env.DATA_DIR = dataDir;
process.env.FVU_JAR_PATH = '';

let server: Server;
let base = '';
let pool: { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }>; end: () => Promise<void> };

type Session = { cookie: string; csrf: string };
async function call(method: string, p: string, body?: unknown, s?: Session, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (s) { h.cookie = s.cookie; if (method !== 'GET') h['x-csrf-token'] = s.csrf; }
  const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}
async function login(email: string, password: string): Promise<Session | null> {
  const r = await call('POST', '/api/auth/login', { email, password });
  if (r.status !== 200) return null;
  const setCookie = r.headers.get('set-cookie') ?? '';
  return { cookie: setCookie.split(';')[0], csrf: r.json.csrfToken };
}

before(async () => {
  const pg = await import('pg');
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await client.end();
  const { migrate } = await import('../src/db/migrate');
  await migrate();
  const { createUser } = await import('../src/routes/auth');
  const adminId = await createUser('admin@example.test', 'Test Admin', 'Synthetic-Pass-12345', true);
  assert.ok(adminId);
  const { createApp } = await import('../src/server');
  const { pool: p } = await import('../src/db/pool');
  pool = p as unknown as typeof pool;
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  server?.close();
  await pool?.end();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('authentication and CSRF', () => {
  test('health is public; protected routes need a session', async () => {
    assert.equal((await call('GET', '/api/health')).status, 200);
    assert.equal((await call('GET', '/api/companies')).status, 401);
  });
  test('wrong password is refused with a generic message', async () => {
    const r = await call('POST', '/api/auth/login', { email: 'admin@example.test', password: 'nope-nope-nope' });
    assert.equal(r.status, 401);
    assert.equal(r.json.error, 'Invalid email or password');
  });
  test('session cookie is HttpOnly and SameSite=Strict', async () => {
    const r = await call('POST', '/api/auth/login', { email: 'admin@example.test', password: 'Synthetic-Pass-12345' });
    const sc = r.headers.get('set-cookie') ?? '';
    assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/i);
  });
  test('state-changing requests without the CSRF token are refused', async () => {
    const s = (await login('admin@example.test', 'Synthetic-Pass-12345'))!;
    const r = await call('POST', '/api/companies', { name: 'X', tan: 'HYDC16217F' }, { ...s, csrf: 'wrong' });
    assert.equal(r.status, 403);
  });
});

describe('company isolation and roles', () => {
  let admin: Session;
  let companyId: string;
  let outsider: Session;
  let viewer: Session;

  before(async () => {
    admin = (await login('admin@example.test', 'Synthetic-Pass-12345'))!;
    const c = await call('POST', '/api/companies', { name: 'Synthetic Co A', tan: 'HYDC16217F', financialYear: '2025-26', stateCode: '36', pinCode: '500081', email: 'a@example.test', phone: '04000000000', mobile: '9876543210', addressLine1: 'Street 1', city: 'Hyderabad', responsiblePersonName: 'Person', responsiblePersonPan: 'ABCPD1234E', designation: 'Director', responsibleAddress: 'Street 1' }, admin);
    assert.equal(c.status, 201);
    companyId = c.json.id;
    await call('POST', '/api/users', { email: 'outsider@example.test', fullName: 'Outsider', password: 'Outsider-Pass-12345' }, admin);
    await call('POST', `/api/companies/${companyId}/members`, { email: 'viewer@example.test', fullName: 'Viewer', password: 'Viewer-Pass-1234567', role: 'read_only' }, admin);
    outsider = (await login('outsider@example.test', 'Outsider-Pass-12345'))!;
    viewer = (await login('viewer@example.test', 'Viewer-Pass-1234567'))!;
  });

  test('outsider cannot see or touch the company', async () => {
    assert.deepEqual((await call('GET', '/api/companies', undefined, outsider)).json, []);
    assert.equal((await call('GET', `/api/companies/${companyId}`, undefined, outsider)).status, 404);
    assert.equal((await call('POST', `/api/companies/${companyId}/deductees`, { name: 'X', deducteeType: 'company' }, outsider)).status, 404);
  });
  test('read-only member can read but not write or see the audit trail', async () => {
    assert.equal((await call('GET', `/api/companies/${companyId}/deductees`, undefined, viewer)).status, 200);
    assert.equal((await call('POST', `/api/companies/${companyId}/deductees`, { name: 'X', deducteeType: 'company' }, viewer)).status, 403);
    assert.equal((await call('GET', `/api/companies/${companyId}/audit`, undefined, viewer)).status, 403);
  });
  test('logout invalidates the session', async () => {
    const s = (await login('viewer@example.test', 'Viewer-Pass-1234567'))!;
    assert.equal((await call('POST', '/api/auth/logout', undefined, s)).status, 200);
    assert.equal((await call('GET', '/api/auth/me', undefined, s)).status, 401);
  });
});

describe('TDS workflow end to end (synthetic data)', () => {
  let admin: Session;
  let companyId: string;
  let raviId: string;
  let txRavi: string;
  let challanId: string;
  let returnId: string;

  before(async () => {
    admin = (await login('admin@example.test', 'Synthetic-Pass-12345'))!;
    companyId = (await call('GET', '/api/companies', undefined, admin)).json.find((c: any) => c.tan === 'HYDC16217F').id;
  });

  test('deductee: invalid PAN rejected, valid PAN accepted, duplicate PAN blocked', async () => {
    assert.equal((await call('POST', `/api/companies/${companyId}/deductees`, { name: 'Bad', pan: 'ABCDE12345', deducteeType: 'company' }, admin)).status, 400);
    const ok = await call('POST', `/api/companies/${companyId}/deductees`, { name: 'Ravi Traders', pan: 'ABCPR1234K', deducteeType: 'individual' }, admin);
    assert.equal(ok.status, 201);
    raviId = ok.json.id;
    assert.equal((await call('POST', `/api/companies/${companyId}/deductees`, { name: 'Dup', pan: 'ABCPR1234K', deducteeType: 'individual' }, admin)).status, 409);
  });

  test('stored PAN is encrypted at rest and masked in listings', async () => {
    const raw = await pool.query('SELECT pan_enc FROM deductees WHERE id = $1', [raviId]);
    assert.match(raw.rows[0].pan_enc, /^v1:/);
    assert.ok(!raw.rows[0].pan_enc.includes('ABCPR1234K'));
    const list = await call('GET', `/api/companies/${companyId}/deductees`, undefined, admin);
    assert.equal(list.json.find((d: any) => d.id === raviId).panMasked, 'XXXXX1234K');
  });

  test('194C threshold: single payment above Rs 30,000 deducts 1% for individuals', async () => {
    const r = await call('POST', `/api/companies/${companyId}/transactions`, { deducteeId: raviId, section: '194C', invoiceNo: 'INV-1', paymentDate: '2025-07-10', deductionDate: '2025-07-10', grossAmount: '50000' }, admin);
    assert.equal(r.status, 201);
    assert.equal(r.json.tdsPaise, 50000);
    txRavi = r.json.id;
  });

  test('wrong financial year and duplicate invoice are rejected', async () => {
    assert.equal((await call('POST', `/api/companies/${companyId}/transactions`, { deducteeId: raviId, section: '194C', paymentDate: '2024-05-10', deductionDate: '2024-05-10', grossAmount: '50000' }, admin)).status, 400);
    assert.equal((await call('POST', `/api/companies/${companyId}/transactions`, { deducteeId: raviId, section: '194C', invoiceNo: 'INV-1', paymentDate: '2025-07-11', deductionDate: '2025-07-11', grossAmount: '5000' }, admin)).status, 409);
  });

  test('challan: duplicate refused; allocation cannot exceed challan or transaction', async () => {
    const body = { bsrCode: '0510001', serialNo: '777', depositDate: '2025-08-07', tdsPrincipal: '500' };
    const c = await call('POST', `/api/companies/${companyId}/challans`, body, admin);
    assert.equal(c.status, 201);
    challanId = c.json.id;
    assert.equal((await call('POST', `/api/companies/${companyId}/challans`, body, admin)).status, 409);
    const over = await call('POST', `/api/companies/${companyId}/challans/${challanId}/allocations`, { transactionId: txRavi, amount: '501' }, admin);
    assert.equal(over.status, 409);
    const ok = await call('POST', `/api/companies/${companyId}/challans/${challanId}/allocations`, { transactionId: txRavi, amount: '500' }, admin);
    assert.equal(ok.status, 201);
    assert.equal((await call('POST', `/api/companies/${companyId}/challans/${challanId}/allocations`, { transactionId: txRavi, amount: '0.01' }, admin)).status, 409);
  });

  test('return: app validation runs; official FVU is blocked while the spec is unverified; ZIP refused', async () => {
    const r = await call('POST', `/api/companies/${companyId}/returns`, { financialYear: '2025-26', quarter: 2, form: '26Q', statementType: 'regular' }, admin);
    assert.equal(r.status, 201);
    returnId = r.json.id;
    const v = await call('POST', `/api/companies/${companyId}/returns/${returnId}/validate`, undefined, admin);
    assert.equal(v.status, 200);
    assert.equal(typeof v.json.errorCount, 'number');
    const blocked = await call('POST', `/api/companies/${companyId}/returns/${returnId}/fvu`, undefined, admin);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.status, 'blocked');
    const zip = await call('POST', `/api/companies/${companyId}/returns/${returnId}/zip`, undefined, admin);
    assert.equal(zip.status, 409);
    const stored = await pool.query('SELECT status FROM fvu_runs WHERE return_id = $1', [returnId]);
    assert.equal(stored.rows[0].status, 'blocked');
  });

  test('form 24Q and correction returns are not offered yet', async () => {
    assert.equal((await call('POST', `/api/companies/${companyId}/returns`, { financialYear: '2025-26', quarter: 2, form: '24Q', statementType: 'regular' }, admin)).status, 501);
    assert.equal((await call('POST', `/api/companies/${companyId}/returns`, { financialYear: '2025-26', quarter: 2, form: '26Q', statementType: 'correction' }, admin)).status, 501);
  });

  test('audit trail records actions without PAN values', async () => {
    const rows = await pool.query("SELECT details::text AS d FROM audit_logs WHERE action = 'deductee_created'");
    assert.ok(rows.rows.length >= 1);
    for (const r of rows.rows) assert.ok(!/ABCPR1234K/.test(r.d));
  });
});
