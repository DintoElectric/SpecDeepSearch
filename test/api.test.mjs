// End-to-end API test: runs the real api.mjs against a temp data folder and a fake Claude server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { kindOf, normalizeKind } from '../netlify/lib/data.mjs';

let fake, api, dataDir, claudeCalls = [];

before(async () => {
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'sds-test-'));
  // Fake Claude: round 1 asks for a search (with a thinking block to check it is passed back), round 2 answers.
  fake = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    claudeCalls.push(body);
    res.setHeader('content-type', 'application/json');
    const hasImage = JSON.stringify(body.messages).includes('"type":"image"');
    if (hasImage) return res.end(JSON.stringify({ content: [{ type: 'text', text: 'OCR TEXT: PART 2 PRODUCTS pull box 12 gauge' }], stop_reason: 'end_turn', usage: {} }));

    const last = body.messages[body.messages.length - 1];
    const toolResult = Array.isArray(last.content) && last.content.find((b) => b.type === 'tool_result');
    if (!toolResult) {
      return res.end(JSON.stringify({
        content: [
          { type: 'thinking', thinking: '', signature: 'sig-1' },
          { type: 'tool_use', id: 'toolu_1', name: 'search_specs', input: { query: 'pull box gauge', ...(JSON.stringify(body.messages).includes('KIND:other') ? { kind: 'other' } : {}) } },
        ],
        stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 20 },
      }));
    }
    const id = (toolResult.content.match(/\[doc ([0-9a-f]{8})/) || [])[1];
    const answer = id ? `Pull boxes use 12 gauge steel [ref:${id}:1]. Fake bad cite [ref:deadbeef:9].` : 'Nothing found.';
    return res.end(JSON.stringify({ content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', usage: { input_tokens: 200, output_tokens: 30 } }));
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));

  Object.assign(process.env, {
    LOCAL_DATA_DIR: dataDir,
    SESSION_SECRET: 'test-secret-test-secret-test-secret',
    ADMIN_USERNAME: 'boss',
    ADMIN_PASSWORD: 'boss-password-1',
    ANTHROPIC_API_KEY: 'test-key',
    ANTHROPIC_API_URL: `http://127.0.0.1:${fake.address().port}`,
  });
  api = (await import('../netlify/functions/api.mjs')).default;
});

after(() => {
  fake?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function call(method, p, { body, cookie, raw } = {}) {
  const headers = { 'x-sds': '1' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined && !raw) headers['content-type'] = 'application/json';
  const res = await api(new Request(`https://example.test${p}`, { method, headers, body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined }));
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, data, setCookie: res.headers.get('set-cookie') };
}
const cookieOf = (r) => r.setCookie.split(';')[0];

let admin, member, projA, projB, docId;

test('requires sign-in; bad password rejected; admin bootstraps from env', async () => {
  assert.equal((await call('GET', '/api/projects')).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { body: { username: 'boss', password: 'nope' } })).status, 401);
  const r = await call('POST', '/api/auth/login', { body: { username: 'Boss', password: 'boss-password-1' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.user.role, 'admin');
  assert.match(r.setCookie, /HttpOnly/);
  admin = cookieOf(r);
});

test('state-changing requests need the custom header (CSRF guard)', async () => {
  const res = await api(new Request('https://example.test/api/projects', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/json' }, body: '{"name":"x"}' }));
  assert.equal(res.status, 403);
});

test('admin creates a member who must change the temp password', async () => {
  const c = await call('POST', '/api/admin/users', { cookie: admin, body: { username: 'ana', displayName: 'Ana', password: 'temp-pass-123' } });
  assert.equal(c.status, 200);
  const l = await call('POST', '/api/auth/login', { body: { username: 'ana', password: 'temp-pass-123' } });
  member = cookieOf(l);
  const blocked = await call('GET', '/api/projects', { cookie: member });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.error, 'password_change_required');
  const ch = await call('POST', '/api/auth/password', { cookie: member, body: { current: 'temp-pass-123', next: 'ana-new-password' } });
  assert.equal(ch.status, 200);
  member = cookieOf(ch);
  assert.equal((await call('GET', '/api/projects', { cookie: member })).status, 200);
  assert.equal((await call('GET', '/api/admin/users', { cookie: member })).status, 403);
});

test('private projects hide from other users until shared', async () => {
  projA = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Yale OML' } })).data.project;
  assert.equal((await call('GET', `/api/projects/${projA.id}`, { cookie: member })).status, 403);
  assert.equal((await call('GET', '/api/projects', { cookie: member })).data.projects.length, 0);
  await call('PATCH', `/api/projects/${projA.id}`, { cookie: admin, body: { shared: true } });
  assert.equal((await call('GET', `/api/projects/${projA.id}`, { cookie: member })).status, 200);
});

async function upload(cookie, projectId, filename, pages, kind) {
  const created = await call('POST', `/api/projects/${projectId}/documents`, { cookie, body: { filename, size: 1234, ...(kind ? { kind } : {}) } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const { doc } = created.data;
  const put = await call('PUT', `/api/documents/${doc.id}/parts/0`, { cookie, body: Buffer.from('%PDF-fake'), raw: true });
  assert.equal(put.status, 200);
  assert.equal((await call('POST', `/api/documents/${doc.id}/pages`, { cookie, body: { batch: 0, pages } })).status, 200);
  const fin = await call('POST', `/api/documents/${doc.id}/finalize`, { cookie, body: { parts: 1, pageCount: pages.length } });
  assert.equal(fin.status, 200, JSON.stringify(fin.data));
  return fin.data.doc;
}

test('upload pipeline: title/section guessed, searchable, original retrievable', async () => {
  const doc = await upload(member, projA.id, '26 05 33 Raceway and Boxes_08_01_17.pdf', [
    { p: 1, text: 'PART 2 PRODUCTS\nPull boxes shall be fabricated of 12 gauge galvanized steel.' },
    { p: 2, text: 'Conduit supports shall comply with NEC.' },
  ]);
  docId = doc.id;
  assert.equal(doc.section, '26 05 33');
  assert.equal(doc.title, '26 05 33 Raceway and Boxes');
  assert.equal(doc.status, 'ready');
  const part = await call('GET', `/api/documents/${doc.id}/parts/0`, { cookie: admin });
  assert.equal(part.data.toString(), '%PDF-fake');
  const page = await call('GET', `/api/documents/${doc.id}/pages/1`, { cookie: admin });
  assert.match(page.data.text, /12 gauge/);
});

test('upload rejects bad types and other users writing to a document', async () => {
  const bad = await call('POST', `/api/projects/${projA.id}/documents`, { cookie: admin, body: { filename: 'virus.exe', size: 10 } });
  assert.equal(bad.status, 400);
  const created = await call('POST', `/api/projects/${projA.id}/documents`, { cookie: member, body: { filename: 'x.pdf', size: 10 } });
  const hijack = await call('PUT', `/api/documents/${created.data.doc.id}/parts/0`, { cookie: admin, body: Buffer.from('x'), raw: true });
  assert.equal(hijack.status, 403);
});

test('OCR endpoint returns transcribed text', async () => {
  const r = await call('POST', '/api/ocr', { cookie: member, body: { image: 'A'.repeat(500), mediaType: 'image/jpeg' } });
  assert.equal(r.status, 200);
  assert.match(r.data.text, /OCR TEXT/);
});

test('archive search finds specs from every project, regardless of owner', async () => {
  projB = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Other Job' } })).data.project;
  await upload(admin, projB.id, '26 24 04 Panelboards.pdf', [{ p: 1, text: 'Panelboards shall have copper bus bars and 22 kA interrupting rating.' }]);
  const r = await call('GET', '/api/archive/search?q=copper%20bus%20panelboard', { cookie: member });
  assert.equal(r.data.searched, 2);
  assert.equal(r.data.results[0].title, '26 24 04 Panelboards');
  assert.equal(r.data.results[0].projectName, 'Other Job');
  const list = await call('GET', '/api/archive/documents', { cookie: member });
  assert.equal(list.data.documents.length, 2);
});

async function ask(chatId, cookie, text, extra = {}) {
  let r = await call('POST', `/api/chats/${chatId}/turn`, { cookie, body: { text, ...extra } });
  const rounds = [r.data];
  while (r.status === 200 && !r.data.done) {
    r = await call('POST', `/api/chats/${chatId}/turn`, { cookie, body: {} });
    rounds.push(r.data);
  }
  return { status: r.status, rounds, final: r.data };
}

test('chat runs a multi-step search and cites only documents it actually saw', async () => {
  const chat = (await call('POST', `/api/projects/${projA.id}/chats`, { cookie: member, body: {} })).data.chat;
  claudeCalls = [];
  const out = await ask(chat.id, member, 'What gauge steel for pull boxes?');
  assert.equal(out.status, 200, JSON.stringify(out.final));
  assert.equal(out.rounds.length, 2);
  assert.equal(out.rounds[0].events[0].type, 'search');
  const msg = out.final.message;
  assert.match(msg.text, /12 gauge/);
  assert.deepEqual(msg.sources, [{ docId, page: 1 }]); // fabricated [ref:deadbeef:9] is dropped
  assert.equal(msg.usage.input, 300);
  // thinking block was passed back unchanged with the tool result
  const second = claudeCalls[1].messages;
  assert.equal(second[1].role, 'assistant');
  assert.equal(second[1].content[0].type, 'thinking');
  assert.equal(second[2].content[0].type, 'tool_result');
  assert.equal(claudeCalls[0].output_config.effort, 'medium');
  const saved = (await call('GET', `/api/chats/${chat.id}`, { cookie: member })).data.chat;
  assert.equal(saved.messages.length, 2);
  assert.equal(saved.pending, null);
  assert.match(saved.title, /gauge steel/);
});

test('archive toggle controls whether other projects are searched', async () => {
  const chat = (await call('POST', `/api/projects/${projB.id}/chats`, { cookie: admin, body: { useArchive: true } })).data.chat;
  claudeCalls = [];
  const withArchive = await ask(chat.id, admin, 'pull box gauge?');
  assert.match(claudeCalls[1].messages[2].content[0].content, /archive: Yale OML/);
  assert.deepEqual(withArchive.final.message.sources.map((s) => s.docId), [docId]);

  const chat2 = (await call('POST', `/api/projects/${projB.id}/chats`, { cookie: admin, body: { useArchive: false } })).data.chat;
  claudeCalls = [];
  await ask(chat2.id, admin, 'pull box gauge?');
  assert.match(claudeCalls[1].messages[2].content[0].content, /No passages matched|No documents/);
});

test('kind helpers: unknown or missing kind counts as a project spec', () => {
  assert.equal(kindOf({}), 'project');
  assert.equal(kindOf({ kind: 'other' }), 'other');
  assert.equal(kindOf({ kind: 'junk' }), 'project');
  assert.equal(normalizeKind('other'), 'other');
  assert.equal(normalizeKind(undefined), 'project');
});

test('other specs: stored with a type, filterable in archive search, movable between types', async () => {
  const other = await upload(admin, projB.id, 'Yale Design Standards.pdf', [
    { p: 1, text: 'Owner standard: pull boxes shall be 14 gauge stainless steel in wet areas.' },
  ], 'other');
  assert.equal(other.kind, 'other');
  const junk = await upload(admin, projB.id, 'Junk Kind.pdf', [{ p: 1, text: 'Zebra widgets only.' }], 'weird');
  assert.equal(junk.kind, 'project'); // unknown values fall back to project spec

  const proj = (await call('GET', `/api/projects/${projB.id}`, { cookie: admin })).data;
  const byTitle = Object.fromEntries(proj.documents.map((d) => [d.title, d.kind]));
  assert.equal(byTitle['Yale Design Standards'], 'other');
  assert.equal(byTitle['26 24 04 Panelboards'], 'project');

  const list = (await call('GET', '/api/archive/documents', { cookie: member })).data.documents;
  assert.equal(list.find((d) => d.id === other.id).kind, 'other');

  const all = (await call('GET', '/api/archive/search?q=pull%20box%20gauge', { cookie: member })).data;
  assert.ok(all.results.some((r) => r.docId === other.id && r.kind === 'other'));
  assert.ok(all.results.some((r) => r.docId === docId && r.kind === 'project'));
  const onlyOther = (await call('GET', '/api/archive/search?q=pull%20box%20gauge&kind=other', { cookie: member })).data;
  assert.deepEqual(onlyOther.results.map((r) => r.docId), [other.id]);
  assert.equal(onlyOther.searched, 1);
  const onlyProject = (await call('GET', '/api/archive/search?q=pull%20box%20gauge&kind=project', { cookie: member })).data;
  assert.ok(onlyProject.results.length > 0 && onlyProject.results.every((r) => r.kind === 'project'));

  // the page viewer reports the type
  assert.equal((await call('GET', `/api/documents/${other.id}/pages/1`, { cookie: member })).data.doc.kind, 'other');

  // move to project spec and back; bad values fall back to project spec
  let moved = (await call('PATCH', `/api/documents/${other.id}`, { cookie: admin, body: { kind: 'project' } })).data.doc;
  assert.equal(moved.kind, 'project');
  moved = (await call('PATCH', `/api/documents/${other.id}`, { cookie: admin, body: { kind: 'other' } })).data.doc;
  assert.equal(moved.kind, 'other');
  const outsider = await call('PATCH', `/api/documents/${other.id}`, { cookie: member, body: { kind: 'project' } });
  assert.equal(outsider.status, 403);
});

test('chat labels each source as a project spec or other spec and can filter by type', async () => {
  const chat = (await call('POST', `/api/projects/${projB.id}/chats`, { cookie: admin, body: { useArchive: true } })).data.chat;
  const otherId = (await call('GET', `/api/projects/${projB.id}`, { cookie: admin })).data.documents.find((d) => d.kind === 'other').id;

  claudeCalls = [];
  const unfiltered = await ask(chat.id, admin, 'pull box gauge?');
  const labeled = claudeCalls[1].messages[2].content[0].content;
  assert.match(labeled, /PROJECT SPEC/);
  assert.match(labeled, /OTHER SPEC/);
  assert.equal(unfiltered.rounds[0].events[0].kind, null);
  assert.match(claudeCalls[0].system[0].text, /OTHER SPEC/); // prompt explains the two kinds
  const props = claudeCalls[0].tools.find((t) => t.name === 'search_specs').input_schema.properties;
  assert.deepEqual(props.kind.enum, ['project', 'other', 'any']);

  claudeCalls = [];
  const filtered = await ask(chat.id, admin, 'KIND:other pull box gauge?');
  const msgs = claudeCalls[1].messages; // earlier Q&A is in the history, so take the last message
  const only = msgs[msgs.length - 1].content[0].content;
  assert.match(only, /OTHER SPEC/);
  assert.doesNotMatch(only, /PROJECT SPEC/);
  assert.equal(filtered.rounds[0].events[0].kind, 'other');
  assert.deepEqual(filtered.final.message.sources.map((s) => s.docId), [otherId]);
});

test('deleting a document removes it from search; project delete cascades', async () => {
  assert.equal((await call('DELETE', `/api/documents/${docId}`, { cookie: member })).status, 200);
  const r = await call('GET', '/api/archive/search?q=pull%20box%20gauge', { cookie: admin });
  assert.ok(!r.data.results.some((x) => x.docId === docId)); // the deleted document is gone (the other spec still matches)
  assert.equal((await call('DELETE', `/api/projects/${projB.id}`, { cookie: admin })).status, 200);
  assert.equal((await call('GET', '/api/archive/documents', { cookie: admin })).data.documents.length, 0);
});

test('cannot remove or disable the last admin', async () => {
  const users = (await call('GET', '/api/admin/users', { cookie: admin })).data.users;
  const boss = users.find((u) => u.username === 'boss');
  assert.equal((await call('PATCH', `/api/admin/users/${boss.id}`, { cookie: admin, body: { role: 'member' } })).status, 400);
  assert.equal((await call('DELETE', `/api/admin/users/${boss.id}`, { cookie: admin })).status, 400);
});
