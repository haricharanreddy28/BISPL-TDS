/** End-to-end queue path: request -> BullMQ job -> worker -> run recorded. Requires Redis at TEST_REDIS_URL. */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, seedQuarter, TestApp, Session } from './helpers/app';

const dbUrl = process.env.TEST_DB_QUEUE ?? 'postgres://barg:barg@localhost:5432/barg_tds_queue';
const redisUrl = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379/3';
const queueName = `test-fvu-${process.pid}-${Date.now()}`;

let app: TestApp;
let admin: Session;
let worker: { close: () => Promise<void> };
let closeQueue: () => Promise<void>;

before(async () => {
  app = await startTestApp(dbUrl, { REDIS_URL: redisUrl, FVU_QUEUE_NAME: queueName });
  admin = (await app.login('admin@example.test', 'Synthetic-Pass-12345'))!;
  const q = await import('../src/jobs/fvuQueue');
  worker = q.startFvuWorker();
  closeQueue = q.closeQueue;
});

after(async () => {
  await worker?.close();
  await closeQueue?.();
  await app?.close();
});

describe('queued official validation', () => {
  test('request returns 202, the worker processes the job and the run is recorded', async () => {
    const { companyId, txId } = await seedQuarter(app, admin);
    const ret = await app.call('POST', `/api/companies/${companyId}/returns`, { financialYear: '2025-26', quarter: 2, form: '26Q', statementType: 'regular' }, admin);
    const returnId = ret.json.id as string;

    const started = await app.call('POST', `/api/companies/${companyId}/returns/${returnId}/fvu`, undefined, admin);
    assert.equal(started.status, 202, started.text);
    assert.equal(started.json.status, 'queued');
    const runId = started.json.runId as string;

    let run: any = null;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const r = await app.call('GET', `/api/companies/${companyId}/returns/${returnId}/fvu-runs/${runId}`, undefined, admin);
      run = r.json;
      if (run.status !== 'queued') break;
      await new Promise((res) => setTimeout(res, 200));
    }
    // The 26Q spec is unverified in this release, so the worker must record a blocked run (never a validated one).
    assert.equal(run.status, 'blocked', JSON.stringify(run));
    assert.ok(run.job_id, 'job id stored on the run');
    assert.match(run.message, /UNVERIFIED/);
    assert.ok(txId);
  });
});
