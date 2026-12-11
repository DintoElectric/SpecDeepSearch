// Single API function: every /api/* request lands here (see config.path below).
import {
  COOKIE_NAME, burnPasswordCheck, hashPassword, makeSessionToken, normalizeUsername, publicUser,
  readSessionToken, validatePassword, validateUsername, verifyPassword, verifySession,
} from '../lib/auth.mjs';
import { CHAT_MODELS, defaultChatModel, ocrImage, ocrModel } from '../lib/claude.mjs';
import {
  LIBRARY_ID, canAccessProject, clearFailures, clearTempPages, countParts, deleteChat, deleteDoc, deleteProjectCascade,
  deleteUser, getStandard, isPrivateKind, isSpec, kindOf, normalizeKind, getChat, getDoc, getFailures, getPart, getProject, getUser,
  getUserByName, listChats, listDocs, listProjects, listStandards, listUsers, loadBundles, loadIndex, putPart, putTempPages, saveChat,
  saveDoc, saveIndex, saveProject, saveUser, setFailures, takeTempPages, userCount,
} from '../lib/data.mjs';
import {
  cleanTitle, contentHashOf, describeDoc, findDuplicate, guessSection, parseDocDate, pinsOf, placeInRevision, pruneOrphans, revisionLabel,
} from '../lib/library.mjs';
import { dateField, docBrief, registerLibraryRoutes } from '../lib/library-routes.mjs';
import { advanceTurn, MODES } from '../lib/agent.mjs';
import { emit, feedConfigured, feedProblem, flushFeed, getFeedStatus, makeEvent, sendBatch } from '../lib/feed.mjs';
import { flushHubChats, getHubChatMap, getHubChatStatus, hubChatConfig, hubChatsConfigured, queueChat, sendChat, setHubChatName } from '../lib/hub-chats.mjs';
import { docStatus, flushHubDocs, queueDocument, syncDocuments } from '../lib/hub-docs.mjs';
import {
  deleteEntry, entryForClient, everyEntry, getEntry, HISTORY_TYPES, listEntries, OUTCOME_STATUSES, searchHistory, updateEntry,
} from '../lib/history.mjs';
import { HttpError, json, newId, readJson, sessionCookie } from '../lib/http.mjs';
import { buildIndex, excerpt, searchBundles } from '../lib/search.mjs';

export const config = { path: ['/api', '/api/*'] };

const PART_SIZE = 3_000_000; // original files are uploaded in slices this big (functions accept ~4.5 MB bodies)
const MAX_FILE_BYTES = 200 * 1024 * 1024;
const MAX_PAGES_PER_BATCH = 1000; // the browser sends at most 150 per request; this only guards the server
const ALLOWED_EXT = ['.pdf', '.txt', '.md', '.csv'];
const MAX_USER_MESSAGE = 8000;

// ---- tiny router -------------------------------------------------------------------
const routes = [];
function route(method, pattern, handler, { auth = true, admin = false, allowMustChange = false } = {}) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:([a-z]+)/gi, (_, k) => (keys.push(k), '([^/]+)')) + '/?$');
  routes.push({ method, re, keys, handler, auth, admin, allowMustChange });
}

const clean = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// ---- helpers -----------------------------------------------------------------------
async function authenticate(req) {
  const payload = verifySession(readSessionToken(req));
  if (!payload) return null;
  const user = await getUser(payload.u);
  if (!user || user.disabled || (user.tokenVersion || 0) !== payload.v) return null;
  return user;
}

function setSession(user, url) {
  return {
    'set-cookie': sessionCookie(COOKIE_NAME, makeSessionToken(user), { maxAge: 7 * 86400, secure: url.protocol === 'https:' }),
  };
}

async function bootstrapAdmin() {
  const u = process.env.ADMIN_USERNAME;
  const p = process.env.ADMIN_PASSWORD;
  if (!u || !p || (await userCount()) > 0) return;
  const username = normalizeUsername(u);
  validateUsername(username);
  validatePassword(p);
  await saveUser({
    id: newId(), username, displayName: 'Administrator', role: 'admin',
    passwordHash: await hashPassword(p), tokenVersion: 0, mustChange: false, createdAt: Date.now(),
  });
}

async function activeAdminCount(exceptId) {
  return (await listUsers()).filter((u) => u.role === 'admin' && !u.disabled && u.id !== exceptId).length;
}

async function requireProject(user, id, { owner = false } = {}) {
  const project = await getProject(id);
  if (!project) throw new HttpError(404, 'Project not found.');
  if (!canAccessProject(user, project)) throw new HttpError(403, 'You do not have access to this project.');
  if (owner && !(user.role === 'admin' || project.ownerId === user.id)) {
    throw new HttpError(403, 'Only the project owner or an admin can do that.');
  }
  return project;
}

async function requireChat(user, id) {
  const chat = await getChat(id);
  if (!chat) throw new HttpError(404, 'Chat not found.');
  const project = await requireProject(user, chat.projectId);
  return { chat, project };
}

async function requireDoc(id) {
  const doc = await getDoc(id);
  if (!doc) throw new HttpError(404, 'Document not found.');
  return doc;
}

// Specs are readable by every signed-in user (that is the company archive). Submittals and contract
// documents are private to their project: only people who can open the project may read them.
async function requireReadableDoc(user, id) {
  const doc = await requireDoc(id);
  if (isPrivateKind(kindOf(doc)) && !canAccessProject(user, await getProject(doc.projectId))) {
    throw new HttpError(403, `You do not have access to this ${kindOf(doc) === 'contract' ? 'contract document' : 'submittal'}.`);
  }
  return doc;
}

const docMeta = (d, projectName = '') => ({
  id: d.id, title: d.title, section: d.section, kind: kindOf(d), filename: d.filename, pages: d.pages, ocrPages: d.ocrPages || 0,
  projectId: d.projectId, projectName, ownerName: d.ownerName, createdAt: d.createdAt, updatedAt: d.indexedAt || d.createdAt,
  ...(d.standardId ? { standardId: d.standardId } : {}), ...(d.docDate ? { docDate: d.docDate } : {}),
});

/** Validate an upload request and build the (still empty) document record. */
function makeUploadDoc(user, b, { projectId, kind, extra = {} }) {
  const filename = clean(b.filename, 200);
  const ext = (filename.match(/\.[^.]+$/) || [''])[0].toLowerCase();
  if (!ALLOWED_EXT.includes(ext)) throw new HttpError(400, 'Only PDF, TXT, MD and CSV files can be uploaded.');
  const size = Number(b.size) || 0;
  if (size <= 0 || size > MAX_FILE_BYTES) throw new HttpError(400, `Files must be smaller than ${Math.round(MAX_FILE_BYTES / 1048576)} MB.`);
  const base = filename.replace(/\.[^.]+$/, '');
  return {
    id: newId(), projectId, ownerId: user.id, ownerName: user.displayName,
    filename, ext, title: cleanTitle(base), section: guessSection(base), size,
    kind, docDate: parseDocDate(filename),
    ...(/^[0-9a-f]{64}$/.test(String(b.fileHash || '')) ? { fileHash: b.fileHash } : {}),
    pages: 0, parts: 0, ocrPages: 0, status: 'uploading', createdAt: Date.now(),
    ...extra,
  };
}

const chatForClient = (chat) => {
  const { pending, ...rest } = chat;
  return { ...rest, pending: pending ? { round: pending.round, events: pending.events } : null };
};

// ---- config ------------------------------------------------------------------------
route('GET', '/api/config', async ({ user }) => ({
  user: publicUser(user),
  models: CHAT_MODELS,
  defaultModel: defaultChatModel(),
  ocrModel: ocrModel(),
  hasApiKey: !!process.env.ANTHROPIC_API_KEY,
  partSize: PART_SIZE,
  maxFileBytes: MAX_FILE_BYTES,
}), { allowMustChange: true });

// ---- auth --------------------------------------------------------------------------
route('POST', '/api/auth/login', async ({ req, url }) => {
  const body = await readJson(req, 10_000);
  const name = normalizeUsername(body.username);
  if (!name || typeof body.password !== 'string' || !body.password) throw new HttpError(400, 'Enter your username and password.');
  await bootstrapAdmin();

  const now = Date.now();
  const fails = (await getFailures(name)) || { count: 0, last: 0, until: 0 };
  if (fails.until > now) throw new HttpError(429, 'Too many failed attempts. Try again in a few minutes.');

  const user = await getUserByName(name);
  if (!user) await burnPasswordCheck(body.password);
  const ok = !!user && !user.disabled && (await verifyPassword(body.password, user.passwordHash));
  if (!ok) {
    if (user) {
      fails.count = (now - fails.last > 15 * 60_000 ? 0 : fails.count) + 1;
      fails.last = now;
      if (fails.count >= 8) Object.assign(fails, { until: now + 10 * 60_000, count: 0 });
      await setFailures(name, fails);
    }
    throw new HttpError(401, user?.disabled ? 'This account is disabled. Ask an admin.' : 'Invalid username or password.');
  }
  if (fails.count || fails.until) await clearFailures(name);
  return json({ user: publicUser(user) }, 200, setSession(user, url));
}, { auth: false });

route('POST', '/api/auth/logout', async ({ url }) =>
  json({ ok: true }, 200, { 'set-cookie': sessionCookie(COOKIE_NAME, '', { maxAge: 0, secure: url.protocol === 'https:' }) }),
{ auth: false });

route('GET', '/api/auth/me', async ({ user }) => ({ user: publicUser(user) }), { allowMustChange: true });

route('POST', '/api/auth/password', async ({ req, user, url }) => {
  const { current, next } = await readJson(req, 10_000);
  if (!(await verifyPassword(String(current || ''), user.passwordHash))) throw new HttpError(400, 'Your current password is not correct.');
  validatePassword(next);
  user.passwordHash = await hashPassword(next);
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  user.mustChange = false;
  await saveUser(user);
  return json({ user: publicUser(user) }, 200, setSession(user, url));
}, { allowMustChange: true });

// ---- admin: users ------------------------------------------------------------------
route('GET', '/api/admin/users', async () => ({
  users: (await listUsers()).map(publicUser).sort((a, b) => a.username.localeCompare(b.username)),
}), { admin: true });

route('POST', '/api/admin/users', async ({ req }) => {
  const b = await readJson(req, 10_000);
  const username = normalizeUsername(b.username);
  validateUsername(username);
  validatePassword(b.password);
  if (await getUserByName(username)) throw new HttpError(409, 'That username is already taken.');
  const user = {
    id: newId(), username, displayName: clean(b.displayName, 60) || username,
    role: b.role === 'admin' ? 'admin' : 'member',
    passwordHash: await hashPassword(b.password), tokenVersion: 0, mustChange: true, createdAt: Date.now(),
  };
  await saveUser(user);
  return { user: publicUser(user) };
}, { admin: true });

route('PATCH', '/api/admin/users/:id', async ({ req, params, user: me }) => {
  const target = await getUser(params.id);
  if (!target) throw new HttpError(404, 'User not found.');
  const b = await readJson(req, 10_000);
  if (b.displayName !== undefined) target.displayName = clean(b.displayName, 60) || target.username;
  if (b.role !== undefined) {
    const role = b.role === 'admin' ? 'admin' : 'member';
    if (target.role === 'admin' && role !== 'admin' && (await activeAdminCount(target.id)) === 0) throw new HttpError(400, 'There must be at least one active admin.');
    target.role = role;
  }
  if (b.disabled !== undefined) {
    if (b.disabled && target.id === me.id) throw new HttpError(400, 'You cannot disable your own account.');
    if (b.disabled && target.role === 'admin' && (await activeAdminCount(target.id)) === 0) throw new HttpError(400, 'There must be at least one active admin.');
    target.disabled = !!b.disabled;
    target.tokenVersion = (target.tokenVersion || 0) + 1;
  }
  if (b.password) {
    validatePassword(b.password);
    target.passwordHash = await hashPassword(b.password);
    target.mustChange = true;
    target.tokenVersion = (target.tokenVersion || 0) + 1;
  }
  await saveUser(target);
  return { user: publicUser(target) };
}, { admin: true });

route('DELETE', '/api/admin/users/:id', async ({ params, user: me }) => {
  const target = await getUser(params.id);
  if (!target) throw new HttpError(404, 'User not found.');
  if (target.id === me.id) throw new HttpError(400, 'You cannot delete your own account.');
  if (target.role === 'admin' && (await activeAdminCount(target.id)) === 0) throw new HttpError(400, 'There must be at least one active admin.');
  await deleteUser(target);
  return { ok: true };
}, { admin: true });

// Rebuild search indexes from stored page text (use after a search-quality update).
route('POST', '/api/admin/reindex', async ({ req }) => {
  const b = await readJson(req, 10_000);
  const since = Number(b.since) || Date.now();
  const started = Date.now();
  const todo = (await listDocs({ readyOnly: true })).filter((d) => (d.indexedAt || 0) < since);
  let processed = 0;
  for (const doc of todo) {
    if (Date.now() - started > 35_000) break;
    const ix = await loadIndex(doc);
    if (!ix) continue;
    doc.indexedAt = Date.now();
    await saveIndex(doc, buildIndex(ix.pages));
    await saveDoc(doc);
    processed++;
  }
  return { since, processed, remaining: todo.length - processed };
}, { admin: true });

// ---- projects ----------------------------------------------------------------------
route('GET', '/api/projects', async ({ user }) => {
  const [all, docs] = await Promise.all([listProjects(), listDocs()]);
  const stats = new Map();
  for (const d of docs) {
    if (!isSpec(d)) continue;
    const s = stats.get(d.projectId) || { docCount: 0, pageCount: 0 };
    s.docCount++;
    s.pageCount += d.pages || 0;
    stats.set(d.projectId, s);
  }
  const visible = all
    .filter((p) => canAccessProject(user, p))
    .map((p) => ({ ...p, ...(stats.get(p.id) || { docCount: 0, pageCount: 0 }) }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return { projects: visible };
});

route('POST', '/api/projects', async ({ req, user }) => {
  const b = await readJson(req, 20_000);
  const name = clean(b.name, 80);
  if (!name) throw new HttpError(400, 'Give the project a name.');
  const project = {
    id: newId(), name, description: clean(b.description, 400), shared: b.shared === true,
    bidDate: dateField(b.bidDate), awardDate: dateField(b.awardDate), standards: [],
    ownerId: user.id, ownerName: user.displayName, createdAt: Date.now(), updatedAt: Date.now(),
  };
  await saveProject(project);
  return { project };
});

route('GET', '/api/projects/:id', async ({ user, params }) => {
  const project = await requireProject(user, params.id);
  const [documents, chats] = await Promise.all([listDocs({ projectId: project.id }), listChats(project.id)]);
  return {
    project, chats, standards: await pinsOf(project),
    documents: documents.map((d) => ({ ...d, kind: kindOf(d), enabled: d.enabled !== false })),
  };
});

route('PATCH', '/api/projects/:id', async ({ req, user, params }) => {
  const project = await requireProject(user, params.id, { owner: true });
  const b = await readJson(req, 20_000);
  if (b.name !== undefined) project.name = clean(b.name, 80) || project.name;
  if (b.description !== undefined) project.description = clean(b.description, 400);
  if (b.shared !== undefined) project.shared = b.shared === true;
  if (b.bidDate !== undefined) project.bidDate = dateField(b.bidDate);
  if (b.awardDate !== undefined) project.awardDate = dateField(b.awardDate);
  project.updatedAt = Date.now();
  await saveProject(project);
  return { project };
});

route('DELETE', '/api/projects/:id', async ({ user, params }) => {
  const project = await requireProject(user, params.id, { owner: true });
  await deleteProjectCascade(project);
  return { ok: true };
});

// ---- documents: upload pipeline -----------------------------------------------------
// 1 create -> 2 PUT parts (original file) -> 3 POST pages (extracted text) -> 4 finalize
route('POST', '/api/projects/:id/documents', async ({ req, user, params }) => {
  const project = await requireProject(user, params.id);
  const b = await readJson(req, 20_000);
  const kind = normalizeKind(b.kind);
  // The same file is never stored twice: say where it already is (the browser offers "add anyway" for another job's copy).
  if (b.force !== true) {
    const twin = await findDuplicate({ fileHash: b.fileHash, kind, projectId: project.id });
    if (twin) return { duplicate: await describeDoc(twin, project.id) };
  }
  const doc = makeUploadDoc(user, b, { projectId: project.id, kind });
  await saveDoc(doc);
  project.updatedAt = Date.now();
  await saveProject(project);
  return { doc, partSize: PART_SIZE };
});

async function ownUploadingDoc(user, id) {
  const doc = await requireDoc(id);
  if (doc.ownerId !== user.id) throw new HttpError(403, 'Only the uploader can add to this document.');
  if (doc.status !== 'uploading') throw new HttpError(409, 'This document is already finished.');
  return doc;
}

route('PUT', '/api/documents/:id/parts/:n', async ({ req, user, params }) => {
  const doc = await ownUploadingDoc(user, params.id);
  const n = Number(params.n);
  if (!Number.isInteger(n) || n < 0 || n > 5000) throw new HttpError(400, 'Bad part number.');
  const buf = Buffer.from(await req.arrayBuffer());
  if (!buf.length || buf.length > PART_SIZE + 1024) throw new HttpError(413, 'File slice is too large.');
  await putPart(doc.id, n, buf);
  return { ok: true, bytes: buf.length };
});

route('POST', '/api/documents/:id/pages', async ({ req, user, params }) => {
  const doc = await ownUploadingDoc(user, params.id);
  const b = await readJson(req);
  const batch = Number(b.batch);
  if (!Number.isInteger(batch) || batch < 0 || !Array.isArray(b.pages)) throw new HttpError(400, 'Bad page batch.');
  if (b.pages.length > MAX_PAGES_PER_BATCH) throw new HttpError(400, `Too many pages in one request (${b.pages.length}; the limit is ${MAX_PAGES_PER_BATCH}). Reload the page and try again.`);
  const pages = b.pages
    .map((x) => ({ p: Number(x.p), text: String(x.text || '').slice(0, 60_000), ...(x.ocr ? { ocr: true } : {}) }))
    .filter((x) => Number.isInteger(x.p) && x.p >= 1 && x.p <= 5000);
  await putTempPages(doc.id, batch, pages);
  return { ok: true, received: pages.length };
});

route('POST', '/api/documents/:id/finalize', async ({ req, user, params }) => {
  const doc = await ownUploadingDoc(user, params.id);
  const b = await readJson(req, 20_000);
  const { keys, pages } = await takeTempPages(doc.id);
  if (!pages.length) throw new HttpError(400, 'No text could be read from this file.');
  const unique = new Map(pages.map((p) => [p.p, p]));
  const built = buildIndex([...unique.values()].sort((a, z) => a.p - z.p));
  if (!built.chunks.length) throw new HttpError(400, 'No searchable text was found in this file.');
  const parts = await countParts(doc.id);
  if (parts !== Number(b.parts)) throw new HttpError(400, 'The upload is incomplete. Please try again.');

  if (b.title) doc.title = clean(b.title, 160) || doc.title;
  if (b.section !== undefined) doc.section = clean(b.section, 20);
  doc.pages = Math.max(Number(b.pageCount) || 0, ...built.pages.map((p) => p.p));
  doc.parts = parts;
  doc.ocrPages = Number(b.ocrPages) || built.pages.filter((p) => p.ocr).length;
  doc.contentHash = contentHashOf(built.pages);
  doc.status = 'ready';
  doc.indexedAt = Date.now();
  doc.indexVersion = built.v;

  const inLibrary = doc.projectId === LIBRARY_ID && doc.standardId;
  // Same words as a document already stored (the file bytes may differ, e.g. a re-saved PDF).
  if (b.force !== true) {
    const twin = await findDuplicate({ contentHash: doc.contentHash, kind: kindOf(doc), projectId: doc.projectId, standardId: inLibrary ? doc.standardId : null, selfId: doc.id });
    if (twin && inLibrary) {
      const replaced = await placeInRevision(doc.standardId, doc.targetRevisionId, twin);
      await clearTempPages(keys);
      await deleteDoc(doc);
      await pruneOrphans(doc.standardId);
      return { reused: docBrief(twin), replaced: replaced.length };
    }
    if (twin) return { duplicate: await describeDoc(twin, doc.projectId), doc: { id: doc.id } };
  }

  await saveIndex(doc, built);
  await clearTempPages(keys);
  let replaced = [];
  if (inLibrary) {
    const targetRev = doc.targetRevisionId;
    delete doc.targetRevisionId;
    await saveDoc(doc);
    const ids = await placeInRevision(doc.standardId, targetRev, doc);
    replaced = (await Promise.all(ids.map((id) => getDoc(id)))).filter(Boolean).map(docBrief);
    await pruneOrphans(doc.standardId);
  } else {
    await saveDoc(doc);
  }
  const proj = await getProject(doc.projectId);
  // Submittals and contract documents are private to their project, so they are never announced to the Hub.
  if (!isPrivateKind(kindOf(doc))) emit([makeEvent('document.created', docMeta(doc, proj?.name || ''), { actor: user, project: proj })]);
  // Every upload, whatever its kind, goes to the uploader's own memory in the Hub (if that is switched on).
  queueDocument(doc);
  return { doc, replaced };
});

route('POST', '/api/ocr', async ({ req }) => {
  const b = await readJson(req);
  const mediaType = b.mediaType === 'image/png' ? 'image/png' : 'image/jpeg';
  if (typeof b.image !== 'string' || b.image.length < 100 || b.image.length > 4_300_000) throw new HttpError(400, 'Bad image.');
  return { text: await ocrImage(b.image, mediaType) };
});

// ---- documents: reading --------------------------------------------------------------
route('GET', '/api/documents/:id', async ({ user, params }) => {
  const doc = await requireReadableDoc(user, params.id);
  const project = await getProject(doc.projectId);
  const lib = doc.standardId ? (await libraryLabels()).get(doc.id) : null;
  return { doc: { ...doc, projectName: lib?.label || project?.name || '', standardId: doc.standardId || undefined, revisions: lib?.revisions } };
});

route('GET', '/api/documents/:id/pages/:p', async ({ user, params }) => {
  const doc = await requireReadableDoc(user, params.id);
  if (doc.status !== 'ready') throw new HttpError(409, 'This document is still being processed.');
  const ix = await loadIndex(doc);
  const p = Number(params.p);
  const page = ix?.pages.find((x) => x.p === p);
  const project = await getProject(doc.projectId);
  const lib = doc.standardId ? (await libraryLabels()).get(doc.id) : null;
  return {
    p, total: doc.pages, text: page?.text || '', ocr: !!page?.ocr,
    doc: { id: doc.id, title: doc.title, section: doc.section, kind: kindOf(doc), filename: doc.filename, parts: doc.parts, ext: doc.ext, projectName: lib?.label || project?.name || '' },
  };
});

route('GET', '/api/documents/:id/parts/:n', async ({ user, params }) => {
  const doc = await requireReadableDoc(user, params.id);
  const buf = await getPart(doc.id, Number(params.n));
  if (!buf) throw new HttpError(404, 'File slice not found.');
  return new Response(buf, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'private, max-age=3600' } });
});

route('PATCH', '/api/documents/:id', async ({ req, user, params }) => {
  const doc = await requireDoc(params.id);
  const project = await getProject(doc.projectId);
  if (!(user.role === 'admin' || doc.ownerId === user.id || project?.ownerId === user.id)) throw new HttpError(403, 'You cannot edit this document.');
  const b = await readJson(req, 10_000);
  if (b.title !== undefined) doc.title = clean(b.title, 160) || doc.title;
  if (b.section !== undefined) doc.section = clean(b.section, 20);
  if (b.kind !== undefined) doc.kind = normalizeKind(b.kind);
  await saveDoc(doc);
  return { doc: { ...doc, kind: kindOf(doc) } };
});

// Check specs on or off for this project's chats, RFIs, submittal reviews and conflict scans.
// Anyone who can open the project may do this (it only changes what the project's own chats read,
// and is reversible). Body: { enabled: boolean, ids?: [docId], kind?: 'project' | 'other' }.
route('PATCH', '/api/projects/:id/documents', async ({ req, user, params }) => {
  const project = await requireProject(user, params.id);
  const b = await readJson(req, 20_000);
  if (typeof b.enabled !== 'boolean') throw new HttpError(400, 'Say whether the specs should be used.');
  const ids = Array.isArray(b.ids) ? new Set(b.ids.map(String)) : null;
  const kind = b.kind === 'project' || b.kind === 'other' ? b.kind : null;
  if (!ids && !kind) throw new HttpError(400, 'Choose which specs to change.');
  const changed = [];
  for (const d of await listDocs({ projectId: project.id, specsOnly: true })) {
    if (ids && !ids.has(d.id)) continue;
    if (kind && kindOf(d) !== kind) continue;
    if ((d.enabled !== false) === b.enabled) continue;
    d.enabled = b.enabled;
    await saveDoc(d);
    changed.push(d.id);
  }
  return { enabled: b.enabled, changed };
});

route('DELETE', '/api/documents/:id', async ({ user, params }) => {
  const doc = await requireDoc(params.id);
  if (doc.standardId && doc.status === 'ready') throw new HttpError(409, 'This file belongs to a Library standard. Remove it from the revision on the Library page.');
  const project = await getProject(doc.projectId);
  if (!(user.role === 'admin' || doc.ownerId === user.id || project?.ownerId === user.id)) throw new HttpError(403, 'You cannot delete this document.');
  await deleteDoc(doc);
  return { ok: true };
});

// ---- archive (every ready document, whatever project it lives in) ---------------------
// For documents that live in the Library: which standard and revisions they belong to.
async function libraryLabels() {
  const out = new Map();
  for (const std of await listStandards()) {
    for (const rev of std.revisions) {
      for (const id of rev.docIds) {
        const cur = out.get(id) || { standardId: std.id, standardName: std.name, label: `Library: ${std.name}`, revisions: [] };
        cur.revisions.push({ id: rev.id, date: rev.date, label: revisionLabel(rev) });
        out.set(id, cur);
      }
    }
  }
  for (const v of out.values()) v.revisions.sort((a, z) => a.date.localeCompare(z.date));
  return out;
}

/**
 * Documents with exactly the same words are shown once in archive searches (the Library copy first, then the oldest).
 * Returns the documents to search and, for each kept one, where its other copies are.
 */
function collapseTwins(docs) {
  const rank = (d) => (d.projectId === LIBRARY_ID ? 0 : 1e15) + (d.createdAt || 0);
  const best = new Map();
  for (const d of docs) {
    if (!d.contentHash) continue;
    const cur = best.get(d.contentHash);
    if (!cur || rank(d) < rank(cur)) best.set(d.contentHash, d);
  }
  const twins = new Map();
  for (const d of docs) {
    const rep = d.contentHash ? best.get(d.contentHash) : null;
    if (rep && rep !== d) twins.set(rep.id, [...(twins.get(rep.id) || []), d]);
  }
  return { kept: docs.filter((d) => !d.contentHash || best.get(d.contentHash) === d), twins, best };
}

route('GET', '/api/archive/documents', async () => {
  const [docs, projects, lib] = await Promise.all([listDocs({ readyOnly: true, specsOnly: true }), listProjects(), libraryLabels()]);
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const { twins } = collapseTwins(docs);
  const whereOf = (d) => lib.get(d.id)?.label || names.get(d.projectId) || 'Removed project';
  return {
    documents: docs.map((d) => {
      const l = lib.get(d.id);
      return {
        ...(twins.has(d.id) ? { alsoIn: [...new Set(twins.get(d.id).map(whereOf))] } : {}),
        id: d.id, title: d.title, section: d.section, filename: d.filename, pages: d.pages, ocrPages: d.ocrPages, kind: kindOf(d),
        projectId: d.projectId, projectName: l ? l.label : names.get(d.projectId) || '', ownerName: d.ownerName, createdAt: d.createdAt,
        docDate: d.docDate || '', ...(l ? { standardId: l.standardId, standardName: l.standardName, revisions: l.revisions } : {}),
      };
    }),
  };
});

route('GET', '/api/archive/search', async ({ url }) => {
  const q = clean(url.searchParams.get('q'), 300);
  if (!q) return { results: [], searched: 0 };
  const limit = Math.min(30, Math.max(1, Number(url.searchParams.get('limit')) || 20));
  const projectFilter = url.searchParams.get('project');
  const kindParam = url.searchParams.get('kind');
  const kindFilter = kindParam === 'project' || kindParam === 'other' ? kindParam : null;
  const [docs, projects, lib] = await Promise.all([
    listDocs({ readyOnly: true, specsOnly: true, projectId: projectFilter || null, kind: kindFilter }), listProjects(), libraryLabels(),
  ]);
  const names = new Map(projects.map((p) => [p.id, p.name]));
  // the same file stored in several places is searched once (unless the search is limited to one project)
  const { kept, twins } = projectFilter ? { kept: docs, twins: new Map() } : collapseTwins(docs);
  const whereOf = (d) => lib.get(d.id)?.label || names.get(d.projectId) || 'Removed project';
  const bundles = await loadBundles(kept);
  const hits = searchBundles(bundles, q, { k: limit });
  return {
    searched: kept.length,
    results: hits.map((h) => {
      const l = lib.get(h.doc.id);
      return {
        ...(twins.has(h.doc.id) ? { alsoIn: [...new Set(twins.get(h.doc.id).map(whereOf))] } : {}),
        docId: h.doc.id, title: h.doc.title, section: h.doc.section, projectId: h.doc.projectId, kind: kindOf(h.doc),
        projectName: l ? l.label : names.get(h.doc.projectId) || '', page: h.p, score: Math.round(h.score * 100) / 100,
        snippet: excerpt(h.text, q, 420), ...(l ? { revisionDates: l.revisions.map((r) => r.date) } : {}),
      };
    }),
  };
});

// ---- chats ----------------------------------------------------------------------------
const MODE_TITLE = { chat: 'New chat', submittal_review: 'Submittal review', rfi: 'New RFI', conflict_scan: 'Conflict scan' };

// Opening message for the guided modes. The browser sends it automatically when the chat opens.
function startTextFor(mode, subject, notes) {
  const n = notes ? `\n\nNotes from me: ${notes}` : '';
  if (mode === 'submittal_review') {
    return `Pre-review this submittal before it goes to the GC/CM: "${subject.title}". Check it against the project specs and any other specs, flag conflicts between them, and check company history for precedent.${n}`;
  }
  if (mode === 'rfi') return `Help me with this RFI.${n || '\n\nNotes from me: (none)'}`;
  if (mode === 'conflict_scan') {
    return `Scan for conflicts between the other specs and the project specs. ${notes ? `Focus: ${notes}` : 'Focus: everything, highest-risk topics first.'}`;
  }
  return '';
}

route('POST', '/api/projects/:id/chats', async ({ req, user, params }) => {
  const project = await requireProject(user, params.id);
  const b = await readJson(req, 20_000);
  const mode = MODES.includes(b.mode) ? b.mode : 'chat';
  let subject = null;
  if (mode === 'submittal_review') {
    subject = await getDoc(String(b.docId || ''));
    if (!subject || subject.projectId !== project.id || kindOf(subject) !== 'submittal') throw new HttpError(400, 'Choose a submittal from this project to review.');
    if (subject.status !== 'ready') throw new HttpError(409, 'That submittal is still being processed.');
  }
  const notes = clean(b.notes, 4000);
  if (mode === 'rfi' && !notes && !b.startText) throw new HttpError(400, 'Describe the issue (or paste a draft RFI).');
  // The browser sends startText as the first message as soon as the chat opens. Plain chats use it
  // when a question is typed on the project's chat page before any chat exists.
  const startText = (typeof b.startText === 'string' && b.startText.trim() ? b.startText.trim() : startTextFor(mode, subject, notes)).slice(0, MAX_USER_MESSAGE);
  const chat = {
    id: newId(), projectId: project.id, userId: user.id, userName: user.displayName,
    title: clean(b.title, 70) || (subject ? `Review: ${subject.title}`.slice(0, 70) : MODE_TITLE[mode]),
    mode, ...(subject ? { subjectDocId: subject.id } : {}), ...(startText ? { startText } : {}),
    // Guided modes work from this project's own documents; company history is searched either way.
    useArchive: mode === 'chat' ? b.useArchive !== false : b.useArchive === true,
    model: CHAT_MODELS[b.model] ? b.model : defaultChatModel(),
    messages: [], pending: null, createdAt: Date.now(),
  };
  await saveChat(chat);
  return { chat: chatForClient(chat) };
});

route('GET', '/api/chats/:id', async ({ user, params }) => {
  const { chat } = await requireChat(user, params.id);
  return { chat: chatForClient(chat) };
});

route('PATCH', '/api/chats/:id', async ({ req, user, params }) => {
  const { chat } = await requireChat(user, params.id);
  const b = await readJson(req, 10_000);
  if (b.title !== undefined) chat.title = clean(b.title, 70) || chat.title;
  if (b.useArchive !== undefined) chat.useArchive = b.useArchive === true;
  if (CHAT_MODELS[b.model]) chat.model = b.model;
  await saveChat(chat);
  return { chat: chatForClient(chat) };
});

route('DELETE', '/api/chats/:id', async ({ user, params }) => {
  const { chat } = await requireChat(user, params.id);
  await deleteChat(chat.id, chat.projectId);
  return { ok: true };
});

// One round of the agent loop. Send {text} to ask a question; send {} to continue.
route('POST', '/api/chats/:id/turn', async ({ req, user, params }) => {
  const { chat, project } = await requireChat(user, params.id);
  const b = await readJson(req, 40_000);
  const text = typeof b.text === 'string' ? b.text.trim() : '';
  if (text.length > MAX_USER_MESSAGE) throw new HttpError(400, 'That question is too long.');
  if (b.useArchive !== undefined) chat.useArchive = b.useArchive === true;
  if (CHAT_MODELS[b.model]) chat.model = b.model;
  if (!text && !chat.pending) throw new HttpError(400, 'Type a question first.');
  const result = await advanceTurn(chat, { text });
  // A finished answer sends the chat to the Tech Hub, if that is switched on. A chat goes under the person who started
  // it, so when someone else adds to it in a shared project, the Hub's copy is left alone until its owner next uses it.
  if (result.done && chat.userId === user.id) queueChat(chat, user, project);
  return { ...result, chat: { id: chat.id, title: chat.title } };
});

// ---- library (company standards with dated revisions) and pinned standards -----------------------
registerLibraryRoutes({ route, readJson, clean, requireProject, makeUploadDoc, partSize: PART_SIZE });

// ---- history (company-wide log of questions, reviews and RFIs) ---------------------------------
const statusParam = (v) => (v && OUTCOME_STATUSES.includes(v) ? v : null);
const typeParam = (v) => (v && HISTORY_TYPES.includes(v) ? v : null);

route('GET', '/api/history', async ({ url }) => {
  const q = clean(url.searchParams.get('q'), 300);
  const opts = {
    type: typeParam(url.searchParams.get('type')), status: statusParam(url.searchParams.get('status')),
    projectId: url.searchParams.get('project') || null,
    limit: Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50)),
  };
  if (q) {
    const hits = await searchHistory(q, opts);
    return { q, entries: hits.map((h) => ({ ...entryForClient(h.entry), score: Math.round(h.score * 100) / 100, snippet: h.snippet })) };
  }
  return { entries: (await listEntries(opts)).map((e) => entryForClient(e)) };
});

route('GET', '/api/history/:projectId/:id', async ({ params }) => {
  const e = await getEntry(params.projectId, params.id);
  if (!e) throw new HttpError(404, 'History entry not found.');
  return { entry: entryForClient(e, { full: true }) };
});

route('PATCH', '/api/history/:projectId/:id', async ({ req, user, params }) => {
  const project = await getProject(params.projectId);
  if (project ? !canAccessProject(user, project) : user.role !== 'admin') throw new HttpError(403, 'You do not have access to this entry.');
  const b = await readJson(req, 10_000);
  const updated = await updateEntry(params.projectId, params.id, {
    ...(b.outcome !== undefined ? { outcome: b.outcome } : {}),
    ...(b.outcomeStatus !== undefined ? { outcomeStatus: b.outcomeStatus } : {}),
    ...(b.title !== undefined ? { title: b.title } : {}),
  }, { user });
  if (!updated) throw new HttpError(404, 'History entry not found.');
  return { entry: entryForClient(updated, { full: true }) };
});

route('DELETE', '/api/history/:projectId/:id', async ({ user, params }) => {
  const e = await getEntry(params.projectId, params.id);
  if (!e) throw new HttpError(404, 'History entry not found.');
  const project = await getProject(params.projectId);
  if (!(user.role === 'admin' || e.userId === user.id || project?.ownerId === user.id)) throw new HttpError(403, 'Only the author, the project owner or an admin can delete this entry.');
  await deleteEntry(params.projectId, params.id);
  return { ok: true };
});

// ---- Tech Hub feed (admin) --------------------------------------------------------------------
route('GET', '/api/admin/hub', async () => {
  const configured = feedConfigured();
  let host = '';
  try { host = configured ? new URL(process.env.HUB_FEED_URL).host : ''; } catch {}
  return { configured, host, problem: configured ? '' : feedProblem(), status: await getFeedStatus() };
}, { admin: true });

route('POST', '/api/admin/hub/test', async ({ user }) => {
  const r = await sendBatch([makeEvent('hub.test', { id: newId(), message: 'Test event from Spec Deep Search' }, { actor: user })]);
  return { ...r, status: await getFeedStatus() };
}, { admin: true });

// Send everything that already exists (document details and history) to the Hub, in slices.
route('POST', '/api/admin/hub/backfill', async ({ req, user }) => {
  if (!feedConfigured()) throw new HttpError(400, 'The Hub feed is not configured. Set HUB_FEED_URL and HUB_API_KEY first.');
  const b = await readJson(req, 10_000);
  const [docs, projects, entries] = await Promise.all([listDocs({ readyOnly: true }), listProjects(), everyEntry()]);
  const names = new Map(projects.map((p) => [p.id, p]));
  const all = [
    ...docs.filter((d) => !isPrivateKind(kindOf(d))).map((d) => makeEvent('document.created', docMeta(d, names.get(d.projectId)?.name || ''), { actor: null, project: names.get(d.projectId) || null, at: d.createdAt })),
    ...entries.map((e) => makeEvent('history.created', e, { project: { id: e.projectId, name: e.projectName }, at: e.createdAt })),
  ];
  let offset = Math.max(0, Number(b.offset) || 0);
  const started = Date.now();
  let sent = 0;
  while (offset < all.length && Date.now() - started < 35_000) {
    const slice = all.slice(offset, offset + 25);
    const r = await sendBatch(slice, { timeoutMs: 8000 });
    if (!r.ok) return { ok: false, error: r.error, total: all.length, offset, sent };
    offset += slice.length;
    sent += slice.length;
  }
  return { ok: true, total: all.length, offset, sent, done: offset >= all.length };
}, { admin: true });

// ---- Chats copied to the Tech Hub (admin) -------------------------------------------------------
route('GET', '/api/admin/hub-chats', async () => {
  const cfg = hubChatConfig();
  return { configured: !!cfg, host: cfg?.host || '', source: cfg?.source || '', status: await getHubChatStatus(), map: await getHubChatMap() };
}, { admin: true });

// Say which Hub username belongs to a person here, for people whose usernames differ. An empty name clears it.
route('PUT', '/api/admin/hub-chats/map', async ({ req }) => {
  const b = await readJson(req, 10_000);
  const username = normalizeUsername(b.username);
  if (!username || !(await getUserByName(username))) throw new HttpError(404, 'There is no one here with that username.');
  const hubUsername = String(b.hubUsername || '').trim();
  // A Hub username can be a short name or an email address, so letters, numbers and . _ - @ + are all fine.
  if (hubUsername && !/^[A-Za-z0-9._@+-]{2,100}$/.test(hubUsername)) throw new HttpError(400, 'A Hub username is letters and numbers, with dots, dashes, underscores, + or @ (no spaces).');
  await setHubChatName(username, hubUsername);
  return { ok: true, map: await getHubChatMap() };
}, { admin: true });

// Sends every chat that already exists, in slices, so chats from before this was switched on reach the Hub too.
route('POST', '/api/admin/hub-chats/backfill', async ({ req }) => {
  if (!hubChatsConfigured()) throw new HttpError(400, 'Sending chats to the Hub is not configured. Set HUB_ORIGIN and CHAT_IMPORT_KEY first.');
  const b = await readJson(req, 10_000);
  const projects = await listProjects();
  const metas = [];
  for (const p of projects) for (const c of await listChats(p.id)) metas.push({ id: c.id, createdAt: c.createdAt || 0, project: p });
  metas.sort((a, c) => a.createdAt - c.createdAt || a.id.localeCompare(c.id));
  let offset = Math.max(0, Number(b.offset) || 0);
  const started = Date.now();
  let sent = 0;
  let skipped = 0;
  const skippedNames = new Set();
  while (offset < metas.length && Date.now() - started < 30_000) {
    const m = metas[offset];
    const chat = await getChat(m.id);
    const owner = chat ? await getUser(chat.userId) : null;
    if (!chat || !owner) { skipped += 1; offset += 1; continue; }
    const r = await sendChat(chat, owner, m.project, { timeoutMs: 8000 });
    if (!r.ok && !r.skipped) return { ok: false, error: r.error, total: metas.length, offset, sent, skipped, skippedNames: [...skippedNames] };
    if (r.skipped) { skipped += 1; skippedNames.add(r.username); } else sent += 1;
    offset += 1;
  }
  return { ok: true, total: metas.length, offset, sent, skipped, skippedNames: [...skippedNames], done: offset >= metas.length };
}, { admin: true });

// ---- Documents copied to the Tech Hub (admin) --------------------------------------------------
route('GET', '/api/admin/hub-docs', async () => ({ configured: hubChatsConfigured(), ...(hubChatsConfigured() ? await docStatus() : {}) }), { admin: true });

// Sends what is missing or changed, for about 8 seconds at a time. The Admin page calls it again until nothing is left.
route('POST', '/api/admin/hub-docs/sync', async () => {
  if (!hubChatsConfigured()) throw new HttpError(400, 'Sending to the Hub is not configured. Set HUB_ORIGIN and CHAT_IMPORT_KEY first.');
  return { ok: true, ...(await syncDocuments({ budgetMs: 8000 })) };
}, { admin: true });

// ---- entry point -----------------------------------------------------------------------
export default async (req) => {
  try {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const route_ = routes.find((r) => r.method === req.method && r.re.test(path));
    if (!route_) {
      const known = routes.some((r) => r.re.test(path));
      throw new HttpError(known ? 405 : 404, known ? 'Method not allowed.' : 'Not found.');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.get('x-sds') !== '1') {
      throw new HttpError(403, 'Missing request header.');
    }

    let user = null;
    if (route_.auth) {
      user = await authenticate(req);
      if (!user) throw new HttpError(401, 'Please sign in.');
      if (user.mustChange && !route_.allowMustChange) throw new HttpError(403, 'password_change_required');
      if (route_.admin && user.role !== 'admin') throw new HttpError(403, 'Admins only.');
    }

    const m = route_.re.exec(path);
    const params = Object.fromEntries(route_.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    const out = await route_.handler({ req, url, params, user });
    return out instanceof Response ? out : json(out);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error('Unhandled API error:', e);
    return json({ error: 'Something went wrong on the server.' }, 500);
  } finally {
    await flushFeed(); // let any Hub feed events finish before the function stops (never throws)
    await flushHubChats(); // and any chat being copied to the Hub
    await flushHubDocs(); // and any document
  }
};
