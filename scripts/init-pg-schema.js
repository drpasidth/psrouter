// Creates or upgrades the PostgreSQL tables the app uses. Safe to re-run: every statement is idempotent.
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
  credit_micros BIGINT NOT NULL DEFAULT 0,
  username TEXT,
  full_name TEXT,
  company TEXT,
  address TEXT,
  tax_id TEXT,
  phone TEXT,
  use_case TEXT,
  consent_version TEXT,
  allowed_models TEXT,
  created_at TEXT NOT NULL
);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS credit_micros BIGINT NOT NULL DEFAULT 0;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS username TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS full_name TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS company TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS tax_id TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS use_case TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS consent_version TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS allowed_models TEXT;
CREATE INDEX IF NOT EXISTS customers_subscription ON customers (stripe_subscription_id);
CREATE INDEX IF NOT EXISTS customers_email ON customers (email);
CREATE UNIQUE INDEX IF NOT EXISTS customers_username ON customers (username);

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
ALTER TABLE leads ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS company TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS use_case TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS tax_id TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS consent_version TEXT;

CREATE TABLE IF NOT EXISTS admin_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  markup_mode TEXT NOT NULL DEFAULT 'percentage',
  markup_value DOUBLE PRECISION NOT NULL DEFAULT 0.3,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Model catalogs per customer
CREATE TABLE IF NOT EXISTS model_catalogs (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customers(id),
  models TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Superuser table
CREATE TABLE IF NOT EXISTS admin_users (
  id BIGSERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT to_char(NOW(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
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

CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT
);

CREATE TABLE IF NOT EXISTS credit_purchases (
  session_id TEXT PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  amount_micros BIGINT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_log (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  month TEXT NOT NULL,
  created_at TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_micros BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS usage_log_customer_month ON usage_log (customer_id, month);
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
