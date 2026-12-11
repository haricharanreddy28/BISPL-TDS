/**
 * BullMQ queue for official FVU runs. Enabled only when REDIS_URL is set; otherwise runs execute inline.
 * The worker runs in its own process (src/worker.ts) so a long FVU run never blocks the HTTP server.
 */
import { Queue, Worker, ConnectionOptions } from 'bullmq';
import { config } from '../config';
import { executeFvuRun } from '../services/fvuPipeline';
import { pool } from '../db/pool';

export interface FvuJobData { companyId: string; returnId: string; userId: string | null; runId: string }

export function queueEnabled(): boolean {
  return Boolean(config.redisUrl);
}

export function connectionOptions(): ConnectionOptions {
  const u = new URL(config.redisUrl);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username || undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname && u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
    maxRetriesPerRequest: null,
  };
}

let queue: Queue<FvuJobData> | null = null;
export function fvuQueue(): Queue<FvuJobData> {
  if (!queue) queue = new Queue<FvuJobData>(config.fvuQueueName, { connection: connectionOptions() });
  return queue;
}

export async function enqueueFvuRun(data: Omit<FvuJobData, 'runId'> & { runId: string }): Promise<string> {
  const job = await fvuQueue().add('validate', data, { attempts: 1, removeOnComplete: 200, removeOnFail: 200 });
  await pool.query('UPDATE fvu_runs SET job_id = $2 WHERE id = $1', [data.runId, String(job.id)]);
  return String(job.id);
}

/** Processor: runs the pipeline and records unexpected failures on the run row. */
export async function processFvuJob(data: FvuJobData): Promise<void> {
  try {
    await executeFvuRun({ companyId: data.companyId, returnId: data.returnId, userId: data.userId, runId: data.runId });
  } catch (err) {
    await pool.query(
      `UPDATE fvu_runs SET status = 'error', message = 'Unexpected error during official validation', finished_at = now() WHERE id = $1`,
      [data.runId]);
    throw err;
  }
}

export function startFvuWorker(): Worker<FvuJobData> {
  return new Worker<FvuJobData>(config.fvuQueueName, (job) => processFvuJob(job.data), {
    connection: connectionOptions(),
    concurrency: 1, // one FVU run at a time keeps the FVU workspace and memory use predictable
  });
}

/** Closes the producer connection (used by tests and graceful shutdown). */
export async function closeQueue(): Promise<void> {
  if (queue) {
    await queue.close();
    queue = null;
  }
}
