'use strict';

// Small helpers shared by the server and the store.
// Money is stored as integer micro-dollars (1 USD = 1,000,000) to avoid floating-point drift.

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const usdToMicros = (usd) => Math.round(Number(usd) * 1e6);
const microsToUsd = (micros) => Math.round(micros) / 1e6;

module.exports = { envNumber, usdToMicros, microsToUsd };
