import { NextFunction, Request, Response } from 'express';
import { pool } from '../db/pool';
import { config } from '../config';
import { sha256Hex } from '../lib/crypto';

export const SESSION_COOKIE = 'barg_sid';
export type Role = 'super_admin' | 'company_admin' | 'accountant' | 'reviewer' | 'read_only';

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  isSuperAdmin: boolean;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
    csrfToken?: string;
  }
}

/** Loads the session from the cookie. Expired or unknown sessions are treated as anonymous. */
export async function loadSession(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const raw = req.cookies?.[SESSION_COOKIE];
  if (typeof raw !== 'string' || raw.length < 20) return next();
  try {
    const { rows } = await pool.query(
      `SELECT s.csrf_token, u.id, u.email, u.full_name, u.is_super_admin
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > now() AND u.is_active`,
      [sha256Hex(raw)],
    );
    if (rows[0]) {
      req.user = { id: rows[0].id, email: rows[0].email, fullName: rows[0].full_name, isSuperAdmin: rows[0].is_super_admin };
      req.csrfToken = rows[0].csrf_token;
    }
    next();
  } catch (err) {
    next(err);
  }
}

export function requireUser(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  next();
}

/** Double-submit style check: state-changing requests must echo the session's CSRF token in X-CSRF-Token. */
export function requireCsrf(req: Request, res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const sent = req.get('x-csrf-token');
  if (!req.csrfToken || !sent || sent !== req.csrfToken) {
    res.status(403).json({ error: 'CSRF token missing or invalid' });
    return;
  }
  next();
}

export function setSessionCookie(res: Response, token: string): void {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.secureCookies,
    path: '/',
    maxAge: config.sessionTtlHours * 3600 * 1000,
  });
}

/** Company-scoped permissions. Super admins pass every check. Unknown membership returns 404 to avoid enumeration. */
export type Action = 'read' | 'write' | 'review' | 'validate' | 'generate' | 'file' | 'admin';

const ALLOWED: Record<Role, Action[]> = {
  read_only: ['read'],
  reviewer: ['read', 'review', 'validate'],
  accountant: ['read', 'write', 'review', 'validate', 'generate'],
  company_admin: ['read', 'write', 'review', 'validate', 'generate', 'file', 'admin'],
  super_admin: ['read', 'write', 'review', 'validate', 'generate', 'file', 'admin'],
};

export async function companyRole(userId: string, isSuperAdmin: boolean, companyId: string): Promise<Role | null> {
  if (isSuperAdmin) return 'super_admin';
  const { rows } = await pool.query('SELECT role FROM user_company_roles WHERE user_id = $1 AND company_id = $2', [userId, companyId]);
  return (rows[0]?.role as Role) ?? null;
}

export function canDo(role: Role | null, action: Action): boolean {
  return role !== null && ALLOWED[role].includes(action);
}

/** Express middleware factory: resolves :companyId, checks membership and the required action. */
export function requireCompany(action: Action) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user) return void res.status(401).json({ error: 'Authentication required' });
      const companyId = (req.params as Record<string, string>).companyId;
      if (!/^[0-9a-f-]{36}$/i.test(companyId)) return void res.status(404).json({ error: 'Not found' });
      const role = await companyRole(req.user.id, req.user.isSuperAdmin, companyId);
      if (!role) return void res.status(404).json({ error: 'Not found' });
      if (!canDo(role, action)) return void res.status(403).json({ error: 'Your role does not allow this action' });
      res.locals.companyId = companyId;
      res.locals.role = role;
      next();
    } catch (err) {
      next(err);
    }
  };
}
