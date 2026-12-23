'use strict';

// Reads the "usage" object from an upstream response while it is being streamed to the client.
// Handles plain JSON responses and server-sent event streams (stream: true).
// Accepts OpenAI field names (prompt_tokens / completion_tokens) and Anthropic-style names
// (input_tokens / output_tokens).

const MAX_LINE_BUFFER = 1024 * 1024;
const MAX_JSON_BYTES = 5 * 1024 * 1024;

function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const prompt = Number(u.prompt_tokens ?? u.input_tokens);
  const completion = Number(u.completion_tokens ?? u.output_tokens);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
  return {
    promptTokens: Number.isFinite(prompt) ? prompt : 0,
    completionTokens: Number.isFinite(completion) ? completion : 0,
  };
}

function createUsageTap(contentType = '') {
  const sse = /text\/event-stream/i.test(contentType);
  const decoder = new TextDecoder();
  let usage = null;

  // SSE state
  let lineBuffer = '';

  // JSON state
  const jsonChunks = [];
  let jsonBytes = 0;
  let jsonOverflow = false;

  function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return;
    try {
      const found = normalizeUsage(JSON.parse(data).usage);
      if (found) usage = found; // the last usage object wins
    } catch {
      // not JSON: ignore
    }
  }

  return {
    feed(chunk) {
      if (sse) {
        lineBuffer += decoder.decode(chunk, { stream: true });
        let idx;
        while ((idx = lineBuffer.indexOf('\n')) !== -1) {
          handleLine(lineBuffer.slice(0, idx));
          lineBuffer = lineBuffer.slice(idx + 1);
        }
        if (lineBuffer.length > MAX_LINE_BUFFER) lineBuffer = '';
        return;
      }
      jsonBytes += chunk.length;
      if (jsonBytes > MAX_JSON_BYTES) {
        jsonOverflow = true;
        jsonChunks.length = 0;
        return;
      }
      jsonChunks.push(Buffer.from(chunk));
    },

    // Call once, after the last chunk. Returns { promptTokens, completionTokens } or null.
    finish() {
      if (sse) {
        lineBuffer += decoder.decode();
        if (lineBuffer) handleLine(lineBuffer);
        lineBuffer = '';
        return usage;
      }
      if (jsonOverflow || jsonChunks.length === 0) return null;
      try {
        return normalizeUsage(JSON.parse(Buffer.concat(jsonChunks).toString('utf8')).usage);
      } catch {
        return null;
      }
    },
  };
}

module.exports = { createUsageTap, normalizeUsage };
