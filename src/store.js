'use strict';

// SQLite storage for customers, API keys, usage credit and leads.
// Uses the built-in node:sqlite module (Node 22.13+), so no native build is needed.
// All money is in integer micro-dollars.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { envNumber, usdToMicros } = require('./util');

// monthlyCreditMicros: model usage (at customer prices) allowed per calendar month.
const PLANS = {
  starter: { paid: false, monthlyCreditMicros: usdToMicros(envNumber('STARTER_MONTHLY_CREDIT_USD', 0.5)) },
  pro10: { paid: true, monthlyCreditMicros: usdToMicros(envNumber('PRO10_MONTHLY_CREDIT_USD', 10)) },
  pro20: { paid: true, monthlyCreditMicros: usdToMicros(envNumber('PRO20_MONTHLY_CREDIT_USD', 20)) },
  pro50: { paid: true, monthlyCreditMicros: usdToMicros(envNumber('PRO50_MONTHLY_CREDIT_USD', 50)) },
  // keep old names for backward compatibility if needed
  pro: { paid: true, monthlyCreditMicros: usdToMicros(envNumber('PRO_MONTHLY_CREDIT_USD', 10)) },
  team: { paid: true, monthlyCreditMicros: usdToMicros(envNumber('TEAM_MONTHLY_CREDIT_USD', 50)) },
};

// Plaintext keys waiting to be claimed by the buyer after checkout expire after this long.
const PENDING_KEY_TTL_MS = 24 * 60 * 60 * 1000;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const currentMonth = () => new Date().toISOString().slice(0, 7);
const safeEqual = (a, b) => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
};
const newApiKey = () => 'psr_' + crypto.randomBytes(24).toString('hex');
const hashPassword = (password, salt) => crypto.scryptSync(password, salt, 64).toString('hex');
const newSalt = () => crypto.randomBytes(16).toString('hex');
const allowanceFor = (plan) => (PLANS[plan] ? PLANS[plan].monthlyCreditMicros : 0);

function openStore(file) {
  // Ensure catalog table exists for SQLite fallback
  // This table stores per‑customer selected models as JSON.
  // It mirrors the PostgreSQL model_catalogs table.
  // Only created if it doesn't exist.
  const catalogTable = `
    CREATE TABLE IF NOT EXISTS model_catalogs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      models TEXT NOT NULL,
      created_at TEXT NOT NULL
    );`;

  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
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
      spent_micros INTEGER NOT NULL DEFAULT 0,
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
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      plan TEXT,
      source TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      markup_mode TEXT NOT NULL DEFAULT 'percentage',
      markup_value REAL NOT NULL DEFAULT 0.3,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pending_registrations (
      session_id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS customer_sessions (
      token TEXT PRIMARY KEY,
      customer_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (customer_id) REFERENCES customers(id)
    );
  `);

  // Password reset tokens. Only the SHA-256 hash of each token is stored.
  db.exec(`CREATE TABLE IF NOT EXISTS password_resets (
    token_hash TEXT PRIMARY KEY,
    customer_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  )`);

  // One row per paid credit purchase (Stripe session), so each payment is credited only once.
  db.exec(`CREATE TABLE IF NOT EXISTS credit_purchases (
    session_id TEXT PRIMARY KEY,
    customer_id INTEGER NOT NULL,
    amount_micros INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`);

  // One row per successful proxied request by a customer key: model, tokens and cost.
  db.exec(`CREATE TABLE IF NOT EXISTS usage_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL,
    month TEXT NOT NULL,
    created_at TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    cost_micros INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS usage_log_customer_month ON usage_log (customer_id, month);`);

  // Key/value settings managed from the admin area (AI provider keys, custom model catalog).
  db.exec(`CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);

  // Databases created before credit billing lack spent_micros.
  const columns = db.prepare('PRAGMA table_info(customers)').all().map((c) => c.name);
  if (!columns.includes('spent_micros')) {
    db.exec('ALTER TABLE customers ADD COLUMN spent_micros INTEGER NOT NULL DEFAULT 0');
  }
  // Purchased credit. Carries over month to month (unlike the plan allowance, which resets).
  if (!columns.includes('credit_micros')) {
    db.exec('ALTER TABLE customers ADD COLUMN credit_micros INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.includes('password_hash')) {
    db.exec('ALTER TABLE customers ADD COLUMN password_hash TEXT');
    db.exec('ALTER TABLE customers ADD COLUMN password_salt TEXT');
  }

  // Profile details collected by the Starter signup form.
  for (const col of ['username', 'full_name', 'company', 'address', 'tax_id', 'phone', 'use_case', 'consent_version']) {
    if (!columns.includes(col)) db.exec(`ALTER TABLE customers ADD COLUMN ${col} TEXT`);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS customers_username ON customers (username)');

  // Legacy single-model columns (kept so older databases can be migrated to allowed_models).
  if (!columns.includes('selected_provider')) db.exec('ALTER TABLE customers ADD COLUMN selected_provider TEXT');
  if (!columns.includes('selected_model')) db.exec('ALTER TABLE customers ADD COLUMN selected_model TEXT');

  // Models the account's API key may use: JSON list of { provider, model }.
  if (!columns.includes('allowed_models')) {
    db.exec('ALTER TABLE customers ADD COLUMN allowed_models TEXT');
    // Carry over the single model picked before multi-select existed.
    db.exec(`UPDATE customers SET allowed_models = json_array(json_object('provider', selected_provider, 'model', selected_model))
      WHERE selected_model IS NOT NULL`);
  }

  // Leads created before the signup form lack the profile columns.
  const leadColumns = db.prepare('PRAGMA table_info(leads)').all().map((c) => c.name);
  if (!leadColumns.includes('name')) db.exec('ALTER TABLE leads ADD COLUMN name TEXT');
  if (!leadColumns.includes('company')) db.exec('ALTER TABLE leads ADD COLUMN company TEXT');
  if (!leadColumns.includes('use_case')) db.exec('ALTER TABLE leads ADD COLUMN use_case TEXT');
  if (!leadColumns.includes('address')) db.exec('ALTER TABLE leads ADD COLUMN address TEXT');
  if (!leadColumns.includes('tax_id')) db.exec('ALTER TABLE leads ADD COLUMN tax_id TEXT');
  if (!leadColumns.includes('phone')) db.exec('ALTER TABLE leads ADD COLUMN phone TEXT');
  if (!leadColumns.includes('consent_version')) db.exec('ALTER TABLE leads ADD COLUMN consent_version TEXT');

  const s = {
    insertCustomer: db.prepare(`
      INSERT INTO customers (email, plan, password_hash, password_salt, key_hash, key_prefix, status, stripe_customer_id,
        stripe_subscription_id, checkout_session_id, usage_month, usage_count, spent_micros, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 0, 0, ?)`),
    customerByHash: db.prepare('SELECT * FROM customers WHERE key_hash = ?'),
    customerById: db.prepare('SELECT * FROM customers WHERE id = ?'),
    customerByEmail: db.prepare('SELECT * FROM customers WHERE email = ? LIMIT 1'),
    setUsage: db.prepare('UPDATE customers SET usage_month = ?, spent_micros = ?, usage_count = ? WHERE id = ?'),
    addSpend: db.prepare('UPDATE customers SET spent_micros = MAX(0, spent_micros + ?) WHERE id = ?'),
    customerByEmailPlan: db.prepare('SELECT id FROM customers WHERE email = ? AND plan = ? LIMIT 1'),
    customerBySession: db.prepare('SELECT id FROM customers WHERE checkout_session_id = ?'),
    setSubStatus: db.prepare('UPDATE customers SET status = ? WHERE stripe_subscription_id = ?'),
    insertPending: db.prepare('INSERT OR REPLACE INTO pending_keys (session_id, api_key, created_at) VALUES (?, ?, ?)'),
    pendingBySession: db.prepare('SELECT api_key, created_at FROM pending_keys WHERE session_id = ?'),
    deletePending: db.prepare('DELETE FROM pending_keys WHERE session_id = ?'),
    insertPendingRegistration: db.prepare('INSERT OR REPLACE INTO pending_registrations (session_id, data, created_at) VALUES (?, ?, ?)'),
    pendingRegistrationBySession: db.prepare('SELECT data, created_at FROM pending_registrations WHERE session_id = ?'),
    deletePendingRegistration: db.prepare('DELETE FROM pending_registrations WHERE session_id = ?'),
    insertCreditPurchase: db.prepare('INSERT OR IGNORE INTO credit_purchases (session_id, customer_id, amount_micros, created_at) VALUES (?, ?, ?, ?)'),
    addCredit: db.prepare('UPDATE customers SET credit_micros = credit_micros + ? WHERE id = ?'),
    spendCredit: db.prepare('UPDATE customers SET credit_micros = MAX(0, credit_micros - ?) WHERE id = ?'),
    insertUsage: db.prepare(`INSERT INTO usage_log (customer_id, month, created_at, provider, model,
      prompt_tokens, completion_tokens, cost_micros) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    usageByModel: db.prepare(`SELECT provider, model, COUNT(*) AS requests,
      SUM(prompt_tokens) AS promptTokens, SUM(completion_tokens) AS completionTokens, SUM(cost_micros) AS costMicros
      FROM usage_log WHERE customer_id = ? AND month = ? GROUP BY provider, model
      ORDER BY SUM(prompt_tokens) + SUM(completion_tokens) DESC, model ASC`),
    usageRecent: db.prepare(`SELECT created_at, provider, model, prompt_tokens, completion_tokens, cost_micros
      FROM usage_log WHERE customer_id = ? AND month = ? ORDER BY id DESC LIMIT ?`),
    insertLead: db.prepare(`INSERT INTO leads (email, plan, source, created_at, name, company, address, tax_id, phone, use_case, consent_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    listCustomers: db.prepare(`SELECT id, email, plan, status, key_prefix, usage_month, usage_count, spent_micros, created_at
      FROM customers ORDER BY id DESC`),
    listLeads: db.prepare(`SELECT id, email, plan, source, name, company, address, tax_id, phone, use_case, consent_version, created_at
      FROM leads ORDER BY id DESC`),
    getAdminSettings: db.prepare('SELECT markup_mode, markup_value, updated_at FROM admin_settings WHERE id = 1'),
    setAdminSettings: db.prepare(`
      INSERT INTO admin_settings (id, markup_mode, markup_value, updated_at)
      VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET markup_mode = excluded.markup_mode,
        markup_value = excluded.markup_value,
        updated_at = excluded.updated_at
    `),
    // Customer password auth
    setPassword: db.prepare('UPDATE customers SET password_hash = ?, password_salt = ? WHERE id = ?'),
    verifyPassword: db.prepare('SELECT id, email, plan, status, password_hash, password_salt FROM customers WHERE email = ? OR username = ? LIMIT 1'),
    usernameTaken: db.prepare('SELECT 1 FROM customers WHERE username = ?'),
    saveProfile: db.prepare(`UPDATE customers SET username = ?, full_name = ?, company = ?, address = ?, tax_id = ?,
      phone = ?, use_case = ?, consent_version = ? WHERE id = ?`),
    // Customer sessions
    insertSession: db.prepare('INSERT OR REPLACE INTO customer_sessions (token, customer_id, expires_at) VALUES (?, ?, ?)'),
    sessionByToken: db.prepare('SELECT cs.customer_id, c.email, c.plan, c.status FROM customer_sessions cs JOIN customers c ON c.id = cs.customer_id WHERE cs.token = ? AND cs.expires_at > ?'),
    deleteSession: db.prepare('DELETE FROM customer_sessions WHERE token = ?'),
    deleteSessionsForCustomer: db.prepare('DELETE FROM customer_sessions WHERE customer_id = ?'),
    updateCustomer: db.prepare('UPDATE customers SET email = ?, plan = ? WHERE id = ?'),
    setCustomerStatus: db.prepare('UPDATE customers SET status = ? WHERE id = ?'),
    deleteCustomer: db.prepare('DELETE FROM customers WHERE id = ?'),
  };

  return {
    createCustomer({ email, plan, passwordHash = null, passwordSalt = null, stripeCustomerId = null, stripeSubscriptionId = null, checkoutSessionId = null }) {
      const apiKey = newApiKey();
      const info = s.insertCustomer.run(
        email, plan, passwordHash, passwordSalt, sha256(apiKey), apiKey.slice(0, 8), stripeCustomerId, stripeSubscriptionId,
        checkoutSessionId, currentMonth(), new Date().toISOString()
      );
      return { id: Number(info.lastInsertRowid), apiKey };
    },

    // Returns the customer row for an active key, or null.
    findActiveCustomerByKey(apiKey) {
      const row = s.customerByHash.get(sha256(apiKey));
      return row && row.status === 'active' ? row : null;
    },

    // Reserves micros before a request runs. Uses the monthly allowance first,
    // then purchased credit. Synchronous, so concurrent requests cannot overspend.
    reserveCredit(customerId, micros) {
      const row = s.customerById.get(customerId);
      if (!row) return { ok: false, spentMicros: 0, allowanceMicros: 0 };
      const month = currentMonth();
      const sameMonth = row.usage_month === month;
      const spent = sameMonth ? row.spent_micros : 0;
      const count = sameMonth ? row.usage_count : 0;
      const allowance = allowanceFor(row.plan);
      const credit = row.credit_micros || 0;
      const freeLeft = Math.max(0, allowance - spent);
      if (micros > freeLeft + credit) {
        return { ok: false, spentMicros: spent, allowanceMicros: allowance };
      }
      const fromAllowance = Math.min(micros, freeLeft);
      const fromCredit = micros - fromAllowance;
      s.setUsage.run(month, spent + fromAllowance, count + 1, customerId);
      if (fromCredit > 0) s.spendCredit.run(fromCredit, customerId);
      return { ok: true, spentMicros: spent + fromAllowance, allowanceMicros: allowance };
    },

    // Replaces the reserved amount with the actual cost.
    // Refunds return to monthly usage first, then to purchased credit.
    settleCredit(customerId, reservedMicros, actualMicros) {
      const delta = actualMicros - reservedMicros;
      if (delta === 0) return;
      const row = s.customerById.get(customerId);
      if (!row) return;
      const spent = row.usage_month === currentMonth() ? row.spent_micros : 0;
      if (delta < 0) {
        const refund = -delta;
        const fromSpent = Math.min(refund, spent);
        if (fromSpent > 0) s.addSpend.run(-fromSpent, customerId);
        if (refund > fromSpent) s.addCredit.run(refund - fromSpent, customerId);
        return;
      }
      const freeLeft = Math.max(0, allowanceFor(row.plan) - spent);
      const fromAllowance = Math.min(delta, freeLeft);
      if (fromAllowance > 0) s.addSpend.run(fromAllowance, customerId);
      if (delta > fromAllowance) s.spendCredit.run(delta - fromAllowance, customerId);
    },

    getUsage(customerId) {
      const row = s.customerById.get(customerId);
      const month = currentMonth();
      const sameMonth = row.usage_month === month;
      const allowance = allowanceFor(row.plan);
      const spent = sameMonth ? row.spent_micros : 0;
      const credit = row.credit_micros || 0;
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

    // Logs one successful request for a customer key (model, tokens, cost in micros).
    recordUsage(customerId, { provider, model, promptTokens = 0, completionTokens = 0, costMicros = 0 }) {
      s.insertUsage.run(
        customerId, currentMonth(), new Date().toISOString(), provider || '', model || '',
        Math.max(0, Math.round(promptTokens) || 0), Math.max(0, Math.round(completionTokens) || 0),
        Math.max(0, Math.round(costMicros) || 0)
      );
    },

    // Per-model totals and the most recent requests for one month.
    getUsageReport(customerId, month = currentMonth(), recentLimit = 100) {
      const byModel = s.usageByModel.all(customerId, month).map((r) => ({
        provider: r.provider,
        model: r.model,
        requests: Number(r.requests) || 0,
        promptTokens: Number(r.promptTokens) || 0,
        completionTokens: Number(r.completionTokens) || 0,
        costMicros: Number(r.costMicros) || 0,
      }));
      const recent = s.usageRecent.all(customerId, month, recentLimit).map((r) => ({
        createdAt: r.created_at,
        provider: r.provider,
        model: r.model,
        promptTokens: Number(r.prompt_tokens) || 0,
        completionTokens: Number(r.completion_tokens) || 0,
        costMicros: Number(r.cost_micros) || 0,
      }));
      return { month, byModel, recent };
    },

    getCustomerById(customerId) {
      return s.customerById.get(customerId);
    },

    hasCustomerWithEmail(email, plan) {
      return !!s.customerByEmailPlan.get(email, plan);
    },

    hasCheckoutSession(sessionId) {
      return !!s.customerBySession.get(sessionId);
    },

    setSubscriptionStatus(subscriptionId, status) {
      s.setSubStatus.run(status, subscriptionId);
    },

    // Rotate the API key for an existing customer.
    rotateApiKey(customerId) {
      const apiKey = newApiKey();
      const keyHash = sha256(apiKey);
      const keyPrefix = apiKey.slice(0, 8);
      const row = s.customerById.get(customerId);
      if (!row) return null;
      db.prepare('UPDATE customers SET key_hash = ?, key_prefix = ? WHERE id = ?').run(keyHash, keyPrefix, customerId);
      return { apiKey, prefix: keyPrefix };
    },

    savePendingKey(sessionId, apiKey) {
      s.insertPending.run(sessionId, apiKey, new Date().toISOString());
    },

    savePendingRegistration(sessionId, data) {
      s.insertPendingRegistration.run(sessionId, JSON.stringify(data), new Date().toISOString());
    },

    getPendingRegistration(sessionId) {
      const row = s.pendingRegistrationBySession.get(sessionId);
      if (!row) return null;
      return JSON.parse(row.data);
    },

    deletePendingRegistration(sessionId) {
      s.deletePendingRegistration.run(sessionId);
    },

    // Adds purchased credit once per Stripe session. Returns false if this session was already credited.
    grantPurchasedCredit(sessionId, customerId, micros) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const info = s.insertCreditPurchase.run(sessionId, customerId, micros, new Date().toISOString());
        if (info.changes === 0) {
          db.exec('ROLLBACK');
          return false;
        }
        s.addCredit.run(micros, customerId);
        db.exec('COMMIT');
        return true;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    addCredit(customerId, micros) {
      s.addCredit.run(micros, customerId);
    },

    // Saves the list of models the account's API key may use (replaces the whole list).
    setAllowedModels(customerId, models) {
      db.prepare('UPDATE customers SET allowed_models = ? WHERE id = ?').run(JSON.stringify(models), customerId);
    },

    // Returns the key once, then deletes it. Returns null if missing or expired.
    claimPendingKey(sessionId) {
      const row = s.pendingBySession.get(sessionId);
      if (!row) return null;
      s.deletePending.run(sessionId);
      if (Date.now() - new Date(row.created_at).getTime() > PENDING_KEY_TTL_MS) return null;
      return row.api_key;
    },

    addLead(email, plan, source, profile = {}) {
      s.insertLead.run(
        email, plan || null, source || null, new Date().toISOString(),
        profile.name || null, profile.company || null, profile.address || null,
        profile.taxId || null, profile.phone || null, profile.useCase || null, profile.consentVersion || null
      );
    },

    listCustomers() {
      return s.listCustomers.all();
    },

    // Superuser edits. status is 'active' or 'suspended'; a suspended customer's API key is rejected.
    updateCustomer(customerId, { email, plan }) {
      s.updateCustomer.run(email, plan, customerId);
    },

    setCustomerStatus(customerId, status) {
      s.setCustomerStatus.run(status, customerId);
    },

    // Removes the customer, their web sessions and their key. Usage history goes with them.
    deleteCustomer(customerId) {
      s.deleteSessionsForCustomer.run(customerId);
      s.deleteCustomer.run(customerId);
    },

    listLeads() {
      return s.listLeads.all();
    },

    hasUsername(username) {
      return !!s.usernameTaken.get(username);
    },

    saveCustomerProfile(customerId, p) {
      s.saveProfile.run(
        p.username, p.name, p.company, p.address, p.taxId, p.phone, p.useCase, p.consentVersion || null, customerId
      );
    },

    // Customer password authentication. identifier is the email or the user name.
    authenticateCustomer(identifier, password) {
      const row = s.verifyPassword.get(identifier, identifier);
      if (!row) return null;
      if (!row.password_hash || !row.password_salt) return null;
      const expected = hashPassword(password, row.password_salt);
      if (!safeEqual(expected, row.password_hash)) return null;
      return { id: row.id, email: row.email, plan: row.plan, status: row.status };
    },

    // Password reset
    findCustomersByEmail(email) {
      return db.prepare("SELECT id, email, username, status FROM customers WHERE email = ? AND status = 'active'").all(email);
    },

    createPasswordReset(customerId, tokenHash, expiresAt) {
      db.prepare('INSERT INTO password_resets (token_hash, customer_id, expires_at) VALUES (?, ?, ?)')
        .run(tokenHash, customerId, expiresAt);
    },

    // Sets the new password if the token is valid, unused and not expired. Returns true on success.
    resetPassword(tokenHash, passwordHash, passwordSalt) {
      const row = db.prepare('SELECT customer_id, expires_at, used_at FROM password_resets WHERE token_hash = ?').get(tokenHash);
      if (!row || row.used_at || row.expires_at <= Date.now()) return false;
      db.prepare('UPDATE customers SET password_hash = ?, password_salt = ? WHERE id = ?')
        .run(passwordHash, passwordSalt, row.customer_id);
      db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ?').run(Date.now(), tokenHash);
      db.prepare('DELETE FROM customer_sessions WHERE customer_id = ?').run(row.customer_id);
      return true;
    },

    // Customer sessions (persistent)
    createCustomerSession(customerId, ttlMs) {
      const token = 'psr_cust_' + crypto.randomBytes(24).toString('hex');
      const expiresAt = Date.now() + ttlMs;
      s.insertSession.run(token, customerId, expiresAt);
      return { token, expiresAt };
    },

    getCustomerSession(token) {
      const row = s.sessionByToken.get(token, Date.now());
      return row;
    },

    deleteCustomerSession(token) {
      s.deleteSession.run(token);
    },

    deleteCustomerSessions(customerId) {
      s.deleteSessionsForCustomer.run(customerId);
    },

    getAdminSettings() {
      const row = s.getAdminSettings.get();
      if (!row) {
        return { markupMode: 'percentage', markupValue: 0.3, updatedAt: null };
      }
      return {
        markupMode: row.markup_mode,
        markupValue: row.markup_value,
        updatedAt: row.updated_at,
      };
    },

    setAdminSettings(markupMode, markupValue) {
      s.setAdminSettings.run(markupMode, markupValue, new Date().toISOString());
    },

    getAppSetting(key) {
      const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
      return row ? row.value : null;
    },

    setAppSetting(key, value) {
      db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(key, value, new Date().toISOString());
    },

    close() {
      db.close();
    },
  };
}

module.exports = { openStore, PLANS, currentMonth, allowanceFor, hashPassword, newSalt };
