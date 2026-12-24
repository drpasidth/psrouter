// PSRouter landing page: free signup and paid checkout.
(function () {
  'use strict';

  const emailInput = document.getElementById('email');
  const statusEl = document.getElementById('status');
  const keyBox = document.getElementById('key-box');
  const keyText = document.getElementById('key-text');
  const copyBtn = document.getElementById('copy-key');
  const starterForm = document.getElementById('starter-form');
  const starterName = document.getElementById('starter-name');
  const starterPassword = document.getElementById('starter-password');
  const togglePassword = document.getElementById('toggle-password');
  const starterFields = [
    { key: 'username', input: document.getElementById('starter-username'), label: 'your user name' },
    { key: 'name', input: starterName, label: 'your full name' },
    { key: 'company', input: document.getElementById('starter-company'), label: 'your company name' },
    { key: 'address', input: document.getElementById('starter-address'), label: 'your address' },
    { key: 'taxId', input: document.getElementById('starter-tax-id'), label: 'your Tax ID' },
    { key: 'phone', input: document.getElementById('starter-phone'), label: 'your telephone or mobile number' },
    { key: 'useCase', input: document.getElementById('starter-use-case'), label: 'what you will build' },
  ];
  const starterSubmit = document.getElementById('starter-submit');
  const acceptPdpa = document.getElementById('accept-pdpa');
  const acceptTerms = document.getElementById('accept-terms');

  // A checkbox unlocks only after the visitor has scrolled to the end of its document.
  function unlockAfterReading(docId, checkbox) {
    const box = document.getElementById(docId);
    const check = () => {
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 4) checkbox.disabled = false;
    };
    box.addEventListener('scroll', check);
    check(); // short documents that fit without scrolling unlock straight away
  }
  unlockAfterReading('pdpa-doc', acceptPdpa);
  unlockAfterReading('terms-doc', acceptTerms);

  function setStatus(message, isError) {
    statusEl.textContent = message;
    statusEl.style.color = isError ? '#ff8a8a' : '';
  }

  function showKey(key, baseUrl) {
    keyText.textContent = key;
    document.getElementById('endpoint-text').textContent = baseUrl || '';
    keyBox.hidden = false;
    keyBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function postJSON(url, body) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error((data.error && data.error.message) || 'Request failed. Please try again.');
    }
    return data;
  }

  // Starter step 1: the email is entered, so show the details form instead of issuing a key.
  function openStarterForm(email) {
    if (!email) throw new Error('Enter your email to get a free key.');
    starterForm.hidden = false;
    keyBox.hidden = true;
    setStatus('Almost there. Add your details below to get your free key.');
    starterForm.scrollIntoView({ behavior: 'smooth', block: 'center' });
    starterName.focus();
  }

  // Starter step 2: the details form is submitted, so issue the key.
  starterForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const body = { email: emailInput.value.trim() };
    for (const field of starterFields) {
      const value = field.input.value.trim();
      if (!value) {
        setStatus(`Please enter ${field.label} to get your free key.`, true);
        field.input.focus();
        return;
      }
      body[field.key] = value;
    }
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(body.username)) {
      setStatus('User name must be 3-32 characters: letters, numbers, dot, dash or underscore.', true);
      document.getElementById('starter-username').focus();
      return;
    }
    if (starterPassword.value.length < 8) {
      setStatus('Password must be at least 8 characters.', true);
      starterPassword.focus();
      return;
    }
    body.password = starterPassword.value;
    if (!acceptPdpa.checked || !acceptTerms.checked) {
      setStatus('Please read and accept both the PDPA Notice and the Service Agreement to get your free key.', true);
      (acceptPdpa.checked ? acceptTerms : acceptPdpa).focus();
      return;
    }
    body.pdpaAccepted = true;
    body.termsAccepted = true;
    starterSubmit.disabled = true;
    try {
      const data = await postJSON('/api/signup', body);
      starterForm.hidden = true;
      showKey(data.apiKey, data.baseUrl || window.location.origin + '/v1');
      setStatus('Your free key is ready. Save it now; it is shown only once.');
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      starterSubmit.disabled = false;
    }
  });

  document.querySelectorAll('[data-plan]').forEach((button) => {
    button.addEventListener('click', async () => {
      const plan = button.dataset.plan;
      const email = emailInput.value.trim();
      button.disabled = true;
      try {
        if (plan === 'starter') {
          openStarterForm(email);
        } else {
          starterForm.hidden = true;
          const data = await postJSON('/api/checkout', { plan, email });
          window.location.href = data.url;
          return;
        }
      } catch (err) {
        setStatus(err.message, true);
      } finally {
        button.disabled = false;
      }
    });
  });

  // Credit purchase buttons on the pricing page
  document.querySelectorAll('.credit-buy').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const amount = Number(btn.dataset.amount);
      const email = emailInput.value.trim();
      btn.disabled = true;
      try {
        const data = await postJSON('/api/dashboard/buy-credits', { amountUsd: amount });
        if (data && data.url) {
          window.location.href = data.url;
        }
      } catch (err) {
        setStatus(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
  });

  document.getElementById('copy-endpoint').addEventListener('click', async () => {
    const text = document.getElementById('endpoint-text').textContent;
    try {
      await navigator.clipboard.writeText(text);
      setStatus('Base URL copied.');
    } catch (err) {
      setStatus('Could not copy. Select the base URL and copy it manually.', true);
    }
  });

  togglePassword.addEventListener('click', () => {
    const show = starterPassword.type === 'password';
    starterPassword.type = show ? 'text' : 'password';
    togglePassword.classList.toggle('is-visible', show);
    togglePassword.setAttribute('aria-pressed', String(show));
    togglePassword.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    starterPassword.focus();
  });

  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(keyText.textContent);
      copyBtn.textContent = 'Copied';
    } catch (err) {
      setStatus('Could not copy automatically. Select the key and copy it manually.', true);
    }
  });
})();
