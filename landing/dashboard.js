// PSRouter customer dashboard.
(function () {
  'use strict';

  const token = localStorage.getItem('psr_customer_token');
  if (!token) {
    window.location.href = '/login.html';
    return;
  }

  const els = {
    accountEmail: document.getElementById('account-email'),
    accountPlan: document.getElementById('account-plan'),
    creditsAmount: document.getElementById('credits-amount'),
    creditsSub: document.getElementById('credits-sub'),
    usageRequests: document.getElementById('usage-requests'),
    usageSpent: document.getElementById('usage-spent'),
    usageCredit: document.getElementById('usage-credit'),
    usageRemaining: document.getElementById('usage-remaining'),
    buyStatus: document.getElementById('buy-status'),

    apiKeysStatus: document.getElementById('api-keys-status'),
    apiKeysList: document.getElementById('api-keys-list'),
    createKeyBtn: document.getElementById('create-key-btn'),
    createKeyModal: document.getElementById('create-key-modal'),
    viewCatalogModal: document.getElementById('view-catalog-modal'),
    newKeyBox: document.getElementById('new-key-box'),
    newKeyText: document.getElementById('new-key-text'),
    copyNewKeyBtn: document.getElementById('copy-new-key'),
    closeCreateKeyBtn: document.getElementById('close-create-key'),
    closeViewCatalogBtn: document.getElementById('close-view-catalog'),
    logoutBtn: document.getElementById('logout-btn'),
  };

  let dashboardData = null;
  let modelsData = [];
  let modelSort = { key: null, dir: 1 };
let modelQuery = '';
  let activeKey = 'credits';

  function setStatus(el, message, isError) {
    el.textContent = message;
    el.className = 'status ' + (isError ? 'err' : 'ok');
    el.hidden = false;
  }
  function hideStatus(el) { el.hidden = true; }

  async function fetchJSON(url, opts = {}) {
    const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token };
    if (opts.headers) Object.assign(headers, opts.headers);
    const response = await fetch(url, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401) {
        localStorage.removeItem('psr_customer_token');
        localStorage.removeItem('psr_customer_email');
        localStorage.removeItem('psr_customer_plan');
        window.location.href = '/login.html';
        return null;
      }
      throw new Error((data.error && data.error.message) || 'Request failed.');
    }
    return data;
  }

  // ---- Helpers for the detail tabs ----
  const esc = (v) => String(v === null || v === undefined ? '' : v)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const dash = (v) => (v === null || v === undefined || v === '' ? '—' : v);
  const usd = (v) => '$' + Number(v || 0).toFixed(2);
  const when = (v) => (v ? new Date(v).toLocaleString() : null);
  function rows(items) {
    return '<div class="detail-grid">' + items.map(([label, value]) =>
      `<div class="detail-label">${esc(label)}</div><div>${esc(dash(value))}</div>`).join('') + '</div>';
  }
  function bar(pct) {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    return `<div class="usage-bar"><span class="${p >= 90 ? 'warn' : ''}" style="width:${p}%"></span></div>`;
  }
  function note(text) {
    return `<p style="color:var(--muted);font-size:0.85rem;margin-top:16px;">${esc(text)}</p>`;
  }

  // Builds the content for each sidebar tab from the dashboard data.
  function detailFor(key, d) {
    const a = d.account || {};
    const keyPrefix = d.apiKeyPrefix ? d.apiKeyPrefix + '…' : null;
    const totalAllowance = Number(d.monthlyCreditUsd) + Number(d.purchasedCreditUsd || 0);
    const used = totalAllowance > 0 ? Math.min(100, Math.round((d.spentUsd / totalAllowance) * 100)) : 0;

    switch (key) {
        case 'models':
          return {
            title: 'Models & Pricing',
            html: (() => {
              const catalogButtons = '';
              if (!modelsData || modelsData.length === 0) return '<div class="empty">No model data available.</div>' + catalogButtons;
              const price = (v) => (Number.isFinite(Number(v)) ? String(Number(Number(v).toFixed(4))) : esc(dash(v)));
              const cols = [
                { key: 'provider', label: 'Provider', num: false },
                { key: 'match', label: 'Model', num: false },
                { key: 'inputPerMTok', label: 'PSRouter input $/1M', num: true },
                { key: 'outputPerMTok', label: 'PSRouter output $/1M', num: true },
              ];
              const q = modelQuery.trim().toLowerCase();
              const matches = (m) => !q
                || String(m.provider || '').toLowerCase().includes(q)
                || String(m.match || '').toLowerCase().includes(q);
              const sorted = modelsData.filter(matches);
              if (modelSort.key) {
                const col = cols.find((c) => c.key === modelSort.key);
                sorted.sort((x, y) => {
                  let c;
                  if (col && col.num) c = (Number(x[col.key]) || 0) - (Number(y[col.key]) || 0);
                  else c = String(x[modelSort.key] ?? '').localeCompare(String(y[modelSort.key] ?? ''), undefined, { sensitivity: 'base' });
                  return c * modelSort.dir;
                });
              }
              const head = cols.map((c) => {
                const arrow = modelSort.key === c.key ? (modelSort.dir === 1 ? ' ▲' : ' ▼') : '';
                return `<th data-sort="${c.key}" style="cursor:pointer;user-select:none;">${c.label}${arrow}</th>`;
              }).join('');
              const selected = (dashboardData && dashboardData.selectedModels) || [];
              const isSelected = (m) => selected.some((s) => String(s.provider).toLowerCase() === String(m.provider).toLowerCase() && s.model === m.match);
              const rows = sorted.length === 0
                ? `<tr><td colspan="5" class="empty">No models match "${esc(modelQuery)}".</td></tr>`
                : sorted.map((m) => {
                const isSel = isSelected(m);
                const btn = m.match
                  ? `<button type="button" class="btn ${isSel ? 'btn-primary' : ''}" data-select-provider="${esc(m.provider)}" data-select-model="${esc(m.match)}">${isSel ? 'Selected' : 'Select'}</button>`
                  : '—';
                return `<tr><td>${esc(m.provider)}</td><td>${esc(m.match)}</td><td>${price(m.inputPerMTok)}</td><td>${price(m.outputPerMTok)}</td><td>${btn}</td></tr>`;
              }).join('');
              const selNote = selected.length
                ? `Your API key can use ${selected.length} model${selected.length === 1 ? '' : 's'}: ${selected.map((s) => esc(s.model)).join(', ')}. Requests for other models are refused. Click Selected to remove a model.`
                : 'No models are enabled for your API key yet. Click Select on the models you want to allow.';
              const search = `<input id="model-search" type="search" placeholder="Search model or provider..." value="${esc(modelQuery)}" style="width:100%;max-width:360px;padding:10px 14px;margin-bottom:12px;border-radius:8px;border:1px solid var(--border);background:var(--bg);color:var(--text);font-size:0.95rem;">`;
              const count = `<div style="color:var(--muted);font-size:0.85rem;margin-bottom:8px;">Showing ${sorted.length} of ${modelsData.length} models</div>`;
              return search + count + `<table><thead><tr>${head}<th>Select</th></tr></thead><tbody>${rows}</tbody></table>` + catalogButtons;
            })(),
          };
        default:
      case 'workspaces':
        return {
          title: 'Workspaces',
          html: rows([
            ['Workspace', 'Personal'],
            ['Owner', d.email],
            ['Plan', d.plan],
            ['Status', d.status],
            ['API key', keyPrefix],
            ['Created', when(a.createdAt)],
          ]) + note('Each account has one personal workspace. Team workspaces are not available yet.'),
        };
      case 'activity':
        return {
          title: 'Activity',
          html: rows([
            ['Month', d.month],
            ['Requests this month', d.requests],
            ['Spent this month', '$' + Number(d.spentUsd).toFixed(4)],
            ['Monthly credit', usd(d.monthlyCreditUsd)],
            ['Remaining', usd(d.remainingUsd)],
          ]) + bar(used) + note('Only monthly totals are kept. A daily breakdown is not available yet.'),
        };
      case 'logs':
        return {
          title: 'Logs',
          html: rows([
            ['Month', d.month],
            ['Requests recorded this month', d.requests],
          ]) + note('Per-request logs (model, tokens, cost, time) are not stored yet. Only monthly totals are kept.'),
        };
      case 'guardrails':
        return {
          title: 'Guardrails',
          html: rows([
            ['Plan', d.plan],
            ['Monthly credit limit', usd(d.monthlyCreditUsd)],
            ['Spent this month', usd(d.spentUsd)],
            ['Remaining', usd(d.remainingUsd)],
            ['Used', used + '%'],
          ]) + bar(used) + note(Number(d.remainingUsd) > 0
            ? 'Spending limits follow your plan. Upgrade or add credits to raise the limit.'
            : 'No credit is left this month. Add credits or wait for the next month to continue.'),
        };
      case 'notifications':
        return {
          title: 'Notifications',
          html: rows([
            ['Account email', d.email],
            ['Account status', d.status],
            ['Usage alerts', 'Not available yet'],
          ]) + note('Email notifications for account and usage alerts are not set up yet.'),
        };
      case 'privacy':
        return {
          title: 'Privacy',
          html: rows([
            ['PDPA Notice and Service Agreement', a.consentVersion ? 'Accepted (version ' + a.consentVersion + ')' : 'Not recorded'],
            ['Full name', a.fullName],
            ['Company', a.company],
            ['Address', a.address],
            ['Tax ID', a.taxId],
            ['Phone', a.phone],
            ['Use case', a.useCase],
          ]) + note('These details are used to run your account. To change them, contact us.'),
        };
      case 'security':
        return {
          title: 'Security',
          html: rows([
            ['Sign-in email', d.email],
            ['User name', a.username],
            ['Password', a.passwordSet ? 'Set' : 'Not set'],
            ['API key', keyPrefix],
            ['Account status', d.status],
          ]) + note('Changing your password and two-factor sign-in are not available yet.'),
        };
      case 'preferences':
        return {
          title: 'Preferences',
          html: rows([
            ['Plan', d.plan],
            ['Billing', a.subscribed ? 'Paid subscription' : 'Free starter plan'],
            ['Currency', 'USD'],
          ]) + note('Language and time zone settings are not available yet.'),
        };
    }
  }

  function renderDetail() {
    const body = document.getElementById('detail-body');
    const title = document.getElementById('detail-title');
    if (!dashboardData) {
      body.innerHTML = '<div class="empty">Loading...</div>';
      return;
    }
    const view = detailFor(activeKey, dashboardData);
    if (!view) return;
    title.textContent = view.title;
    body.innerHTML = view.html;
    // Attach Save Catalog button handler if present
    if (activeKey === 'models') {
      const saveBtn = document.getElementById('save-catalog-btn');
      if (saveBtn) {
        saveBtn.addEventListener('click', async () => {
          try {
            const models = (dashboardData && dashboardData.selectedModels) || [];
            await fetchJSON('/api/dashboard/catalog', { method: 'POST', body: { models } });
            alert('Catalog saved successfully.');
          } catch (e) {
            alert('Error saving catalog: ' + e.message);
          }
        });
      }
      // Attach View Catalog button handler
      const viewBtn = document.getElementById('view-catalog-btn');
      if (viewBtn) {
        viewBtn.addEventListener('click', async () => {
          try {
            const data = await fetchJSON('/api/dashboard/catalog');
            const models = data && data.models ? data.models : [];
            const content = document.getElementById('catalog-content');
            if (content) {
              if (models.length === 0) {
                content.innerHTML = '<div class="empty">No catalog saved.</div>';
              } else {
                const rows = models.map(m => `<tr><td>${m.provider}</td><td>${m.model}</td></tr>`).join('');
                content.innerHTML = `<table><thead><tr><th>Provider</th><th>Model</th></tr></thead><tbody>${rows}</tbody></table>`;
              }
              document.getElementById('view-catalog-modal').classList.add('open');
            }
          } catch (e) {
            alert('Error loading catalog: ' + e.message);
          }
        });
      }
    }
  }

  async function loadDashboard() {
    // Load dashboard and model list in parallel so one slow call does not block the page.
    // /api/models returns { models: [...] }
    const [data, modelResp] = await Promise.all([
      fetchJSON('/api/dashboard'),
      fetchJSON('/api/models').catch(() => null),
    ]);
    if (!data) return;
    dashboardData = data;
    const list = modelResp && Array.isArray(modelResp.models) ? modelResp.models : null;
    modelsData = Array.isArray(list) ? list : [];

    els.accountEmail.textContent = data.email;
    els.accountPlan.textContent = data.plan;
    els.creditsAmount.textContent = '$' + Number(data.remainingUsd).toFixed(2);
    const headerName = (data.account && (data.account.username || data.account.fullName)) || data.email;
    document.getElementById('header-username').textContent = headerName || '—';
    document.getElementById('header-credit').textContent = '$' + Number(data.remainingUsd || 0).toFixed(2);
    const purchased = Number(data.purchasedCreditUsd) || 0;
    els.creditsSub.textContent = data.plan.charAt(0).toUpperCase() + data.plan.slice(1) + ' plan'
      + (purchased > 0 ? ' · includes $' + purchased.toFixed(2) + ' purchased credit' : '');
    els.usageRequests.textContent = data.requests;
    els.usageSpent.textContent = '$' + data.spentUsd.toFixed(4);
    els.usageCredit.textContent = '$' + data.monthlyCreditUsd.toFixed(2);
    const remaining = data.remainingUsd;
    els.usageRemaining.textContent = '$' + remaining.toFixed(2);
    els.usageRemaining.className = 'status-value ' + (remaining > 0 ? 'ok' : 'warn');

    // Profile section
    const a = data.account || {};
    const show = (v) => v || '—';
    const setProfile = (id, v) => { document.getElementById(id).textContent = show(v); };
    setProfile('profile-email', data.email);
    setProfile('profile-username', a.username);
    setProfile('profile-fullname', a.fullName);
    setProfile('profile-company', a.company);
    setProfile('profile-address', a.address);
    setProfile('profile-taxid', a.taxId);
    setProfile('profile-phone', a.phone);
    setProfile('profile-usecase', a.useCase);
    setProfile('profile-plan', data.plan);
    setProfile('profile-status', data.status);
    setProfile('profile-created', a.createdAt ? new Date(a.createdAt).toLocaleString() : null);

    renderDetail();
  }

  async function loadApiKeys() {
    const data = await fetchJSON('/api/dashboard/api-keys');
    if (!data) return;
    if (!data.keys || data.keys.length === 0) {
      els.apiKeysList.innerHTML = '<div class="empty">No API keys yet. Create one to start using PSRouter.</div>';
      return;
    }
    const html = data.keys.map((k) => `
      <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--border);">
        <span style="font-family:ui-monospace,monospace;color:var(--muted);">${k.prefix}…</span>
        <span style="font-size:0.85rem;color:var(--muted);">${new Date(k.createdAt).toLocaleString()}</span>
      </div>
    `).join('');
    els.apiKeysList.innerHTML = html;
  }

  // --- Buy credits ---
  // Credit purchase buttons
  document.querySelectorAll('.credit-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const amount = Number(btn.dataset.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        setStatus(els.buyStatus, 'Invalid amount.', true);
        return;
      }
      btn.disabled = true;
      try {
        const data = await fetchJSON('/api/dashboard/buy-credits', {
          method: 'POST',
          body: { amountUsd: amount },
        });
        if (data && data.url) {
          window.location.href = data.url;
        }
      } catch (err) {
        setStatus(els.buyStatus, err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
  });

  // --- Create API key ---
  els.createKeyBtn.addEventListener('click', async () => {
    els.createKeyModal.classList.add('open');
  });

  els.closeCreateKeyBtn.addEventListener('click', () => {
    els.createKeyModal.classList.remove('open');
    els.newKeyBox.hidden = true;
  });

  // Click outside modal to close
  els.createKeyModal.addEventListener('click', (e) => {
    if (e.target === els.createKeyModal) {
      els.createKeyModal.classList.remove('open');
      els.newKeyBox.hidden = true;
    }
  });

  // View catalog modal close handlers
  els.closeViewCatalogBtn.addEventListener('click', () => {
    els.viewCatalogModal.classList.remove('open');
  });
  els.viewCatalogModal.addEventListener('click', (e) => {
    if (e.target === els.viewCatalogModal) {
      els.viewCatalogModal.classList.remove('open');
    }
  });

  // The modal gets a "Generate key" button that POSTs to create the key.
  const createInModalBtn = document.createElement('button');
  createInModalBtn.type = 'button';
  createInModalBtn.className = 'btn btn-primary';
  createInModalBtn.textContent = 'Generate key';
  createInModalBtn.style.width = '100%';
  createInModalBtn.style.marginBottom = '12px';
  const modalBody = els.createKeyModal.querySelector('.modal');
  const actions = modalBody.querySelector('.modal-actions');
  modalBody.insertBefore(createInModalBtn, actions);

  createInModalBtn.addEventListener('click', async () => {
    try {
      const data = await fetchJSON('/api/dashboard/api-keys', { method: 'POST' });
      if (data) {
        els.newKeyText.textContent = data.apiKey;
        els.newKeyBox.hidden = false;
        createInModalBtn.hidden = true;
        setStatus(els.apiKeysStatus, 'API key created. Save it now.', false);
      }
    } catch (err) {
      setStatus(els.apiKeysStatus, err.message, true);
    }
  });

  els.copyNewKeyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(els.newKeyText.textContent);
      els.copyNewKeyBtn.textContent = 'Copied';
      setTimeout(() => { els.copyNewKeyBtn.textContent = 'Copy key'; }, 1500);
    } catch (err) {
      // ignore
    }
  });

  // --- Logout ---
  els.logoutBtn.addEventListener('click', async () => {
    try {
      await fetchJSON('/api/auth/logout', { method: 'POST' });
    } catch (err) {
      // ignore
    }
    localStorage.removeItem('psr_customer_token');
    localStorage.removeItem('psr_customer_email');
    localStorage.removeItem('psr_customer_plan');
    window.location.href = '/login.html';
  });

  // --- Sidebar tabs (selected by the URL hash, e.g. #activity) ---
  const staticSections = { credits: 'sec-credits', profile: 'sec-profile', keys: 'sec-keys', usage: 'sec-usage' };
  function showSection(name) {
    const link = document.querySelector(`.sidebar-nav a[data-section="${name}"]`);
    activeKey = link ? link.dataset.section : 'credits';
    const label = link ? link.textContent.trim() : 'Credits';
    const target = staticSections[activeKey] || 'sec-detail';

    document.querySelectorAll('.sidebar-nav a').forEach((a) => a.classList.toggle('active', a.dataset.section === activeKey));
    document.querySelectorAll('.section').forEach((s) => { s.hidden = s.id !== target; });
    document.getElementById('page-title').textContent = label;
    if (target === 'sec-detail') renderDetail();
    if (target === 'sec-usage') loadUsage();
  }
  function currentSection() {
    return window.location.hash.replace('#', '') || 'credits';
  }
  window.addEventListener('hashchange', () => showSection(currentSection()));

  // --- Sortable table headers (click a header to sort, click again to reverse) ---
  document.addEventListener('click', (e) => {
    const th = e.target.closest && e.target.closest('th[data-sort]');
    if (!th) return;
    const key = th.dataset.sort;
    if (modelSort.key === key) modelSort.dir *= -1;
    else { modelSort.key = key; modelSort.dir = 1; }
    renderDetail();
  });

  // --- Search models by model id or provider (re-renders, then keeps focus in the box) ---
  document.addEventListener('input', (e) => {
    if (!e.target || e.target.id !== 'model-search') return;
    modelQuery = e.target.value;
    renderDetail();
    const box = document.getElementById('model-search');
    if (box) {
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    }
  });

  // --- Select / remove a model for this API key (Models tab) ---
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest && e.target.closest('button[data-select-model]');
    if (!btn || !dashboardData) return;
    const provider = btn.dataset.selectProvider;
    const model = btn.dataset.selectModel;
    // Drop selections the admin has since hidden from the catalog; the server rejects the whole list if any entry is unknown.
    const inCatalog = (s) => !modelsData.length || modelsData.some((m) => String(m.provider).toLowerCase() === String(s.provider).toLowerCase() && m.match === s.model);
    const current = (dashboardData.selectedModels || []).filter(inCatalog);
    const sameModel = (s) => String(s.provider).toLowerCase() === provider.toLowerCase() && s.model === model;
    const isSel = current.some(sameModel);
    const next = isSel
      ? current.filter((s) => !sameModel(s))
      : current.concat([{ provider, model }]);
    btn.disabled = true;
    try {
      const data = await fetchJSON('/api/dashboard/models', { method: 'PUT', body: { models: next } });
      if (data) {
        dashboardData.selectedModels = data.selectedModels;
        renderDetail();
      }
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  });

  // --- Usage: chart by model (Total / IN / OUT tokens) and tables ---
  let usageData = null;
  let usageMetric = 'total';
  const USAGE_METRICS = {
    total: { label: 'Total tokens', pick: (m) => m.totalTokens },
    input: { label: 'IN (input)', pick: (m) => m.inputTokens },
    output: { label: 'OUT (output)', pick: (m) => m.outputTokens },
  };
  const nf = (v) => Number(v || 0).toLocaleString();

  async function loadUsage() {
    const body = document.getElementById('usage-body');
    try {
      const data = await fetchJSON('/api/dashboard/usage');
      if (!data) return;
      usageData = data;
      renderUsage();
    } catch (err) {
      body.innerHTML = '';
      const box = document.createElement('div');
      box.className = 'status err';
      box.textContent = err.message;
      body.appendChild(box);
    }
  }

  function renderUsage() {
    const body = document.getElementById('usage-body');
    const title = document.getElementById('usage-title');
    if (!body) return;
    if (!usageData) {
      body.innerHTML = '<div class="empty">Loading...</div>';
      return;
    }
    title.textContent = 'Usage · ' + usageData.month;
    const t = usageData.totals;
    if (!usageData.byModel.length) {
      body.innerHTML = '<div class="empty">No usage recorded this month yet.</div>';
      return;
    }

    const metric = USAGE_METRICS[usageMetric];
    const max = Math.max(1, ...usageData.byModel.map(metric.pick));
    const toggle = Object.keys(USAGE_METRICS).map((k) =>
      `<button type="button" data-usage-metric="${k}" class="${k === usageMetric ? 'active' : ''}">${USAGE_METRICS[k].label}</button>`
    ).join('');
    const summary = `<div class="usage-summary">
      <div>Requests<strong>${nf(t.requests)}</strong></div>
      <div>IN tokens<strong>${nf(t.inputTokens)}</strong></div>
      <div>OUT tokens<strong>${nf(t.outputTokens)}</strong></div>
      <div>Total tokens<strong>${nf(t.totalTokens)}</strong></div>
      <div>Cost<strong>$${Number(t.costUsd).toFixed(4)}</strong></div>
    </div>`;
    const chart = usageData.byModel.map((m) => {
      const v = metric.pick(m);
      const pct = (v / max) * 100;
      return `<div class="chart-row">
        <div class="chart-label" title="${esc(m.provider + ' / ' + m.model)}">${esc(m.model)}</div>
        <div class="chart-track"><div class="chart-fill" style="width:${pct.toFixed(2)}%"></div></div>
        <div class="chart-value">${nf(v)}</div>
      </div>`;
    }).join('');

    const byModelRows = usageData.byModel.map((m) => `<tr>
      <td>${esc(m.provider)}</td><td>${esc(m.model)}</td>
      <td class="num">${nf(m.requests)}</td><td class="num">${nf(m.inputTokens)}</td>
      <td class="num">${nf(m.outputTokens)}</td><td class="num">${nf(m.totalTokens)}</td>
      <td class="num">$${Number(m.costUsd).toFixed(4)}</td></tr>`).join('');
    const recentRows = usageData.recent.length
      ? usageData.recent.map((r) => `<tr>
          <td>${esc(new Date(r.createdAt).toLocaleString())}</td><td>${esc(r.model)}</td>
          <td class="num">${nf(r.inputTokens)}</td><td class="num">${nf(r.outputTokens)}</td>
          <td class="num">${nf(r.totalTokens)}</td><td class="num">$${Number(r.costUsd).toFixed(4)}</td></tr>`).join('')
      : '<tr><td colspan="6" class="empty">No requests yet.</td></tr>';

    body.innerHTML = `
      <div class="usage-toggle">${toggle}</div>
      ${summary}
      <div class="usage-section-title">Tokens by model · ${esc(metric.label)}</div>
      ${chart}
      <div class="usage-section-title">Usage by model</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Provider</th><th>Model</th><th class="num">Requests</th><th class="num">IN</th><th class="num">OUT</th><th class="num">Total</th><th class="num">Cost</th></tr></thead>
        <tbody>${byModelRows}</tbody>
      </table></div>
      <div class="usage-section-title">Recent requests</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Time</th><th>Model</th><th class="num">IN</th><th class="num">OUT</th><th class="num">Total</th><th class="num">Cost</th></tr></thead>
        <tbody>${recentRows}</tbody>
      </table></div>`;
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('button[data-usage-metric]');
    if (!btn) return;
    usageMetric = btn.dataset.usageMetric;
    renderUsage();
  });

  // --- Init ---
  showSection(currentSection());
  // If redirected from Stripe after buying credits, confirm the purchase.
  (function(){
    const params = new URLSearchParams(window.location.search);
    if (params.get('payment') === 'success' && params.get('session_id')) {
      // fetchJSON sends the customer's token; a plain fetch would get 401 and credit nothing.
      fetchJSON('/api/dashboard/confirm-credits?session_id=' + encodeURIComponent(params.get('session_id')))
        .catch((err) => {
          console.error('Credit confirmation failed:', err);
        })
        .finally(() => {
          // Clean URL to avoid re-running on refresh
          window.history.replaceState({}, '', window.location.pathname);
          loadDashboard();
        });
    } else {
      loadDashboard();
    }
  })();
  loadApiKeys();
})();
