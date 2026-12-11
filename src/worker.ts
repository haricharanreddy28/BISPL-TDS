/** Queue worker process for official FVU runs. Start with: npm run worker (requires REDIS_URL). */
import { migrate } from './db/migrate';
import { startFvuWorker } from './jobs/fvuQueue';
import { pool } from './db/pool';
import { queueEnabled } from './jobs/fvuQueue';

(async () => {
  if (!queueEnabled()) throw new Error('REDIS_URL is not set: the worker has nothing to consume');
  await migrate();
  const worker = startFvuWorker();
  console.log('FVU worker started');
  const shutdown = async () => {
    await worker.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
})().catch((err) => {
  console.error('Worker failed to start:', (err as Error).message);
  process.exit(1);
});
