// Optional outbound feed to the Dinto Technologies Hub (central memory bank).
// Off unless BOTH environment variables are set:
//   HUB_FEED_URL   where to POST events (https, or http://localhost for development)
//   HUB_API_KEY    sent as "Authorization: Bearer <key>" (and as x-api-key)
//   HUB_APP_NAME   optional, defaults to "spec-deep-search"
// Sending never blocks or breaks the app: failures are recorded for the Admin page and ignored.
import { openStore } from './store.mjs';

export const FEED_SCHEMA = 'dinto.hub.event/1';
const statusStore = () => openStore('sds-history');
const inflight = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function feedConfig() {
  const url = String(process.env.HUB_FEED_URL || '').trim();
  const key = String(process.env.HUB_API_KEY || '').trim();
  if (!url || !key) return null;
  try {
    const u = new URL(url);
    const local = ['localhost', '127.0.0.1'].includes(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
    return { url: u.toString(), key, app: String(process.env.HUB_APP_NAME || 'spec-deep-search').trim() || 'spec-deep-search' };
  } catch {
    return null;
  }
}
export const feedConfigured = () => !!feedConfig();
export const getFeedStatus = async () => (await statusStore().getJSON('feed/status')) || {};

/** Build one event envelope. `data` is the payload (a history entry or document metadata). */
export function makeEvent(event, data, { actor = null, project = null, at = Date.now() } = {}) {
  const cfg = feedConfig();
  return {
    id: `${cfg?.app || 'spec-deep-search'}:${event}:${data?.id || ''}:${data?.updatedAt || at}`,
    event,
    occurredAt: new Date(at).toISOString(),
    actor: actor ? { id: actor.id, username: actor.username, name: actor.displayName } : null,
    project: project ? { id: project.id, name: project.name } : null,
    data,
  };
}

async function record(ok, count, error) {
  try {
    await statusStore().update('feed/status', (cur) => {
      const s = cur || {};
      if (ok) {
        s.lastOkAt = Date.now();
        s.okCount = (s.okCount || 0) + count;
      } else {
        s.lastErrorAt = Date.now();
        s.lastError = String(error || 'Unknown error').slice(0, 300);
        s.failCount = (s.failCount || 0) + count;
      }
      return s;
    });
  } catch {
    /* status is best effort */
  }
}

/** POST a batch and wait for the result. Never throws. */
export async function sendBatch(events, { timeoutMs = 4000 } = {}) {
  const cfg = feedConfig();
  if (!cfg) return { ok: false, skipped: true, error: 'The Hub feed is not configured.' };
  if (!events.length) return { ok: true, sent: 0 };
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.key}`,
        'x-api-key': cfg.key,
        'user-agent': 'spec-deep-search',
      },
      body: JSON.stringify({ schema: FEED_SCHEMA, app: cfg.app, sentAt: new Date().toISOString(), events }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const error = `Hub answered ${res.status}`;
      await record(false, events.length, error);
      return { ok: false, status: res.status, error };
    }
    await record(true, events.length);
    return { ok: true, sent: events.length };
  } catch (e) {
    const error = e.name === 'TimeoutError' ? 'The Hub did not answer in time.' : `Could not reach the Hub: ${e.message}`;
    await record(false, events.length, error);
    return { ok: false, error };
  }
}

/** Fire and forget; call flushFeed() before the function returns so the request can finish. */
export function emit(events) {
  if (!feedConfigured() || !events.length) return;
  const p = sendBatch(events).finally(() => inflight.delete(p));
  inflight.add(p);
}

export async function flushFeed(maxMs = 3500) {
  if (!inflight.size) return;
  await Promise.race([Promise.allSettled([...inflight]), sleep(maxMs)]);
}
