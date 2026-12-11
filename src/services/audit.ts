import { pool } from '../db/pool';

/** Audit entries must never contain PAN, TAN, bank or other taxpayer identifiers. Callers pass only ids and counts. */
export async function audit(params: {
  userId?: string | null;
  companyId?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  ip?: string | null;
  details?: Record<string, unknown>;
}): Promise<void> {
  await pool.query(
    `INSERT INTO audit_logs (user_id, company_id, action, entity, entity_id, ip, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [params.userId ?? null, params.companyId ?? null, params.action, params.entity, params.entityId ?? null, params.ip ?? null, JSON.stringify(params.details ?? {})],
  );
}
