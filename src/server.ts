import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { config } from './config';
import { pool } from './db/pool';
import { migrate } from './db/migrate';
import { loadSession } from './middleware/auth';
import { errorHandler } from './middleware/errors';
import { authRouter } from './routes/auth';
import { apiRouter } from './routes/api';

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Nginx sits in front and sets X-Forwarded-For
  app.use(helmet({
    contentSecurityPolicy: {
      directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"] },
    },
  }));
  app.use(express.json({ limit: '256kb' }));
  app.use(cookieParser());
  app.use(loadSession);
  app.use('/api/auth', authRouter);
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.use('/api', apiRouter);

  const publicDir = path.join(__dirname, '..', 'public');
  if (fs.existsSync(publicDir)) app.use(express.static(publicDir, { index: 'index.html', maxAge: 0 }));
  app.use(errorHandler);
  return app;
}

if (require.main === module) {
  migrate()
    .then(() => {
      fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
      const server = createApp().listen(config.port, () => console.log(`BARG TDS Manager listening on :${config.port}`));
      const shutdown = () => server.close(() => pool.end().then(() => process.exit(0)));
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    })
    .catch((err) => {
      console.error('Startup failed:', (err as Error).message);
      process.exit(1);
    });
}
