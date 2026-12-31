require('dotenv').config();

const crypto = require('crypto');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const pino = require('pino');
const pinoPretty = require('pino-pretty');
const { v4: uuidv4 } = require('uuid');
const { openStore, PLANS, currentMonth, allowanceFor, hashPassword, newSalt } = require('./src/store');
const stripe = require('./src/stripe');
const { loadPricing } = require('./src/pricing');
const { createUsageTap } = require('./src/usage');
const { envNumber, microsToUsd } = require('./src/util');
const { sendPasswordResetEmail } = require('./src/mailer');

// ------------------------------------------------------------
// Logger
// ------------------------------------------------------------
const logger = pino(
  { level: process.env.LOG_LEVEL || 'info' },
  pinoPretty({ colorize: true, translateTime: 'SYS:standard' })
);

// ------------------------------------------------------------
// Configuration
// ------------------------------------------------------------
const app = express();

// Express 4 does not catch rejected promises from async handlers. Forward them to the error handler.
for (const method of ['use', 'get', 'post', 'put', 'patch', 'delete', 'all']) {
  const original = app[method].bind(app);
  app[method] = (...args) => original(...args.map((arg) => (
    typeof arg === 'function' && arg.constructor && arg.constructor.name === 'AsyncFunction'
      ? (req, res, next) => Promise.resolve(arg(req, res, next)).catch(next)
      : arg
  )));
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const LANDING_DIR = path.join(__dirname, 'landing');
const DATABASE_PATH = process.env.DATABASE_PATH || path.join(__dirname, 'data', 'psrouter.db');
const PRICE_FILE = process.env.PRICE_FILE || path.join(__dirname, 'config', 'model-prices.json');

// Provider configuration (upstream base URLs include the /v1 prefix)
const PROVIDERS = {
  openrouter: {
    baseURL: (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
    apiKey: (process.env.OPENROUTER_API_KEY || '').trim(),
  },
  openai: {
    baseURL: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    apiKey: (process.env.OPENAI_API_KEY || '').trim(),
  },
  huggingface: {
    // Hugging Face Inference Providers (OpenAI-compatible router)
    baseURL: (process.env.HUGGINGFACE_BASE_URL || 'https://router.huggingface.co/v1').replace(/\/+$/, ''),
    apiKey: (process.env.HUGGINGFACE_API_KEY || process.env.HF_TOKEN || '').trim(),
  },
};

const DEFAULT_PROVIDER = (process.env.DEFAULT_PROVIDER || 'huggingface').trim().toLowerCase();

// Free plan (starter): every request is sent to this model on the chosen provider,
// whatever model the customer asked for. Leave empty to allow the requested model.
const STARTER_MODELS = {
  openrouter: (process.env.STARTER_OPENROUTER_MODEL || '').trim(),
  huggingface: (process.env.STARTER_HUGGINGFACE_MODEL || '').trim(),
  openai: (process.env.STARTER_OPENAI_MODEL || '').trim(),
};

// Master key for the operator. Customers get their own keys from the database.
const ROUTER_API_KEY = (process.env.PSROUTER_API_KEY || '').trim();
const ALLOW_UNAUTHENTICATED = process.env.ALLOW_UNAUTHENTICATED === 'true';

// Stripe (payments). Leave unset to run without billing.
const STRIPE_SECRET_KEY = (process.env.STRIPE_SECRET_KEY || '').trim();
const STRIPE_WEBHOOK_SECRET = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
const PRICE_IDS = {
  pro10: (process.env.STRIPE_PRICE_PRO10 || '').trim(),
  pro20: (process.env.STRIPE_PRICE_PRO20 || '').trim(),
  pro50: (process.env.STRIPE_PRICE_PRO50 || '').trim(),
};

// Response headers that must not be copied from upstream to the client.
const SKIP_RESPONSE_HEADERS = new Set([
  'content-encoding', // fetch already decodes the body
  'content-length', // length may change after decoding
  'transfer-encoding',
  'connection',
  'keep-alive',
  'set-cookie',
]);

if (!PROVIDERS[DEFAULT_PROVIDER]) {
  logger.fatal({ defaultProvider: DEFAULT_PROVIDER }, 'DEFAULT_PROVIDER must be one of: ' + Object.keys(PROVIDERS).join(', '));
  process.exit(1);
}

let db;
if (process.env.PGHOST) {
  // Remote PostgreSQL store – uses the same API as the SQLite store
  db = require('./src/pgstore');
} else {
  db = openStore(DATABASE_PATH);
}

// ------------------------------------------------------------------
// Superuser (admin) configuration
// ------------------------------------------------------------------
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').trim();
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || '').trim();
const ADMIN_SESSION_TTL_MS = Number(process.env.ADMIN_SESSION_TTL_MS || 24 * 60 * 60 * 1000);

// adminSessions: token -> { username, expiresAt }
const adminSessions = new Map();
const newAdminToken = () => 'psr_admin_' + crypto.randomBytes(24).toString('hex');

function isAdminToken(token) {
  if (!token) return false;
  const session = adminSessions.get(token);
  return !!session && session.expiresAt > Date.now();
}

function requireAdminAuth(req, res, next) {
  const token = bearerToken(req);
  if (!isAdminToken(token)) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    return sendError(
      res,
      req,
      401,
      'Admin authentication required. Log in at POST /api/admin/login.',
      'authentication_error'
    );
  }
  next();
}

// ------------------------------------------------------------------
// Customer authentication (email + password, session tokens in DB)
// ------------------------------------------------------------------
const CUSTOMER_SESSION_TTL_MS = Number(process.env.CUSTOMER_SESSION_TTL_MS || 24 * 60 * 60 * 1000);

// customerSessions: token -> { customerId, expiresAt } (in-memory cache, backed by DB)
const customerSessions = new Map();
const newCustomerToken = () => 'psr_cust_' + crypto.randomBytes(24).toString('hex');

function loadCustomerSessions() {
  // Pre-load valid sessions from DB on startup
  // (individual sessions are checked against DB on each request for simplicity)
}

async function isCustomerToken(token) {
  if (!token) return false;
  const cached = customerSessions.get(token);
  if (cached && cached.expiresAt > Date.now()) return cached;
  const row = await db.getCustomerSession(token);
  if (row) {
    customerSessions.set(token, { customerId: row.customer_id, expiresAt: row.expires_at });
    return { customerId: row.customer_id, expiresAt: row.expires_at };
  }
  return false;
}

async function requireCustomerAuth(req, res, next) {
  const token = bearerToken(req);
  const session = await isCustomerToken(token);
  if (!session) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    return sendError(
      res,
      req,
      401,
      'Customer authentication required. Log in at POST /api/auth/login.',
      'authentication_error'
    );
  }
  const customer = await db.getCustomerById(session.customerId);
  if (!customer || customer.status !== 'active') {
    res.setHeader('WWW-Authenticate', 'Bearer');
    return sendError(res, req, 401, 'Customer account is not active.', 'authentication_error');
  }
  req.customer = customer;
  req.customerSession = session;
  next();
}

// ------------------------------------------------------------------
// Cost of model usage: provider price x markup. The markup mode and value
// are read from the admin_settings table on every request, so the
// superuser can change them at runtime without restarting the server.
// ------------------------------------------------------------------
const pricing = loadPricing({
  file: PRICE_FILE,
  markupMode: () => db.getAdminSettings().markupMode,
  markupValue: () => db.getAdminSettings().markupValue,
  defaultInputPerMTok: envNumber('DEFAULT_INPUT_USD_PER_MTOK', 10),
  defaultOutputPerMTok: envNumber('DEFAULT_OUTPUT_USD_PER_MTOK', 30),
  surchargePerMTok: envNumber('PRICE_SURCHARGE_USD_PER_MTOK', 0),
});

// Backward-compatible default: if PRICE_MARKUP_MODE / PRICE_MARKUP_VALUE are
// set and no admin setting exists yet, use them as the initial markup.
const envMarkupMode = process.env.PRICE_MARKUP_MODE;
const envMarkupValue = process.env.PRICE_MARKUP_VALUE !== undefined
  ? envNumber('PRICE_MARKUP_VALUE', 0.3)
  : undefined;
// ------------------------------------------------------------------
// AI providers and model catalog, managed by the superuser.
// Provider keys/base URLs saved in the admin area override the .env values.
// Models added in the admin area are merged with config/model-prices.json
// (an admin entry with the same provider + match replaces the file entry).
// ------------------------------------------------------------------
const PROVIDERS_SETTING = 'ai_providers';
const CUSTOM_MODELS_SETTING = 'ai_custom_models';
const HIDDEN_MODELS_SETTING = 'ai_hidden_models';

let customModels = []; // [{ provider, match, inputPerMTok, outputPerMTok }] added in the admin area
let hiddenModels = []; // [{ provider, match }] price-file models removed from the PSRouter list
let catalog = []; // merged catalog: used for pricing and for the customer model list

function fileCatalog() {
  return require('./config/model-prices.json').models || [];
}

function currentCatalog() {
  return catalog;
}

// Price shown to customers: provider price plus the admin markup (same rule as billing in src/pricing.js).
// percentage: price x (1 + markupValue); dollar: price + markupValue per 1M tokens.
function sellPerMTok(perMTok) {
  if (perMTok === null || perMTok === undefined) return null;
  const s = db.getAdminSettings();
  const v = Number(s.markupValue);
  const sell = s.markupMode === 'dollar' ? perMTok + v : perMTok * (1 + v);
  return Math.round(sell * 1e6) / 1e6;
}

function rebuildCatalog() {
  const key = (m) => m.provider + '\u0000' + m.match;
  const adminKeys = new Set(customModels.map(key));
  const hiddenKeys = new Set(hiddenModels.map(key));
  const merged = fileCatalog()
    .filter((m) => !adminKeys.has(key(m)) && !hiddenKeys.has(key(m)))
    .map((m) => ({ ...m, source: 'file' }))
    .concat(customModels.map((m) => ({ ...m, source: 'admin' })));
  catalog = merged;
  pricing.setModels(merged);
}

async function loadSavedProviders() {
  try {
    const raw = await db.getAppSetting(PROVIDERS_SETTING);
    const saved = raw ? JSON.parse(raw) : {};
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch (err) {
    return {};
  }
}

function applyProviderOverride(name, entry) {
  const provider = PROVIDERS[name];
  if (!provider || !entry) return;
  if (typeof entry.apiKey === 'string') provider.apiKey = entry.apiKey.trim();
  if (typeof entry.baseURL === 'string' && entry.baseURL) provider.baseURL = entry.baseURL;
}

// Providers added in the admin area (for example ASI). Each is OpenAI-compatible: { name, baseURL }.
const CUSTOM_PROVIDERS_SETTING = 'ai_custom_providers';
let customProviders = [];
const PROVIDER_NAME_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

async function loadCustomProviders() {
  try {
    const raw = await db.getAppSetting(CUSTOM_PROVIDERS_SETTING);
    const list = raw ? JSON.parse(raw) : [];
    customProviders = Array.isArray(list)
      ? list.filter((p) => p && PROVIDER_NAME_PATTERN.test(p.name) && typeof p.baseURL === 'string' && !PROVIDERS[p.name])
      : [];
  } catch (err) {
    logger.error({ error: err.message }, 'Could not read custom providers; ignoring them');
    customProviders = [];
  }
  for (const p of customProviders) {
    PROVIDERS[p.name] = { baseURL: p.baseURL, apiKey: '' };
  }
}

async function loadAdminCatalogSettings() {
  await loadCustomProviders();
  for (const [name, entry] of Object.entries(await loadSavedProviders())) {
    applyProviderOverride(name, entry);
  }
  try {
    const raw = await db.getAppSetting(CUSTOM_MODELS_SETTING);
    const list = raw ? JSON.parse(raw) : [];
    customModels = Array.isArray(list) ? list : [];
  } catch (err) {
    logger.error({ error: err.message }, 'Could not read custom model catalog; ignoring it');
    customModels = [];
  }
  try {
    const raw = await db.getAppSetting(HIDDEN_MODELS_SETTING);
    const list = raw ? JSON.parse(raw) : [];
    hiddenModels = Array.isArray(list) ? list : [];
  } catch (err) {
    logger.error({ error: err.message }, 'Could not read hidden model list; ignoring it');
    hiddenModels = [];
  }
  rebuildCatalog();
}

async function saveCatalogSettings() {
  await db.setAppSetting(CUSTOM_MODELS_SETTING, JSON.stringify(customModels));
  await db.setAppSetting(HIDDEN_MODELS_SETTING, JSON.stringify(hiddenModels));
}

// Store startup: connect to PostgreSQL (when configured) and seed the markup from env on first run.
const storeReady = (async () => {
  if (typeof db.init === 'function') await db.init();
  if (!db.getAdminSettings().updatedAt && (envMarkupMode !== undefined || envMarkupValue !== undefined)) {
    await db.setAdminSettings(envMarkupMode || 'percentage', envMarkupValue !== undefined ? envMarkupValue : 0.3);
  }
  await loadAdminCatalogSettings();
})();

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------
function sendError(res, req, status, message, type) {
  return res.status(status).json({
    error: {
      message,
      type,
      requestId: req.requestId,
    },
  });
}

function safeEqual(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function isJsonRequest(req) {
  const ct = req.headers['content-type'] || '';
  return ct.includes('json');
}

function bearerToken(req) {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  return match ? match[1].trim() : '';
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return EMAIL_RE.test(email) && email.length <= 254 ? email : '';
}

// ------------------------------------------------------------
// Middleware
// ------------------------------------------------------------
// Helmet's default CSP (script-src 'self') would block the inline <script> blocks
// in landing/*.html. Disable it and set the policy explicitly below.
app.use(helmet({ contentSecurityPolicy: false }));
app.use(helmet.contentSecurityPolicy({
  directives: {
    defaultSrc: ["'self'"],
    // static.cloudflareinsights.com: Cloudflare Web Analytics beacon injected by the proxy
    scriptSrc: ["'self'", "'unsafe-inline'", 'https://static.cloudflareinsights.com'],
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:'],
    connectSrc: ["'self'", 'https://cloudflareinsights.com'],
  },
}));
app.use(cors());
app.use(morgan('combined', { stream: { write: (msg) => logger.info(msg.trim()) } }));

// Request ID middleware
app.use((req, res, next) => {
  req.requestId = uuidv4();
  res.setHeader('X-Request-Id', req.requestId);
  next();
});

// ------------------------------------------------------------
// Path normalization
// Some clients mistakenly call /v1/responses/chat/completions
// instead of /v1/chat/completions. Normalize here.
// ------------------------------------------------------------
app.use((req, res, next) => {
  if (/\/responses\/chat\/completions/.test(req.path)) {
    const from = req.path;
    req.url = req.url.replace(/\/responses\/chat\/completions/, '/chat/completions');
    logger.warn({ requestId: req.requestId, from, to: req.url.split('?')[0] }, 'Normalized malformed completions path');
  }
  next();
});

// Stripe needs the raw body to verify signatures, so this route comes before any JSON parser.
app.post('/webhooks/stripe', express.raw({ type: 'application/json', limit: '1mb' }), handleStripeWebhook);

// JSON for the website API (/api/*). The /v1 proxy reads its own raw body.
app.use('/api', express.json({ limit: '100kb' }));

// ------------------------------------------------------------
// Client authentication (protects /v1/*)
// Accepts either a customer key (psr_...) or the operator key (PSROUTER_API_KEY).
// ------------------------------------------------------------
async function requireClientAuth(req, res, next) {
  const token = bearerToken(req);

  if (token) {
    const customer = await db.findActiveCustomerByKey(token);
    if (customer) {
      req.customer = customer;
      return next();
    }
  }

  if (!ROUTER_API_KEY) {
    if (ALLOW_UNAUTHENTICATED) return next();
    return sendError(
      res,
      req,
      503,
      'PSROUTER_API_KEY is not set on the server. Set it in .env (or ALLOW_UNAUTHENTICATED=true for local development only).',
      'auth_not_configured'
    );
  }

  if (!token || !safeEqual(token, ROUTER_API_KEY)) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    return sendError(res, req, 401, 'Invalid or missing API key. Send "Authorization: Bearer <your PSRouter API key>".', 'authentication_error');
  }
  next();
}

// ------------------------------------------------------------
// Provider resolution
// Priority: x-provider header > "<provider>:" model prefix > DEFAULT_PROVIDER
// ------------------------------------------------------------
// Models the account's API key may use, as [{ provider, model }]. Set in the dashboard.
function allowedModelsOf(customer) {
  if (!customer || !customer.allowed_models) return [];
  try {
    const list = JSON.parse(customer.allowed_models);
    return Array.isArray(list) ? list.filter((m) => m && m.provider && m.model) : [];
  } catch (err) {
    return [];
  }
}

function resolveProvider(req, payload) {
  const headerValue = req.headers['x-provider'];
  if (headerValue !== undefined) {
    const name = String(headerValue).trim().toLowerCase();
    if (!PROVIDERS[name]) {
      throw new Error(`Unknown provider "${name}". Valid providers: ${Object.keys(PROVIDERS).join(', ')}`);
    }
    return name;
  }

  if (payload && typeof payload.model === 'string' && payload.model.includes(':')) {
    const prefix = payload.model.split(':')[0].trim().toLowerCase();
    if (PROVIDERS[prefix]) return prefix;
  }

  return DEFAULT_PROVIDER;
}

// ------------------------------------------------------------
// Health check (public)
// ------------------------------------------------------------
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'psrouter',
    version: '1.0.0',
    providers: Object.keys(PROVIDERS),
    defaultProvider: DEFAULT_PROVIDER,
    authRequired: !ALLOW_UNAUTHENTICATED,
    paymentsConfigured: !!STRIPE_SECRET_KEY,
    priceEntries: pricing.entryCount,
  });
});

// ------------------------------------------------------------
// Provider list (authenticated)
// ------------------------------------------------------------
app.get('/v1/providers', requireClientAuth, (req, res) => {
  res.json({
    providers: Object.entries(PROVIDERS).map(([name, cfg]) => ({
      name,
      baseURL: cfg.baseURL,
      hasKey: !!cfg.apiKey,
    })),
    defaultProvider: DEFAULT_PROVIDER,
  });
});

// ------------------------------------------------------------
// Website API (public)
// ------------------------------------------------------------

// Version of the PDPA notice and service agreement the visitor accepted. Bump when the text changes.
const CONSENT_VERSION = '2026-01';

// Options for "What will you build?" on the Starter signup form. Keep in sync with landing/index.html.
const USE_CASES = [
  'AI chatbot or assistant',
  'Coding tool or IDE integration',
  'Content generation',
  'Document or data analysis',
  'Automation or AI agent',
  'Web or mobile app feature',
  'Research or testing',
  'Other',
];

// Free Starter plan: issues a key once the visitor has given their details. The key is shown once.
app.post('/api/signup', async (req, res) => {
  const email = normalizeEmail(req.body && req.body.email);
  if (!email) return sendError(res, req, 400, 'A valid email address is required.', 'invalid_request_error');
  const clean = (value, max) => String((req.body && value) || '').trim().slice(0, max);
  const profile = {
    username: clean(req.body && req.body.username, 32).toLowerCase(),
    name: clean(req.body && req.body.name, 100),
    company: clean(req.body && req.body.company, 100),
    address: clean(req.body && req.body.address, 300),
    taxId: clean(req.body && req.body.taxId, 50),
    phone: clean(req.body && req.body.phone, 30),
    useCase: clean(req.body && req.body.useCase, 100),
  };
  if (profile.useCase && !USE_CASES.includes(profile.useCase)) {
    return sendError(res, req, 400, 'Please choose one option for what you will build.', 'invalid_request_error');
  }
  const required = {
    username: 'user name',
    name: 'full name',
    company: 'company name',
    address: 'address',
    taxId: 'Tax ID',
    phone: 'telephone or mobile number',
    useCase: 'what you will build',
  };
  const missing = Object.keys(required).find((key) => !profile[key]);
  if (!(req.body && req.body.pdpaAccepted === true && req.body.termsAccepted === true)) {
    return sendError(res, req, 400, 'You must accept the PDPA Notice and the Service Agreement.', 'invalid_request_error');
  }
  if (missing) {
    return sendError(res, req, 400, `Please enter your ${required[missing]}.`, 'invalid_request_error');
  }
  if (!/^[+()\-.\s\d]{6,30}$/.test(profile.phone) || !/\d/.test(profile.phone)) {
    return sendError(res, req, 400, 'Please enter a valid telephone or mobile number.', 'invalid_request_error');
  }
  const password = String((req.body && req.body.password) || '');
  if (!/^[a-z0-9_.-]{3,32}$/.test(profile.username)) {
    return sendError(res, req, 400, 'User name must be 3-32 characters: letters, numbers, dot, dash or underscore.', 'invalid_request_error');
  }
  if (password.length < 8 || password.length > 128) {
    return sendError(res, req, 400, 'Password must be 8 to 128 characters.', 'invalid_request_error');
  }
  if (await db.hasUsername(profile.username)) {
    return sendError(res, req, 409, 'This user name is already taken. Choose another.', 'conflict');
  }
  if (await db.hasCustomerWithEmail(email, 'starter')) {
    return sendError(res, req, 409, 'This email already has a free key. Use the key you received, or choose a paid plan.', 'conflict');
  }
  const passwordSalt = newSalt();
  const passwordHash = hashPassword(password, passwordSalt);
  await db.addLead(email, 'starter', 'signup', { ...profile, consentVersion: CONSENT_VERSION });
  const { apiKey, id } = await db.createCustomer({ email, plan: 'starter', passwordHash, passwordSalt });
  await db.saveCustomerProfile(id, { ...profile, consentVersion: CONSENT_VERSION });
  res.status(201).json({
    apiKey,
    baseUrl: `${PUBLIC_URL}/v1`,
    plan: 'starter',
    monthlyCreditUsd: microsToUsd(PLANS.starter.monthlyCreditMicros),
    message: 'Save this key now. It will not be shown again.',
  });
});

// Paid plans: creates a Stripe Checkout session and returns its URL.
app.post('/api/checkout', async (req, res) => {
  const plan = String((req.body && req.body.plan) || '').toLowerCase();
  if (!PLANS[plan] || !PLANS[plan].paid) {
    return sendError(res, req, 400, 'Choose a paid plan: pro or team.', 'invalid_request_error');
  }
  // Ensure Stripe secret key is set; if using direct payment links we don't need Stripe API.
  if (!STRIPE_SECRET_KEY && !PRICE_IDS[plan]) {
    return sendError(res, req, 503, 'Payments are not configured yet.', 'payments_not_configured');
  }

  const email = normalizeEmail(req.body.email);
  const priceIdOrLink = PRICE_IDS[plan];

  // If the configured value looks like a Stripe payment link, just redirect to it.
  if (priceIdOrLink && priceIdOrLink.startsWith('https://buy.stripe.com')) {
    // No need to create a Checkout Session; return the link directly.
    return res.json({ url: priceIdOrLink });
  }

  const params = {
    mode: 'subscription',
    'payment_method_types[0]': 'card',
    'payment_method_options[card][request_three_d_secure]': 'any',
    'line_items[0][price]': priceIdOrLink,
    'line_items[0][quantity]': '1',
    success_url: `${PUBLIC_URL}/success.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${PUBLIC_URL}/#pricing`,
    'metadata[plan]': plan,
    'subscription_data[metadata][plan]': plan,
    allow_promotion_codes: 'true',
  };
  if (email) params.customer_email = email;

  try {
    const session = await stripe.createCheckoutSession(STRIPE_SECRET_KEY, params);
    res.json({ url: session.url });
  } catch (err) {
    logger.error({ requestId: req.requestId, error: err.message }, 'Stripe checkout failed');
    sendError(res, req, 502, 'Could not start checkout. Please try again.', 'payment_error');
  }
});

// The success page calls this to fetch the new key. The key is returned once.
app.get('/api/claim', async (req, res) => {
  const sessionId = String(req.query.session_id || '');
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
    return sendError(res, req, 400, 'Invalid session id.', 'invalid_request_error');
  }
  const apiKey = await db.claimPendingKey(sessionId);
  if (!apiKey) {
    return res.status(202).json({ status: 'pending', message: 'Payment is still being confirmed. Try again shortly.' });
  }
  res.json({ apiKey, message: 'Save this key now. It will not be shown again.' });
});

// Usage and remaining credit for the calling customer key.
app.get('/api/usage', requireClientAuth, async (req, res) => {
  if (!req.customer) {
    return sendError(res, req, 400, 'Usage is only available for customer keys.', 'invalid_request_error');
  }
  const u = await db.getUsage(req.customer.id);
  res.json({
    plan: u.plan,
    month: u.month,
    requests: u.requests,
    spentUsd: microsToUsd(u.spentMicros),
    monthlyCreditUsd: microsToUsd(u.allowanceMicros),
    purchasedCreditUsd: microsToUsd(u.creditMicros),
    remainingUsd: microsToUsd(u.remainingMicros),
  });
});

// ------------------------------------------------------------------
// Customer auth API
// ------------------------------------------------------------------

// Register: create a customer account with email + password + plan.
// Starter plan is free and immediate; pro/team require Stripe checkout.
app.post('/api/auth/register', async (req, res) => {
  const email = normalizeEmail(req.body && req.body.email);
  const password = String(req.body && req.body.password || '');
  const plan = String((req.body && req.body.plan) || 'starter').toLowerCase();

  if (!email) return sendError(res, req, 400, 'A valid email address is required.', 'invalid_request_error');
  if (!PLANS[plan]) return sendError(res, req, 400, 'Invalid plan.', 'invalid_request_error');
  if (plan !== 'starter' && (!STRIPE_SECRET_KEY || !PRICE_IDS[plan])) {
    return sendError(res, req, 503, 'Paid plans are not configured yet.', 'payments_not_configured');
  }

  // Check if customer already exists with this email
  if (await db.hasCustomerWithEmail(email, plan)) {
    return sendError(res, req, 409, 'An account with this email already exists. Log in instead.', 'conflict');
  }

  let passwordHash = null;
  let passwordSalt = null;
  if (password) {
    passwordSalt = newSalt();
    passwordHash = hashPassword(password, passwordSalt);
  }

  if (plan === 'starter') {
    const { apiKey } = await db.createCustomer({ email, plan, passwordHash, passwordSalt });
    res.status(201).json({
      apiKey,
      plan: 'starter',
      monthlyCreditUsd: microsToUsd(PLANS.starter.monthlyCreditMicros),
      message: 'Starter account created. Save your API key; it will not be shown again.',
    });
    return;
  }

  // Paid plan: create Stripe checkout session
  const params = {
    mode: 'subscription',
    'line_items[0][price]': PRICE_IDS[plan],
    'line_items[0][quantity]': '1',
    success_url: `${PUBLIC_URL}/dashboard.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${PUBLIC_URL}/login.html`,
    'metadata[plan]': plan,
    'metadata[email]': email,
    'metadata[password_hash]': passwordHash || '',
    'metadata[password_salt]': passwordSalt || '',
    'subscription_data[metadata][plan]': plan,
    allow_promotion_codes: 'true',
  };
  if (email) params.customer_email = email;

  try {
    const session = await stripe.createCheckoutSession(STRIPE_SECRET_KEY, params);
    // Save pending registration data keyed by session id
    await db.savePendingRegistration(session.id, { email, plan, passwordHash, passwordSalt });
    res.json({ url: session.url });
  } catch (err) {
    logger.error({ requestId: req.requestId, error: err.message }, 'Stripe checkout failed');
    sendError(res, req, 502, 'Could not start checkout. Please try again.', 'payment_error');
  }
});

// Login: email + password, returns a session token.
app.post('/api/auth/login', async (req, res) => {
  // Accepts the email or the user name.
  const identifier = String((req.body && (req.body.email || req.body.username)) || '').trim().toLowerCase();
  const password = String(req.body && req.body.password || '');
  if (!identifier) return sendError(res, req, 400, 'Email or user name is required.', 'invalid_request_error');

  const customer = await db.authenticateCustomer(identifier, password);
  if (!customer) {
    return sendError(res, req, 401, 'Invalid email or password.', 'authentication_error');
  }
  if (customer.status !== 'active') {
    return sendError(res, req, 401, 'Account is not active.', 'authentication_error');
  }

  // Invalidate any existing sessions for this customer (single-session)
  await db.deleteCustomerSessions(customer.id);
  const { token, expiresAt } = await db.createCustomerSession(customer.id, CUSTOMER_SESSION_TTL_MS);
  customerSessions.set(token, { customerId: customer.id, expiresAt });

  res.json({
    token,
    expiresInMs: CUSTOMER_SESSION_TTL_MS,
    customer: { id: customer.id, email: customer.email, plan: customer.plan },
  });
});

// Forgot password: emails a one-time reset link. The response is the same whether or not the email exists.
const PASSWORD_RESET_TTL_MS = Number(process.env.PASSWORD_RESET_TTL_MS || 60 * 60 * 1000);
const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');

app.post('/api/auth/forgot-password', async (req, res) => {
  const email = normalizeEmail(req.body && req.body.email);
  const generic = {
    ok: true,
    message: 'If an account exists for that email, we have sent a password reset link. Check your inbox.',
  };
  if (!email) return res.json(generic);

  const customers = await db.findCustomersByEmail(email);
  for (const customer of customers) {
    const token = crypto.randomBytes(32).toString('hex');
    await db.createPasswordReset(customer.id, sha256Hex(token), Date.now() + PASSWORD_RESET_TTL_MS);
    const link = `${PUBLIC_URL}/reset-password.html?token=${token}`;
    try {
      const sent = await sendPasswordResetEmail({ to: email, username: customer.username, link });
      if (!sent) {
        // SMTP not configured: log the link so local development can still complete the flow.
        logger.warn({ customerId: customer.id, link }, 'SMTP is not configured; password reset link logged instead of emailed');
      }
    } catch (err) {
      logger.error({ err: err.message, customerId: customer.id }, 'Failed to send password reset email');
    }
  }
  res.json(generic);
});

// Reset password: consumes a reset token and sets the new password. All sessions for the account are ended.
app.post('/api/auth/reset-password', async (req, res) => {
  const token = String((req.body && req.body.token) || '').trim();
  const password = String((req.body && req.body.password) || '');
  if (!/^[a-f0-9]{64}$/.test(token)) {
    return sendError(res, req, 400, 'This reset link is invalid or has expired. Request a new one.', 'invalid_request_error');
  }
  if (password.length < 8 || password.length > 128) {
    return sendError(res, req, 400, 'Password must be 8 to 128 characters.', 'invalid_request_error');
  }
  const salt = newSalt();
  const ok = await db.resetPassword(sha256Hex(token), hashPassword(password, salt), salt);
  if (!ok) {
    return sendError(res, req, 400, 'This reset link is invalid or has expired. Request a new one.', 'invalid_request_error');
  }
  res.json({ ok: true, message: 'Your password has been updated. You can log in now.' });
});

// Logout: invalidate the current session.
app.post('/api/auth/logout', requireCustomerAuth, async (req, res) => {
  const token = bearerToken(req);
  await db.deleteCustomerSession(token);
  customerSessions.delete(token);
  res.json({ ok: true });
});

// ------------------------------------------------------------------
// Customer dashboard API
// Get list of pricing models
// ------------------------------------------------------------------

// Get dashboard data: plan, credits, usage, API key.
app.get('/api/dashboard', requireCustomerAuth, async (req, res) => {

  const u = await db.getUsage(req.customer.id);
  const keyPrefix = req.customer.key_prefix;
  res.json({
    plan: u.plan,
    month: u.month,
    requests: u.requests,
    spentUsd: microsToUsd(u.spentMicros),
    monthlyCreditUsd: microsToUsd(u.allowanceMicros),
    purchasedCreditUsd: microsToUsd(u.creditMicros),
    remainingUsd: microsToUsd(u.remainingMicros),
    apiKeyPrefix: keyPrefix,
    selectedModels: allowedModelsOf(req.customer),
    status: req.customer.status,
    email: req.customer.email,
    createdAt: req.customer.created_at,
    account: {
      username: req.customer.username || null,
      fullName: req.customer.full_name || null,
      company: req.customer.company || null,
      address: req.customer.address || null,
      taxId: req.customer.tax_id || null,
      phone: req.customer.phone || null,
      useCase: req.customer.use_case || null,
      plan: req.customer.plan,
      status: req.customer.status,
      createdAt: req.customer.created_at,
      consentVersion: req.customer.consent_version || null,
      passwordSet: !!req.customer.password_hash,
      subscribed: !!req.customer.stripe_subscription_id,
    },
  });
});

// Usage report for the calling customer: totals and per-model rows for one month (YYYY-MM, default current).
app.get('/api/dashboard/usage', requireCustomerAuth, async (req, res) => {
  const month = typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month) ? req.query.month : undefined;
  const report = await db.getUsageReport(req.customer.id, month);
  const withTotal = (r) => ({
    requests: r.requests,
    inputTokens: r.promptTokens,
    outputTokens: r.completionTokens,
    totalTokens: r.promptTokens + r.completionTokens,
    costUsd: microsToUsd(r.costMicros),
  });
  const byModel = report.byModel.map((m) => ({ provider: m.provider, model: m.model, ...withTotal(m) }));
  const totals = byModel.reduce((t, m) => ({
    requests: t.requests + m.requests,
    inputTokens: t.inputTokens + m.inputTokens,
    outputTokens: t.outputTokens + m.outputTokens,
    totalTokens: t.totalTokens + m.totalTokens,
    costUsd: t.costUsd + m.costUsd,
  }), { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 });
  res.json({
    month: report.month,
    totals,
    byModel,
    recent: report.recent.map((r) => ({
      createdAt: r.createdAt,
      provider: r.provider,
      model: r.model,
      inputTokens: r.promptTokens,
      outputTokens: r.completionTokens,
      totalTokens: r.promptTokens + r.completionTokens,
      costUsd: microsToUsd(r.costMicros),
    })),
  });
});

// Get list of pricing models (static config)
app.get('/api/models', requireCustomerAuth, (req, res) => {
  const models = currentCatalog().map(({ source, ...m }) => ({
    ...m,
    inputPerMTok: sellPerMTok(m.inputPerMTok),
    outputPerMTok: sellPerMTok(m.outputPerMTok),
  }));
  // The catalog changes only when the admin edits it, so let the browser reuse it for a few minutes.
  res.set('Cache-Control', 'private, max-age=300');
  res.json({ models });
});

// Set the models this account's API key may use. Replaces the whole list.
// Body: { models: [{ provider, model }, ...] }. Every entry must come from the model catalog.
// An empty list means the key can use no models.
// Set the models this account's API key may use. Replaces the whole list.
app.put('/api/dashboard/models', requireCustomerAuth, async (req, res) => {

  const input = req.body && req.body.models;
  if (!Array.isArray(input) || input.length > 200) {
    return sendError(res, req, 400, 'Send "models" as a list of { provider, model } (at most 200).', 'invalid_request_error');
  }
  const catalog = currentCatalog();
  const seen = new Set();
  const models = [];
  for (const item of input) {
    const provider = item && item.provider ? String(item.provider).trim().toLowerCase() : '';
    const model = item && item.model ? String(item.model).trim() : '';
    // Match ignoring case, then store the catalog's own spelling so the dashboard can match it back.
    const entry = catalog.find((m) => String(m.provider).toLowerCase() === provider && m.match === model);
    if (!entry) {
      return sendError(res, req, 400, 'Choose models from the model list.', 'invalid_request_error');
    }
    const id = entry.provider + ':' + entry.match;
    if (!seen.has(id)) {
      seen.add(id);
      models.push({ provider: entry.provider, model: entry.match });
    }
  }
  await db.setAllowedModels(req.customer.id, models);
  res.json({ selectedModels: models });
});

// Create a catalog entry for the selected models of this customer.
app.post('/api/dashboard/catalog', requireCustomerAuth, async (req, res) => {
  const input = req.body && req.body.models;
  if (!Array.isArray(input) || input.length > 200) {
    return sendError(res, req, 400, 'Send "models" as a list of { provider, model } (at most 200).', 'invalid_request_error');
  }
  const catalog = currentCatalog();
  const seen = new Set();
  const models = [];
  for (const item of input) {
    const provider = item && item.provider ? String(item.provider).trim().toLowerCase() : '';
    const model = item && item.model ? String(item.model).trim() : '';
    if (!catalog.some((m) => m.provider === provider && m.match === model)) {
      return sendError(res, req, 400, 'Choose models from the model list.', 'invalid_request_error');
    }
    const id = provider + ':' + model;
    if (!seen.has(id)) {
      seen.add(id);
      models.push({ provider, model });
    }
  }
  // Save catalog for this customer
  await db.saveModelCatalog(req.customer.id, models);
  res.json({ ok: true });
});

// Retrieve the saved model catalog for the authenticated customer.
app.get('/api/dashboard/catalog', requireCustomerAuth, async (req, res) => {
  const raw = await db.getModelCatalog(req.customer.id);
  const models = raw ? JSON.parse(raw) : [];
  res.json({ models });
});

// Older dashboards call PUT /api/dashboard/model with one { provider, model } (or nothing to clear).
// Keep that working: it replaces the list with that one model.
app.put('/api/dashboard/model', requireCustomerAuth, async (req, res) => {
  const body = req.body || {};
  const provider = body.provider ? String(body.provider).trim().toLowerCase() : '';
  const model = body.model ? String(body.model).trim() : '';
  if (!provider && !model) {
    await db.setAllowedModels(req.customer.id, []);
    return res.json({ selectedModel: null });
  }
  const catalog = currentCatalog();
  if (!catalog.some((m) => m.provider === provider && m.match === model)) {
    return sendError(res, req, 400, 'Choose a model from the model list.', 'invalid_request_error');
  }
  await db.setAllowedModels(req.customer.id, [{ provider, model }]);
  res.json({ selectedModel: { provider, model } });
});

// List API keys for the customer (currently one key per customer).
app.get('/api/dashboard/api-keys', requireCustomerAuth, (req, res) => {
  res.json({
    keys: [{ id: req.customer.id, prefix: req.customer.key_prefix, createdAt: req.customer.created_at }],
  });
});

// Create a new API key (replaces the old one).
app.post('/api/dashboard/api-keys', requireCustomerAuth, async (req, res) => {
  const rotated = await db.rotateApiKey(req.customer.id);
  if (!rotated) {
    return sendError(res, req, 404, 'Customer not found.', 'not_found');
  }
  res.json({ apiKey: rotated.apiKey, prefix: rotated.prefix });
});

// Buy credits: one-time purchase via Stripe (not a subscription).
app.post('/api/dashboard/buy-credits', requireCustomerAuth, async (req, res) => {
  const amountUsd = Number(req.body && req.body.amountUsd);
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    return sendError(res, req, 400, 'A valid amount is required.', 'invalid_request_error');
  }
  if (!STRIPE_SECRET_KEY) {
    return sendError(res, req, 503, 'Payments are not configured yet.', 'payments_not_configured');
  }

  try {
    const session = await stripe.createCheckoutSession(STRIPE_SECRET_KEY, {
      mode: 'payment',
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][product_data][name]': 'PSRouter credits',
      'line_items[0][price_data][unit_amount]': Math.round(amountUsd * 100),
      'line_items[0][quantity]': '1',
      success_url: `${PUBLIC_URL}/dashboard.html?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${PUBLIC_URL}/dashboard.html?payment=cancel`,
      'metadata[customer_id]': String(req.customer.id),
      'metadata[amount_usd]': String(amountUsd),
      // Add a statement descriptor (max 22 chars) to satisfy Stripe requirements
      'payment_intent_data[statement_descriptor]': 'PSROU',
      customer_email: req.customer.email,
    });
    res.json({ url: session.url });
  } catch (err) {
    logger.error({ requestId: req.requestId, error: err.message }, 'Stripe credit purchase failed');
    sendError(res, req, 502, 'Could not start payment. Please try again.', 'payment_error');
  }
});

// ------------------------------------------------------------------
// Admin API: superuser login and markup management
// ------------------------------------------------------------------

// ------------------------------------------------------------------
// Credit confirmation (fallback if the webhook has not arrived yet). Called by the dashboard after Stripe redirects back.
// ------------------------------------------------------------------
app.get('/api/dashboard/confirm-credits', requireCustomerAuth, async (req, res) => {
  const sessionId = String(req.query.session_id || '').trim();
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
    return sendError(res, req, 400, 'Invalid session id.', 'invalid_request_error');
  }
  if (!STRIPE_SECRET_KEY) {
    return sendError(res, req, 503, 'Payments not configured.', 'payments_not_configured');
  }
  try {
    const session = await stripe.stripeCall(STRIPE_SECRET_KEY, 'GET', `/checkout/sessions/${sessionId}`);
    if (session.mode !== 'payment') {
      return sendError(res, req, 400, 'This is not a credit purchase.', 'invalid_request_error');
    }
    if ((session.status !== 'complete' && session.status !== 'paid') || session.payment_status === 'unpaid') {
      return sendError(res, req, 400, 'Payment not completed.', 'invalid_request_error');
    }
    if (String(session.metadata && session.metadata.customer_id) !== String(req.customer.id)) {
      return sendError(res, req, 403, 'This payment belongs to another account.', 'authentication_error');
    }
    const added = await grantPaidCredit(session);
    logger.info({ requestId: req.requestId, sessionId, added }, 'Credit confirmation checked');
    res.json({ ok: true, added });
  } catch (err) {
    logger.error({ requestId: req.requestId, error: err.message }, 'Credit confirmation failed');
    sendError(res, req, 502, 'Could not confirm the payment. Please refresh the page in a moment.', 'payment_error');
  }
});

// Adds a one-time credit purchase to its customer, at most once per Stripe session.
// Returns true when credit was added now, false if it was already added or the metadata is invalid.
async function grantPaidCredit(session) {
  const customerId = Number(session.metadata && session.metadata.customer_id);
  const amountUsd = Number(session.metadata && session.metadata.amount_usd);
  if (!customerId || !Number.isFinite(amountUsd) || amountUsd <= 0) return false;
  if (!(await db.getCustomerById(customerId))) return false;
  return db.grantPurchasedCredit(session.id, customerId, Math.round(amountUsd * 1e6));
}

// Login: validate credentials and issue an admin session token.
app.post('/api/admin/login', async (req, res) => {
  // Superuser login can be configured via .env (ADMIN_USERNAME/ADMIN_PASSWORD) **or** stored in the PostgreSQL admin_users table.
  if (!ADMIN_USERNAME || !ADMIN_PASSWORD) {
    // If env vars are missing, try DB lookup (only works when PostgreSQL store is active).
    if (db && typeof db.verifyAdmin === 'function') {
      const { username, email, password } = req.body || {};
      const loginUser = username ?? email;
      const ok = await db.verifyAdmin(loginUser, password);
      if (!ok) {
        return sendError(res, req, 401, 'Invalid admin username or password.', 'authentication_error');
      }
    } else {
      return sendError(res, req, 503, 'Admin login is not configured. Set ADMIN_USERNAME and ADMIN_PASSWORD, or ensure admin_users table exists.', 'not_configured');
    }
  } else {
    const { username, email, password } = req.body || {};
    const loginUser = username ?? email;
    if (String(loginUser) !== ADMIN_USERNAME || String(password) !== ADMIN_PASSWORD) {
      return sendError(res, req, 401, 'Invalid admin username or password.', 'authentication_error');
    }
  }
  const token = newAdminToken();
  adminSessions.set(token, { username: ADMIN_USERNAME, expiresAt: Date.now() + ADMIN_SESSION_TTL_MS });
  // Clean up expired sessions occasionally
  if (adminSessions.size % 50 === 0) {
    const now = Date.now();
    for (const [t, s] of adminSessions) {
      if (s.expiresAt <= now) adminSessions.delete(t);
    }
  }
  res.json({ token, expiresInMs: ADMIN_SESSION_TTL_MS, username: ADMIN_USERNAME });
});

// Get current markup settings.
app.get('/api/admin/settings', requireAdminAuth, (req, res) => {
  const s = db.getAdminSettings();
  res.json({
    markupMode: s.markupMode,
    markupValue: s.markupValue,
    updatedAt: s.updatedAt,
  });
});

// Update markup settings. mode: 'percentage' or 'dollar'.
//   percentage: markupValue is a fraction (0.3 = 30% markup)
//   dollar: markupValue is USD per 1,000,000 tokens added on top of raw cost.
app.post('/api/admin/settings', requireAdminAuth, express.json({ limit: '100kb' }), async (req, res) => {
  const { markupMode, markupValue } = req.body || {};
  if (markupMode !== undefined && !['percentage', 'dollar'].includes(markupMode)) {
    return sendError(res, req, 400, 'markupMode must be "percentage" or "dollar".', 'invalid_request_error');
  }
  if (markupValue !== undefined) {
    const v = Number(markupValue);
    if (!Number.isFinite(v) || v < 0) {
      return sendError(res, req, 400, 'markupValue must be a non-negative number.', 'invalid_request_error');
    }
  }
  const current = db.getAdminSettings();
  const mode = markupMode !== undefined ? markupMode : current.markupMode;
  const value = markupValue !== undefined ? Number(markupValue) : current.markupValue;
  await db.setAdminSettings(mode, value);
  const updated = db.getAdminSettings();
  res.json({
    markupMode: updated.markupMode,
    markupValue: updated.markupValue,
    updatedAt: updated.updatedAt,
  });
});

// ------------------------------------------------------------------
// Admin: AI providers (API keys and base URLs) and the model catalog.
// Keys are never returned in full; the admin sees only a short preview.
// ------------------------------------------------------------------
function previewKey(key) {
  if (!key) return '';
  return key.length <= 10 ? '••••' : key.slice(0, 6) + '…' + key.slice(-4);
}

function providerSummary(name, saved) {
  const p = PROVIDERS[name];
  return {
    name,
    baseURL: p.baseURL,
    hasKey: !!p.apiKey,
    keyPreview: previewKey(p.apiKey),
    savedInAdmin: !!saved[name],
    custom: customProviders.some((p) => p.name === name),
  };
}

app.get('/api/admin/providers', requireAdminAuth, async (req, res) => {
  const saved = await loadSavedProviders();
  res.json({ providers: Object.keys(PROVIDERS).map((name) => providerSummary(name, saved)) });
});

// Adds an OpenAI-compatible provider. Body: { name, baseURL, apiKey? }
app.post('/api/admin/providers', requireAdminAuth, async (req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').trim().toLowerCase();
  const baseURL = String(body.baseURL || '').trim().replace(/\/+$/, '');
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  if (!PROVIDER_NAME_PATTERN.test(name)) {
    return sendError(res, req, 400, 'Provider name must be 2-32 characters: lowercase letters, digits or hyphens, starting with a letter.', 'invalid_request_error');
  }
  if (PROVIDERS[name]) {
    return sendError(res, req, 409, 'A provider with that name already exists.', 'invalid_request_error');
  }
  if (!/^https?:\/\/[^\s/]+/.test(baseURL)) {
    return sendError(res, req, 400, 'Base URL must start with http:// or https://.', 'invalid_request_error');
  }
  // Persist first, then change the running configuration.
  const nextCustom = [...customProviders, { name, baseURL }];
  await db.setAppSetting(CUSTOM_PROVIDERS_SETTING, JSON.stringify(nextCustom));
  const saved = await loadSavedProviders();
  if (apiKey) {
    saved[name] = { apiKey };
    await db.setAppSetting(PROVIDERS_SETTING, JSON.stringify(saved));
  }
  customProviders = nextCustom;
  PROVIDERS[name] = { baseURL, apiKey: '' };
  applyProviderOverride(name, { apiKey });
  logger.info({ requestId: req.requestId, provider: name, baseURL }, 'Admin added AI provider');
  res.status(201).json({ provider: providerSummary(name, saved) });
});

// Body: { apiKey?: string, clearKey?: boolean, baseURL?: string }. Empty apiKey leaves the saved key unchanged.
app.put('/api/admin/providers/:name', requireAdminAuth, async (req, res) => {
  const name = String(req.params.name || '').toLowerCase();
  if (!PROVIDERS[name]) {
    return sendError(res, req, 404, 'Unknown provider.', 'not_found');
  }
  const body = req.body || {};
  const saved = await loadSavedProviders();
  const entry = { ...(saved[name] || {}) };
  if (body.clearKey === true) {
    entry.apiKey = '';
  } else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
    entry.apiKey = body.apiKey.trim();
  }
  if (typeof body.baseURL === 'string' && body.baseURL.trim()) {
    const url = body.baseURL.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s/]+/.test(url)) {
      return sendError(res, req, 400, 'Base URL must start with http:// or https://.', 'invalid_request_error');
    }
    entry.baseURL = url;
  }
  if (Object.keys(entry).length === 0 && body.clearKey !== true) {
    return sendError(res, req, 400, 'Nothing to update.', 'invalid_request_error');
  }
  saved[name] = entry;
  await db.setAppSetting(PROVIDERS_SETTING, JSON.stringify(saved));
  applyProviderOverride(name, entry);
  logger.info({ requestId: req.requestId, provider: name, changes: Object.keys(body) }, 'Admin updated AI provider');
  res.json({ provider: providerSummary(name, saved) });
});

// Lists the models the provider offers, so the admin can pick ones to add. Prices are filled in when the provider reports them.
app.get('/api/admin/providers/:name/models', requireAdminAuth, async (req, res) => {
  const name = String(req.params.name || '').toLowerCase();
  const provider = PROVIDERS[name];
  if (!provider) return sendError(res, req, 404, 'Unknown provider.', 'not_found');
  if (!provider.apiKey) {
    return sendError(res, req, 400, 'Save an API key for this provider first.', 'invalid_request_error');
  }
  try {
    const upstream = await fetch(`${provider.baseURL}/models`, {
      headers: { authorization: `Bearer ${provider.apiKey}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!upstream.ok) {
      return sendError(res, req, 502, `The provider answered with HTTP ${upstream.status}. Check the API key.`, 'provider_error');
    }
    const body = await upstream.json();
    const perMTok = (value) => {
      const n = Number(value) * 1e6;
      return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6) / 1e6 : null;
    };
    // When the provider does not report prices, use the saved price for the
    // longest matching model id from this provider's catalog (same rule as billing).
    // Empty-match default entries are ignored here so they don't price every model.
    const catalogPrice = (id) => {
      const lower = id.toLowerCase();
      let best = null;
      for (const e of currentCatalog()) {
        const match = String(e.match || '').toLowerCase();
        if (e.provider !== name || !match || !lower.startsWith(match)) continue;
        if (!best || match.length > String(best.match).length) best = e;
      }
      return best;
    };
    const models = (Array.isArray(body.data) ? body.data : [])
      .filter((m) => m && typeof m.id === 'string' && m.id)
      .slice(0, 5000)
      .map((m) => {
        const reported = m.pricing ? { input: perMTok(m.pricing.prompt), output: perMTok(m.pricing.completion) } : null;
        if (reported && reported.input !== null && reported.output !== null) {
          return { id: m.id, inputPerMTok: reported.input, outputPerMTok: reported.output, priceSource: 'provider' };
        }
        const known = catalogPrice(m.id);
        if (known) {
          return { id: m.id, inputPerMTok: known.inputPerMTok, outputPerMTok: known.outputPerMTok, priceSource: known.source === 'admin' ? 'admin' : 'file' };
        }
        return { id: m.id, inputPerMTok: null, outputPerMTok: null, priceSource: null };
      });
    // inputPerMTok/outputPerMTok stay as the provider price (used to add the model to the catalog).
    // psrouterInputPerMTok/psrouterOutputPerMTok are the price customers pay, with the markup.
    res.json({
      provider: name,
      models: models.map((m) => ({
        ...m,
        psrouterInputPerMTok: sellPerMTok(m.inputPerMTok),
        psrouterOutputPerMTok: sellPerMTok(m.outputPerMTok),
      })),
    });
  } catch (err) {
    logger.warn({ requestId: req.requestId, provider: name, error: err.message }, 'Could not list provider models');
    sendError(res, req, 502, 'Could not reach the provider. Check the base URL and API key.', 'provider_error');
  }
});

// Model catalog: the models customers can pick. Admin entries are merged with the price file.
app.get('/api/admin/models', requireAdminAuth, (req, res) => {
  // inputPerMTok/outputPerMTok are the saved provider prices; psrouter* include the markup customers pay.
  res.json({
    models: currentCatalog().map((m) => ({
      ...m,
      psrouterInputPerMTok: sellPerMTok(m.inputPerMTok),
      psrouterOutputPerMTok: sellPerMTok(m.outputPerMTok),
    })),
  });
});

// Body: { provider, match, inputPerMTok, outputPerMTok }. match is the exact model id sent upstream.
app.post('/api/admin/models', requireAdminAuth, async (req, res) => {
  const body = req.body || {};
  const provider = String(body.provider || '').trim().toLowerCase();
  const match = String(body.match || '').trim();
  const input = Number(body.inputPerMTok);
  const output = Number(body.outputPerMTok);
  if (!PROVIDERS[provider]) {
    return sendError(res, req, 400, 'Choose a valid provider.', 'invalid_request_error');
  }
  if (!match || match.length > 200) {
    return sendError(res, req, 400, 'Enter the model id (1-200 characters).', 'invalid_request_error');
  }
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) {
    return sendError(res, req, 400, 'Prices must be non-negative numbers (USD per 1M tokens).', 'invalid_request_error');
  }
  const entry = { provider, match, inputPerMTok: input, outputPerMTok: output };
  customModels = customModels.filter((m) => !(m.provider === provider && m.match === match));
  customModels.push(entry);
  hiddenModels = hiddenModels.filter((m) => !(m.provider === provider && m.match === match));
  await saveCatalogSettings();
  rebuildCatalog();
  logger.info({ requestId: req.requestId, provider, model: match }, 'Admin saved model');
  res.status(201).json({ model: { ...entry, source: 'admin' }, catalogSize: currentCatalog().length });
});

// Removes a model from the PSRouter list: DELETE /api/admin/models?provider=openrouter&match=openai/gpt-4o
// Admin-added models are deleted. Price-file models are hidden, so customers can no longer select them.
app.delete('/api/admin/models', requireAdminAuth, async (req, res) => {
  const provider = String(req.query.provider || '').trim().toLowerCase();
  const match = String(req.query.match || '').trim();
  const isSame = (m) => m.provider === provider && m.match === match;
  const wasAdmin = customModels.some(isSame);
  const inFile = fileCatalog().some(isSame);
  if (!wasAdmin && !inFile) {
    return sendError(res, req, 404, 'No model with that provider and id in PSRouter.', 'not_found');
  }
  customModels = customModels.filter((m) => !isSame(m));
  if (inFile && !hiddenModels.some(isSame)) hiddenModels.push({ provider, match });
  await saveCatalogSettings();
  rebuildCatalog();
  logger.info({ requestId: req.requestId, provider, model: match, hidden: inFile }, 'Admin removed model');
  res.json({ deleted: true, hiddenFromPriceFile: inFile });
});

// Saved snapshot of the PSRouter model list (admin "Save catalog" / "View catalog").
const CATALOG_SNAPSHOT_SETTING = 'ai_catalog_snapshot';

app.get('/api/admin/catalog-snapshot', requireAdminAuth, async (req, res) => {
  const raw = await db.getAppSetting(CATALOG_SNAPSHOT_SETTING);
  const snap = raw ? JSON.parse(raw) : null;
  // Snapshots saved before PSRouter prices were stored get them computed from the current markup.
  const models = snap ? snap.models.map((m) => ({
    ...m,
    psrouterInputPerMTok: m.psrouterInputPerMTok !== undefined ? m.psrouterInputPerMTok : sellPerMTok(m.inputPerMTok),
    psrouterOutputPerMTok: m.psrouterOutputPerMTok !== undefined ? m.psrouterOutputPerMTok : sellPerMTok(m.outputPerMTok),
  })) : [];
  res.json({ savedAt: snap ? snap.savedAt : null, models });
});

app.post('/api/admin/catalog-snapshot', requireAdminAuth, async (req, res) => {
  const models = currentCatalog().map((m) => ({
    provider: m.provider,
    match: m.match,
    inputPerMTok: m.inputPerMTok,
    outputPerMTok: m.outputPerMTok,
    psrouterInputPerMTok: sellPerMTok(m.inputPerMTok),
    psrouterOutputPerMTok: sellPerMTok(m.outputPerMTok),
    source: m.source,
  }));
  const savedAt = new Date().toISOString();
  await db.setAppSetting(CATALOG_SNAPSHOT_SETTING, JSON.stringify({ savedAt, models }));
  logger.info({ requestId: req.requestId, count: models.length }, 'Admin saved model catalog snapshot');
  res.status(201).json({ savedAt, count: models.length });
});

// List all customers with usage (admin only).
function customerSummary(c) {
  return {
    id: c.id,
    email: c.email,
    plan: c.plan,
    status: c.status,
    keyPrefix: c.key_prefix,
    usageMonth: c.usage_month,
    requests: c.usage_count,
    spentUsd: microsToUsd(c.spent_micros),
    monthlyCreditUsd: microsToUsd(allowanceFor(c.plan)),
    purchasedCreditUsd: microsToUsd(c.credit_micros || 0),
    remainingUsd: microsToUsd(Math.max(0, allowanceFor(c.plan) - c.spent_micros) + (c.credit_micros || 0)),
    createdAt: c.created_at,
  };
}

app.get('/api/admin/customers', requireAdminAuth, async (req, res) => {
  res.json({ customers: (await db.listCustomers()).map(customerSummary) });
});

// Edit a customer's email and/or plan, or suspend / reactivate them (admin only).
app.patch('/api/admin/customers/:id', requireAdminAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return sendError(res, req, 400, 'Invalid customer id.', 'invalid_request_error');
  }
  const row = await db.getCustomerById(id);
  if (!row) {
    return sendError(res, req, 404, 'Customer not found.', 'not_found');
  }
  const body = req.body || {};
  let email = row.email;
  let plan = row.plan;
  let changed = false;

  if (body.email !== undefined) {
    email = String(body.email).trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return sendError(res, req, 400, 'Enter a valid email address.', 'invalid_request_error');
    }
    changed = true;
  }
  if (body.plan !== undefined) {
    if (!PLANS[body.plan]) {
      return sendError(res, req, 400, 'Invalid plan.', 'invalid_request_error');
    }
    plan = body.plan;
    changed = true;
  }
  if (changed) await db.updateCustomer(id, { email, plan });

  if (body.status !== undefined) {
    if (!['active', 'suspended'].includes(body.status)) {
      return sendError(res, req, 400, 'Status must be active or suspended.', 'invalid_request_error');
    }
    await db.setCustomerStatus(id, body.status);
    // Suspending also logs the customer out of the website everywhere.
    if (body.status === 'suspended') await db.deleteCustomerSessions(id);
    changed = true;
  }
  if (!changed) {
    return sendError(res, req, 400, 'Nothing to update.', 'invalid_request_error');
  }
  logger.info({ requestId: req.requestId, customerId: id, changes: Object.keys(body) }, 'Admin updated customer');
  res.json({ customer: customerSummary(await db.getCustomerById(id)) });
});

// Permanently delete a customer and their key (admin only).
app.delete('/api/admin/customers/:id', requireAdminAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return sendError(res, req, 400, 'Invalid customer id.', 'invalid_request_error');
  }
  if (!(await db.getCustomerById(id))) {
    return sendError(res, req, 404, 'Customer not found.', 'not_found');
  }
  await db.deleteCustomer(id);
  logger.info({ requestId: req.requestId, customerId: id }, 'Admin deleted customer');
  res.json({ deleted: true, id });
});

// Get a single customer's usage detail (admin only).
app.get('/api/admin/customers/:id', requireAdminAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    return sendError(res, req, 400, 'Invalid customer id.', 'invalid_request_error');
  }
  const row = await db.getCustomerById(id);
  if (!row) {
    return sendError(res, req, 404, 'Customer not found.', 'not_found');
  }
  const month = currentMonth();
  const sameMonth = row.usage_month === month;
  const spent = sameMonth ? row.spent_micros : 0;
  const requests = sameMonth ? row.usage_count : 0;
  const allowance = allowanceFor(row.plan);
  res.json({
    id: row.id,
    email: row.email,
    plan: row.plan,
    status: row.status,
    keyPrefix: row.key_prefix,
    usageMonth: row.usage_month,
    requests,
    spentUsd: microsToUsd(spent),
    monthlyCreditUsd: microsToUsd(allowance),
    purchasedCreditUsd: microsToUsd(row.credit_micros || 0),
    remainingUsd: microsToUsd(Math.max(0, allowance - spent) + (row.credit_micros || 0)),
    createdAt: row.created_at,
  });
});

// ------------------------------------------------------------------
// Stripe webhook handler
async function handleStripeWebhook(req, res) {
  let event;
  if (STRIPE_WEBHOOK_SECRET) {
    try {
      event = stripe.verifyWebhook(req.body, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET);
    } catch (err) {
      logger.warn({ requestId: req.requestId, error: err.message }, 'Rejected Stripe webhook');
      return sendError(res, req, 400, 'Invalid webhook signature.', 'invalid_request_error');
    }
  } else {
    // In development without a webhook secret, attempt to parse the raw body directly.
    try {
      event = JSON.parse(req.body.toString('utf8'));
      logger.info({ requestId: req.requestId }, 'Processed Stripe webhook without verification (development mode)');
    } catch (parseErr) {
      logger.warn({ requestId: req.requestId, error: parseErr.message }, 'Failed to parse Stripe webhook payload');
      return sendError(res, req, 400, 'Invalid webhook payload.', 'invalid_request_error');
    }
  }
  try {
    await applyStripeEvent(event, req.requestId);
  } catch (err) {
    logger.error({ requestId: req.requestId, error: err.message }, 'Failed to apply Stripe event');
    return sendError(res, req, 500, 'Could not process event.', 'server_error'); // Stripe retries
  }
  res.json({ received: true });
}

async function applyStripeEvent(event, requestId) {
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    if (session.status !== 'complete') return;
    if (await db.hasCheckoutSession(session.id)) return; // already processed

    const plan = session.metadata && session.metadata.plan;
    const email =
      normalizeEmail(session.customer_details && session.customer_details.email) || normalizeEmail(session.customer_email);

    // One-time credit purchase
    if (session.mode === 'payment') {
      if (await grantPaidCredit(session)) {
        logger.info({ requestId, sessionId: session.id }, 'Credits added from one-time purchase');
      }
      return;
    }

    // Subscription checkout (paid plan)
    if (session.mode !== 'subscription' || !PLANS[plan] || !PLANS[plan].paid) return;

    // Paid registration: recover password hash/salt from pending registration
    let passwordHash = null;
    let passwordSalt = null;
    if (session.metadata && session.metadata.password_hash) {
      passwordHash = session.metadata.password_hash || null;
      passwordSalt = session.metadata.password_salt || null;
      await db.deletePendingRegistration(session.id);
    }

    if (!email) {
      logger.error({ requestId, session: session.id }, 'Checkout completed without an email address');
      return;
    }

    const { apiKey } = await db.createCustomer({
      email,
      plan,
      passwordHash,
      passwordSalt,
      stripeCustomerId: session.customer || null,
      stripeSubscriptionId: session.subscription || null,
      checkoutSessionId: session.id,
    });
    await db.savePendingKey(session.id, apiKey);
    await db.addLead(email, plan, 'checkout');
    logger.info({ requestId, plan }, 'Customer created from checkout');
    return;
  }

  if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
    const sub = event.data.object;
    const active = event.type !== 'customer.subscription.deleted' && ['active', 'trialing'].includes(sub.status);
    await db.setSubscriptionStatus(sub.id, active ? 'active' : 'inactive');
  }
}

// ------------------------------------------------------------
// Proxy: every other /v1/* path (chat completions, models, embeddings, ...)
// The raw body is forwarded untouched, except that a "<provider>:" model
// prefix is removed before the request is sent upstream.
//
// Billing (customer keys only):
//   1. Reserve the worst-case cost (estimated from body size and max_tokens).
//      Refuse with 402 if the monthly credit would be exceeded.
//   2. Forward the request. Read the real usage from the response, even when streamed.
//   3. Settle: charge provider price x markup for the real usage. If the upstream
//      failed, charge nothing. If no usage was reported, keep the reservation.
// ------------------------------------------------------------
async function proxyHandler(req, res) {
  const rawBody = Buffer.isBuffer(req.body) && req.body.length > 0 ? req.body : null;

  // Parse JSON bodies for routing and model-prefix handling
  let payload = null;
  if (rawBody && (isJsonRequest(req) || !req.headers['content-type'])) {
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch (err) {
      if (isJsonRequest(req)) {
        return sendError(res, req, 400, 'Request body is not valid JSON', 'invalid_request_error');
      }
    }
  }
  if (payload !== null && (typeof payload !== 'object' || Array.isArray(payload))) payload = null;

  let providerName;
  try {
    providerName = resolveProvider(req, payload);
  } catch (err) {
    return sendError(res, req, 400, err.message, 'invalid_request_error');
  }

  // Customer keys can only use the models selected for them in the dashboard.
  let enforced = false;
  if (req.customer && payload) {
    const allowed = allowedModelsOf(req.customer);
    const requested = typeof payload.model === 'string' ? payload.model.trim() : '';
    const prefix = requested.includes(':') ? requested.split(':')[0].trim().toLowerCase() : '';
    const explicit = req.headers['x-provider'] !== undefined || !!PROVIDERS[prefix];
    const bare = PROVIDERS[prefix] ? requested.slice(requested.indexOf(':') + 1) : requested;
    const usesModel = /\/(chat\/completions|completions|responses|embeddings)$/.test(req.path);

    if (bare || usesModel) {
      let pick;
      if (!bare) {
        pick = allowed[0]; // no model named: use the first selected model
      } else {
        const matches = allowed.filter((m) => m.model === bare);
        pick = explicit
          ? matches.find((m) => m.provider === providerName)
          : (matches.find((m) => m.provider === providerName) || matches[0]);
      }
      if (!pick) {
        const message = allowed.length === 0
          ? 'No models are enabled for this API key. Select models in your PSRouter dashboard.'
          : `Model "${requested || '(none)'}" is not enabled for this API key. Select it in your PSRouter dashboard.`;
        return sendError(res, req, 403, message, 'permission_error');
      }
      providerName = pick.provider;
      payload.model = pick.model;
      enforced = true;
    }
  }

  const provider = PROVIDERS[providerName];

  if (!provider.apiKey) {
    return sendError(
      res,
      req,
      503,
      `No API key configured for provider "${providerName}". Set ${providerName.toUpperCase()}_API_KEY in .env.`,
      'provider_not_configured'
    );
  }

  const customer = req.customer || null;

  // Strip a "<provider>:" model prefix and ask for usage on streams (customers only)
  let body = rawBody;
  let modelName = payload && typeof payload.model === 'string' ? payload.model : null;
  let changed = false;
  if (payload && modelName && modelName.includes(':')) {
    const prefix = modelName.split(':')[0].trim().toLowerCase();
    if (PROVIDERS[prefix]) {
      modelName = modelName.slice(modelName.indexOf(':') + 1);
      payload.model = modelName;
      changed = true;
    }
  }
  // Free plan: force the free model configured for this provider
  if (customer && customer.plan === 'starter' && payload && STARTER_MODELS[providerName]) {
    modelName = STARTER_MODELS[providerName];
    payload.model = modelName;
    changed = true;
  }
  if (customer && payload && payload.stream === true && !payload.stream_options) {
    payload.stream_options = { include_usage: true };
    changed = true;
  }
  if (changed || enforced) body = Buffer.from(JSON.stringify(payload));

  // Step 1: reserve credit before the request runs
  let reserved = 0;
  if (customer && payload) {
    reserved = pricing.estimateMicros(providerName, modelName, rawBody.length, payload);
  }
  if (customer) {
    const check = await db.reserveCredit(customer.id, reserved);
    if (!check.ok) {
      const allowance = microsToUsd(check.allowanceMicros).toFixed(2);
      return sendError(
        res,
        req,
        402,
        `Monthly usage credit ($${allowance}) for your ${customer.plan} plan is used up. Upgrade at ${PUBLIC_URL} or wait until next month.`,
        'credit_exhausted'
      );
    }
  }

  // req.url still contains the query string; the base URL already ends in /v1
  const upstreamPath = req.url.replace(/^\/v1/, '');
  const upstreamUrl = `${provider.baseURL}${upstreamPath}`;

  const headers = {
    accept: req.headers.accept || 'application/json',
    authorization: `Bearer ${provider.apiKey}`,
  };
  if (body) headers['content-type'] = req.headers['content-type'] || 'application/json';
  if (req.headers['http-referer']) headers['http-referer'] = req.headers['http-referer'];
  if (req.headers['x-title']) headers['x-title'] = req.headers['x-title'];

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) controller.abort();
  });

  let upstream = null;
  let tap = null;
  try {
    // Step 2: forward the request
    try {
      upstream = await fetch(upstreamUrl, {
        method: req.method,
        headers,
        body: body || undefined,
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      logger.error({ requestId: req.requestId, provider: providerName, error: err.message }, 'Upstream request failed');
      return res.status(502).json({
        error: {
          message: `Proxy error to ${providerName}: ${err.message}`,
          type: 'proxy_error',
          requestId: req.requestId,
        },
      });
    }

    logger.info(
      { requestId: req.requestId, provider: providerName, method: req.method, path: upstreamPath.split('?')[0], status: upstream.status },
      'Proxied request'
    );

    res.status(upstream.status);
    for (const [key, value] of upstream.headers) {
      if (SKIP_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
      res.setHeader(key, value);
    }
    res.setHeader('X-Proxy-Provider', providerName);

    if (customer && upstream.ok) tap = createUsageTap(upstream.headers.get('content-type') || '');
    if (!upstream.body) return res.end();

    // Stream the body through as it arrives (works for SSE / stream: true)
    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (tap) tap.feed(value);
      if (!res.write(value)) {
        // Wait for the client to drain, or stop waiting if it disconnects
        await new Promise((resolve) => {
          res.once('drain', resolve);
          res.once('close', resolve);
        });
      }
    }
    res.end();
  } catch (err) {
    if (!controller.signal.aborted) {
      logger.warn({ requestId: req.requestId, error: err.message }, 'Stream interrupted');
    }
    if (!res.writableEnded) res.end();
  } finally {
    // Step 3: settle the reservation with the real cost
    if (customer) {
      let micros = 0;
      let usage = null;
      if (upstream && upstream.ok) {
        usage = tap ? tap.finish() : null;
        micros = usage ? pricing.costMicros(providerName, modelName, usage) : reserved;
      }
      await db.settleCredit(customer.id, reserved, micros);
      if (upstream && upstream.ok) {
        await db.recordUsage(customer.id, {
          provider: providerName,
          model: modelName || '',
          promptTokens: usage ? usage.promptTokens : 0,
          completionTokens: usage ? usage.completionTokens : 0,
          costMicros: micros,
        });
      }
      logger.info({ requestId: req.requestId, customer: customer.id, costUsd: microsToUsd(micros) }, 'Billed request');
    }
  }
}

// Customer keys see only their selected models. The operator key gets the upstream list.
app.get('/v1/models', requireClientAuth, (req, res, next) => {
  if (!req.customer) return next();
  const created = Math.floor(new Date(req.customer.created_at).getTime() / 1000) || 0;
  res.json({
    object: 'list',
    data: allowedModelsOf(req.customer).map((m) => ({ id: m.model, object: 'model', created, owned_by: m.provider })),
  });
});

app.all('/v1/*', requireClientAuth, express.raw({ type: () => true, limit: '50mb' }), proxyHandler);

// ------------------------------------------------------------
// Landing page and static files (website)
// ------------------------------------------------------------
app.use(express.static(LANDING_DIR, { extensions: ['html'] }));

// ------------------------------------------------------------
// 404 handler
// ------------------------------------------------------------
app.use((req, res) => {
  res.status(404).json({
    error: {
      message: `Route ${req.method} ${req.originalUrl} not found`,
      type: 'not_found',
      requestId: req.requestId,
      suggestion: 'Use POST /v1/chat/completions with a valid model',
    },
  });
});

// ------------------------------------------------------------
// Error handler
// ------------------------------------------------------------
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) {
    logger.error({ requestId: req.requestId, error: err.message, stack: err.stack }, 'Unhandled error');
  }
  if (res.headersSent) return;
  res.status(status).json({
    error: {
      message: status >= 500 ? 'Internal server error' : err.message,
      type: status >= 500 ? 'server_error' : 'invalid_request_error',
      requestId: req.requestId,
    },
  });
});

// ------------------------------------------------------------
// Startup
// ------------------------------------------------------------
if (require.main === module) {
  if (!ROUTER_API_KEY && !ALLOW_UNAUTHENTICATED) {
    logger.warn('PSROUTER_API_KEY is not set: only customer keys will be accepted on /v1 requests.');
  }
  if (!STRIPE_SECRET_KEY) logger.warn('STRIPE_SECRET_KEY is not set: paid checkout is disabled');

  storeReady
    .then(() => {
      for (const [name, cfg] of Object.entries(PROVIDERS)) {
        if (!cfg.apiKey) logger.warn({ provider: name }, 'No API key configured for provider (set it in the admin area or .env)');
      }
      if (pricing.entryCount === 0) logger.warn({ file: PRICE_FILE }, 'No model prices loaded: global default prices apply to every request');
      app.listen(PORT, HOST, () => {
        logger.info({ port: PORT, host: HOST, defaultProvider: DEFAULT_PROVIDER, publicUrl: PUBLIC_URL, database: process.env.PGHOST ? 'postgresql' : 'sqlite' }, 'psrouter listening');
      });
    })
    .catch((err) => {
      logger.fatal({ error: err.message }, 'Database startup failed');
      process.exit(1);
    });
}

module.exports = app;
