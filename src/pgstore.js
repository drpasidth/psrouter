'use strict';

// PostgreSQL storage. Same API as src/store.js, but every method returns a Promise.
// getAdminSettings() is synchronous: it reads a cache loaded by init(), because the
// pricing code calls it on every request. Call init() once before serving traffic.
// Money is in integer micro-dollars, as in the SQLite store.

const crypto = require('node:crypto');
const { Pool, types } = require('pg');
const { envNumber, usdToMicros } = require('./util');

// BIGINT columns (ids, micro-dollar totals, timestamps) come back as JS numbers.
// Safe here: values stay far below 2^53.
types.setTypeParser(20, (v) => parseInt(v, 10));

const PLANS = {
  starter: { paid: false, monthlyCreditMicros: usdToMicros(envNumber('STARTER_MONTHLY_CREDIT_USD', 0.5)) },
  pro10: { paid: true, monthlyCreditMicros: usdToMicros(envNumber('PRO10_MONTHLY_CREDIT_USD', 10)) },
  pro20: { paid: true, monthlyCreditMicros: usdToMicros(envNumber('PRO20_MONTHLY_CREDIT_USD', 20)) },
  pro50: { paid: true, monthlyCreditMicros: usdToMicros(envNumber('PRO50_MONTHLY_CREDIT_USD', 50)) },
  pro: { paid: true, monthlyCreditMicros: usdToMicros(envNumber('PRO_MONTHLY_CREDIT_USD', 10)) },
  team: { paid: true, monthlyCreditMicros: usdToMicros(envNumber('TEAM_MONTHLY_CREDIT_USD', 50)) },
};

const PENDING_KEY_TTL_MS = 24 * 60 * 60 * 1000;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const currentMonth = () => new Date().toISOString().slice(0, 7);
const newApiKey = () => 'psr_' + crypto.randomBytes(24).toString('hex');
const hashPassword = (password, salt) => crypto.scryptSync(password, salt, 64).toString('hex');
const newSalt = () => crypto.randomBytes(16).toString('hex');
const allowanceFor = (plan) => (PLANS[plan] ? PLANS[plan].monthlyCreditMicros : 0);
const safeEqual = (a, b) => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
};

const pool = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  max: 10,
});
pool.on('error', (err) => console.error('PostgreSQL idle client error:', err.message));

// Admin markup settings, kept in memory (see init()).
let adminCache = { markupMode: 'percentage', markupValue: 0.3, updatedAt: null };

async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getCustomer(id, client = pool) {
  const { rows } = await client.query('SELECT * FROM customers WHERE id = $1', [id]);
  return rows[0] || null;
}

module.exports = {
  // Verify admin credentials stored in admin_users table
  async verifyAdmin(username, password) {
    const { rows } = await pool.query('SELECT password_hash, password_salt FROM admin_users WHERE username = $1', [username]);
    const row = rows[0];
    if (!row) return false;
    const computed = hashPassword(password, row.password_salt);
    return safeEqual(computed, row.password_hash);
  },
  PLANS,

  // Checks the connection and loads admin settings into the cache. Throws if the schema is missing.
  async init() {
    await pool.query('SELECT 1');
    const { rows } = await pool.query('SELECT markup_mode, markup_value, updated_at FROM admin_settings WHERE id = 1');
    if (rows[0]) {
      adminCache = {
        markupMode: rows[0].markup_mode,
        markupValue: Number(rows[0].markup_value),
        updatedAt: rows[0].updated_at,
      };
    }
  },

  async close() {
    await pool.end();
  },

  // ----- Key/value settings (AI provider keys, custom model catalog) -----
  async getAppSetting(key) {
    await pool.query(`CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1', [key]);
    return rows[0] ? rows[0].value : null;
  },

  async setAppSetting(key, value) {
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [key, value, new Date().toISOString()]
    );
  },

  // ----- Customers -----
  async createCustomer({ email, plan, passwordHash = null, passwordSalt = null, stripeCustomerId = null, stripeSubscriptionId = null, checkoutSessionId = null }) {
    const apiKey = newApiKey();
    const { rows } = await pool.query(
      `INSERT INTO customers (email, plan, password_hash, password_salt, key_hash, key_prefix, status,
         stripe_customer_id, stripe_subscription_id, checkout_session_id, usage_month, usage_count, spent_micros, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $10, 0, 0, $11)
       RETURNING id`,
      [email, plan, passwordHash, passwordSalt, sha256(apiKey), apiKey.slice(0, 8),
        stripeCustomerId, stripeSubscriptionId, checkoutSessionId, currentMonth(), new Date().toISOString()]
    );
    return { id: rows[0].id, apiKey };
  },

  // Returns the customer row for an active key, or null.
  async findActiveCustomerByKey(apiKey) {
    const { rows } = await pool.query('SELECT * FROM customers WHERE key_hash = $1', [sha256(apiKey)]);
    const row = rows[0];
    return row && row.status === 'active' ? row : null;
  },

  getCustomerById(customerId) {
    return getCustomer(customerId);
  },

  async hasCustomerWithEmail(email, plan) {
    const { rows } = await pool.query('SELECT 1 FROM customers WHERE email = $1 AND plan = $2 LIMIT 1', [email, plan]);
    return rows.length > 0;
  },

  async hasCheckoutSession(sessionId) {
    const { rows } = await pool.query('SELECT 1 FROM customers WHERE checkout_session_id = $1', [sessionId]);
    return rows.length > 0;
  },

  async setSubscriptionStatus(subscriptionId, status) {
    await pool.query('UPDATE customers SET status = $1 WHERE stripe_subscription_id = $2', [status, subscriptionId]);
  },

  // Rotates the API key for an existing customer. Returns null if the customer does not exist.
  async rotateApiKey(customerId) {
    const apiKey = newApiKey();
    const { rowCount } = await pool.query(
      'UPDATE customers SET key_hash = $1, key_prefix = $2 WHERE id = $3',
      [sha256(apiKey), apiKey.slice(0, 8), customerId]
    );
    return rowCount ? { apiKey, prefix: apiKey.slice(0, 8) } : null;
  },

  async listCustomers() {
    const { rows } = await pool.query(
      `SELECT id, email, plan, status, key_prefix, usage_month, usage_count, spent_micros, credit_micros, created_at
       FROM customers ORDER BY id DESC`
    );
    return rows;
  },

  async updateCustomer(customerId, { email, plan }) {
    await pool.query('UPDATE customers SET email = $1, plan = $2 WHERE id = $3', [email, plan, customerId]);
  },

  async setCustomerStatus(customerId, status) {
    await pool.query('UPDATE customers SET status = $1 WHERE id = $2', [status, customerId]);
  },

  // Removes the customer and their web sessions.
  async deleteCustomer(customerId) {
    await withTx(async (c) => {
      await c.query('DELETE FROM customer_sessions WHERE customer_id = $1', [customerId]);
      await c.query('DELETE FROM customers WHERE id = $1', [customerId]);
    });
  },

  async setAllowedModels(customerId, models) {
    // Store allowed models for the customer's API key
    await pool.query('UPDATE customers SET allowed_models = $1 WHERE id = $2', [JSON.stringify(models), customerId]);
  },

  // Save a catalog of models for a customer
  async saveModelCatalog(customerId, models) {
    // Store the model catalog for a customer
    const json = JSON.stringify(models);
    await pool.query(
      `INSERT INTO model_catalogs (customer_id, models, created_at) VALUES ($1, $2, $3)
       ON CONFLICT (customer_id) DO UPDATE SET models = EXCLUDED.models, created_at = EXCLUDED.created_at`,
      [customerId, json, new Date().toISOString()]
    );
  },

  // Retrieve a customer's model catalog
  async getModelCatalog(customerId) {
    const { rows } = await pool.query('SELECT models FROM model_catalogs WHERE customer_id = $1', [customerId]);
    if (rows.length === 0) return null;
    return rows[0].models; // JSON string
  },

  async hasUsername(username) {
    // models is array of {provider, model}
    const json = JSON.stringify(models);
    await pool.query(
      `INSERT INTO model_catalogs (customer_id, models, created_at) VALUES ($1, $2, $3)
       ON CONFLICT (customer_id) DO UPDATE SET models = EXCLUDED.models, created_at = EXCLUDED.created_at`,
      [customerId, json, new Date().toISOString()]
    );
  },

  async hasUsername(username) {
    const { rows } = await pool.query('SELECT 1 FROM customers WHERE username = $1', [username]);
    return rows.length > 0;
  },

  async saveCustomerProfile(customerId, p) {
    await pool.query(
      `UPDATE customers SET username = $1, full_name = $2, company = $3, address = $4, tax_id = $5,
         phone = $6, use_case = $7, consent_version = $8 WHERE id = $9`,
      [p.username, p.name, p.company, p.address, p.taxId, p.phone, p.useCase, p.consentVersion || null, customerId]
    );
  },

  // Customer password login. identifier is the email or the user name.
  async authenticateCustomer(identifier, password) {
    const { rows } = await pool.query(
      'SELECT id, email, plan, status, password_hash, password_salt FROM customers WHERE email = $1 OR username = $1 LIMIT 1',
      [identifier]
    );
    const row = rows[0];
    if (!row || !row.password_hash || !row.password_salt) return null;
    if (!safeEqual(hashPassword(password, row.password_salt), row.password_hash)) return null;
    return { id: row.id, email: row.email, plan: row.plan, status: row.status };
  },

  // ----- Password reset -----
  async findCustomersByEmail(email) {
    const { rows } = await pool.query(
      "SELECT id, email, username, status FROM customers WHERE email = $1 AND status = 'active'",
      [email]
    );
    return rows;
  },

  async createPasswordReset(customerId, tokenHash, expiresAt) {
    await pool.query(
      'INSERT INTO password_resets (token_hash, customer_id, expires_at) VALUES ($1, $2, $3)',
      [tokenHash, customerId, expiresAt]
    );
  },

  // Sets the new password if the token is valid, unused and not expired. Returns true on success.
  resetPassword(tokenHash, passwordHash, passwordSalt) {
    return withTx(async (c) => {
      const { rows } = await c.query(
        'SELECT customer_id, expires_at, used_at FROM password_resets WHERE token_hash = $1 FOR UPDATE',
        [tokenHash]
      );
      const row = rows[0];
      if (!row || row.used_at || Number(row.expires_at) <= Date.now()) return false;
      await c.query('UPDATE customers SET password_hash = $1, password_salt = $2 WHERE id = $3',
        [passwordHash, passwordSalt, row.customer_id]);
      await c.query('UPDATE password_resets SET used_at = $1 WHERE token_hash = $2', [Date.now(), tokenHash]);
      await c.query('DELETE FROM customer_sessions WHERE customer_id = $1', [row.customer_id]);
      return true;
    });
  },

  // ----- Customer web sessions -----
  async createCustomerSession(customerId, ttlMs) {
    const token = 'psr_cust_' + crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + ttlMs;
    await pool.query(
      `INSERT INTO customer_sessions (token, customer_id, expires_at) VALUES ($1, $2, $3)
       ON CONFLICT (token) DO UPDATE SET customer_id = EXCLUDED.customer_id, expires_at = EXCLUDED.expires_at`,
      [token, customerId, expiresAt]
    );
    return { token, expiresAt };
  },

  async getCustomerSession(token) {
    const { rows } = await pool.query(
      `SELECT cs.customer_id, c.email, c.plan, c.status
       FROM customer_sessions cs JOIN customers c ON c.id = cs.customer_id
       WHERE cs.token = $1 AND cs.expires_at > $2`,
      [token, Date.now()]
    );
    return rows[0] || null;
  },

  async deleteCustomerSession(token) {
    await pool.query('DELETE FROM customer_sessions WHERE token = $1', [token]);
  },

  async deleteCustomerSessions(customerId) {
    await pool.query('DELETE FROM customer_sessions WHERE customer_id = $1', [customerId]);
  },

  // ----- Credit and usage -----
  // Reserves micros before a request runs: monthly allowance first, then purchased credit.
  // Row lock keeps concurrent requests from overspending.
  reserveCredit(customerId, micros) {
    return withTx(async (c) => {
      const row = await getCustomer(customerId, c);
      if (!row) return { ok: false, spentMicros: 0, allowanceMicros: 0 };
      const month = currentMonth();
      const sameMonth = row.usage_month === month;
      const spent = sameMonth ? Number(row.spent_micros) : 0;
      const count = sameMonth ? row.usage_count : 0;
      const allowance = allowanceFor(row.plan);
      const credit = Number(row.credit_micros || 0);
      const freeLeft = Math.max(0, allowance - spent);
      if (micros > freeLeft + credit) {
        return { ok: false, spentMicros: spent, allowanceMicros: allowance };
      }
      const fromAllowance = Math.min(micros, freeLeft);
      const fromCredit = micros - fromAllowance;
      await c.query(
        `UPDATE customers SET usage_month = $1, spent_micros = $2, usage_count = $3,
           credit_micros = GREATEST(0, credit_micros - $4) WHERE id = $5`,
        [month, spent + fromAllowance, count + 1, fromCredit, customerId]
      );
      return { ok: true, spentMicros: spent + fromAllowance, allowanceMicros: allowance };
    });
  },

  // Replaces the reserved amount with the actual cost. Refunds go back to monthly usage first, then credit.
  settleCredit(customerId, reservedMicros, actualMicros) {
    const delta = actualMicros - reservedMicros;
    if (delta === 0) return Promise.resolve();
    return withTx(async (c) => {
      const row = await getCustomer(customerId, c);
      if (!row) return;
      const spent = row.usage_month === currentMonth() ? Number(row.spent_micros) : 0;
      if (delta < 0) {
        const refund = -delta;
        const fromSpent = Math.min(refund, spent);
        await c.query(
          'UPDATE customers SET spent_micros = GREATEST(0, spent_micros - $1), credit_micros = credit_micros + $2 WHERE id = $3',
          [fromSpent, refund - fromSpent, customerId]
        );
        return;
      }
      const freeLeft = Math.max(0, allowanceFor(row.plan) - spent);
      const fromAllowance = Math.min(delta, freeLeft);
      await c.query(
        'UPDATE customers SET spent_micros = spent_micros + $1, credit_micros = GREATEST(0, credit_micros - $2) WHERE id = $3',
        [fromAllowance, delta - fromAllowance, customerId]
      );
    });
  },

  async getUsage(customerId) {
    const row = await getCustomer(customerId);
    if (!row) throw new Error(`Customer ${customerId} not found`);
    const month = currentMonth();
    const sameMonth = row.usage_month === month;
    const allowance = allowanceFor(row.plan);
    const spent = sameMonth ? Number(row.spent_micros) : 0;
    const credit = Number(row.credit_micros || 0);
    return {
      plan: row.plan,
      month,
      requests: sameMonth ? row.usage_count : 0,
      spentMicros: spent,
      allowanceMicros: allowance,
      creditMicros: credit,
      remainingMicros: Math.max(0, allowance - spent) + credit,
    };
  },

  async recordUsage(customerId, { provider, model, promptTokens = 0, completionTokens = 0, costMicros = 0 }) {
    await pool.query(
      `INSERT INTO usage_log (customer_id, month, created_at, provider, model,
         prompt_tokens, completion_tokens, cost_micros) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [customerId, currentMonth(), new Date().toISOString(), provider || '', model || '',
        Math.max(0, Math.round(promptTokens) || 0), Math.max(0, Math.round(completionTokens) || 0),
        Math.max(0, Math.round(costMicros) || 0)]
    );
  },

  async getUsageReport(customerId, month = currentMonth(), recentLimit = 100) {
    const byModelRes = await pool.query(
      `SELECT provider, model, COUNT(*)::bigint AS requests,
         SUM(prompt_tokens)::bigint AS "promptTokens", SUM(completion_tokens)::bigint AS "completionTokens",
         SUM(cost_micros)::bigint AS "costMicros"
       FROM usage_log WHERE customer_id = $1 AND month = $2
       GROUP BY provider, model
       ORDER BY SUM(prompt_tokens) + SUM(completion_tokens) DESC, model ASC`,
      [customerId, month]
    );
    const recentRes = await pool.query(
      `SELECT created_at, provider, model, prompt_tokens, completion_tokens, cost_micros
       FROM usage_log WHERE customer_id = $1 AND month = $2 ORDER BY id DESC LIMIT $3`,
      [customerId, month, recentLimit]
    );
    const byModel = byModelRes.rows.map((r) => ({
      provider: r.provider,
      model: r.model,
      requests: Number(r.requests) || 0,
      promptTokens: Number(r.promptTokens) || 0,
      completionTokens: Number(r.completionTokens) || 0,
      costMicros: Number(r.costMicros) || 0,
    }));
    const recent = recentRes.rows.map((r) => ({
      createdAt: r.created_at,
      provider: r.provider,
      model: r.model,
      promptTokens: Number(r.prompt_tokens) || 0,
      completionTokens: Number(r.completion_tokens) || 0,
      costMicros: Number(r.cost_micros) || 0,
    }));
    return { month, byModel, recent };
  },

  // Adds purchased credit once per Stripe session. Returns false if this session was already credited.
  grantPurchasedCredit(sessionId, customerId, micros) {
    return withTx(async (c) => {
      const ins = await c.query(
        `INSERT INTO credit_purchases (session_id, customer_id, amount_micros, created_at)
         VALUES ($1, $2, $3, $4) ON CONFLICT (session_id) DO NOTHING`,
        [sessionId, customerId, micros, new Date().toISOString()]
      );
      if (ins.rowCount === 0) return false;
      await c.query('UPDATE customers SET credit_micros = credit_micros + $1 WHERE id = $2', [micros, customerId]);
      return true;
    });
  },

  async addCredit(customerId, micros) {
    await pool.query('UPDATE customers SET credit_micros = credit_micros + $1 WHERE id = $2', [micros, customerId]);
  },

  // ----- Pending keys and registrations (Stripe checkout) -----
  async savePendingKey(sessionId, apiKey) {
    await pool.query(
      `INSERT INTO pending_keys (session_id, api_key, created_at) VALUES ($1, $2, $3)
       ON CONFLICT (session_id) DO UPDATE SET api_key = EXCLUDED.api_key, created_at = EXCLUDED.created_at`,
      [sessionId, apiKey, new Date().toISOString()]
    );
  },

  // Returns the key once, then deletes it. Returns null if missing or expired.
  async claimPendingKey(sessionId) {
    const { rows } = await pool.query('DELETE FROM pending_keys WHERE session_id = $1 RETURNING api_key, created_at', [sessionId]);
    const row = rows[0];
    if (!row) return null;
    if (Date.now() - new Date(row.created_at).getTime() > PENDING_KEY_TTL_MS) return null;
    return row.api_key;
  },

  async savePendingRegistration(sessionId, data) {
    await pool.query(
      `INSERT INTO pending_registrations (session_id, data, created_at) VALUES ($1, $2, $3)
       ON CONFLICT (session_id) DO UPDATE SET data = EXCLUDED.data, created_at = EXCLUDED.created_at`,
      [sessionId, JSON.stringify(data), new Date().toISOString()]
    );
  },

  async getPendingRegistration(sessionId) {
    const { rows } = await pool.query('SELECT data FROM pending_registrations WHERE session_id = $1', [sessionId]);
    return rows[0] ? JSON.parse(rows[0].data) : null;
  },

  async deletePendingRegistration(sessionId) {
    await pool.query('DELETE FROM pending_registrations WHERE session_id = $1', [sessionId]);
  },

  // ----- Leads -----
  async addLead(email, plan, source, profile = {}) {
    await pool.query(
      `INSERT INTO leads (email, plan, source, created_at, name, company, address, tax_id, phone, use_case, consent_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [email, plan || null, source || null, new Date().toISOString(),
        profile.name || null, profile.company || null, profile.address || null,
        profile.taxId || null, profile.phone || null, profile.useCase || null, profile.consentVersion || null]
    );
  },

  async listLeads() {
    const { rows } = await pool.query(
      `SELECT id, email, plan, source, name, company, address, tax_id, phone, use_case, consent_version, created_at
       FROM leads ORDER BY id DESC`
    );
    return rows;
  },

  // ----- Admin settings -----
  // Synchronous: returns the cached values loaded by init() and updated by setAdminSettings().
  getAdminSettings() {
    return { ...adminCache };
  },

  async setAdminSettings(markupMode, markupValue) {
    const updatedAt = new Date().toISOString();
    await pool.query(
      `INSERT INTO admin_settings (id, markup_mode, markup_value, updated_at) VALUES (1, $1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET markup_mode = EXCLUDED.markup_mode,
         markup_value = EXCLUDED.markup_value, updated_at = EXCLUDED.updated_at`,
      [markupMode, markupValue, updatedAt]
    );
    adminCache = { markupMode, markupValue, updatedAt };
  },
};
