// Diagnostic: shows which PG settings the app sees and tests the connection.
require('dotenv').config();
const { Pool } = require('pg');

const cfg = {
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
};
console.log('Settings seen by node:', JSON.stringify({ ...cfg, password: cfg.password ? `(${cfg.password.length} chars)` : cfg.password }));

const pool = new Pool(cfg);
pool.query('SELECT current_user, current_database()')
  .then((r) => console.log('OK:', r.rows[0]))
  .catch((e) => console.error('FAILED:', e.message))
  .finally(() => pool.end());
