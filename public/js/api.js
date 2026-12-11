// Thin wrapper around fetch for the /api functions.

async function request(method, path, { body, raw, signal } = {}) {
  const headers = { 'x-sds': '1' };
  let payload;
  if (raw !== undefined) {
    payload = raw;
    headers['content-type'] = 'application/octet-stream';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  let res;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: payload, credentials: 'same-origin', signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error('Could not reach the server. Check your connection and try again.');
  }
  const isJson = (res.headers.get('content-type') || '').includes('json');
  const data = isJson ? await res.json().catch(() => ({})) : await res.arrayBuffer();
  if (!res.ok) {
    const err = new Error((isJson && data.error) || `Request failed (${res.status})`);
    err.status = res.status;
    if (res.status === 401 && path !== '/auth/login') window.dispatchEvent(new CustomEvent('sds:signed-out'));
    if (res.status === 403 && data.error === 'password_change_required') window.dispatchEvent(new CustomEvent('sds:password-change'));
    throw err;
  }
  return data;
}

const enc = encodeURIComponent;

export const api = {
  config: () => request('GET', '/config'),
  me: () => request('GET', '/auth/me'),
  login: (username, password) => request('POST', '/auth/login', { body: { username, password } }),
  logout: () => request('POST', '/auth/logout', { body: {} }),
  changePassword: (current, next) => request('POST', '/auth/password', { body: { current, next } }),

  users: () => request('GET', '/admin/users'),
  createUser: (body) => request('POST', '/admin/users', { body }),
  updateUser: (id, body) => request('PATCH', `/admin/users/${id}`, { body }),
  deleteUser: (id) => request('DELETE', `/admin/users/${id}`),
  reindex: (since) => request('POST', '/admin/reindex', { body: { since } }),

  projects: () => request('GET', '/projects'),
  createProject: (body) => request('POST', '/projects', { body }),
  project: (id) => request('GET', `/projects/${id}`),
  updateProject: (id, body) => request('PATCH', `/projects/${id}`, { body }),
  deleteProject: (id) => request('DELETE', `/projects/${id}`),

  createDoc: (projectId, body) => request('POST', `/projects/${projectId}/documents`, { body }),
  putPart: (docId, n, blob, signal) => request('PUT', `/documents/${docId}/parts/${n}`, { raw: blob, signal }),
  getPart: (docId, n) => request('GET', `/documents/${docId}/parts/${n}`),
  postPages: (docId, batch, pages, signal) => request('POST', `/documents/${docId}/pages`, { body: { batch, pages }, signal }),
  finalizeDoc: (docId, body) => request('POST', `/documents/${docId}/finalize`, { body }),
  ocr: (image, signal) => request('POST', '/ocr', { body: { image, mediaType: 'image/jpeg' }, signal }),
  docPage: (docId, p) => request('GET', `/documents/${docId}/pages/${p}`),
  setSpecsEnabled: (projectId, body) => request('PATCH', `/projects/${projectId}/documents`, { body }),
  updateDoc: (id, body) => request('PATCH', `/documents/${id}`, { body }),
  deleteDoc: (id) => request('DELETE', `/documents/${id}`),

  archiveDocs: () => request('GET', '/archive/documents'),
  archiveSearch: (q, { project, kind } = {}) => request('GET', `/archive/search?q=${enc(q)}${project ? `&project=${enc(project)}` : ''}${kind ? `&kind=${enc(kind)}` : ''}`),

  createChat: (projectId, body = {}) => request('POST', `/projects/${projectId}/chats`, { body }),
  chat: (id) => request('GET', `/chats/${id}`),
  updateChat: (id, body) => request('PATCH', `/chats/${id}`, { body }),
  deleteChat: (id) => request('DELETE', `/chats/${id}`),
  turn: (id, body) => request('POST', `/chats/${id}/turn`, { body }),

  history: (params = {}) => request('GET', `/history?${new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString()}`),
  historyEntry: (projectId, id) => request('GET', `/history/${projectId}/${id}`),
  updateHistory: (projectId, id, body) => request('PATCH', `/history/${projectId}/${id}`, { body }),
  deleteHistory: (projectId, id) => request('DELETE', `/history/${projectId}/${id}`),

  // library: company standards with dated revisions
  library: () => request('GET', '/library'),
  createStandard: (body) => request('POST', '/library', { body }),
  standard: (id, projectId) => request('GET', `/library/${id}${projectId ? `?project=${enc(projectId)}` : ''}`),
  updateStandard: (id, body) => request('PATCH', `/library/${id}`, { body }),
  deleteStandard: (id) => request('DELETE', `/library/${id}`),
  addRevision: (id, body) => request('POST', `/library/${id}/revisions`, { body }),
  updateRevision: (id, rid, body) => request('PATCH', `/library/${id}/revisions/${rid}`, { body }),
  deleteRevision: (id, rid) => request('DELETE', `/library/${id}/revisions/${rid}`),
  compareRevisions: (id, a, b) => request('GET', `/library/${id}/compare?a=${enc(a)}&b=${enc(b)}`),
  createLibraryDoc: (id, rid, body) => request('POST', `/library/${id}/revisions/${rid}/documents`, { body }),
  removeFromRevision: (id, rid, docId) => request('DELETE', `/library/${id}/revisions/${rid}/documents/${docId}`),
  checkStandard: (id) => request('POST', `/library/${id}/check`, { body: {} }),
  recordCheck: (id, body) => request('POST', `/library/${id}/check/manual`, { body }),
  acknowledgeCheck: (id, body) => request('POST', `/library/${id}/check/ack`, { body }),
  pinStandard: (projectId, body) => request('PUT', `/projects/${projectId}/standards`, { body }),
  unpinStandard: (projectId, standardId) => request('DELETE', `/projects/${projectId}/standards/${standardId}`),
  setStandardDocsEnabled: (projectId, standardId, body) => request('PATCH', `/projects/${projectId}/standards/${standardId}/documents`, { body }),

  // admin cleanup
  backfillHashes: () => request('POST', '/admin/hashes', { body: {} }),
  duplicates: () => request('GET', '/admin/duplicates'),
  removeDuplicates: (body) => request('POST', '/admin/duplicates/remove', { body }),
  adoptIntoLibrary: (body) => request('POST', '/admin/library/adopt', { body }),
  adoptProjectSpecs: (projectId, body) => request('POST', `/projects/${projectId}/standards/adopt`, { body }),

  hub: () => request('GET', '/admin/hub'),
  hubTest: () => request('POST', '/admin/hub/test', { body: {} }),
  hubBackfill: (offset) => request('POST', '/admin/hub/backfill', { body: { offset } }),
  hubChats: () => request('GET', '/admin/hub-chats'),
  hubChatsBackfill: (offset) => request('POST', '/admin/hub-chats/backfill', { body: { offset } }),
  hubChatsName: (username, hubUsername) => request('PUT', '/admin/hub-chats/map', { body: { username, hubUsername } }),
  hubDocs: () => request('GET', '/admin/hub-docs'),
  hubDocsSync: () => request('POST', '/admin/hub-docs/sync', { body: {} }),
};
