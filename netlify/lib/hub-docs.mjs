// Optional: copies every document a person uploads (project specs, other specs, submittals, contract documents and Library
// standards) to that person's private memory in the Dinto Technologies Hub. The Hub's Assistant looks in it only when the
// person asks about a document. Switched on by the same two settings as chats (HUB_ORIGIN and CHAT_IMPORT_KEY).
//
// Only the extracted text goes, never the file. The document goes to whoever uploaded it, found in the Hub by the same
// username rules as chats (including the Admin page's "Hub username" boxes).
//
// What reached the Hub is remembered per document (store sds-history, key hubdoc/<id>), so:
//   - a finished upload is sent straight away, as far as the request has time for;
//   - the hourly job (and the Admin page's "Send existing documents") sends whatever is missing or changed;
//   - a document that is deleted here is removed from the Hub too (the Hub has no screen for a person to remove one).
// Sending never blocks or breaks uploading: a failure is recorded for the Admin page and tried again later.
import { getDoc, getProject, getStandard, getUser, kindOf, listDocs, loadIndex, LIBRARY_ID, setDocDeleteHook } from './data.mjs';
import { callHub, getHubChatMap, hubChatConfig, record } from './hub-chats.mjs';
import { openStore } from './store.mjs';

const stateStore = () => openStore('sds-history');
const stateKey = (id) => `hubdoc/${id}`;
const delKey = (id) => `hubdoc-del/${id}`;
const PART_CHARS = 1_200_000;      // one request to the Hub carries about this much text (the Hub accepts up to 3.5 million)
const SENDING_STALE_MS = 10 * 60_000;
const FAILED_RETRY_MS = 5 * 60_000;
const SKIPPED_RETRY_MS = 6 * 3_600_000;
const inflight = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The text of a document in slices the Hub accepts: [[{p, text}, ...], ...] */
export function sliceOf(pages, maxChars = PART_CHARS) {
  const out = [];
  let cur = [];
  let size = 0;
  for (const pg of pages) {
    const text = String(pg.text || '').trim();
    if (!text) continue;
    if (cur.length && size + text.length > maxChars) { out.push(cur); cur = []; size = 0; }
    cur.push({ p: pg.p, text });
    size += text.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

async function projectLabel(doc) {
  if (doc.projectId === LIBRARY_ID) {
    const std = doc.standardId ? await getStandard(doc.standardId).catch(() => null) : null;
    return std?.name ? `Library: ${std.name}` : 'Library';
  }
  return (await getProject(doc.projectId).catch(() => null))?.name || '';
}

/** Does this document still have to go to the Hub? */
export function needsSending(doc, state, hubName, now = Date.now()) {
  if (!state) return true;
  if (state.stamp !== doc.indexedAt || state.hubName !== hubName) return true;
  if (state.status === 'sent' || state.status === 'empty' || state.status === 'refused') return false;
  if (state.status === 'sending') return now - (state.at || 0) > SENDING_STALE_MS;
  if (state.status === 'failed') return now - (state.at || 0) > FAILED_RETRY_MS;
  if (state.status === 'skipped') return now - (state.at || 0) > SKIPPED_RETRY_MS;
  return true;
}

/** Send one finished document to its uploader's Hub memory. Never throws. Returns { ok, skipped?, refused?, error? }. */
export async function sendDocument(doc, { timeoutMs = 15000 } = {}) {
  const cfg = hubChatConfig();
  if (!cfg) return { ok: false, notConfigured: true, error: 'Sending to the Hub is not configured.' };
  const store = stateStore();
  try {
    if (doc.status !== 'ready') return { ok: true, empty: true };
    const owner = await getUser(doc.ownerId);
    if (!owner) {
      await store.setJSON(stateKey(doc.id), { stamp: doc.indexedAt, status: 'refused', reason: 'The person who uploaded it no longer has an account here.', at: Date.now(), hubName: '' });
      return { ok: false, refused: true, error: 'The uploader has no account here.' };
    }
    const hubName = (await getHubChatMap())[owner.username] || owner.username;
    const at = Date.now();
    await store.setJSON(stateKey(doc.id), { stamp: doc.indexedAt, hubName, status: 'sending', at });

    const ix = await loadIndex(doc);
    const parts = sliceOf(ix?.pages || []);
    if (!parts.length) {
      await store.setJSON(stateKey(doc.id), { stamp: doc.indexedAt, hubName, status: 'empty', at });
      return { ok: true, empty: true };
    }
    const meta = {
      username: hubName, source: cfg.source, externalId: doc.id,
      title: doc.title || doc.filename || 'Document', kind: kindOf(doc), project: await projectLabel(doc),
      filename: doc.filename || '', uploadedAt: new Date(doc.createdAt || at).toISOString(),
    };
    for (let i = 0; i < parts.length; i++) {
      const r = await callHub(cfg, '/api/memory/import', { ...meta, part: i, final: i === parts.length - 1, pages: parts[i] }, { timeoutMs, hubName });
      if (r.ok) continue;
      if (r.skipped) {
        await store.setJSON(stateKey(doc.id), { stamp: doc.indexedAt, hubName, status: 'skipped', reason: r.error, at: Date.now() });
        await record({ skipped: true, error: r.error, username: owner.username, hubName });
      } else if (r.refused) {
        await store.setJSON(stateKey(doc.id), { stamp: doc.indexedAt, hubName, status: 'refused', reason: r.error, at: Date.now() });
        await record({ error: `"${doc.title}" was not taken by the Hub: ${r.error}` });
      } else {
        await store.setJSON(stateKey(doc.id), { stamp: doc.indexedAt, hubName, status: 'failed', reason: r.error, at: Date.now() });
        await record({ error: r.error });
      }
      return r;
    }
    await store.setJSON(stateKey(doc.id), { stamp: doc.indexedAt, hubName, status: 'sent', at: Date.now(), pages: parts.reduce((n, p) => n + p.length, 0) });
    await record({ ok: true, doc: true, username: owner.username });
    return { ok: true };
  } catch (e) {
    const error = `Could not send the document: ${e.message}`;
    await store.setJSON(stateKey(doc.id), { stamp: doc.indexedAt, status: 'failed', reason: error, at: Date.now(), hubName: '' }).catch(() => {});
    await record({ error });
    return { ok: false, error };
  }
}

/** Fire and forget; call flushHubDocs() before the function returns so the request can finish. */
export function queueDocument(doc) {
  if (!hubChatConfig()) return;
  const p = sendDocument(doc).finally(() => inflight.delete(p));
  inflight.add(p);
}

export async function flushHubDocs(maxMs = 2500) {
  if (!inflight.size) return;
  await Promise.race([Promise.allSettled([...inflight]), sleep(maxMs)]);
}

// ---- deleting ---------------------------------------------------------------------------------

async function deleteFromHub(id, hubName) {
  const cfg = hubChatConfig();
  if (!cfg) return { ok: false };
  const r = await callHub(cfg, '/api/memory/import', { username: hubName, source: cfg.source, externalId: id }, { method: 'DELETE', timeoutMs: 6000, hubName });
  // A person the Hub does not have has nothing there to remove.
  if (r.ok || r.skipped) await stateStore().delete(delKey(id)).catch(() => {});
  else await record({ error: r.error });
  return r;
}

/** Called when a document is deleted here: take it out of the Hub's memory too (queued, so a Hub that is down cannot stop it). */
async function onDocDeleted(doc) {
  const store = stateStore();
  const st = await store.getJSON(stateKey(doc.id));
  if (!st || !st.hubName || st.status === 'skipped' || st.status === 'refused' || st.status === 'empty') {
    await store.delete(stateKey(doc.id)).catch(() => {});
    return;
  }
  await store.setJSON(delKey(doc.id), { hubName: st.hubName, at: Date.now() });
  await store.delete(stateKey(doc.id)).catch(() => {});
  if (!hubChatConfig()) return;
  const p = deleteFromHub(doc.id, st.hubName).finally(() => inflight.delete(p));
  inflight.add(p);
}
setDocDeleteHook(onDocDeleted);

// ---- catching up ---------------------------------------------------------------------------------

/** What has and has not reached the Hub, for the Admin page. */
export async function docStatus() {
  const docs = await listDocs({ readyOnly: true });
  const map = await getHubChatMap();
  const owners = new Map();
  const c = { total: docs.length, sent: 0, waiting: 0, skipped: 0, refused: 0 };
  for (const doc of docs) {
    if (!owners.has(doc.ownerId)) owners.set(doc.ownerId, await getUser(doc.ownerId));
    const owner = owners.get(doc.ownerId);
    const hubName = owner ? map[owner.username] || owner.username : '';
    const st = await stateStore().getJSON(stateKey(doc.id));
    if (st && st.stamp === doc.indexedAt && st.hubName === hubName && (st.status === 'sent' || st.status === 'empty')) c.sent += 1;
    else if (st && st.stamp === doc.indexedAt && st.hubName === hubName && st.status === 'refused') c.refused += 1;
    else if (st && st.stamp === doc.indexedAt && st.hubName === hubName && st.status === 'skipped') c.skipped += 1;
    else c.waiting += 1;
  }
  c.removals = (await stateStore().keys('hubdoc-del/')).length;
  return c;
}

/**
 * Send every document that is missing or changed, and finish any removals that did not go through. Stops after about
 * `budgetMs` and says how many are left, so a caller can come back for the rest.
 */
export async function syncDocuments({ budgetMs = 8000 } = {}) {
  const cfg = hubChatConfig();
  if (!cfg) return { sent: 0, skipped: 0, refused: 0, removed: 0, left: 0 };
  const started = Date.now();
  const store = stateStore();
  let removed = 0;
  for (const k of await store.keys('hubdoc-del/')) {
    if (Date.now() - started > budgetMs) break;
    const rec = await store.getJSON(k);
    if (rec && (await deleteFromHub(k.slice('hubdoc-del/'.length), rec.hubName)).ok) removed += 1;
  }

  const map = await getHubChatMap();
  const owners = new Map();
  const todo = [];
  for (const doc of await listDocs({ readyOnly: true })) {
    if (!owners.has(doc.ownerId)) owners.set(doc.ownerId, await getUser(doc.ownerId));
    const owner = owners.get(doc.ownerId);
    const hubName = owner ? map[owner.username] || owner.username : '';
    const st = await store.getJSON(stateKey(doc.id));
    if (needsSending(doc, st, hubName)) todo.push(doc);
  }
  todo.sort((a, z) => (a.createdAt || 0) - (z.createdAt || 0));
  let sent = 0;
  let skipped = 0;
  let refused = 0;
  let left = todo.length;
  for (const doc of todo) {
    if (Date.now() - started > budgetMs) break;
    const fresh = await getDoc(doc.id); // it may have been deleted since the list was made
    if (!fresh || fresh.status !== 'ready') { left -= 1; continue; }
    const r = await sendDocument(fresh, { timeoutMs: 15000 });
    if (!r.ok && !r.skipped && !r.refused) return { sent, skipped, refused, removed, left, error: r.error };
    left -= 1;
    if (r.skipped) skipped += 1; else if (r.refused) refused += 1; else sent += 1;
  }
  return { sent, skipped, refused, removed, left };
}
