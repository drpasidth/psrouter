'use strict';

// Converts token usage into the micro-dollar cost charged to a customer.
//
// Prices are USD per 1,000,000 tokens. Model names are matched by prefix and the
// longest matching prefix wins. An entry with an empty "match" is the provider default.
// Models that match nothing use the global default prices, so unknown models are never free.
//
// Cost in micro-dollars = tokens * (USD per 1M tokens), since 1 USD = 1e6 micro-dollars.

const fs = require('node:fs');

const DEFAULT_MAX_OUTPUT_TOKENS = 1024;

function normalizeEntries(rawModels) {
  return rawModels.map((e) => {
    const input = Number(e.inputPerMTok);
    const output = Number(e.outputPerMTok);
    if (!e.provider || !Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) {
      throw new Error(`Invalid price entry: ${JSON.stringify(e)}`);
    }
    return {
      provider: String(e.provider).toLowerCase(),
      match: String(e.match || '').toLowerCase(),
      price: { input, output },
    };
  });
}

function loadPricing({
  file,
  models,
  markupMode = 'percentage', // 'percentage' | 'dollar' or function(provider, model) => string
  markupValue = 0.3, // number or function(provider, model) => number
  defaultInputPerMTok = 10,
  defaultOutputPerMTok = 30,
  surchargePerMTok = 0,
} = {}) {
  let rawModels = models || [];
  if (!models && file && fs.existsSync(file)) {
    rawModels = JSON.parse(fs.readFileSync(file, 'utf8')).models || [];
  }

  let entries = normalizeEntries(rawModels);

  const fallback = { input: defaultInputPerMTok, output: defaultOutputPerMTok };
  // Surcharge expressed per single token. Prices are USD per 1M tokens, which is
  // numerically equal to micro-dollars per token (1 USD = 1e6 micro-dollars).
  const surchargePerTok = surchargePerMTok;

  // Resolve the markup mode and value for a given provider/model. Each may be
  // a static value or a function (provider, model) => value so the superuser
  // can change it at runtime from the database.
  function resolveMarkupMode(provider, model) {
    return typeof markupMode === 'function' ? markupMode(provider, model) : markupMode;
  }
  function resolveMarkupValue(provider, model) {
    return typeof markupValue === 'function' ? markupValue(provider, model) : markupValue;
  }

  function priceFor(provider, model) {
    const name = String(model || '').toLowerCase();
    let best = null;
    for (const e of entries) {
      if (e.provider !== provider || !name.startsWith(e.match)) continue;
      if (!best || e.match.length > best.match.length) best = e;
    }
    return best ? best.price : fallback;
  }

  // usage: { promptTokens, completionTokens } as reported by the provider
  function costMicros(provider, model, usage) {
    const price = priceFor(provider, model);
    const totalTokens = usage.promptTokens + usage.completionTokens;
    const mode = resolveMarkupMode(provider, model);
    const value = resolveMarkupValue(provider, model);
    const raw =
      usage.promptTokens * price.input +
      usage.completionTokens * price.output +
      surchargePerTok * totalTokens;

    // percentage: markupValue is a fraction (0.3 = 30% markup, multiplier 1.3)
    // dollar: markupValue is USD per 1M tokens added on top of the raw cost
    if (mode === 'dollar') {
      return Math.ceil(raw + value * totalTokens);
    }
    return Math.ceil(raw * (1 + value));
  }

  // Worst-case cost before the request runs: input estimated from body size
  // (about 3 bytes per token, which overestimates), output from max_tokens.
  function estimateMicros(provider, model, bodyBytes, payload) {
    const requested = Number(payload.max_tokens ?? payload.max_completion_tokens);
    const outputTokens = Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_MAX_OUTPUT_TOKENS;
    return costMicros(provider, model, {
      promptTokens: Math.ceil(bodyBytes / 3),
      completionTokens: outputTokens,
    });
  }

  // Replaces the price list at runtime (used when the admin adds or removes models).
  function setModels(list) {
    entries = normalizeEntries(list || []);
  }

  return {
    priceFor,
    costMicros,
    estimateMicros,
    setModels,
    get entryCount() { return entries.length; },
  };
}

module.exports = { loadPricing, DEFAULT_MAX_OUTPUT_TOKENS };
