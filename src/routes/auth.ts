import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { pool } from '../db/pool';
import { config } from '../config';
import { hashPassword, verifyPassword, randomToken, sha256Hex } from '../lib/crypto';
import { SESSION_COOKIE, setSessionCookie, requireUser, requireCsrf, AuthUser } from '../middleware/auth';
import { audit } from '../services/audit';
import { DomainError } from '../services/ledger';

export const authRouter = Router();

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many login attempts. Try again later.' } });
const LOCK_AFTER = 5;
const LOCK_MINUTES = 15;

function publicUser(u: AuthUser) {
  return { id: u.id, email: u.email, fullName: u.fullName, isSuperAdmin: u.isSuperAdmin };
}

authRouter.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!email || !password || password.length > 512) throw new DomainError('Email and password are required', 400);
    const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    const u = rows[0];
    const locked = u?.locked_until && new Date(u.locked_until) > new Date();
    // Same response for unknown users, wrong passwords and locked accounts.
    const ok = Boolean(u && !locked && u.is_active && verifyPassword(password, u.password_hash));
    if (!ok) {
      if (u && !locked) {
        const fails = u.failed_logins + 1;
        await pool.query('UPDATE users SET failed_logins = $2, locked_until = $3 WHERE id = $1', [
          u.id, fails >= LOCK_AFTER ? 0 : fails, fails >= LOCK_AFTER ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null,
        ]);
      }
      await audit({ userId: u?.id ?? null, action: 'login_failed', entity: 'session', ip: req.ip, details: { locked: Boolean(locked) } });
      throw new DomainError('Invalid email or password', 401);
    }
    await pool.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [u.id]);
    const token = randomToken(32);
    const csrf = randomToken(32);
    await pool.query(
      `INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at) VALUES ($1, $2, $3, now() + ($4 || ' hours')::interval)`,
      [sha256Hex(token), u.id, csrf, String(config.sessionTtlHours)],
    );
    setSessionCookie(res, token);
    const user = { id: u.id, email: u.email, fullName: u.full_name, isSuperAdmin: u.is_super_admin };
    await audit({ userId: u.id, action: 'login', entity: 'session', ip: req.ip });
    res.json({ user: publicUser(user), csrfToken: csrf });
  } catch (err) {
    next(err);
  }
});

authRouter.get('/me', async (req, res) => {
  if (!req.user) return void res.status(401).json({ error: 'Authentication required' });
  res.json({ user: publicUser(req.user), csrfToken: req.csrfToken });
});

authRouter.post('/logout', requireUser, requireCsrf, async (req, res, next) => {
  try {
    const raw = req.cookies?.[SESSION_COOKIE];
    if (raw) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha256Hex(raw)]);
    await audit({ userId: req.user!.id, action: 'logout', entity: 'session', ip: req.ip });
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** Creates a user. Only super admins may create users directly; company admins add members via the company routes. */
export async function createUser(email: string, fullName: string, password: string, isSuperAdmin: boolean): Promise<string> {
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new DomainError('Invalid email address');
  if (password.length < 12) throw new DomainError('Password must be at least 12 characters');
  if (!fullName.trim()) throw new DomainError('Full name is required');
  try {
    const { rows } = await pool.query(
      'INSERT INTO users (email, full_name, password_hash, is_super_admin) VALUES ($1,$2,$3,$4) RETURNING id',
      [e, fullName.trim(), hashPassword(password), isSuperAdmin],
    );
    return rows[0].id;
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new DomainError('A user with this email already exists', 409);
    throw err;
  }
}
