// Company-wide history: every question asked, submittal pre-review and RFI is logged here so that
// later chats (on any job) can find what happened before. Entries can carry an outcome that the
// team records later, for example how the design team answered an RFI.
//
// Store "sds-history":  p/<projectId> -> { v: 1, entries: [...] }   feed/status -> Hub feed status
// Entries stay after their project is deleted (they are institutional memory); delete them on the History page.
import { openStore } from './store.mjs';
import { newId, pool } from './http.mjs';
import { buildIndex, excerpt, searchBundles } from './search.mjs';
import { emit, makeEvent } from './feed.mjs';

const store = () => openStore('sds-history');

export const HISTORY_TYPES = ['question', 'submittal_review', 'rfi', 'conflict_scan'];
export const TYPE_LABEL = { question: 'Question', submittal_review: 'Submittal review', rfi: 'RFI', conflict_scan: 'Conflict scan' };
export const OUTCOME_STATUSES = ['', 'open', 'answered', 'approved', 'approved_as_noted', 'revise_resubmit', 'rejected'];
export const STATUS_LABEL = {
  open: 'Open', answered: 'Answered', approved: 'Approved', approved_as_noted: 'Approved as noted',
  revise_resubmit: 'Revise and resubmit', rejected: 'Rejected',
};

const MAX_ANSWER = 3000;
const MAX_QUESTION = 2000;
const MAX_PER_PROJECT = 1500;
const CACHE_MS = 30_000;

const trim = (s, n) => String(s ?? '').slice(0, n);

/** The searchable text of an entry. */
export function entryText(e) {
  return [
    TYPE_LABEL[e.type] || e.type, e.title, e.projectName, (e.sections || []).join(' '),
    e.question, e.answer, e.outcome ? `Outcome: ${e.outcome}` : '', e.outcomeStatus ? STATUS_LABEL[e.outcomeStatus] || '' : '',
  ].filter(Boolean).join('\n');
}

// ---- cache of every project's entries (warm instances only; refreshed after writes) -------
let cache = { at: 0, byProject: null, bundles: new Map() };
const invalidate = () => { cache.at = 0; };

async function loadAll() {
  if (cache.byProject && Date.now() - cache.at < CACHE_MS) return cache.byProject;
  const s = store();
  const keys = (await s.keys('p/')).filter((k) => k.startsWith('p/'));
  const files = await pool(keys, 10, (k) => s.getJSON(k));
  const byProject = new Map();
  keys.forEach((k, i) => byProject.set(k.slice(2), files[i]?.entries || []));
  cache = { at: Date.now(), byProject, bundles: cache.bundles };
  return byProject;
}

function bundleFor(projectId, entries) {
  const stamp = `${entries.length}:${entries.reduce((m, e) => Math.max(m, e.updatedAt || e.createdAt || 0), 0)}`;
  const hit = cache.bundles.get(projectId);
  if (hit && hit.stamp === stamp) return hit.bundle;
  const bundle = {
    doc: { id: projectId, projectId, title: '', section: '', filename: '' },
    index: buildIndex(entries.map((e, i) => ({ p: i + 1, text: entryText(e) }))),
  };
  cache.bundles.set(projectId, { stamp, bundle });
  return bundle;
}

// ---- writes --------------------------------------------------------------------------------
export function makeEntry({ type, chat, project, user, question, answer, sources = [], sections = [], title, flags = {} }) {
  const now = Date.now();
  return {
    id: newId(),
    type: HISTORY_TYPES.includes(type) ? type : 'question',
    projectId: project.id, projectName: project.name,
    chatId: chat?.id || '', userId: user?.id || chat?.userId || '', userName: user?.displayName || chat?.userName || '',
    title: trim(title || question, 160).replace(/\s+/g, ' ').trim(),
    question: trim(question, MAX_QUESTION), answer: trim(answer, MAX_ANSWER),
    sources: sources.slice(0, 40), sections: [...new Set(sections.filter(Boolean))].slice(0, 12), flags,
    outcome: '', outcomeStatus: '', outcomeBy: '', outcomeAt: null,
    createdAt: now, updatedAt: now,
  };
}

export async function addEntry(entry, { actor = null, project = null } = {}) {
  await store().update(`p/${entry.projectId}`, (cur) => {
    let entries = cur?.entries || [];
    entries.push(entry);
    if (entries.length > MAX_PER_PROJECT) entries = entries.slice(-MAX_PER_PROJECT);
    return { v: 1, entries };
  });
  invalidate();
  emit([makeEvent('history.created', entry, { actor, project: project || { id: entry.projectId, name: entry.projectName } })]);
  return entry;
}

export async function updateEntry(projectId, id, patch, { user = null } = {}) {
  let updated = null;
  await store().update(`p/${projectId}`, (cur) => {
    const entries = cur?.entries || [];
    const e = entries.find((x) => x.id === id);
    if (e) {
      if (patch.outcome !== undefined) e.outcome = trim(patch.outcome, 2000);
      if (patch.outcomeStatus !== undefined) e.outcomeStatus = OUTCOME_STATUSES.includes(patch.outcomeStatus) ? patch.outcomeStatus : '';
      if (patch.title !== undefined && String(patch.title).trim()) e.title = trim(String(patch.title).replace(/\s+/g, ' ').trim(), 160);
      if (patch.outcome !== undefined || patch.outcomeStatus !== undefined) {
        e.outcomeBy = user?.displayName || e.outcomeBy || '';
        e.outcomeAt = Date.now();
      }
      e.updatedAt = Date.now();
      updated = { ...e };
    }
    return { v: 1, entries };
  });
  if (updated) {
    invalidate();
    emit([makeEvent('history.updated', updated, { actor: user, project: { id: updated.projectId, name: updated.projectName } })]);
  }
  return updated;
}

export async function deleteEntry(projectId, id) {
  let removed = false;
  await store().update(`p/${projectId}`, (cur) => {
    const entries = cur?.entries || [];
    const next = entries.filter((x) => x.id !== id);
    removed = next.length !== entries.length;
    return { v: 1, entries: next };
  });
  if (removed) invalidate();
  return removed;
}

// ---- reads ---------------------------------------------------------------------------------
export async function getEntry(projectId, id) {
  const entries = (await store().getJSON(`p/${projectId}`))?.entries || [];
  return entries.find((e) => e.id === id) || null;
}

const matches = (e, { type, status, projectId, excludeChatId }) =>
  (!type || e.type === type) && (!status || e.outcomeStatus === status) && (!projectId || e.projectId === projectId) &&
  (!excludeChatId || e.chatId !== excludeChatId);

/** Every entry, newest first (optionally filtered). */
export async function listEntries({ type = null, status = null, projectId = null, limit = 50 } = {}) {
  const all = [];
  for (const entries of (await loadAll()).values()) for (const e of entries) if (matches(e, { type, status, projectId })) all.push(e);
  all.sort((a, b) => b.createdAt - a.createdAt);
  return all.slice(0, limit);
}

export async function everyEntry() {
  const all = [];
  for (const entries of (await loadAll()).values()) all.push(...entries);
  return all.sort((a, b) => a.createdAt - b.createdAt);
}

/** Keyword search across all entries. Returns [{ entry, score, snippet }]. */
export async function searchHistory(query, { type = null, status = null, projectId = null, excludeChatId = null, limit = 6 } = {}) {
  const byProject = await loadAll();
  const bundles = [];
  for (const [pid, entries] of byProject) if (entries.length) bundles.push({ pid, entries, bundle: bundleFor(pid, entries) });
  if (!bundles.length) return [];
  const raw = searchBundles(bundles.map((b) => b.bundle), query, { k: 60 });
  const entriesOf = new Map(bundles.map((b) => [b.pid, b.entries]));
  const out = [];
  for (const h of raw) {
    const e = entriesOf.get(h.doc.id)?.[h.p - 1];
    if (!e || !matches(e, { type, status, projectId, excludeChatId })) continue;
    out.push({ entry: e, score: h.score, snippet: excerpt(h.text, query, 420) });
    if (out.length >= limit) break;
  }
  return out;
}

export const entryForClient = (e, { full = false } = {}) => ({
  id: e.id, type: e.type, projectId: e.projectId, projectName: e.projectName, chatId: e.chatId,
  userName: e.userName, title: e.title, question: e.question,
  ...(full ? { answer: e.answer, sources: e.sources } : { answerExcerpt: trim(e.answer, 360) }),
  sections: e.sections, flags: e.flags, outcome: e.outcome, outcomeStatus: e.outcomeStatus, outcomeBy: e.outcomeBy,
  outcomeAt: e.outcomeAt, createdAt: e.createdAt, updatedAt: e.updatedAt,
});
