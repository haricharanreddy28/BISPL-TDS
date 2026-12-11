import crypto from 'node:crypto';
import { config } from '../config';

/**
 * Field-level encryption for sensitive taxpayer identifiers (AES-256-GCM).
 * Key: ENCRYPTION_KEY, 32 bytes base64. Ciphertext format: v1:<iv>:<tag>:<data>, all base64.
 */
function key(): Buffer {
  const raw = config.encryptionKey;
  if (!raw) throw new Error('ENCRYPTION_KEY is not configured');
  const buf = Buffer.from(raw, 'base64');
  if (buf.length !== 32) throw new Error('ENCRYPTION_KEY must decode to exactly 32 bytes');
  return buf;
}

export function encryptBytes(plain: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64'), tag.toString('base64'), data.toString('base64')].join(':');
}

export function decryptBytes(payload: string): Buffer {
  const [version, ivB64, tagB64, dataB64] = payload.split(':');
  if (version !== 'v1' || !ivB64 || !tagB64 || !dataB64) throw new Error('Unrecognised ciphertext format');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]);
}

export function encryptField(plain: string): string {
  return encryptBytes(Buffer.from(plain, 'utf8'));
}

export function decryptField(payload: string): string {
  return decryptBytes(payload).toString('utf8');
}

/** Keyed hash used for equality lookups on identifiers without storing them in clear text. */
export function blindIndex(value: string): string {
  return crypto.createHmac('sha256', key()).update(value.toUpperCase()).digest('hex');
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** scrypt password hashing: scrypt$N$r$p$salt$hash */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}
export function verifyPassword(password: string, stored: string): boolean {
  const [alg, N, r, p, saltB64, hashB64] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(N), r: Number(r), p: Number(p),
  });
  return crypto.timingSafeEqual(expected, actual);
}
