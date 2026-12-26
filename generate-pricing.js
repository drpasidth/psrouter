import fs from 'fs';

// Fetch models from OpenRouter API
async function fetchModels() {
  const res = await fetch('https://openrouter.ai/api/v1/models');
  const json = await res.json();
  return json.data; // array of model objects
}

// Convert OpenRouter pricing (per token) to USD per million tokens
function toPerMTok(priceStr) {
  if (priceStr === undefined || priceStr === null) return 0;
  const p = parseFloat(priceStr);
  return p * 1e6; // price per token * 1,000,000
}

async function main() {
  const models = await fetchModels();

  // Build entries: use model.id as match, provider "openrouter"
  // We'll keep existing entries for other providers, but insert new ones at top.
  const newEntries = models
    .filter(m => m.pricing && m.pricing.prompt !== undefined && m.pricing.completion !== undefined)
    .map(m => ({
      provider: 'openrouter',
      match: m.id, // full model id, longest prefix match
      inputPerMTok: toPerMTok(m.pricing.prompt),
      outputPerMTok: toPerMTok(m.pricing.completion),
    }));

  // Read existing config
  const configPath = './config/model-prices.json';
  let config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  // Prepend new entries, but avoid duplicates by match id
  const existingMatches = new Set(config.models.map(m => m.match));
  const filtered = newEntries.filter(e => !existingMatches.has(e.match));
  config.models.unshift(...filtered);

  // Write back
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  console.log(`Added ${filtered.length} new OpenRouter model price entries. Total models: ${config.models.length}`);
}

main().catch(err => { console.error(err); process.exit(1); });