// The company Library: standards that many jobs share (for example the Yale Design Standards),
// stored once as a bundle of documents with DATED REVISIONS.
//
//   standard   { id, name, publisher, sourceUrl, watch, intervalDays, revisions: [...], check: {...} }
//   revision   { id, date: 'YYYY-MM-DD', label, note, docIds: [...], createdAt, createdBy }
//   document   an ordinary document with projectId = LIBRARY_ID and standardId; a document that did not
//              change between two revisions is stored once and listed in both
//   pin        project.standards = [{ standardId, revisionId, basis: 'bid'|'award'|'manual', role: 'project'|'other', chosenAt, chosenBy, off: [docId] }]
//              role = how the project uses the bound files: its own project specs, or other (reference) specs. Missing = other.
//              A project reads exactly the revision it is pinned to (normally the one in effect when the job was awarded).
import crypto from 'node:crypto';
import { HttpError, newId, pool } from './http.mjs';
import {
  LIBRARY_ID, deleteDoc, getDoc, getProject, getStandard, isPrivateKind, isSpec, kindOf, listDocs, loadIndex, saveDoc, saveStandard,
  setDocAlias, updateStandard,
} from './data.mjs';

// ---- dates ------------------------------------------------------------------------------
export const isoDate = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) ? String(s) : '');
const pad = (n) => String(n).padStart(2, '0');
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const year2 = (yy) => (Number(yy) < 70 ? 2000 : 1900) + Number(yy);

/**
 * The date written in a file name, as YYYY-MM-DD ('' if none). Understands 20240901, 06_15_16, 2026_08,
 * REV26_01 and "Sept 25". When a name has several, the latest wins. Months-only dates give the 1st.
 */
export function parseDocDate(name) {
  const s = String(name || '').replace(/\.[^.]+$/, '');
  const found = [];
  for (const m of s.matchAll(/(?<!\d)(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)/g)) found.push(`${m[1]}-${m[2]}-${m[3]}`);
  for (const m of s.matchAll(/(?<!\d)(0?[1-9]|1[0-2])[._ -](0?[1-9]|[12]\d|3[01])[._ -](\d{2})(?!\d)/g)) found.push(`${year2(m[3])}-${pad(m[1])}-${pad(m[2])}`);
  for (const m of s.matchAll(/(?<!\d)(20\d{2})[._ -](0[1-9]|1[0-2])(?!\d)/g)) found.push(`${m[1]}-${m[2]}-01`);
  for (const m of s.matchAll(/rev[ ._-]?(\d{2})[._ -](0[1-9]|1[0-2])(?!\d)/gi)) found.push(`${year2(m[1])}-${m[2]}-01`);
  for (const m of s.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?[ _-]*'?(\d{4}|\d{2})\b/gi)) {
    const y = m[2].length === 4 ? Number(m[2]) : year2(m[2]);
    found.push(`${y}-${pad(MONTHS[m[1].toLowerCase()])}-01`);
  }
  return found.filter(isoDate).sort().pop() || '';
}

// ---- names ------------------------------------------------------------------------------
const tidy = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
/** "26 24 04 Panelboards_2024.pdf" -> "26 24 04" (CSI section at the start of a name). */
export function guessSection(base) {
  const m = String(base || '').match(/^\s*(\d{2})[\s._-]*(\d{2})[\s._-]*(\d{2})(?!\d)/);
  return m ? `${m[1]} ${m[2]} ${m[3]}` : '';
}
/** A readable title from a file name (no extension): drops underscores, a trailing section number and 8-digit dates. */
export function cleanTitle(base) {
  return tidy(String(base || '').replace(/_/g, ' ').replace(/\s+\d{2}\s\d{2}\s\d{2}$/, '').replace(/\s+\d{8}(\s+(final|new))*$/i, ''), 160) || 'Untitled';
}

// ---- hashes -------------------------------------------------------------------------------
export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
/** Same words on the same pages = same document, whatever the file bytes or OCR spacing. */
export const contentHashOf = (pages) => sha256((pages || []).map((p) => String(p.text || '').toLowerCase().replace(/\s+/g, ' ').trim()).join('\n'));

// ---- matching a new file to the document it replaces ---------------------------------------
/** Same CSI section, or (without one) the same title once dates and version words are dropped. */
export function sectionKey(doc) {
  if (doc.section) return `s:${String(doc.section).replace(/\D/g, '')}`;
  const words = String(doc.title || '').toLowerCase().replace(/[^a-z ]+/g, ' ').split(/\s+/).filter((w) => w && !['rev', 'final', 'new', 'v', 'draft', 'updated'].includes(w));
  return `t:${words.join(' ')}`;
}

// ---- revisions ------------------------------------------------------------------------------
export const revisionLabel = (rev) => (rev?.label ? `${rev.label}` : `Revision ${rev?.date || ''}`).trim();
export const sortedRevisions = (std) => [...(std.revisions || [])].sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
export const findRevision = (std, id) => (std.revisions || []).find((r) => r.id === id) || null;

/** The newest revision dated on or before `date` (the one "in effect" that day), or null. */
export function revisionInEffect(std, date) {
  const d = isoDate(date);
  if (!d) return null;
  return sortedRevisions(std).find((r) => r.date <= d) || null;
}

/** What to suggest when attaching a standard to a project: the revision in effect at bid and at award. */
export function suggestRevisions(std, project) {
  return {
    bid: revisionInEffect(std, project?.bidDate),
    award: revisionInEffect(std, project?.awardDate),
  };
}

export async function docsOfRevision(rev) {
  const docs = await pool(rev?.docIds || [], 12, (id) => getDoc(id));
  return docs.filter(Boolean).sort((a, b) => String(a.title).localeCompare(String(b.title), undefined, { numeric: true }));
}

export async function createStandard({ name, publisher = '', sourceUrl = '', watch = '26,27,28', intervalDays = 90 }, user) {
  const nm = String(name || '').trim().slice(0, 100);
  if (!nm) throw new HttpError(400, 'Give the standard a name.');
  const std = {
    id: newId(), name: nm, publisher: String(publisher).trim().slice(0, 100), sourceUrl: cleanUrl(sourceUrl),
    watch: String(watch || '').trim().slice(0, 100), intervalDays: clampDays(intervalDays),
    revisions: [], check: {}, createdAt: Date.now(), createdBy: user?.displayName || '', updatedAt: Date.now(),
  };
  await saveStandard(std);
  return std;
}

export function cleanUrl(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  try {
    const url = new URL(s);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('protocol');
    return url.toString();
  } catch {
    throw new HttpError(400, 'The web address must start with https://');
  }
}
export const clampDays = (n) => Math.min(365, Math.max(7, Math.round(Number(n)) || 90));

/**
 * Add a dated revision. It starts with the documents of the revision just before it (so unchanged
 * documents are never stored twice); uploads then replace or add. A date can only be used once.
 * `carried` remembers which documents came from the earlier revision: only those are replaced by an upload
 * for the same section. Files uploaded fresh into this revision never replace each other.
 */
export async function addRevision(stdId, { date, label = '', note = '', baseRevisionId = '' }, user) {
  const d = isoDate(date);
  if (!d) throw new HttpError(400, 'Enter the revision date (YYYY-MM-DD).');
  let created;
  await updateStandard(stdId, (std) => {
    if (!std) throw new HttpError(404, 'Standard not found.');
    if (std.revisions.some((r) => r.date === d)) throw new HttpError(409, `${std.name} already has a revision dated ${d}. Open it to add files, or choose a different date.`);
    // baseRevisionId: '' = the revision just before this date, 'none' = start empty, or a specific revision id
    const base = baseRevisionId === 'none' ? null : baseRevisionId ? findRevision(std, baseRevisionId) : sortedRevisions(std).find((r) => r.date < d);
    if (baseRevisionId && baseRevisionId !== 'none' && !base) throw new HttpError(400, 'The revision to start from was not found.');
    created = {
      id: newId(), date: d, label: String(label || '').trim().slice(0, 80), note: String(note || '').trim().slice(0, 500),
      docIds: [...(base?.docIds || [])], carried: [...(base?.docIds || [])], carriedFrom: base?.id || '', createdAt: Date.now(), createdBy: user?.displayName || '',
    };
    std.revisions.push(created);
    std.updatedAt = Date.now();
    return std;
  });
  return created;
}

/**
 * Put a finished document into a revision. A carried-over document for the same section or title is taken
 * out of this revision only (older revisions keep their version). Returns the replaced document ids.
 */
export async function placeInRevision(stdId, revId, doc) {
  const replaced = [];
  const std0 = await getStandard(stdId);
  const rev0 = findRevision(std0, revId);
  if (!rev0) throw new HttpError(404, 'Revision not found.');
  const existing = await docsOfRevision(rev0);
  const key = sectionKey(doc);
  const carried = new Set(rev0.carried || []);
  const clash = new Set(existing.filter((d) => d.id !== doc.id && carried.has(d.id) && sectionKey(d) === key).map((d) => d.id));
  await updateStandard(stdId, (std) => {
    const rev = findRevision(std, revId);
    rev.docIds = rev.docIds.filter((id) => !clash.has(id));
    for (const id of clash) replaced.push(id);
    if (!rev.docIds.includes(doc.id)) rev.docIds.push(doc.id);
    std.updatedAt = Date.now();
    return std;
  });
  return replaced;
}

/** A finished library document that is in no revision any more is deleted (so is an upload abandoned for a day). */
export async function pruneOrphans(stdId) {
  const std = await getStandard(stdId);
  if (!std) return 0;
  const used = new Set(std.revisions.flatMap((r) => r.docIds));
  let n = 0;
  for (const d of await listDocs({ projectId: LIBRARY_ID })) {
    const stale = d.status === 'ready' || Date.now() - (d.createdAt || 0) > 86_400_000;
    if (d.standardId === stdId && stale && !used.has(d.id)) {
      await deleteDoc(d);
      n++;
    }
  }
  return n;
}

/** Projects that read a given revision (or any revision of a standard when revId is omitted). */
export function pinnedBy(projects, stdId, revId = null) {
  return projects.filter((p) => (p.standards || []).some((s) => s.standardId === stdId && (!revId || s.revisionId === revId)));
}

/**
 * Move documents into a revision of a standard (used to turn a project's uploaded standard into a library
 * bundle). A document whose text matches one the standard already holds is merged into it instead of
 * stored twice (the old id keeps resolving, so earlier citations still open).
 * Returns { moved, merged, replaced }.
 */
export async function moveDocsIntoRevision(stdId, revId, docs) {
  const std = await getStandard(stdId);
  if (!std) throw new HttpError(404, 'Standard not found.');
  const held = (await listDocs({ projectId: LIBRARY_ID })).filter((d) => d.standardId === stdId);
  const byHash = new Map(held.filter((d) => d.contentHash).map((d) => [d.contentHash, d]));
  const out = { moved: [], merged: [], replaced: [] };
  for (const doc of docs) {
    const twin = doc.contentHash ? byHash.get(doc.contentHash) : null;
    if (twin) {
      out.replaced.push(...(await placeInRevision(stdId, revId, twin)));
      await setDocAlias(doc.id, twin.id);
      await deleteDoc(doc);
      out.merged.push({ id: doc.id, into: twin.id, title: twin.title });
      continue;
    }
    doc.projectId = LIBRARY_ID;
    doc.standardId = stdId;
    doc.kind = 'other';
    delete doc.enabled;
    await saveDoc(doc);
    if (doc.contentHash) byHash.set(doc.contentHash, doc);
    out.replaced.push(...(await placeInRevision(stdId, revId, doc)));
    out.moved.push({ id: doc.id, title: doc.title });
  }
  return out;
}

// ---- compare two revisions --------------------------------------------------------------------
const pageHashes = async (doc) => {
  const ix = await loadIndex(doc);
  return (ix?.pages || []).map((p) => sha256(String(p.text || '').toLowerCase().replace(/\s+/g, ' ').trim()));
};

/**
 * What changed between revision A (older) and B (newer): documents added, removed, or replaced by a
 * newer version, with how many pages differ for replaced ones.
 */
export async function compareRevisions(std, aId, bId) {
  const a = findRevision(std, aId);
  const b = findRevision(std, bId);
  if (!a || !b) throw new HttpError(404, 'Revision not found.');
  const [da, db] = await Promise.all([docsOfRevision(a), docsOfRevision(b)]);
  const brief = (d) => ({ id: d.id, title: d.title, section: d.section, pages: d.pages, docDate: d.docDate || '' });
  const out = { a: { id: a.id, date: a.date, label: revisionLabel(a) }, b: { id: b.id, date: b.date, label: revisionLabel(b) }, added: [], removed: [], changed: [], same: 0 };
  const idsA = new Set(da.map((d) => d.id));
  const idsB = new Set(db.map((d) => d.id));
  out.same = da.filter((d) => idsB.has(d.id)).length; // the very same stored document in both
  const left = da.filter((d) => !idsB.has(d.id));
  const right = db.filter((d) => !idsA.has(d.id));
  const sameTitle = (x, y) => String(x.title).toLowerCase().replace(/[^a-z]+/g, '') === String(y.title).toLowerCase().replace(/[^a-z]+/g, '');
  for (const d of right) {
    // pair a new document with the older one it replaced: same section and title first, then same section
    const i = left.findIndex((o) => sectionKey(o) === sectionKey(d) && sameTitle(o, d));
    const j = i >= 0 ? i : left.findIndex((o) => sectionKey(o) === sectionKey(d));
    if (j < 0) { out.added.push(brief(d)); continue; }
    const [old] = left.splice(j, 1);
    const [ha, hb] = await Promise.all([pageHashes(old), pageHashes(d)]);
    let differ = Math.abs(ha.length - hb.length);
    for (let k = 0; k < Math.min(ha.length, hb.length); k++) if (ha[k] !== hb[k]) differ++;
    out.changed.push({ from: brief(old), to: brief(d), pagesDiffer: differ, pagesFrom: ha.length, pagesTo: hb.length });
  }
  out.removed = left.map(brief);
  const byTitle = (x, y) => String(x.title || x.to?.title).localeCompare(String(y.title || y.to?.title), undefined, { numeric: true });
  out.added.sort(byTitle);
  out.removed.sort(byTitle);
  out.changed.sort(byTitle);
  return out;
}

/** The pins of one project with their standard, revision and (unless brief) documents. */
export async function pinsOf(project, { withDocs = true } = {}) {
  const out = [];
  for (const pin of project?.standards || []) {
    const std = await getStandard(pin.standardId);
    const rev = std ? findRevision(std, pin.revisionId) : null;
    if (!std || !rev) {
      out.push({ ...pin, missing: true, standardName: std?.name || 'Removed standard' });
      continue;
    }
    const newer = sortedRevisions(std).filter((r) => r.date > rev.date);
    out.push({
      ...pin, role: pinRole(pin), standardName: std.name, publisher: std.publisher, revisionDate: rev.date, revisionLabel: revisionLabel(rev),
      newerRevisions: newer.length, latestRevisionDate: sortedRevisions(std)[0]?.date || rev.date,
      alert: !!std.check?.pending,
      ...(withDocs ? { docs: await docsOfRevision(rev) } : {}),
    });
  }
  return out;
}

// ---- duplicates ---------------------------------------------------------------------------------
/**
 * An existing finished document with the same file bytes (fileHash) or the same text (contentHash).
 *   standardId   look only inside that library standard
 *   private kind (contract/submittal) look only inside the same project and kind
 *   otherwise    anywhere in the company archive (project specs, other specs and library documents)
 */
export async function findDuplicate({ fileHash = '', contentHash = '', kind = 'other', projectId = null, standardId = null, selfId = null }) {
  const fh = /^[0-9a-f]{64}$/.test(String(fileHash)) ? fileHash : '';
  if (!fh && !contentHash) return null;
  let all = await listDocs({ readyOnly: true });
  if (standardId) all = all.filter((d) => d.standardId === standardId);
  else if (isPrivateKind(kind)) all = all.filter((d) => d.projectId === projectId && kindOf(d) === kind);
  else all = all.filter(isSpec);
  return all.find((d) => d.id !== selfId && ((fh && d.fileHash === fh) || (contentHash && d.contentHash === contentHash))) || null;
}

/** Where a document lives, in words the browser can show. */
export async function describeDoc(doc, projectId = null) {
  const out = { id: doc.id, title: doc.title, section: doc.section, filename: doc.filename, pages: doc.pages, docDate: doc.docDate || '' };
  if (doc.standardId) {
    const std = await getStandard(doc.standardId);
    out.standardId = doc.standardId;
    out.standardName = std?.name || 'Library standard';
    out.revisionDates = (std?.revisions || []).filter((r) => r.docIds.includes(doc.id)).map((r) => r.date).sort();
    out.where = `Library: ${out.standardName}`;
  } else {
    const proj = await getProject(doc.projectId);
    out.projectId = doc.projectId;
    out.projectName = proj?.name || '';
    out.sameProject = !!projectId && doc.projectId === projectId;
    out.where = proj ? `Project: ${proj.name}` : 'Archive';
  }
  return out;
}

// ---- cleanup: hashes, duplicate scan, moving a project's other specs into the Library ---------------
/** Give older documents a text hash and a file date (done in slices; call again until remaining is 0). */
export async function backfillHashes({ budgetMs = 25_000 } = {}) {
  const started = Date.now();
  const todo = (await listDocs({ readyOnly: true })).filter((d) => d.contentHash === undefined || d.docDate === undefined);
  let processed = 0;
  for (const d of todo) {
    if (Date.now() - started > budgetMs) break;
    if (d.contentHash === undefined) {
      const ix = await loadIndex(d);
      d.contentHash = ix ? contentHashOf(ix.pages) : '';
    }
    if (d.docDate === undefined) d.docDate = parseDocDate(d.filename);
    await saveDoc(d);
    processed++;
  }
  return { processed, remaining: todo.length - processed };
}

/**
 * Groups of finished documents with exactly the same words. Contracts and submittals only group inside their own project
 * (they are private). Each group says what can be done about it:
 *   remove_extras  all copies sit in one project: keep one, delete the rest
 *   move_to_library the copies are reference specs ("other") in several places: move them into a Library standard
 *   library        one copy is already in the Library: the project copies can be replaced by it
 *   jobs           project specs that two jobs each uploaded: each job keeps its own, the archive shows them once
 */
export async function findDuplicateGroups({ projects, standards }) {
  const docs = await listDocs({ readyOnly: true });
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const stdNames = new Map(standards.map((s) => [s.id, s.name]));
  const missing = docs.filter((d) => d.contentHash === undefined).length;
  const buckets = new Map();
  for (const d of docs) {
    if (!d.contentHash) continue;
    const scope = isPrivateKind(kindOf(d)) ? `${d.projectId}:${kindOf(d)}` : 'spec';
    const key = `${scope}:${d.contentHash}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(d);
  }
  const groups = [];
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => (b.projectId === LIBRARY_ID) - (a.projectId === LIBRARY_ID) || a.createdAt - b.createdAt);
    const inLib = list.some((d) => d.projectId === LIBRARY_ID);
    const oneProject = new Set(list.map((d) => d.projectId)).size === 1;
    const allOther = list.every((d) => kindOf(d) === 'other');
    const action = oneProject && !inLib ? 'remove_extras' : inLib && allOther ? 'library' : allOther ? 'move_to_library' : 'jobs';
    groups.push({
      hash: list[0].contentHash, action, keepId: list[0].id, pages: list[0].pages,
      docs: list.map((d) => ({
        id: d.id, title: d.title, section: d.section, filename: d.filename, kind: kindOf(d), pages: d.pages, docDate: d.docDate || '',
        projectId: d.projectId, where: d.standardId ? `Library: ${stdNames.get(d.standardId) || 'standard'}` : names.get(d.projectId) || 'Removed project',
        ownerName: d.ownerName, createdAt: d.createdAt,
      })),
    });
  }
  groups.sort((a, b) => b.docs.length - a.docs.length || String(a.docs[0].title).localeCompare(String(b.docs[0].title)));
  return { groups, missing, total: docs.length, extraCopies: groups.reduce((n, g) => n + g.docs.length - 1, 0), extraPages: groups.reduce((n, g) => n + (g.docs.length - 1) * (g.pages || 0), 0) };
}

/** Same-project duplicates: keep `keepId`, delete the others, and let their old ids keep opening the kept copy. */
export async function removeExtraCopies({ keepId, removeIds }) {
  const keep = await getDoc(keepId);
  if (!keep || keep.status !== 'ready') throw new HttpError(404, 'The copy to keep was not found.');
  const removed = [];
  for (const id of removeIds) {
    const d = await getDoc(id);
    if (!d || d.id === keep.id) continue;
    if (d.projectId !== keep.projectId || kindOf(d) !== kindOf(keep) || !d.contentHash || d.contentHash !== keep.contentHash) {
      throw new HttpError(400, `"${d.title}" is not an exact copy in the same project, so it was not removed.`);
    }
    await setDocAlias(d.id, keep.id);
    await deleteDoc(d);
    removed.push(d.id);
  }
  return removed;
}

export const pinRole = (pin) => (pin?.role === 'project' ? 'project' : 'other');
const ROLE_NAME = { project: 'project specs', other: 'other (reference) specs' };

/**
 * Move a project's specs into a revision of a Library standard and bind the project to that revision.
 *   role  'other' (reference specs such as an owner standard) or 'project' (the job's own specifications).
 *         The bound files keep that role for this project: a moved project spec is still read as a requirement of the job.
 * The project's ticks carry over (a spec it had switched off stays off). A spec the Library already holds is merged into it.
 * Returns { moved, merged, replaced, pinned, kept } (kept = the project is already bound to another revision of this standard).
 */
export async function adoptIntoLibrary({ stdId, revId, project, docs, user, pin = true, role = 'other' }) {
  role = role === 'project' ? 'project' : 'other';
  const std = await getStandard(stdId);
  const rev = std && findRevision(std, revId);
  if (!rev) throw new HttpError(404, 'Revision not found.');
  const present = (project.standards || []).find((p) => p.standardId === stdId);
  if (pin && present && pinRole(present) !== role) {
    throw new HttpError(400, `This project already uses ${std.name} as ${ROLE_NAME[pinRole(present)]}. Choose a different standard, or a new one, for its ${ROLE_NAME[role]}.`);
  }
  const ready = docs.filter((d) => d.status === 'ready' && kindOf(d) === role && d.projectId === project.id);
  if (!ready.length) throw new HttpError(400, `Choose at least one of this project's ${ROLE_NAME[role]}.`);
  for (const d of ready) {
    if (d.contentHash === undefined) {
      const ix = await loadIndex(d);
      d.contentHash = ix ? contentHashOf(ix.pages) : '';
      await saveDoc(d);
    }
  }
  const off = new Set(ready.filter((d) => d.enabled === false).map((d) => d.id));
  const res = await moveDocsIntoRevision(stdId, revId, ready);
  const finalIds = new Map([...res.moved.map((m) => [m.id, m.id]), ...res.merged.map((m) => [m.id, m.into])]);
  let pinned = false;
  let kept = null;
  if (pin) {
    const existing = (project.standards || []).find((p) => p.standardId === stdId);
    if (existing && existing.revisionId !== revId) kept = existing.revisionId;
    else {
      const offFinal = new Set(existing?.off || []);
      for (const id of off) offFinal.add(finalIds.get(id) || id);
      project.standards = [
        ...(project.standards || []).filter((p) => p.standardId !== stdId),
        { standardId: stdId, revisionId: revId, basis: 'manual', role, chosenAt: Date.now(), chosenBy: user?.displayName || '', off: [...offFinal], note: `Moved from the project's own ${ROLE_NAME[role]}` },
      ];
      pinned = true;
    }
  }
  return { ...res, pinned, kept, project };
}
