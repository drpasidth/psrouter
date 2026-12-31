// add_missing_credits.js
require('dotenv').config();
const { Pool } = require('pg');
const p = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT),
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
});
(async () => {
  const client = await p.connect();
  const micros = 1000000;
  try {
    await client.query('BEGIN');
    // Session cs_live_agVNK... -> customer 3
    await client.query(
      `INSERT INTO credit_purchases (session_id, customer_id, amount_micros, created_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (session_id) DO NOTHING`,
      ['cs_live_agVNKjiHQs52jcDJdHEHUOwz1tZJdXLOzj9i7UfH7TboXJEQCMTTt1A9Vb', 3, micros]
    );
    await client.query('UPDATE customers SET credit_micros = credit_micros + $1 WHERE id = $2', [micros, 3]);
    // Session cs_live_agIJ... -> same customer 3
    await client.query(
      `INSERT INTO credit_purchases (session_id, customer_id, amount_micros, created_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (session_id) DO NOTHING`,
      ['cs_live_agIJVhEsGOOj4K4bLzW0jn0RTAopmaMkGkE5gkdbpCIVPUiUgQMUyL97I8', 3, micros]
    );
    await client.query('UPDATE customers SET credit_micros = credit_micros + $1 WHERE id = $2', [micros, 3]);
    // Session cs_live_aga8aH7... -> customer 2
    await client.query(
      `INSERT INTO credit_purchases (session_id, customer_id, amount_micros, created_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (session_id) DO NOTHING`,
      ['cs_live_aga8aH7UtckI30dDDYGVHrq1mYq8vqia13SnFWrcUxE3Cnp1RvmjTV7wJu', 2, micros]
    );
    await client.query('UPDATE customers SET credit_micros = credit_micros + $1 WHERE id = $2', [micros, 2]);
    await client.query('COMMIT');
    console.log('Missing credits added');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('ERROR', err);
  } finally {
    client.release();
    await p.end();
  }
})();
