/**
 * Filing-ZIP packaging. Only accepts a genuine FVU result with status "validated".
 * The archive contains the official .fvu output and nothing else. The archive is built in memory and verified
 * before it is returned: it must open, contain exactly the expected entry, and that entry must match the validated bytes.
 */
import AdmZip from 'adm-zip';
import { sha256Hex } from '../lib/crypto';
import { FvuRunResult } from './fvu';

export interface PackageBytes {
  zipName: string;
  bytes: Buffer;
  zipSha256: string;
  sizeBytes: number;
  entries: { name: string; sha256: string }[];
}

export function buildFilingZip(run: FvuRunResult, zipBaseName: string): PackageBytes {
  if (run.status !== 'validated' || !run.fvuBytes || !run.fvuFileName || !run.fvuSha256) {
    throw new Error('Refusing to package: the last FVU run is not a genuine successful validation');
  }
  const writer = new AdmZip();
  writer.addFile(run.fvuFileName, run.fvuBytes);
  const bytes = writer.toBuffer();

  const zip = new AdmZip(bytes);
  const entries = zip.getEntries().filter((e) => !e.isDirectory);
  if (entries.length !== 1 || entries[0].entryName !== run.fvuFileName) {
    throw new Error('Archive verification failed: unexpected entries');
  }
  if (sha256Hex(entries[0].getData()) !== run.fvuSha256) {
    throw new Error('Archive verification failed: packaged FVU does not match the validated output');
  }
  return {
    zipName: `${zipBaseName}.zip`,
    bytes,
    zipSha256: sha256Hex(bytes),
    sizeBytes: bytes.length,
    entries: [{ name: run.fvuFileName, sha256: run.fvuSha256 }],
  };
}
