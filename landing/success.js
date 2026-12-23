// Polls /api/claim until Stripe's webhook has created the customer, then shows the key once.
(function () {
  'use strict';

  const msg = document.getElementById('msg');
  const keyBox = document.getElementById('key-box');
  const keyText = document.getElementById('key-text');
  const copyBtn = document.getElementById('copy-key');
  const MAX_ATTEMPTS = 40;
  const INTERVAL_MS = 3000;

  const sessionId = new URLSearchParams(window.location.search).get('session_id');
  if (!sessionId) {
    msg.textContent = 'Missing session. Please return to the pricing page.';
    return;
  }

  let attempts = 0;

  async function poll() {
    attempts += 1;
    try {
      const response = await fetch('/api/claim?session_id=' + encodeURIComponent(sessionId));
      if (response.status === 200) {
        const data = await response.json();
        keyText.textContent = data.apiKey;
        keyBox.classList.remove('hidden');
        msg.textContent = 'Save your key now. It is shown only once.';
        return;
      }
      if (response.status === 202 && attempts < MAX_ATTEMPTS) {
        msg.textContent = 'Confirming your payment...';
        setTimeout(poll, INTERVAL_MS);
        return;
      }
      msg.textContent =
        'We could not find a new key for this payment. If you already copied it, use that key. Otherwise contact support.';
    } catch (err) {
      if (attempts < MAX_ATTEMPTS) {
        setTimeout(poll, INTERVAL_MS);
      } else {
        msg.textContent = 'Network error while fetching your key. Refresh the page to try again.';
      }
    }
  }

  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(keyText.textContent);
      copyBtn.textContent = 'Copied';
    } catch (err) {
      msg.textContent = 'Could not copy automatically. Select the key and copy it manually.';
    }
  });

  poll();
})();
