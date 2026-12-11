import { NextFunction, Request, Response } from 'express';
import { DomainError } from '../services/ledger';
import { audit } from '../services/audit';

/** Maps domain errors to HTTP responses. Unexpected errors are logged by type only, never by payload. */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof DomainError) {
    res.status(err.status).json({ error: err.message, details: err.details });
    return;
  }
  const e = err as { type?: string; status?: number; message?: string; code?: string };
  if (e.type === 'entity.too.large') { res.status(413).json({ error: 'Upload is too large' }); return; }
  if (e.type === 'entity.parse.failed') { res.status(400).json({ error: 'Malformed JSON body' }); return; }
  console.error(`[error] ${req.method} ${req.path} ${(err as Error)?.name ?? 'Error'} ${e.code ?? ''}`);
  void audit({ userId: req.user?.id, action: 'server_error', entity: 'request', details: { method: req.method, path: req.route?.path ?? 'unmatched' } }).catch(() => undefined);
  res.status(500).json({ error: 'Unexpected server error' });
}
