// Single API function: every /api/* request lands here (see config.path below).
import {
  COOKIE_NAME, burnPasswordCheck, hashPassword, makeSessionToken, normalizeUsername, publicUser,
  readSessionToken, validatePassword, validateUsername, verifyPassword, verifySession,
} from '../lib/auth.mjs';
import { CHAT_MODELS, defaultChatModel, ocrImage, ocrModel } from '../lib/claude.mjs';
import {
  canAccessProject, clearFailures, clearTempPages, countParts, deleteChat, deleteDoc, deleteProjectCascade,
  deleteUser, kindOf, normalizeKind, getChat, getDoc, getFailures, getPart, getProject, getUser, getUserByName, listChats, listDocs,
  listProjects, listUsers, loadBundles, loadIndex, putPart, putTempPages, saveChat, saveDoc, saveIndex,
  saveProject, saveUser, setFailures, takeTempPages, userCount,
} from '../lib/data.mjs';
import { advanceTurn } from '../lib/agent.mjs';
import { HttpError, json, newId, readJson, sessionCookie } from '../lib/http.mjs';
import { buildIndex, excerpt, searchBundles } from '../lib/search.mjs';

export const config = { path: ['/api', '/api/*'] };

const PART_SIZE = 3_000_000; // original files are uploaded in slices this big (functions accept ~4.5 MB bodies)
const MAX_FILE_BYTES = 200 * 1024 * 1024;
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

function guessSection(base) {
  const m = base.match(/^\s*(\d{2})[\s._-]*(\d{2})[\s._-]*(\d{2})(?!\d)/);
  return m ? `${m[1]} ${m[2]} ${m[3]}` : '';
}

function cleanTitle(base) {
  return clean(base.replace(/_/g, ' ').replace(/\s+\d{2}\s\d{2}\s\d{2}$/, '').replace(/\s+\d{8}(\s+(final|new))*$/i, ''), 160) || 'Untitled';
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
    ownerId: user.id, ownerName: user.displayName, createdAt: Date.now(), updatedAt: Date.now(),
  };
  await saveProject(project);
  return { project };
});

route('GET', '/api/projects/:id', async ({ user, params }) => {
  const project = await requireProject(user, params.id);
  const [documents, chats] = await Promise.all([listDocs({ projectId: project.id }), listChats(project.id)]);
  return { project, documents: documents.map((d) => ({ ...d, kind: kindOf(d) })), chats };
});

route('PATCH', '/api/projects/:id', async ({ req, user, params }) => {
  const project = await requireProject(user, params.id, { owner: true });
  const b = await readJson(req, 20_000);
  if (b.name !== undefined) project.name = clean(b.name, 80) || project.name;
  if (b.description !== undefined) project.description = clean(b.description, 400);
  if (b.shared !== undefined) project.shared = b.shared === true;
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
  const filename = clean(b.filename, 200);
  const ext = (filename.match(/\.[^.]+$/) || [''])[0].toLowerCase();
  if (!ALLOWED_EXT.includes(ext)) throw new HttpError(400, 'Only PDF, TXT, MD and CSV files can be uploaded.');
  const size = Number(b.size) || 0;
  if (size <= 0 || size > MAX_FILE_BYTES) throw new HttpError(400, `Files must be smaller than ${Math.round(MAX_FILE_BYTES / 1048576)} MB.`);
  const base = filename.replace(/\.[^.]+$/, '');
  const doc = {
    id: newId(), projectId: project.id, ownerId: user.id, ownerName: user.displayName,
    filename, ext, title: cleanTitle(base), section: guessSection(base), size,
    kind: normalizeKind(b.kind),
    pages: 0, parts: 0, ocrPages: 0, status: 'uploading', createdAt: Date.now(),
  };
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
  if (!Number.isInteger(batch) || batch < 0 || !Array.isArray(b.pages) || b.pages.length > 400) throw new HttpError(400, 'Bad page batch.');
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
  doc.status = 'ready';
  doc.indexedAt = Date.now();
  doc.indexVersion = built.v;
  await saveIndex(doc, built);
  await saveDoc(doc);
  await clearTempPages(keys);
  return { doc };
});

route('POST', '/api/ocr', async ({ req }) => {
  const b = await readJson(req);
  const mediaType = b.mediaType === 'image/png' ? 'image/png' : 'image/jpeg';
  if (typeof b.image !== 'string' || b.image.length < 100 || b.image.length > 4_300_000) throw new HttpError(400, 'Bad image.');
  return { text: await ocrImage(b.image, mediaType) };
});

// ---- documents: reading --------------------------------------------------------------
route('GET', '/api/documents/:id', async ({ params }) => {
  const doc = await requireDoc(params.id);
  const project = await getProject(doc.projectId);
  return { doc: { ...doc, projectName: project?.name || '' } };
});

route('GET', '/api/documents/:id/pages/:p', async ({ params }) => {
  const doc = await requireDoc(params.id);
  if (doc.status !== 'ready') throw new HttpError(409, 'This document is still being processed.');
  const ix = await loadIndex(doc);
  const p = Number(params.p);
  const page = ix?.pages.find((x) => x.p === p);
  const project = await getProject(doc.projectId);
  return {
    p, total: doc.pages, text: page?.text || '', ocr: !!page?.ocr,
    doc: { id: doc.id, title: doc.title, section: doc.section, kind: kindOf(doc), filename: doc.filename, parts: doc.parts, ext: doc.ext, projectName: project?.name || '' },
  };
});

route('GET', '/api/documents/:id/parts/:n', async ({ params }) => {
  const doc = await requireDoc(params.id);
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

route('DELETE', '/api/documents/:id', async ({ user, params }) => {
  const doc = await requireDoc(params.id);
  const project = await getProject(doc.projectId);
  if (!(user.role === 'admin' || doc.ownerId === user.id || project?.ownerId === user.id)) throw new HttpError(403, 'You cannot delete this document.');
  await deleteDoc(doc);
  return { ok: true };
});

// ---- archive (every ready document, whatever project it lives in) ---------------------
route('GET', '/api/archive/documents', async () => {
  const [docs, projects] = await Promise.all([listDocs({ readyOnly: true }), listProjects()]);
  const names = new Map(projects.map((p) => [p.id, p.name]));
  return {
    documents: docs.map((d) => ({
      id: d.id, title: d.title, section: d.section, filename: d.filename, pages: d.pages, ocrPages: d.ocrPages, kind: kindOf(d),
      projectId: d.projectId, projectName: names.get(d.projectId) || '', ownerName: d.ownerName, createdAt: d.createdAt,
    })),
  };
});

route('GET', '/api/archive/search', async ({ url }) => {
  const q = clean(url.searchParams.get('q'), 300);
  if (!q) return { results: [], searched: 0 };
  const limit = Math.min(30, Math.max(1, Number(url.searchParams.get('limit')) || 20));
  const projectFilter = url.searchParams.get('project');
  const kindParam = url.searchParams.get('kind');
  const kindFilter = kindParam === 'project' || kindParam === 'other' ? kindParam : null;
  const [docs, projects] = await Promise.all([listDocs({ readyOnly: true, projectId: projectFilter || null, kind: kindFilter }), listProjects()]);
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const bundles = await loadBundles(docs);
  const hits = searchBundles(bundles, q, { k: limit });
  return {
    searched: docs.length,
    results: hits.map((h) => ({
      docId: h.doc.id, title: h.doc.title, section: h.doc.section, projectId: h.doc.projectId, kind: kindOf(h.doc),
      projectName: names.get(h.doc.projectId) || '', page: h.p, score: Math.round(h.score * 100) / 100,
      snippet: excerpt(h.text, q, 420),
    })),
  };
});

// ---- chats ----------------------------------------------------------------------------
route('POST', '/api/projects/:id/chats', async ({ req, user, params }) => {
  const project = await requireProject(user, params.id);
  const b = await readJson(req, 10_000);
  const chat = {
    id: newId(), projectId: project.id, userId: user.id, userName: user.displayName,
    title: clean(b.title, 70) || 'New chat', useArchive: b.useArchive !== false,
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
  const { chat } = await requireChat(user, params.id);
  const b = await readJson(req, 40_000);
  const text = typeof b.text === 'string' ? b.text.trim() : '';
  if (text.length > MAX_USER_MESSAGE) throw new HttpError(400, 'That question is too long.');
  if (b.useArchive !== undefined) chat.useArchive = b.useArchive === true;
  if (CHAT_MODELS[b.model]) chat.model = b.model;
  if (!text && !chat.pending) throw new HttpError(400, 'Type a question first.');
  const result = await advanceTurn(chat, { text });
  return { ...result, chat: { id: chat.id, title: chat.title } };
});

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
  }
};
