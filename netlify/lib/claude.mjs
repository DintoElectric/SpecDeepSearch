// Minimal Claude Messages API client (plain fetch, no SDK).
import { HttpError } from './http.mjs';

export const CHAT_MODELS = {
  'claude-sonnet-5-5': 'Claude Sonnet 5.5 (fast)',
  'claude-opus-5-5': 'Claude Opus 5.5 (deeper)',
};
export const defaultChatModel = () =>
  process.env.CLAUDE_MODEL && CHAT_MODELS[process.env.CLAUDE_MODEL] ? process.env.CLAUDE_MODEL : 'claude-sonnet-5-5';
export const ocrModel = () => process.env.CLAUDE_OCR_MODEL || 'claude-haiku-5-5';
export const chatEffort = () =>
  ['low', 'medium', 'high'].includes(process.env.CLAUDE_EFFORT) ? process.env.CLAUDE_EFFORT : 'medium';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function apiUrl() {
  return `${(process.env.ANTHROPIC_API_URL || 'https://api.anthropic.com').replace(/\/$/, '')}/v1/messages`;
}

/**
 * POST /v1/messages with retries. `budgetMs` keeps the whole call inside the
 * function time limit (Netlify synchronous functions stop at 60 s).
 */
export async function callClaude(body, { budgetMs = 52_000 } = {}) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new HttpError(500, 'ANTHROPIC_API_KEY is not set. Add it in Netlify environment variables.');

  const deadline = Date.now() + budgetMs;
  let payload = body;
  let strippedOptionalParams = false;
  let lastError;

  for (let attempt = 0; attempt < 4; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining < 2000) break;
    let res;
    try {
      res = await fetch(apiUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(remaining),
      });
    } catch (e) {
      lastError = e.name === 'TimeoutError' ? new HttpError(504, 'Claude took too long to answer. Try again, or ask a narrower question.') : new HttpError(502, `Could not reach the Claude API: ${e.message}`);
      if (e.name === 'TimeoutError') break;
      await sleep(600 * (attempt + 1));
      continue;
    }

    if (res.ok) return res.json();

    const text = await res.text();
    let message = text.slice(0, 300);
    try {
      message = JSON.parse(text)?.error?.message || message;
    } catch {}

    // If the model rejects an optional tuning parameter, retry once without it.
    if (res.status === 400 && !strippedOptionalParams && (payload.output_config || payload.thinking) && /effort|output_config|thinking/i.test(message)) {
      const { output_config, thinking, ...rest } = payload;
      payload = rest;
      strippedOptionalParams = true;
      continue;
    }
    if (res.status === 401) throw new HttpError(500, 'The Claude API rejected ANTHROPIC_API_KEY. Check the key in Netlify environment variables.');
    if (res.status === 403) throw new HttpError(500, `The Claude API refused the request: ${message}`);
    if (res.status === 404) throw new HttpError(500, `Claude model not found: ${message}`);
    if ([429, 500, 502, 503, 529].includes(res.status)) {
      lastError = new HttpError(res.status === 429 ? 429 : 502, res.status === 429 ? 'Claude API rate limit reached. Wait a moment and try again.' : `Claude API is busy (${res.status}). Try again.`);
      const wait = Math.min(Number(res.headers.get('retry-after')) * 1000 || 800 * (attempt + 1), 6000);
      if (Date.now() + wait > deadline - 2000) break;
      await sleep(wait);
      continue;
    }
    throw new HttpError(502, `Claude API error (${res.status}): ${message}`);
  }
  throw lastError || new HttpError(504, 'Claude took too long to answer. Try again.');
}

const OCR_PROMPT =
  'Transcribe all text on this construction specification page exactly as printed, in reading order. ' +
  'Keep section and paragraph numbering (PART 1, 1.1, A., 1., etc.), keep table rows on one line with " | " between cells, ' +
  'and keep units and symbols (°, ±, #, ½, %). Do not summarize, correct, translate or add commentary. ' +
  'Output the transcription only. If the page has no readable text, output nothing.';

export async function ocrImage(base64, mediaType = 'image/jpeg') {
  const data = await callClaude({
    model: ocrModel(),
    max_tokens: 6000,
    output_config: { effort: 'low' },
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
          { type: 'text', text: OCR_PROMPT },
        ],
      },
    ],
  });
  return (data.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
}
