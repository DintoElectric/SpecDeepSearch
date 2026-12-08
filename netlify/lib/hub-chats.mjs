// Optional: copies each chat to the Dinto Technologies Hub, so it shows up there under Assistant (read-only, with the
// other chats the person has) and the Hub's Assistant can find it when they ask about it later.
//
// Off unless BOTH of these are set (they are the same names the Hub uses):
//   HUB_ORIGIN         the Hub's address, like https://your-hub.netlify.app (https, or http://localhost while developing)
//   CHAT_IMPORT_KEY    the same long secret that is set as CHAT_IMPORT_KEY on the Hub
//   HUB_CHAT_SOURCE    optional short name the Hub shows for these chats. Default "spec-search".
//
// The person is matched by username: by default a person's Spec Deep Search username has to be the same as their Hub
// username. When they differ, the Admin page lets you say which Hub username belongs to a person (see getHubChatMap).
// Chats of someone the Hub does not know are skipped (and listed by name on the Admin page). The Hub keeps one copy of each
// chat: sending it again after the next answer replaces the earlier copy. Deleting a chat here does not delete the
// Hub's copy.
//
// Only the questions and the answers are sent, never files. Citations like [ref:1a2b3c4d:3] are turned into
// "[file name, p. 3]" so they still make sense on the Hub.
//
// Sending never blocks or breaks chat: a failure is recorded for the Admin page and then ignored.
import { getDoc } from './data.mjs';
import { openStore } from './store.mjs';

const statusStore = () => openStore('sds-history');
const STATUS_KEY = 'hubchat/status';
const MAP_KEY = 'hubchat/map';
const MAX_MESSAGES = 200;   // the Hub accepts up to 200 messages per chat
const MAX_TEXT = 8000;      // and up to 8000 characters in each
const REF = /\[ref:([0-9a-f]{8}):(\d+)\]/g;
const inflight = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function hubChatConfig() {
  const origin = String(process.env.HUB_ORIGIN || '').trim().replace(/\/+$/, '');
  const key = String(process.env.CHAT_IMPORT_KEY || '').trim();
  if (!origin || !key) return null;
  try {
    const u = new URL(origin);
    const local = ['localhost', '127.0.0.1'].includes(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
    const source = String(process.env.HUB_CHAT_SOURCE || 'spec-search').trim().toLowerCase();
    // The Hub only takes a short lowercase name, and "hub" itself is reserved.
    const okSource = /^[a-z0-9][a-z0-9-]{1,29}$/.test(source) && source !== 'hub' ? source : 'spec-search';
    return { url: `${u.origin}${u.pathname.replace(/\/+$/, '')}/api/chat/import`, host: u.host, key, source: okSource };
  } catch {
    return null;
  }
}
export const hubChatsConfigured = () => !!hubChatConfig();
export const getHubChatStatus = async () => (await statusStore().getJSON(STATUS_KEY)) || {};

/** { "<username here>": "<username in the Hub>" } for people whose usernames differ between the two apps. */
export async function getHubChatMap() {
  const m = await statusStore().getJSON(MAP_KEY);
  return m && typeof m === 'object' ? m : {};
}
export async function setHubChatName(username, hubUsername) {
  await statusStore().update(MAP_KEY, (cur) => {
    const m = cur && typeof cur === 'object' ? { ...cur } : {};
    if (hubUsername) m[username] = hubUsername; else delete m[username];
    return m;
  });
  // what was said about this person before no longer applies
  await statusStore().update(STATUS_KEY, (cur) => {
    const s = cur || {};
    if (s.skippedUsers) { s.skippedUsers = { ...s.skippedUsers }; delete s.skippedUsers[username]; }
    return s;
  });
}

async function record(patch) {
  try {
    await statusStore().update(STATUS_KEY, (cur) => {
      const s = cur || {};
      if (patch.ok) {
        s.lastOkAt = Date.now(); s.okCount = (s.okCount || 0) + 1;
        if (s.skippedUsers && patch.username && s.skippedUsers[patch.username]) { s.skippedUsers = { ...s.skippedUsers }; delete s.skippedUsers[patch.username]; }
      } else if (patch.skipped) {
        s.skippedCount = (s.skippedCount || 0) + 1; s.lastSkippedAt = Date.now(); s.lastSkipped = patch.error;
        // who, and why, so the Admin page can name them (newest 30)
        const users = { ...(s.skippedUsers || {}), [patch.username]: { hubName: patch.hubName, reason: patch.error, at: Date.now() } };
        s.skippedUsers = Object.fromEntries(Object.entries(users).sort((a, b) => b[1].at - a[1].at).slice(0, 30));
      } else { s.lastErrorAt = Date.now(); s.lastError = String(patch.error || 'Unknown error').slice(0, 300); s.failCount = (s.failCount || 0) + 1; }
      return s;
    });
  } catch {
    /* status is best effort */
  }
}

/**
 * The body the Hub's chat import takes, or null when the chat has nothing to send yet.
 * `user` is the person the chat belongs to ({ username }), `project` is { name }.
 */
export async function chatPayload(chat, user, project, source, hubUsername = user?.username) {
  const turns = (chat.messages || []).filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim());
  if (!turns.length || !user?.username) return null;
  const names = new Map();
  const wanted = new Set();
  for (const m of turns) for (const r of m.text.matchAll(REF)) wanted.add(r[1]);
  for (const id of [...wanted].slice(0, 60)) {
    const d = await getDoc(id).catch(() => null);
    names.set(id, d ? String(d.title || d.filename || 'document') : '');
  }
  const readable = (text) => text.replace(REF, (_, id, page) => (names.get(id) ? `[${names.get(id)}, p. ${page}]` : `[removed document, p. ${page}]`));
  const messages = turns.slice(-MAX_MESSAGES).map((m) => {
    const at = Number.isFinite(Number(m.ts)) && Number(m.ts) > 0 ? new Date(Number(m.ts)).toISOString() : undefined;
    return { role: m.role, text: readable(m.text).trim().slice(0, MAX_TEXT), ...(at ? { at } : {}) };
  });
  const base = String(chat.title || 'Chat').replace(/\s+/g, ' ').trim();
  const title = `${project?.name ? `${project.name}: ` : ''}${base}`.slice(0, 80);
  return { username: hubUsername, source, externalId: chat.id, title, messages };
}

/** POST one chat and wait for the answer. Never throws. Returns { ok } or { ok:false, skipped?, error }. */
export async function sendChat(chat, user, project, { timeoutMs = 4000 } = {}) {
  const cfg = hubChatConfig();
  if (!cfg) return { ok: false, notConfigured: true, error: 'Sending chats to the Hub is not configured.' };
  try {
    const hubName = (await getHubChatMap())[user.username] || user.username;
    const body = await chatPayload(chat, user, project, cfg.source, hubName);
    if (!body) return { ok: true, empty: true };
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}`, 'user-agent': 'spec-deep-search' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) { await record({ ok: true, username: user.username }); return { ok: true }; }
    let said = '';
    try { said = (await res.json())?.error || ''; } catch { /* no JSON */ }
    // The Hub does not have this person, or they are a view-only account there: nothing is wrong with the chat, so it is skipped.
    // (Any other 404 is a wrong HUB_ORIGIN, which is a real problem, so it falls through to the error below.)
    if ((res.status === 404 && /unknown username/i.test(said)) || (res.status === 403 && /viewer/i.test(said))) {
      const error = res.status === 403 ? `The Hub account "${hubName}" is a view-only account` : `The Hub has no account named "${hubName}"`;
      await record({ skipped: true, error, username: user.username, hubName });
      return { ok: false, skipped: true, error, username: user.username };
    }
    const error = res.status === 401 ? 'The Hub refused the key. CHAT_IMPORT_KEY has to match on both sites.' : `Hub answered ${res.status}${said ? `: ${said}` : ''}`;
    await record({ error });
    return { ok: false, status: res.status, error };
  } catch (e) {
    const error = e.name === 'TimeoutError' ? 'The Hub did not answer in time.' : `Could not reach the Hub: ${e.message}`;
    await record({ error });
    return { ok: false, error };
  }
}

/** Fire and forget; call flushHubChats() before the function returns so the request can finish. */
export function queueChat(chat, user, project) {
  if (!hubChatsConfigured()) return;
  const p = sendChat(chat, user, project).finally(() => inflight.delete(p));
  inflight.add(p);
}

export async function flushHubChats(maxMs = 3500) {
  if (!inflight.size) return;
  await Promise.race([Promise.allSettled([...inflight]), sleep(maxMs)]);
}
