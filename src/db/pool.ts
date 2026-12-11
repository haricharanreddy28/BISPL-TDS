import { Pool, types } from 'pg';
import { config } from '../config';

// BIGINT (int8) values hold paise. Amounts stay far below Number.MAX_SAFE_INTEGER (about 90 trillion paise).
types.setTypeParser(20, (v: string) => Number(v));
// DATE values are returned as plain 'YYYY-MM-DD' strings, avoiding timezone shifts.
types.setTypeParser(1082, (v: string) => v);

export const pool = new Pool({ connectionString: config.databaseUrl, max: 10 });
