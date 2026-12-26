// Creates the PostgreSQL tables the app expects. Safe to re-run: uses IF NOT EXISTS.
require('dotenv').config();
const { Pool } = require('pg');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS customers (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL,
  plan TEXT NOT NULL,
  password_hash TEXT,
  password_salt TEXT,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  checkout_session_id TEXT UNIQUE,
  usage_month TEXT,
  usage_count INTEGER NOT NULL DEFAULT 0,
  spent_micros BIGINT NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS customers_subscription ON customers (stripe_subscription_id);
CREATE INDEX IF NOT EXISTS customers_email ON customers (email);

CREATE TABLE IF NOT EXISTS pending_keys (
  session_id TEXT PRIMARY KEY,
  api_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leads (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL,
  plan TEXT,
  source TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  markup_mode TEXT NOT NULL DEFAULT 'percentage',
  markup_value DOUBLE PRECISION NOT NULL DEFAULT 0.3,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_registrations (
  session_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS customer_sessions (
  token TEXT PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customers(id),
  expires_at BIGINT NOT NULL
);
`;

const pool = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
});

(async () => {
  try {
    await pool.query(SCHEMA);
    const { rows } = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
    );
    console.log('Tables now in database:', rows.map((r) => r.table_name).join(', '));
  } catch (e) {
    console.error('FAILED:', e.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
