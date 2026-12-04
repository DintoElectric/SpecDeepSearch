// Update check for a Library standard (for example the Yale Design Standards).
//
// The owner's website governs, and owners re-date files without telling anyone. So the app looks at the
// standard's web page now and then and tells people when something looks different:
//
//   - the page is read for links to PDF files (filtered to the divisions on the standard's watch list),
//   - each file is asked for its size and Last-Modified date (a cheap HEAD request, nothing is downloaded),
//   - the result is compared with (a) what the page showed at the last check and (b) the dates on the
//     documents in the newest Library revision.
//
// A finding never changes any revision by itself. It raises an alert that someone reviews and acknowledges, and the
// revision is added by a person (so a job is only ever bound to a revision someone chose).
// Best effort by design: if the page cannot be read or looks different from what the checker understands, the result
// is "could not check", never "unchanged".
import { HttpError, pool } from './http.mjs';
import { getSnapshot, getStandard, setSnapshot, updateStandard } from './data.mjs';
import { cleanTitle, docsOfRevision, guessSection, parseDocDate, sectionKey, sortedRevisions } from './library.mjs';
import { emit, makeEvent } from './feed.mjs';

const DAY = 86_400_000;
const PAGE_TIMEOUT_MS = 15_000;
const HEAD_TIMEOUT_MS = 6_000;
const HEAD_BUDGET_MS = 18_000;
const MIN_ITEMS = 3; // a page that yields fewer recognizable files is treated as unreadable
const MAX_ITEMS = 600;
const MAX_LOG = 20;
const MAX_ACKED = 800;

/**
 * What the Library page shows about a standard's update check.
 *   lastCheckedAt  the last time anyone (the schedule or a person) confirmed the standard was looked at
 *   dueAt          when the next check is due (lastCheckedAt + intervalDays; due now if it was never checked)
 *   overdue        due date passed
 *   pending        an unacknowledged "this may have changed" finding, or null
 */
export function checkState(std) {
  const c = std.check || {};
  const last = c.lastCheckedAt || 0;
  const interval = (std.intervalDays || 90) * DAY;
  const dueAt = last ? last + interval : std.sourceUrl ? 0 : (std.createdAt || Date.now()) + interval;
  return {
    configured: !!std.sourceUrl,
    lastCheckedAt: last || null,
    lastCheckedBy: c.lastCheckedBy || '',
    lastResult: c.lastResult || '',
    lastError: c.lastError || '',
    lastAttemptAt: c.lastAttemptAt || null,
    pending: c.pending || null,
    dueAt,
    overdue: Date.now() > dueAt,
    log: (c.log || []).slice(0, 8),
  };
}

/** Should the daily schedule run this standard's check now? */
export function isDue(std, now = Date.now()) {
  if (!std.sourceUrl) return false;
  const c = std.check || {};
  if (c.lastAttemptAt && now - c.lastAttemptAt < 20 * 3_600_000) return false; // one try a day at most, even after an error
  return now >= checkState(std).dueAt;
}

// ---- fetching -----------------------------------------------------------------------------
function privateHost(host) {
  const h = host.toLowerCase();
  if (process.env.SDS_ALLOW_LOCAL_FETCH === '1') return false; // tests only
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local') || h.includes(':')
    || /^(127|10|0)\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
}
const registrable = (host) => host.split('.').slice(-2).join('.');

export function assertFetchable(url) {
  let u;
  try { u = new URL(url); } catch { throw new HttpError(400, 'The web address is not valid.'); }
  if (!['https:', 'http:'].includes(u.protocol) || privateHost(u.hostname)) throw new HttpError(400, 'That web address cannot be checked from here.');
  return u;
}

async function fetchWithTimeout(fetchImpl, url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetchImpl(url, { ...opts, signal: ctrl.signal, redirect: 'follow', headers: { 'user-agent': 'SpecDeepSearch-UpdateCheck/1', accept: 'text/html,application/pdf,*/*', ...(opts?.headers || {}) } });
  } finally {
    clearTimeout(timer);
  }
}

const decodeEntities = (s) => s
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)));

/** The watched PDF links on a page: [{ url, name, text, section, title, docDate }]. */
export function extractItems(html, baseUrl, watch = '') {
  const want = String(watch || '').split(/[,\s]+/).map((d) => d.replace(/\D/g, '')).filter(Boolean).map((d) => d.padStart(2, '0'));
  const seen = new Map();
  for (const m of String(html).matchAll(/<a\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = decodeEntities(m[2]).trim();
    if (!/\.pdf(?:[?#].*)?$/i.test(href)) continue;
    let abs;
    try { abs = new URL(href, baseUrl); } catch { continue; }
    if (!['http:', 'https:'].includes(abs.protocol)) continue;
    abs.hash = '';
    const last = abs.pathname.split('/').pop() || '';
    let name;
    try { name = decodeURIComponent(last); } catch { name = last; }
    const base = name.replace(/\.pdf$/i, '');
    const text = decodeEntities(m[3].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
    const section = guessSection(base) || guessSection(text);
    const general = /table of contents|introduction|general (guidelines|requirements)/i.test(`${base} ${text}`);
    if (want.length && !general && !(section && want.includes(section.slice(0, 2)))) continue;
    if (!seen.has(abs.toString())) {
      seen.set(abs.toString(), { url: abs.toString(), name, text, section, title: cleanTitle(base), docDate: parseDocDate(name) });
    }
  }
  return [...seen.values()].slice(0, MAX_ITEMS);
}

async function addHeadInfo(items, fetchImpl, startHost) {
  const started = Date.now();
  await pool(items, 6, async (it) => {
    if (Date.now() - started > HEAD_BUDGET_MS) return;
    try {
      const u = new URL(it.url);
      if (registrable(u.hostname) !== registrable(startHost)) return; // only ever ask the standard's own site
      const r = await fetchWithTimeout(fetchImpl, it.url, { method: 'HEAD' }, HEAD_TIMEOUT_MS);
      if (!r.ok) return;
      const lm = r.headers.get('last-modified');
      const len = r.headers.get('content-length');
      if (lm) it.lastModified = new Date(lm).toISOString().slice(0, 10);
      if (len && /^\d+$/.test(len)) it.length = Number(len);
    } catch { /* a missing answer is not a change */ }
  });
}

// ---- comparing ---------------------------------------------------------------------------------
const keyOf = (it) => sectionKey({ section: it.section, title: it.title });

/** Findings: what looks new or different. `previous` is the earlier snapshot (null on the first run). */
export function diffItems({ current, previous, libraryDocs }) {
  const findings = [];
  const add = (kind, it, extra = {}) => findings.push({ key: `${kind}:${it.name}${extra.keySuffix || ''}`, kind, name: it.name, url: it.url, onlineDate: it.docDate || it.lastModified || '', ...extra });

  if (previous?.items) {
    const before = new Map(previous.items.map((it) => [keyOf(it), it]));
    const now = new Map();
    for (const it of current) {
      const k = keyOf(it);
      if (now.has(k)) continue; // two files for one section: judged by the first
      now.set(k, it);
      const old = before.get(k);
      if (!old) { add('added', it); continue; }
      const renamed = old.name !== it.name;
      const touched = (old.lastModified && it.lastModified && old.lastModified !== it.lastModified)
        || (old.length != null && it.length != null && old.length !== it.length);
      if (renamed || touched) {
        add('changed', it, { keySuffix: `@${it.docDate || it.lastModified || it.length}`, was: old.name, detail: renamed ? `renamed from ${old.name}` : 'the file itself changed' });
      }
    }
    for (const [k, old] of before) if (!now.has(k)) findings.push({ key: `removed:${old.name}`, kind: 'removed', name: old.name, url: old.url, onlineDate: old.docDate || '' });
  }

  // against the newest revision in the Library: dated files that are newer than the stored copy
  const stored = new Map();
  for (const d of libraryDocs) stored.set(sectionKey(d), d);
  for (const it of current) {
    const mine = stored.get(keyOf(it));
    if (mine && it.docDate && mine.docDate && it.docDate > mine.docDate) {
      add('newer', it, { libraryDate: mine.docDate, detail: `online ${it.docDate}, Library ${mine.docDate}` });
    }
  }
  return findings;
}

export function summarize(findings) {
  if (!findings.length) return '';
  const n = (k) => findings.filter((f) => f.kind === k).length;
  const bits = [];
  if (n('newer')) bits.push(`${n('newer')} document${n('newer') === 1 ? ' is' : 's are'} dated newer than the Library copy`);
  if (n('changed')) bits.push(`${n('changed')} changed on the website`);
  if (n('added')) bits.push(`${n('added')} added`);
  if (n('removed')) bits.push(`${n('removed')} no longer listed`);
  return bits.join('; ');
}

// ---- running a check ---------------------------------------------------------------------------
/**
 * Look at the standard's web page now. `by` is 'auto' for the schedule or the person's name.
 * Updates the standard's check record (and the saved snapshot) and returns { result, summary, findings, error }.
 * Never throws for a site problem: that is reported as result 'error' and does not count as a completed check.
 */
export async function runCheck(stdId, { by = 'auto', fetchImpl = fetch, now = Date.now() } = {}) {
  const std = await getStandard(stdId);
  if (!std) throw new HttpError(404, 'Standard not found.');
  if (!std.sourceUrl) throw new HttpError(400, 'No web address is set for this standard. Ask an admin to add it, or record a manual check.');
  const start = assertFetchable(std.sourceUrl);

  let outcome;
  try {
    const page = await fetchWithTimeout(fetchImpl, std.sourceUrl, {}, PAGE_TIMEOUT_MS);
    if (!page.ok) throw new Error(`The website answered ${page.status}.`);
    const finalUrl = new URL(page.url || std.sourceUrl);
    if (privateHost(finalUrl.hostname) || registrable(finalUrl.hostname) !== registrable(start.hostname)) throw new Error('The website sent the checker to a different site.');
    const html = (await page.text()).slice(0, 4_000_000);
    const items = extractItems(html, finalUrl.toString(), std.watch);
    if (items.length < MIN_ITEMS) throw new Error(`The page listed ${items.length} documents the checker recognizes (expected more). The website may have changed its layout.`);
    await addHeadInfo(items, fetchImpl, finalUrl.hostname);

    const previous = await getSnapshot(std.id);
    const newest = sortedRevisions(std)[0];
    const libraryDocs = newest ? await docsOfRevision(newest) : [];
    outcome = { ok: true, items, previous, findings: diffItems({ current: items, previous, libraryDocs }) };
  } catch (e) {
    outcome = { ok: false, error: String(e?.name === 'AbortError' ? 'The website did not answer in time.' : e?.message || e).slice(0, 300) };
  }

  let summary = '';
  let result = 'error';
  let fresh = [];
  const updated = await updateStandard(std.id, (cur) => {
    const c = cur.check || {};
    c.lastAttemptAt = now;
    if (!outcome.ok) {
      c.lastResult = 'error';
      c.lastError = outcome.error;
    } else {
      const acked = new Set(c.acked || []);
      const findings = outcome.findings.filter((f) => !acked.has(f.key));
      c.lastCheckedAt = now;
      c.lastCheckedBy = by;
      c.lastAutoAt = by === 'auto' ? now : c.lastAutoAt;
      c.lastError = '';
      const known = new Map((c.pending?.items || []).map((f) => [f.key, f]));
      fresh = findings.filter((f) => !known.has(f.key));
      for (const f of findings) known.set(f.key, f);
      if (known.size) {
        const items = [...known.values()];
        c.pending = { detectedAt: c.pending?.detectedAt || now, lastSeenAt: now, by: c.pending?.by || by, summary: summarize(items), items };
      }
      result = known.size ? 'changed' : outcome.previous ? 'unchanged' : 'baseline';
      c.lastResult = result;
      summary = c.pending?.summary || '';
    }
    c.log = [{ at: now, by, result: c.lastResult, summary: summary || c.lastError || '' }, ...(c.log || [])].slice(0, MAX_LOG);
    cur.check = c;
    return cur;
  });

  if (outcome.ok) await setSnapshot(std.id, { at: now, items: outcome.items });
  if (outcome.ok && fresh.length) {
    emit([makeEvent('standard.update_detected', { id: `${std.id}:${now}`, standardId: std.id, standardName: std.name, summary, findings: fresh.slice(0, 40), updatedAt: now }, { at: now })]);
  } else if (!outcome.ok) {
    emit([makeEvent('standard.check_failed', { id: `${std.id}:${now}`, standardId: std.id, standardName: std.name, error: outcome.error, updatedAt: now }, { at: now })]);
  }
  return {
    result: outcome.ok ? result : 'error', error: outcome.ok ? '' : outcome.error, summary,
    findings: updated.check?.pending?.items || [], checked: outcome.ok ? outcome.items.length : 0, state: checkState(updated),
  };
}

/** A person looked at the website themselves (or compared files) and records it. */
export async function recordManualCheck(stdId, user, { note = '', changed = false } = {}) {
  const now = Date.now();
  const text = String(note || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const std = await updateStandard(stdId, (cur) => {
    if (!cur) throw new HttpError(404, 'Standard not found.');
    const c = cur.check || {};
    c.lastCheckedAt = now;
    c.lastCheckedBy = user.displayName;
    c.lastResult = changed ? 'manual_changed' : 'manual';
    c.lastError = '';
    c.log = [{ at: now, by: user.displayName, result: c.lastResult, summary: text }, ...(c.log || [])].slice(0, MAX_LOG);
    cur.check = c;
    return cur;
  });
  emit([makeEvent('standard.checked', { id: `${stdId}:${now}`, standardId: stdId, standardName: std.name, by: user.displayName, changed: !!changed, note: text, updatedAt: now }, { actor: user, at: now })]);
  return checkState(std);
}

/** Someone reviewed the alert (and, if needed, added a revision). Clears it and remembers these findings as handled. */
export async function acknowledgeUpdate(stdId, user, { note = '' } = {}) {
  const now = Date.now();
  const text = String(note || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const std = await updateStandard(stdId, (cur) => {
    if (!cur) throw new HttpError(404, 'Standard not found.');
    const c = cur.check || {};
    if (!c.pending) throw new HttpError(409, 'There is nothing to acknowledge.');
    c.acked = [...(c.acked || []), ...c.pending.items.map((f) => f.key)].slice(-MAX_ACKED);
    c.log = [{ at: now, by: user.displayName, result: 'acknowledged', summary: text || c.pending.summary }, ...(c.log || [])].slice(0, MAX_LOG);
    c.pending = null;
    cur.check = c;
    return cur;
  });
  return checkState(std);
}
