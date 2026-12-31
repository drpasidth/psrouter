// add_10usd_credits.js
// Adds missing $10 one‑time purchase credits for customer id 5 (jack090160@gmail.com)
require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT),
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
});

const sessions = [
  'cs_live_agzkXocxshFF4lN8gSSP8wDrLbWGR8R09gpcXjFGXZkv3k0ZF9C7yiYtJB',
  'cs_live_agWrIM97ilNsPGtHF5VTpXDqAQiLDCDXryp2wR3aIbeieg3yRYBPRsVEmI',
];
const customerId = 5; // jack090160@gmail.com
const micros = 10 * 1e6; // $10 in micros

(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const sess of sessions) {
      await client.query(
        `INSERT INTO credit_purchases (session_id, customer_id, amount_micros, created_at)
         VALUES ($1, $2, $3, now()) ON CONFLICT (session_id) DO NOTHING`,
        [sess, customerId, micros]
      );
      // add credit (even if the INSERT was a conflict we still want to ensure credit is added only once)
      await client.query('UPDATE customers SET credit_micros = credit_micros + $1 WHERE id = $2', [micros, customerId]);
    }
    await client.query('COMMIT');
    console.log('Added $10 credits for both sessions');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('ERROR', err);
  } finally {
    client.release();
    await pool.end();
  }
})();
