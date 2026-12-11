/**
 * Adapter for the official Protean File Validation Utility (FVU).
 *
 * Rules enforced here:
 *  - The FVU jar is supplied by the operator (FVU_JAR_PATH). It is never downloaded, bundled or modified.
 *  - Invocation arguments come from the verified spec (specs/<form>/fvu-<version>.json), never guessed.
 *  - Each run uses a fresh 0700 workspace that is removed afterwards.
 *  - "validated" is only returned when the process exits 0, the spec's success marker is in the output
 *    AND a file with the spec's output extension was produced. Otherwise the status is failed, blocked or error.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { config } from '../config';
import { EtdsSpec, assertVerified, SpecNotVerifiedError } from '../spec/etds';
import { sha256Hex } from '../lib/crypto';

export type FvuStatus = 'blocked' | 'failed' | 'validated' | 'error';

export interface FvuAvailability {
  available: boolean;
  reason: string;
  jarSha256: string | null;
  jarVersion: string | null;
}

export interface FvuRunResult {
  status: FvuStatus;
  message: string;
  exitCode: number | null;
  fvuFileName: string | null;
  fvuBytes: Buffer | null;
  fvuSha256: string | null;
  errors: string[];
  log: string;
  fvuVersion: string | null;
  jarSha256: string | null;
}

export function checkAvailability(): FvuAvailability {
  const jar = config.fvuJarPath;
  if (!jar) return { available: false, reason: 'FVU_JAR_PATH is not set. Install the official Protean FVU jar on the server (see README).', jarSha256: null, jarVersion: null };
  if (!fs.existsSync(jar) || !fs.statSync(jar).isFile()) return { available: false, reason: `FVU jar not found at ${jar}`, jarSha256: null, jarVersion: null };
  const bytes = fs.readFileSync(jar);
  let jarVersion: string | null = null;
  try {
    const manifest = new AdmZip(bytes).getEntry('META-INF/MANIFEST.MF');
    const text = manifest ? manifest.getData().toString('utf8') : '';
    const m = text.match(/Implementation-Version:\s*(.+)/);
    jarVersion = m ? m[1].trim() : null;
  } catch {
    return { available: false, reason: 'FVU_JAR_PATH is not a readable jar archive', jarSha256: sha256Hex(bytes), jarVersion: null };
  }
  return { available: true, reason: 'FVU jar present', jarSha256: sha256Hex(bytes), jarVersion };
}

interface JavaRun { code: number | null; output: string; timedOut: boolean; spawnFailed: boolean }

function execJava(args: string[], cwd: string): Promise<JavaRun> {
  return new Promise((resolve) => {
    const child = execFile(
      config.javaBin,
      args,
      { cwd, timeout: config.fvuTimeoutMs, maxBuffer: 20 * 1024 * 1024, env: { PATH: process.env.PATH ?? '', LANG: 'C.UTF-8' } },
      (err, stdout, stderr) => {
        const output = `${stdout}\n${stderr}`;
        if (!err) return resolve({ code: 0, output, timedOut: false, spawnFailed: false });
        const e = err as NodeJS.ErrnoException & { killed?: boolean };
        const timedOut = Boolean(e.killed && (e as { signal?: string }).signal === 'SIGTERM');
        // A numeric err.code is the process exit status. A string code (e.g. ENOENT) means the process never started.
        const spawnFailed = typeof e.code === 'string';
        const code = typeof e.code === 'number' ? e.code : null;
        resolve({ code, output, timedOut, spawnFailed });
      },
    );
    child.stdin?.end();
  });
}

/** Runs the official FVU against one statement file inside an isolated workspace. */
export async function runFvu(spec: EtdsSpec, statement: { fileName: string; content: Buffer }): Promise<FvuRunResult> {
  const base = (over: Partial<FvuRunResult>): FvuRunResult => ({
    status: 'error', message: '', exitCode: null, fvuFileName: null, fvuBytes: null, fvuSha256: null,
    errors: [], log: '', fvuVersion: null, jarSha256: null, ...over,
  });

  const avail = checkAvailability();
  if (!avail.available) return base({ status: 'blocked', message: avail.reason });

  try {
    assertVerified(spec);
  } catch (e) {
    if (e instanceof SpecNotVerifiedError) return base({ status: 'blocked', message: e.message, jarSha256: avail.jarSha256, fvuVersion: avail.jarVersion });
    throw e;
  }
  if (!spec.fvu) return base({ status: 'blocked', message: 'The spec does not define the official FVU invocation', jarSha256: avail.jarSha256 });

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'barg-fvu-'));
  fs.chmodSync(work, 0o700);
  const inDir = path.join(work, 'in');
  const outDir = path.join(work, 'out');
  fs.mkdirSync(inDir, { mode: 0o700 });
  fs.mkdirSync(outDir, { mode: 0o700 });
  const inputPath = path.join(inDir, path.basename(statement.fileName));
  fs.writeFileSync(inputPath, statement.content, { mode: 0o600 });

  try {
    const args = spec.fvu.args.map((a) => a.replace('{input}', inputPath).replace('{outdir}', outDir));
    const { code, output, timedOut, spawnFailed } = await execJava(['-jar', config.fvuJarPath, ...args], work);
    const log = output.slice(-200_000);
    if (spawnFailed) return base({ status: 'error', message: `Could not start Java (${config.javaBin}). Install a supported JRE on the server.`, jarSha256: avail.jarSha256, fvuVersion: avail.jarVersion });
    const outputs = fs.readdirSync(outDir).filter((f) => f.toLowerCase().endsWith(spec.fvu!.outputExtension.toLowerCase()));
    const errors = log.split(/\r?\n/).filter((l) => new RegExp(spec.fvu!.errorPattern, 'i').test(l)).slice(0, 500);
    const successOk = new RegExp(spec.fvu.successPattern, 'i').test(log);

    if (timedOut) return base({ status: 'error', message: 'FVU run exceeded the configured timeout', exitCode: code, log, errors, jarSha256: avail.jarSha256, fvuVersion: avail.jarVersion });
    if (code !== 0 || !successOk || outputs.length !== 1) {
      return base({
        status: 'failed',
        message: code !== 0 ? `FVU exited with code ${code}` : 'FVU did not report success or did not produce exactly one output file',
        exitCode: code, log, errors, jarSha256: avail.jarSha256, fvuVersion: avail.jarVersion,
      });
    }
    const bytes = fs.readFileSync(path.join(outDir, outputs[0]));
    return base({
      status: 'validated', message: 'Official FVU validation succeeded', exitCode: code, log, errors,
      fvuFileName: outputs[0], fvuBytes: bytes, fvuSha256: sha256Hex(bytes), jarSha256: avail.jarSha256, fvuVersion: avail.jarVersion,
    });
  } finally {
    // Best-effort removal of the isolated workspace. Only the input statement is overwritten with zeros before
    // removal; other files in the workspace are deleted without overwriting. Output and log are read into memory first.
    try { fs.writeFileSync(inputPath, Buffer.alloc(statement.content.length)); } catch { /* ignore */ }
    fs.rmSync(work, { recursive: true, force: true });
  }
}
