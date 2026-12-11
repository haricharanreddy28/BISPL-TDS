/**
 * Creates the first super admin. Usage:
 *   ADMIN_EMAIL=you@example.com ADMIN_NAME="Name" ADMIN_PASSWORD='min-12-chars' npm run create-admin
 */
import { createUser } from '../routes/auth';
import { pool } from '../db/pool';
import { migrate } from '../db/migrate';

(async () => {
  const { ADMIN_EMAIL, ADMIN_NAME, ADMIN_PASSWORD } = process.env;
  if (!ADMIN_EMAIL || !ADMIN_NAME || !ADMIN_PASSWORD) throw new Error('Set ADMIN_EMAIL, ADMIN_NAME and ADMIN_PASSWORD');
  await migrate();
  const id = await createUser(ADMIN_EMAIL, ADMIN_NAME, ADMIN_PASSWORD, true);
  await pool.query('UPDATE users SET is_super_admin = TRUE WHERE id = $1', [id]);
  console.log(`Super admin created: ${id}`);
  await pool.end();
})().catch(async (err) => {
  console.error((err as Error).message);
  await pool.end();
  process.exit(1);
});
