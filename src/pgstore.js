// src/pgstore.js
'use strict';
const { Pool } = require('pg');
const { envNumber, usdToMicros, microsToUsd } = require('./util');

// ----- 1️⃣  Connection pool (reads .env) -----
const pool = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
});

// ----- 2️⃣  Helper – run a query and return first row -----
async function one(sql, params = []) {
  const { rows } = await pool.query(sql, params);
  return rows[0];
}

// ----- 3️⃣  Plan definitions – same as the SQLite version -----
const PLANS = {
  starter: { paid: false, monthlyCreditMicros: usdToMicros(envNumber('STARTER_MONTHLY_CREDIT_USD', 0.5)) },
  pro10:   { paid: true,  monthlyCreditMicros: usdToMicros(envNumber('PRO10_MONTHLY_CREDIT_USD', 10)) },
  pro20:   { paid: true,  monthlyCreditMicros: usdToMicros(envNumber('PRO20_MONTHLY_CREDIT_USD', 20)) },
  pro50:   { paid: true,  monthlyCreditMicros: usdToMicros(envNumber('PRO50_MONTHLY_CREDIT_USD', 50)) },
  pro:     { paid: true,  monthlyCreditMicros: usdToMicros(envNumber('PRO_MONTHLY_CREDIT_USD', 10)) },
  team:    { paid: true,  monthlyCreditMicros: usdToMicros(envNumber('TEAM_MONTHLY_CREDIT_USD', 50)) },
};
const allowanceFor = (plan) => (PLANS[plan] ? PLANS[plan].monthlyCreditMicros : 0);

// ----- 4️⃣  Public API – mirrors src/store.js (async) -----
module.exports = {
  // --------- Customers ----------
  async createCustomer({ email, plan, passwordHash = null, passwordSalt = null, stripeCustomerId = null, stripeSubscriptionId = null, checkoutSessionId = null }) {
    const apiKey = require('./store').newApiKey();   // reuse the helper that generates a random key
    const keyHash   = require('crypto').createHash('sha256').update(apiKey).digest('hex');
    const keyPrefix = apiKey.slice(0, 8);
    const now = new Date().toISOString();
    const { rows } = await pool.query(
      `INSERT INTO customers
        (email, plan, password_hash, password_salt, key_hash, key_prefix,
         status, stripe_customer_id, stripe_subscription_id,
         checkout_session_id, usage_month, usage_count, spent_micros, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,'active',$7,$8,$9,$10,0,0,$11)
       RETURNING id`,
      [
        email, plan, passwordHash, passwordSalt,
        keyHash, keyPrefix,
        stripeCustomerId, stripeSubscriptionId,
        checkoutSessionId, now.slice(0, 7), now,
      ]
    );
    return { id: Number(rows[0].id), apiKey };
  },

  async findActiveCustomerByKey(apiKey) {
    const row = await one('SELECT * FROM customers WHERE key_hash = $1', [require('crypto').createHash('sha256').update(apiKey).digest('hex')]);
    return row && row.status === 'active' ? row : null;
  },

  async getCustomerById(id) {
    return await one('SELECT * FROM customers WHERE id = $1', [id]);
  },

  async getCustomerByEmail(email) {
    return await one('SELECT * FROM customers WHERE email = $1 LIMIT 1', [email]);
  },

  async getCustomerByEmailPlan(email, plan) {
    return await one('SELECT id FROM customers WHERE email = $1 AND plan = $2 LIMIT 1', [email, plan]);
  },

  async getCustomerSession(token) {
    const sql = `
      SELECT c.id AS "customerId", c.email, c.plan, c.status
      FROM customer_sessions cs
      JOIN customers c ON c.id = cs.customer_id
      WHERE cs.token = $1 AND cs.expires_at > $2`;
    return await one(sql, [token, Date.now()]);
  },

  // --------- Credit reservation ----------
  async reserveCredit(customerId, micros) {
    const row = await one('SELECT * FROM customers WHERE id = $1', [customerId]);
    if (!row) return { ok: false, spentMicros: 0, allowanceMicros: 0 };
    const month = new Date().toISOString().slice(0, 7);
    const sameMonth = row.usage_month === month;
    const spent = sameMonth ? row.spent_micros : 0;
    const allowance = allowanceFor(row.plan);
    if (spent >= allowance || spent + micros > allowance) {
      return { ok: false, spentMicros: spent, allowanceMicros: allowance };
    }
    const newSpent = spent + micros;
    const newCount = (sameMonth ? row.usage_count : 0) + 1;
    await pool.query(
      'UPDATE customers SET usage_month = $1, spent_micros = $2, usage_count = $3 WHERE id = $4',
      [month, newSpent, newCount, customerId]
    );
    return { ok: true };
  },

  // --------- Adding / subtracting credit ----------
  async addCredit(micros, customerId) {
    await pool.query(
      'UPDATE customers SET spent_micros = GREATEST(0, spent_micros - $1) WHERE id = $2',
      [micros, customerId]
    );
  },

  async addSpend(micros, customerId) {
    await pool.query(
      'UPDATE customers SET spent_micros = GREATEST(0, spent_micros + $1) WHERE id = $2',
      [micros, customerId]
    );
  },

  // --------- Misc helpers (admin, leads, etc.) ----------
  async getAdminSettings() {
    const row = await one('SELECT markup_mode, markup_value, updated_at FROM admin_settings WHERE id = 1');
    return row || { markup_mode: 'percentage', markup_value: 0.3, updated_at: new Date().toISOString() };
  },

  async setAdminSettings(mode, value, updatedAt = new Date().toISOString()) {
    await pool.query(
      `INSERT INTO admin_settings (id, markup_mode, markup_value, updated_at)
       VALUES (1, $1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET markup_mode = EXCLUDED.markup_mode,
                                   markup_value = EXCLUDED.markup_value,
                                   updated_at = EXCLUDED.updated_at`,
      [mode, value, updatedAt]
    );
  },

  // --------- Simple wrappers used by the UI ----------
  async listCustomers() {
    const { rows } = await pool.query(`
      SELECT id,email,plan,status,key_prefix,usage_month,usage_count,spent_micros,created_at
      FROM customers ORDER BY id DESC`);
    return rows;
  },

  // ... you can keep adding the rest of the methods you need (leads, sessions, etc.)
  // For any method you do **not** copy here, just import the original SQLite version
  // and call it – the local app will now use PostgreSQL for the core customer/credit flow.
};