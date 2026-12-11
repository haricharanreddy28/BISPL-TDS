/**
 * The official validation pipeline for one return, used both inline (no Redis) and by the queue worker.
 *   1. application-level checks must have no errors and at least one transaction
 *   2. the 26Q spec must be verified (otherwise the run is recorded as blocked)
 *   3. the statement is rendered from the verified spec (field errors are returned, not guessed)
 *   4. the official FVU runs in an isolated workspace
 *   5. the run row, log and output are stored; the log and output are encrypted at rest
 */
import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../db/pool';
import { config } from '../config';
import { encryptBytes, sha256Hex } from '../lib/crypto';
import * as L from './ledger';
import { DomainError } from './ledger';
import { validateForReturn } from './returnValidation';
import { loadSpec, assertVerified, SpecNotVerifiedError, RenderError, EtdsSpec } from '../spec/etds';
import { renderReturn, todayIso } from './statement';
import { runFvu, checkAvailability } from './fvu';
import { audit } from './audit';

export const FORM = '26Q';
export const FVU_VERSION = process.env.FVU_VERSION || '9.5';

export interface PipelineResult { httpStatus: number; body: Record<string, unknown> }

/** Creates a queued run row that a worker will later complete. */
export async function createQueuedRun(returnId: string, jobId: string | null): Promise<string> {
  const r = await pool.query(
    `INSERT INTO fvu_runs (return_id, status, input_sha256, message, job_id) VALUES ($1,'queued','','Queued for official validation',$2) RETURNING id`,
    [returnId, jobId]);
  return r.rows[0].id;
}

async function saveRun(runId: string | null, returnId: string, f: {
  status: string; message: string; inputSha?: string; fileDate?: string; jarSha?: string | null; fvuVersion?: string | null;
  outputSha?: string | null; exitCode?: number | null; logPath?: string | null; outputPath?: string | null;
}): Promise<string> {
  if (runId) {
    await pool.query(
      `UPDATE fvu_runs SET status=$2, message=$3, input_sha256=COALESCE($4, input_sha256), fvu_jar_sha256=$5, fvu_version=$6,
         output_sha256=$7, exit_code=$8, log_path=$9, output_path=$10, file_date=COALESCE($11::date, file_date), finished_at=now() WHERE id=$1`,
      [runId, f.status, f.message, f.inputSha ?? null, f.jarSha ?? null, f.fvuVersion ?? null, f.outputSha ?? null, f.exitCode ?? null, f.logPath ?? null, f.outputPath ?? null, f.fileDate ?? null]);
    return runId;
  }
  const r = await pool.query(
    `INSERT INTO fvu_runs (return_id, status, input_sha256, message, fvu_jar_sha256, fvu_version, output_sha256, exit_code, log_path, output_path, file_date, finished_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::date,now()) RETURNING id`,
    [returnId, f.status, f.inputSha ?? '', f.message, f.jarSha ?? null, f.fvuVersion ?? null, f.outputSha ?? null, f.exitCode ?? null, f.logPath ?? null, f.outputPath ?? null, f.fileDate ?? null]);
  return r.rows[0].id;
}

export async function executeFvuRun(params: { companyId: string; returnId: string; userId: string | null; runId?: string | null }): Promise<PipelineResult> {
  const { companyId, returnId, userId, runId = null } = params;
  const ret = await L.getReturn(companyId, returnId);
  const { data, validation: v } = await validateForReturn(companyId, ret);
  if (data.transactions.length === 0) {
    throw new DomainError('No TDS transactions in this quarter: file a NIL statement through TRACES instead of a ZIP', 422);
  }
  if (v.errorCount > 0) {
    if (runId) await saveRun(runId, returnId, { status: 'failed', message: 'Application-level errors' });
    return { httpStatus: 422, body: { error: 'Fix application-level errors before official validation', validation: v } };
  }

  let spec: EtdsSpec;
  try {
    spec = loadSpec(FORM, FVU_VERSION);
    assertVerified(spec);
  } catch (e) {
    if (e instanceof SpecNotVerifiedError) {
      await saveRun(runId, returnId, { status: 'blocked', message: e.message });
      await audit({ userId, companyId, action: 'fvu_blocked', entity: 'return', entityId: returnId, details: { reason: 'spec_not_verified' } });
      return { httpStatus: 409, body: { status: 'blocked', error: e.message } };
    }
    throw e;
  }
  if (!spec.inputFileName) throw new DomainError('Spec is missing inputFileName', 500);

  const fileDate = todayIso();
  let rendered;
  try {
    rendered = renderReturn(spec, data, fileDate);
  } catch (e) {
    if (e instanceof RenderError) {
      await saveRun(runId, returnId, { status: 'failed', message: 'Statement has field-level errors' });
      return { httpStatus: 422, body: { error: 'The statement has field-level errors', issues: e.issues } };
    }
    throw e;
  }
  const content = Buffer.from(rendered.content, spec.encoding);
  const inputSha = sha256Hex(content);
  const fileName = spec.inputFileName
    .replace('{tan}', data.company.tan).replace('{fy}', ret.financial_year).replace('{quarter}', String(ret.quarter)).replace('{form}', FORM);

  const result = await runFvu(spec, { fileName, content });

  // Pre-allocate the run id so the encrypted log and output can be named after it.
  const id = runId ?? (await saveRun(null, returnId, { status: 'error', message: 'pending' }));
  const logDir = path.join(config.dataDir, 'logs');
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(logDir, `${id}.log.enc`);
  fs.writeFileSync(logPath, encryptBytes(Buffer.from(result.log, 'utf8')), { mode: 0o600 });

  let outputPath: string | null = null;
  if (result.status === 'validated' && result.fvuBytes) {
    const outDir = path.join(config.dataDir, 'fvu');
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    outputPath = path.join(outDir, `${id}.fvu.enc`);
    fs.writeFileSync(outputPath, encryptBytes(result.fvuBytes), { mode: 0o600 });
  }

  await saveRun(id, returnId, {
    status: result.status, message: result.message, inputSha, fileDate, jarSha: result.jarSha256, fvuVersion: result.fvuVersion,
    outputSha: result.fvuSha256, exitCode: result.exitCode, logPath, outputPath,
  });
  const newStatus = result.status === 'validated' ? 'fvu_validated' : result.status === 'blocked' ? ret.status : 'fvu_failed';
  await L.setReturnStatus(ret.id, newStatus);
  await audit({ userId, companyId, action: 'fvu_run', entity: 'return', entityId: returnId, details: { status: result.status, runId: id } });
  return {
    httpStatus: result.status === 'validated' ? 200 : 422,
    body: { runId: id, status: result.status, message: result.message, errors: result.errors, fvuFileName: result.fvuFileName, fvuSha256: result.fvuSha256 },
  };
}

export { checkAvailability };
