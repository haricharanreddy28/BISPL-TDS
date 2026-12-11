/**
 * Filing-ZIP packaging. Only accepts a genuine FVU result with status "validated".
 * The archive contains the official .fvu output and nothing else unless the verified spec lists extra files.
 */
import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { config } from '../config';
import { sha256Hex } from '../lib/crypto';
import { FvuRunResult } from './fvu';

export interface PackageResult {
  zipPath: string;
  zipName: string;
  zipSha256: string;
  sizeBytes: number;
  entries: { name: string; sha256: string }[];
}

export async function buildFilingZip(run: FvuRunResult, zipBaseName: string): Promise<PackageResult> {
  if (run.status !== 'validated' || !run.fvuBytes || !run.fvuFileName || !run.fvuSha256) {
    throw new Error('Refusing to package: the last FVU run is not a genuine successful validation');
  }
  const dir = path.join(config.dataDir, 'packages');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const zipName = `${zipBaseName}.zip`;
  const zipPath = path.join(dir, `${Date.now()}-${zipName}`);

  // Single entry, stored with deflate. adm-zip writes synchronously, so the file is complete when it returns.
  const writer = new AdmZip();
  writer.addFile(run.fvuFileName, run.fvuBytes);
  writer.writeZip(zipPath);
  fs.chmodSync(zipPath, 0o600);

  // Integrity: the archive must open, contain exactly the expected entry, and the entry must match the validated bytes.
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries().filter((e) => !e.isDirectory);
  if (entries.length !== 1 || entries[0].entryName !== run.fvuFileName) {
    fs.rmSync(zipPath, { force: true });
    throw new Error('Archive verification failed: unexpected entries');
  }
  const inside = entries[0].getData();
  if (sha256Hex(inside) !== run.fvuSha256) {
    fs.rmSync(zipPath, { force: true });
    throw new Error('Archive verification failed: packaged FVU does not match the validated output');
  }
  const bytes = fs.readFileSync(zipPath);
  return {
    zipPath,
    zipName,
    zipSha256: sha256Hex(bytes),
    sizeBytes: bytes.length,
    entries: [{ name: run.fvuFileName, sha256: run.fvuSha256 }],
  };
}
