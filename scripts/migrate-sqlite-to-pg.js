// One-time copy of customer accounts from the local SQLite database into PostgreSQL.
// Passwords and API key hashes are copied as-is, so existing logins and keys keep working.
// Accounts whose username or key already exists in PostgreSQL are skipped.
// Usage: node scripts/migrate-sqlite-to-pg.js [--apply]   (without --apply it only prints the plan)
require('dotenv').config();
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { Pool } = require('pg');

const apply = process.argv.includes('--apply');
const sqlite = new DatabaseSync(process.env.DATABASE_PATH || path.join(__dirname, '..', 'data', 'psrouter.db'));
const pool = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
});

const COLUMNS = [
  'email', 'plan', 'password_hash', 'password_salt', 'key_hash', 'key_prefix', 'status',
  'stripe_customer_id', 'stripe_subscription_id', 'checkout_session_id', 'usage_month',
  'usage_count', 'spent_micros', 'credit_micros', 'username', 'full_name', 'company',
  'address', 'tax_id', 'phone', 'use_case', 'consent_version', 'allowed_models', 'created_at',
];

(async () => {
  const rows = sqlite.prepare(`SELECT * FROM customers ORDER BY id`).all();
  console.log(`Local SQLite customers: ${rows.length}`);
  let inserted = 0;
  let skipped = 0;

  for (const row of rows) {
    const clash = await pool.query(
      'SELECT id FROM customers WHERE key_hash = $1 OR (username IS NOT NULL AND username = $2) OR checkout_session_id = $3 LIMIT 1',
      [row.key_hash, row.username, row.checkout_session_id]
    );
    if (clash.rows.length) {
      skipped++;
      console.log(`SKIP  ${row.email} (username ${row.username}) - already in PostgreSQL as id ${clash.rows[0].id}`);
      continue;
    }
    inserted++;
    console.log(`${apply ? 'ADD ' : 'PLAN'}  ${row.email} (username ${row.username}, plan ${row.plan})`);
    if (apply) {
      const values = COLUMNS.map((c) => (row[c] === undefined ? null : row[c]));
      const placeholders = COLUMNS.map((_, i) => `$${i + 1}`).join(', ');
      await pool.query(`INSERT INTO customers (${COLUMNS.join(', ')}) VALUES (${placeholders})`, values);
    }
  }

  console.log(`\n${apply ? 'Inserted' : 'Would insert'}: ${inserted}, skipped: ${skipped}`);
  if (!apply) console.log('Dry run only. Re-run with --apply to write to PostgreSQL.');
  await pool.end();
})().catch(async (err) => {
  console.error('FAILED:', err.message);
  await pool.end();
  process.exitCode = 1;
});
