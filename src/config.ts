import path from 'node:path';

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (fallback === undefined) throw new Error(`Missing required environment variable ${name}`);
    return fallback;
  }
  return v;
}

export const config = {
  port: Number(env('PORT', '8080')),
  databaseUrl: env('DATABASE_URL', 'postgres://barg:barg@localhost:5432/barg_tds'),
  /** 32-byte key, base64 encoded. Used for AES-256-GCM encryption of PAN and responsible-person PAN. */
  encryptionKey: env('ENCRYPTION_KEY', ''),
  sessionTtlHours: Number(env('SESSION_TTL_HOURS', '8')),
  secureCookies: env('SECURE_COOKIES', 'false') === 'true',
  dataDir: path.resolve(env('DATA_DIR', path.join(process.cwd(), 'data'))),
  /** Path to the official Protean FVU jar. Must be obtained by the operator from the Protean / NSDL site. */
  fvuJarPath: env('FVU_JAR_PATH', ''),
  javaBin: env('JAVA_BIN', 'java'),
  /** Timeout for one FVU run, in milliseconds. */
  fvuTimeoutMs: Number(env('FVU_TIMEOUT_MS', '300000')),
  maxUploadBytes: Number(env('MAX_UPLOAD_BYTES', String(5 * 1024 * 1024))),
  /** When set, official FVU runs are queued on Redis (BullMQ) and executed by the worker process. */
  redisUrl: env('REDIS_URL', ''),
  fvuQueueName: env('FVU_QUEUE_NAME', 'fvu-runs'),
};
