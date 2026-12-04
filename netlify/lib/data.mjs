// All persistence lives here. Stores (Netlify Blobs names):
//   sds-users     u/<id> -> user          n/<username> -> id
//   sds-projects  p/<id> -> project
//   sds-docs      d/<id> -> document metadata
//   sds-index     c/<docId> -> { pages, chunks }   tmp/<docId>/<batch> -> pages awaiting finalize
//   sds-files     <docId>/<n> -> original file, split into parts
//   sds-chats     c/<id> -> full chat     m/<projectId>/<id> -> chat summary
//   sds-auth      fail/<username> -> login throttle
import { openStore } from './store.mjs';
import { pool } from './http.mjs';

const users = () => openStore('sds-users');
const projects = () => openStore('sds-projects');
const docs = () => openStore('sds-docs');
const index = () => openStore('sds-index');
const files = () => openStore('sds-files');
const chats = () => openStore('sds-chats');
const authStore = () => openStore('sds-auth');

async function getAll(store, prefix, limit = 12) {
  const keys = await store.keys(prefix);
  const items = await pool(keys, limit, (k) => store.getJSON(k));
  return items.filter(Boolean);
}

// ---- users ------------------------------------------------------------------
export const getUser = (id) => users().getJSON(`u/${id}`);
export async function getUserByName(name) {
  const id = await users().getJSON(`n/${name}`);
  return id ? getUser(id) : null;
}
export const listUsers = () => getAll(users(), 'u/');
export async function saveUser(u) {
  const s = users();
  await s.setJSON(`u/${u.id}`, u);
  await s.setJSON(`n/${u.username}`, u.id);
}
export async function deleteUser(u) {
  const s = users();
  await s.delete(`u/${u.id}`);
  await s.delete(`n/${u.username}`);
}
export async function userCount() {
  return (await users().keys('u/')).length;
}

// ---- login throttle -----------------------------------------------------------
export const getFailures = (name) => authStore().getJSON(`fail/${name}`);
export const setFailures = (name, v) => authStore().setJSON(`fail/${name}`, v);
export const clearFailures = (name) => authStore().delete(`fail/${name}`);

// ---- projects -----------------------------------------------------------------
export const getProject = (id) => projects().getJSON(`p/${id}`);
export const listProjects = () => getAll(projects(), 'p/');
export const saveProject = (p) => projects().setJSON(`p/${p.id}`, p);

export function canAccessProject(user, project) {
  return !!project && (user.role === 'admin' || project.ownerId === user.id || project.shared === true);
}

export async function deleteProjectCascade(project) {
  for (const d of await listDocs({ projectId: project.id })) await deleteDoc(d);
  for (const c of await listChats(project.id)) await deleteChat(c.id, project.id);
  await projects().delete(`p/${project.id}`);
}

// ---- documents ----------------------------------------------------------------
export const getDoc = (id) => docs().getJSON(`d/${id}`);
export const saveDoc = (d) => docs().setJSON(`d/${d.id}`, d);

// Every document is either a "project" spec (the job's own contract specifications) or an
// "other" spec (reference material: owner design standards, company guidelines, and so on).
// Documents saved before this field existed count as project specs.
export const DOC_KINDS = ['project', 'other'];
export const kindOf = (d) => (d && d.kind === 'other' ? 'other' : 'project');
export const normalizeKind = (k) => (DOC_KINDS.includes(k) ? k : 'project');

export async function listDocs({ projectId = null, readyOnly = false, kind = null } = {}) {
  let all = await getAll(docs(), 'd/');
  if (projectId) all = all.filter((d) => d.projectId === projectId);
  if (readyOnly) all = all.filter((d) => d.status === 'ready');
  if (kind) all = all.filter((d) => kindOf(d) === kind);
  return all.sort((a, b) => String(a.title).localeCompare(String(b.title), undefined, { numeric: true }));
}

export async function deleteDoc(doc) {
  await docs().delete(`d/${doc.id}`);
  await index().delete(`c/${doc.id}`);
  for (const k of await index().keys(`tmp/${doc.id}/`)) await index().delete(k);
  for (const k of await files().keys(`${doc.id}/`)) await files().delete(k);
  indexCache.delete(doc.id);
}

// parts of the original upload
export const putPart = (docId, n, buf) => files().setBuffer(`${docId}/${n}`, buf);
export const getPart = (docId, n) => files().getBuffer(`${docId}/${n}`);
export const countParts = async (docId) => (await files().keys(`${docId}/`)).length;

// ---- search index ---------------------------------------------------------------
const indexCache = new Map(); // docId -> { stamp, data }  (lives as long as the warm function instance)

export const putTempPages = (docId, batch, pages) => index().setJSON(`tmp/${docId}/${String(batch).padStart(5, '0')}`, pages);
export async function takeTempPages(docId) {
  const s = index();
  const keys = (await s.keys(`tmp/${docId}/`)).sort();
  const batches = await pool(keys, 8, (k) => s.getJSON(k));
  return { keys, pages: batches.flat().filter(Boolean) };
}
export async function clearTempPages(keys) {
  const s = index();
  for (const k of keys) await s.delete(k);
}

export async function saveIndex(doc, built) {
  await index().setJSON(`c/${doc.id}`, built);
  indexCache.set(doc.id, { stamp: doc.indexedAt, data: built });
}

export async function loadIndex(doc) {
  const hit = indexCache.get(doc.id);
  if (hit && hit.stamp === doc.indexedAt) return hit.data;
  const data = await index().getJSON(`c/${doc.id}`);
  if (data) indexCache.set(doc.id, { stamp: doc.indexedAt, data });
  return data;
}

export async function loadBundles(docList) {
  const out = await pool(docList, 8, async (doc) => {
    const ix = await loadIndex(doc);
    return ix ? { doc, index: ix } : null;
  });
  return out.filter(Boolean);
}

// ---- chats --------------------------------------------------------------------------
export const getChat = (id) => chats().getJSON(`c/${id}`);

export async function saveChat(chat) {
  chat.updatedAt = Date.now();
  const s = chats();
  await s.setJSON(`c/${chat.id}`, chat);
  await s.setJSON(`m/${chat.projectId}/${chat.id}`, {
    id: chat.id,
    projectId: chat.projectId,
    title: chat.title,
    userId: chat.userId,
    userName: chat.userName,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    messageCount: chat.messages.length,
  });
}

export async function listChats(projectId) {
  const all = await getAll(chats(), `m/${projectId}/`);
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function deleteChat(id, projectId) {
  await chats().delete(`c/${id}`);
  await chats().delete(`m/${projectId}/${id}`);
}
