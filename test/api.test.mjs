// End-to-end API test: runs the real api.mjs against a temp data folder and a fake Claude server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { kindOf, normalizeKind } from '../netlify/lib/data.mjs';
import { openStore } from '../netlify/lib/store.mjs';
import { needsSending, sliceOf } from '../netlify/lib/hub-docs.mjs';
import { syncChats } from '../netlify/lib/hub-chats.mjs';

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
    const system = (body.system || []).map((b) => b.text).join('\n');
    const convo = JSON.stringify(body.messages);
    const lastText = typeof last.content === 'string' ? last.content : '';
    const toolResults = Array.isArray(last.content) ? last.content.filter((b) => b.type === 'tool_result') : [];
    const reply = (content, stop = 'end_turn') => res.end(JSON.stringify({ content, stop_reason: stop, usage: stop === 'tool_use' ? { input_tokens: 100, output_tokens: 20 } : { input_tokens: 200, output_tokens: 30 } }));

    // long report that needs a continuation call
    if (lastText.startsWith('Continue exactly')) return reply([{ type: 'text', text: 'Part two.' }]);
    if (!toolResults.length && convo.includes('LONGREPORT')) return reply([{ type: 'text', text: 'Part one. ' }], 'max_tokens');

    if (!toolResults.length) {
      const tu = (id, name, input) => ({ type: 'tool_use', id, name, input });
      if (system.includes('MODE: SUBMITTAL PRE-REVIEW')) {
        return reply([
          tu('t1', 'search_submittal', { query: 'camera resolution' }),
          tu('t2', 'search_specs', { query: 'camera resolution', kind: 'project' }),
          tu('t3', 'search_specs', { query: 'camera resolution', kind: 'other' }),
          tu('t4', 'search_history', { query: 'camera resolution' }),
        ], 'tool_use');
      }
      if (system.includes('MODE: RFI ASSISTANT')) return reply([tu('t1', 'search_specs', { query: 'camera resolution' }), tu('t2', 'search_history', { query: 'camera resolution' })], 'tool_use');
      if (system.includes('MODE: CONFLICT SCAN')) return reply([tu('t1', 'list_documents', { scope: 'project', kind: 'other' }), tu('t2', 'search_specs', { query: 'camera resolution' })], 'tool_use');
      return reply([
        { type: 'thinking', thinking: '', signature: 'sig-1' },
        tu('toolu_1', 'search_specs', { query: 'pull box gauge', ...(convo.includes('KIND:other') ? { kind: 'other' } : {}) }),
      ], 'tool_use');
    }

    const all = toolResults.map((b) => b.content).join('\n');
    const idOf = (kind) => (all.match(new RegExp(`\\[doc ([0-9a-f]{8}) \\| ${kind}`)) || [])[1];
    if (system.includes('MODE: SUBMITTAL PRE-REVIEW')) {
      const sub = idOf('SUBMITTAL'), proj = idOf('PROJECT SPEC'), oth = idOf('OTHER SPEC');
      const precedent = /Recorded outcome: (.*)/.exec(all)?.[1] || '';
      return reply([{ type: 'text', text: `FIX BEFORE SUBMITTING: resolution conflict.\nSubmittal shows 2 MP [ref:${sub}:1]. Project spec needs 4 MP [ref:${proj}:1]. Other spec allows 2 MP [ref:${oth}:1].\nPrecedent: ${precedent}\nFake bad cite [ref:deadbeef:9].\n<meta>{"verdict":"fix","conflicts":1,"sections":["28 23 00"]}</meta>` }]);
    }
    if (system.includes('MODE: RFI ASSISTANT')) {
      return reply([{ type: 'text', text: `Subject: Camera resolution\nThe project spec and owner standard differ.\n<meta>{"subject":"Camera resolution 4 MP vs 2 MP","conflicts":1,"sections":["28 23 00"]}</meta>` }]);
    }
    if (system.includes('MODE: CONFLICT SCAN')) {
      return reply([{ type: 'text', text: `| # | Topic |\n|1|Camera resolution|\n<meta>{"conflicts":1,"sections":["28 23 00"]}</meta>` }]);
    }
    const id = (all.match(/\[doc ([0-9a-f]{8})/) || [])[1];
    const answer = id ? `Pull boxes use 12 gauge steel [ref:${id}:1]. Fake bad cite [ref:deadbeef:9].` : 'Nothing found.';
    return reply([{ type: 'text', text: answer }]);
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
  assert.equal(kindOf({ kind: 'submittal' }), 'submittal');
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
  assert.deepEqual(props.kind.enum, ['project', 'other', 'contract', 'any']);

  claudeCalls = [];
  const filtered = await ask(chat.id, admin, 'KIND:other pull box gauge?');
  const msgs = claudeCalls[1].messages; // earlier Q&A is in the history, so take the last message
  const only = msgs[msgs.length - 1].content[0].content;
  assert.match(only, /OTHER SPEC/);
  assert.doesNotMatch(only, /PROJECT SPEC/);
  assert.equal(filtered.rounds[0].events[0].kind, 'other');
  assert.deepEqual(filtered.final.message.sources.map((s) => s.docId), [otherId]);
});

test('specs can be checked on and off for a project; the company archive keeps them', async () => {
  const proj = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Toggle Job', shared: true } })).data.project;
  const P = await upload(admin, proj.id, '26 05 33 Raceway.pdf', [{ p: 1, text: 'Pull box gauge: 12 gauge steel.' }]);
  const O = await upload(admin, proj.id, 'Owner Standard.pdf', [{ p: 1, text: 'Pull box gauge: 14 gauge steel is acceptable.' }], 'other');
  const docsOf = async () => (await call('GET', `/api/projects/${proj.id}`, { cookie: admin })).data.documents;
  assert.ok((await docsOf()).every((d) => d.enabled === true), 'every spec is in use by default');

  // anyone who can open the shared project may check specs off; bad bodies are refused
  assert.equal((await call('PATCH', `/api/projects/${proj.id}/documents`, { cookie: member, body: { ids: [P.id] } })).status, 400);
  assert.equal((await call('PATCH', `/api/projects/${proj.id}/documents`, { cookie: member, body: { enabled: false } })).status, 400);
  const off = await call('PATCH', `/api/projects/${proj.id}/documents`, { cookie: member, body: { ids: [P.id], enabled: false } });
  assert.equal(off.status, 200);
  assert.deepEqual(off.data.changed, [P.id]);
  const again = await call('PATCH', `/api/projects/${proj.id}/documents`, { cookie: member, body: { ids: [P.id], enabled: false } });
  assert.deepEqual(again.data.changed, []); // nothing to change
  assert.deepEqual((await docsOf()).map((d) => [d.id, d.enabled]).sort(), [[P.id, false], [O.id, true]].sort());

  // the project's own chat now ignores the switched-off spec
  const chat = (await call('POST', `/api/projects/${proj.id}/chats`, { cookie: admin, body: { useArchive: false } })).data.chat;
  claudeCalls = [];
  await ask(chat.id, admin, 'pull box gauge?');
  const seen = claudeCalls[1].messages[2].content[0].content;
  assert.match(seen, /OTHER SPEC/);
  assert.doesNotMatch(seen, /PROJECT SPEC/);

  // ...but it is still in the company archive
  assert.ok((await call('GET', '/api/archive/documents', { cookie: admin })).data.documents.some((d) => d.id === P.id));
  assert.ok((await call('GET', '/api/archive/search?q=pull%20box%20gauge', { cookie: admin })).data.results.some((r) => r.docId === P.id));

  // switch a whole type off: nothing is left, and the model is told why
  const byKind = await call('PATCH', `/api/projects/${proj.id}/documents`, { cookie: admin, body: { kind: 'other', enabled: false } });
  assert.deepEqual(byKind.data.changed, [O.id]);
  const chat2 = (await call('POST', `/api/projects/${proj.id}/chats`, { cookie: admin, body: { useArchive: false } })).data.chat;
  claudeCalls = [];
  await ask(chat2.id, admin, 'pull box gauge?');
  assert.match(claudeCalls[1].messages[2].content[0].content, /checked for use on the Project setup page/);

  // switch everything back on
  for (const kind of ['project', 'other']) await call('PATCH', `/api/projects/${proj.id}/documents`, { cookie: admin, body: { kind, enabled: true } });
  assert.ok((await docsOf()).every((d) => d.enabled === true));

  // a private project cannot be changed by someone who cannot open it
  const priv = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Private Toggle' } })).data.project;
  assert.equal((await call('PATCH', `/api/projects/${priv.id}/documents`, { cookie: member, body: { kind: 'project', enabled: false } })).status, 403);

  // a plain chat can be created with its first question, which the browser sends when it opens
  const started = (await call('POST', `/api/projects/${proj.id}/chats`, { cookie: admin, body: { startText: 'What gauge for pull boxes?' } })).data.chat;
  assert.equal(started.startText, 'What gauge for pull boxes?');
  assert.equal(started.mode, 'chat');
  for (const id of [proj.id, priv.id]) assert.equal((await call('DELETE', `/api/projects/${id}`, { cookie: admin })).status, 200);
});

test('store.update serializes concurrent read-modify-write (no lost updates)', async () => {
  const st = openStore('sds-test-counter');
  await Promise.all(Array.from({ length: 25 }, () => st.update('counter', (cur) => ({ n: (cur?.n || 0) + 1 }))));
  assert.equal((await st.getJSON('counter')).n, 25);
});

test('every finished answer is logged to the company history, with its sources', async () => {
  const list = (await call('GET', '/api/history', { cookie: member })).data.entries;
  const q = list.find((e) => /gauge steel for pull boxes/.test(e.title));
  assert.ok(q, 'the earlier question was logged');
  assert.equal(q.type, 'question');
  assert.equal(q.projectName, 'Yale OML');
  const full = (await call('GET', `/api/history/${q.projectId}/${q.id}`, { cookie: member })).data.entry;
  assert.match(full.answer, /12 gauge/);
  assert.deepEqual(full.sources, [{ docId, page: 1 }]);
  assert.ok(full.sections.includes('26 05 33'));
});

test('guided chats validate their inputs', async () => {
  const bareProject = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Validation Job' } })).data.project;
  const spec = await upload(admin, bareProject.id, '26 05 33 Raceway.pdf', [{ p: 1, text: 'Conduit text.' }]);
  const noDoc = await call('POST', `/api/projects/${bareProject.id}/chats`, { cookie: admin, body: { mode: 'submittal_review' } });
  assert.equal(noDoc.status, 400);
  const specAsSubmittal = await call('POST', `/api/projects/${bareProject.id}/chats`, { cookie: admin, body: { mode: 'submittal_review', docId: spec.id } });
  assert.equal(specAsSubmittal.status, 400); // a spec is not a submittal
  const emptyRfi = await call('POST', `/api/projects/${bareProject.id}/chats`, { cookie: admin, body: { mode: 'rfi' } });
  assert.equal(emptyRfi.status, 400);
  const plain = (await call('POST', `/api/projects/${bareProject.id}/chats`, { cookie: admin, body: { mode: 'bogus' } })).data.chat;
  assert.equal(plain.mode, 'chat');
  assert.equal(plain.startText, undefined);
  await call('DELETE', `/api/projects/${bareProject.id}`, { cookie: admin });
});

test('Hub feed is off until configured', async () => {
  const cfg = (await call('GET', '/api/admin/hub', { cookie: admin })).data;
  assert.equal(cfg.configured, false);
  assert.equal((await call('POST', '/api/admin/hub/backfill', { cookie: admin, body: {} })).status, 400);
  assert.equal((await call('GET', '/api/admin/hub', { cookie: member })).status, 403);
});

let camera = {}; // shared by the scenario tests below

test('RFI assistant: drafts an RFI, logs it, and the team records the answer', async () => {
  const oml = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Old Hospital', shared: true } })).data.project;
  const projSpec = await upload(admin, oml.id, '28 23 00 Video Surveillance.pdf', [{ p: 1, text: 'Cameras shall have 4 MP resolution minimum.' }]);
  const ownerSpec = await upload(admin, oml.id, 'Yale Video Standard.pdf', [{ p: 1, text: 'Owner standard: cameras shall be 2 MP resolution or better.' }], 'other');
  assert.equal(ownerSpec.kind, 'other');
  camera.oml = oml;

  const rfiChat = (await call('POST', `/api/projects/${oml.id}/chats`, { cookie: admin, body: { mode: 'rfi', notes: 'Camera submittal returned: spec says 4 MP but the owner standard says 2 MP' } })).data.chat;
  assert.equal(rfiChat.mode, 'rfi');
  assert.match(rfiChat.startText, /Help me with this RFI/);
  assert.match(rfiChat.startText, /owner standard says 2 MP/);
  assert.equal(rfiChat.useArchive, false);

  const out = await ask(rfiChat.id, admin, rfiChat.startText);
  assert.equal(out.status, 200, JSON.stringify(out.final));
  const msg = out.final.message;
  assert.doesNotMatch(msg.text, /<meta>/); // the machine-readable line is stripped
  assert.equal(msg.meta.subject, 'Camera resolution 4 MP vs 2 MP');
  assert.ok(msg.historyId);
  const saved = (await call('GET', `/api/chats/${rfiChat.id}`, { cookie: admin })).data.chat;
  assert.equal(saved.title, 'RFI: Camera resolution 4 MP vs 2 MP');
  assert.ok(!saved.startText);

  const entry = (await call('GET', `/api/history/${oml.id}/${msg.historyId}`, { cookie: admin })).data.entry;
  assert.equal(entry.type, 'rfi');
  assert.equal(entry.title, 'RFI: Camera resolution 4 MP vs 2 MP');
  assert.equal(entry.flags.conflicts, 1);
  assert.ok(entry.sections.includes('28 23 00'));
  assert.equal(entry.outcomeStatus, '');

  // later, the team records how the design team answered
  const rec = await call('PATCH', `/api/history/${oml.id}/${msg.historyId}`, { cookie: admin, body: {
    outcomeStatus: 'answered', outcome: 'Architect: the owner standard governs, 2 MP cameras are acceptable. Submittal approved on resubmittal.',
  } });
  assert.equal(rec.status, 200);
  assert.equal(rec.data.entry.outcomeStatus, 'answered');
  assert.equal(rec.data.entry.outcomeBy, 'Administrator');
  const bad = await call('PATCH', `/api/history/${oml.id}/${msg.historyId}`, { cookie: admin, body: { outcomeStatus: 'nonsense' } });
  assert.equal(bad.data.entry.outcomeStatus, ''); // unknown statuses are cleared, not stored
  await call('PATCH', `/api/history/${oml.id}/${msg.historyId}`, { cookie: admin, body: { outcomeStatus: 'answered' } });

  // history search finds it by topic and by outcome words
  const found = (await call('GET', '/api/history?q=owner%20standard%20governs', { cookie: member })).data.entries;
  assert.equal(found[0].id, msg.historyId);
  assert.equal((await call('GET', '/api/history?q=camera&type=rfi', { cookie: member })).data.entries.length, 1);
  assert.equal((await call('GET', '/api/history?q=camera&type=submittal_review', { cookie: member })).data.entries.length, 0);
  assert.equal((await call('GET', '/api/history?status=answered', { cookie: member })).data.entries.length, 1);
  camera.rfiEntry = msg.historyId;
  camera.projSpec = projSpec;
});

test('submittal pre-review: reads the package, labels sources, and surfaces the earlier RFI outcome', async () => {
  const job = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'New Hospital' } })).data.project; // private
  const projSpec = await upload(admin, job.id, '28 23 00 Video Surveillance.pdf', [{ p: 1, text: 'Cameras shall be 4 MP resolution minimum.' }]);
  const ownerSpec = await upload(admin, job.id, 'Owner Standards Video.pdf', [{ p: 1, text: 'Owner standard: cameras 2 MP resolution or better.' }], 'other');
  const sub = await upload(admin, job.id, '28 23 00 Camera Submittal.pdf', [{ p: 1, text: 'Axis P3265 camera 2 MP resolution 1920x1080 approved models.' }], 'submittal');
  assert.equal(sub.kind, 'submittal');
  Object.assign(camera, { job, sub, projSpec, ownerSpec });

  // a submittal is not a spec: not in the archive, not in archive search
  const arch = (await call('GET', '/api/archive/documents', { cookie: admin })).data.documents;
  assert.ok(!arch.some((d) => d.id === sub.id));
  assert.equal((await call('GET', '/api/archive/search?q=Axis%20P3265', { cookie: admin })).data.results.length, 0);
  // and only people who can open the (private) project may read it; specs stay readable
  assert.equal((await call('GET', `/api/documents/${sub.id}/pages/1`, { cookie: member })).status, 403);
  assert.equal((await call('GET', `/api/documents/${sub.id}/parts/0`, { cookie: member })).status, 403);
  assert.equal((await call('GET', `/api/documents/${projSpec.id}/pages/1`, { cookie: member })).status, 200);
  assert.equal((await call('POST', `/api/projects/${job.id}/chats`, { cookie: member, body: { mode: 'submittal_review', docId: sub.id } })).status, 403);

  const review = (await call('POST', `/api/projects/${job.id}/chats`, { cookie: admin, body: { mode: 'submittal_review', docId: sub.id, notes: 'Axis cameras' } })).data.chat;
  assert.equal(review.subjectDocId, sub.id);
  assert.match(review.startText, /28 23 00 Camera Submittal/);
  assert.match(review.startText, /Notes from me: Axis cameras/);

  claudeCalls = [];
  const rv = await ask(review.id, admin, review.startText);
  assert.equal(rv.status, 200, JSON.stringify(rv.final));
  // the mode prompt names the subject, and the submittal tool is offered
  assert.match(claudeCalls[0].system[1].text, /SUBMITTAL PRE-REVIEW/);
  assert.match(claudeCalls[0].system[1].text, new RegExp(sub.id));
  assert.ok(claudeCalls[0].tools.some((t) => t.name === 'search_submittal'));
  assert.ok(claudeCalls[0].tools.some((t) => t.name === 'search_history'));

  const results = claudeCalls[1].messages.at(-1).content.map((b) => b.content).join('\n');
  assert.match(results, /SUBMITTAL \| 28 23 00 Camera Submittal/);
  assert.match(results, /PROJECT SPEC \| 28 23 00 Video Surveillance/);
  assert.match(results, /OTHER SPEC \| Owner Standards Video/);
  // company history: the RFI from the earlier job, with its recorded outcome
  assert.match(results, /RFI \| Old Hospital/);
  assert.match(results, /Recorded outcome: Architect: the owner standard governs/);

  const m = rv.final.message;
  assert.match(m.text, /^FIX BEFORE SUBMITTING/);
  assert.doesNotMatch(m.text, /<meta>/);
  assert.equal(m.meta.verdict, 'fix');
  assert.deepEqual(new Set(m.sources.map((x) => x.docId)), new Set([sub.id, projSpec.id, ownerSpec.id])); // fabricated cite dropped

  const entry = (await call('GET', '/api/history?type=submittal_review', { cookie: admin })).data.entries[0];
  assert.equal(entry.title, 'Submittal review: 28 23 00 Camera Submittal');
  assert.equal(entry.flags.verdict, 'fix');
  assert.equal(entry.flags.conflicts, 1);
  assert.equal(entry.flags.submittalId, sub.id);
  assert.equal(entry.projectName, 'New Hospital');

  // "Draft RFI from this review": a new RFI chat opened with the review text
  const fromReview = (await call('POST', `/api/projects/${job.id}/chats`, { cookie: admin, body: { mode: 'rfi', startText: `Draft an RFI from this review:\n\n${m.text}` } })).data.chat;
  assert.match(fromReview.startText, /^Draft an RFI from this review/);
});

test('conflict scan compares other specs with project specs and never reads submittals', async () => {
  const { job } = camera;
  const scan = (await call('POST', `/api/projects/${job.id}/chats`, { cookie: admin, body: { mode: 'conflict_scan', notes: 'video surveillance' } })).data.chat;
  assert.match(scan.startText, /Focus: video surveillance/);
  claudeCalls = [];
  const sc = await ask(scan.id, admin, scan.startText);
  assert.equal(sc.status, 200, JSON.stringify(sc.final));
  assert.match(claudeCalls[0].system[1].text, /CONFLICT SCAN/);
  assert.ok(!claudeCalls[0].tools.some((t) => t.name === 'search_submittal'));
  const results = claudeCalls[1].messages.at(-1).content.map((b) => b.content).join('\n');
  assert.match(results, /OTHER SPEC/);
  assert.doesNotMatch(results, /SUBMITTAL/); // the package is not part of spec searches
  assert.equal(sc.final.message.meta.conflicts, 1);
  const entry = (await call('GET', '/api/history?type=conflict_scan', { cookie: admin })).data.entries[0];
  assert.equal(entry.title, 'Conflict scan: video surveillance');
});

test('long reports continue in a follow-up call and are joined', async () => {
  const chat = (await call('POST', `/api/projects/${camera.job.id}/chats`, { cookie: admin, body: {} })).data.chat;
  claudeCalls = [];
  const out = await ask(chat.id, admin, 'LONGREPORT please');
  assert.equal(out.status, 200, JSON.stringify(out.final));
  assert.equal(out.rounds.length, 2);
  assert.equal(out.final.message.text, 'Part one. Part two.');
  const msgs = claudeCalls[1].messages;
  assert.equal(msgs.at(-2).role, 'assistant');
  assert.equal(msgs.at(-2).content, 'Part one. ');
  assert.match(msgs.at(-1).content, /^Continue exactly/);
});

test('history permissions: private project entries are editable only by people who can open the project', async () => {
  const entry = (await call('GET', '/api/history?type=submittal_review', { cookie: admin })).data.entries[0];
  // everyone can read and search company history (that is the point) ...
  assert.equal((await call('GET', `/api/history/${entry.projectId}/${entry.id}`, { cookie: member })).status, 200);
  // ... but only people with access to the project may change or delete it
  assert.equal((await call('PATCH', `/api/history/${entry.projectId}/${entry.id}`, { cookie: member, body: { outcome: 'nope' } })).status, 403);
  assert.equal((await call('DELETE', `/api/history/${entry.projectId}/${entry.id}`, { cookie: member })).status, 403);
  assert.equal((await call('PATCH', `/api/history/${entry.projectId}/${entry.id}`, { cookie: admin, body: { outcomeStatus: 'revise_resubmit', outcome: 'GC returned it: 4 MP required.' } })).status, 200);
});

test('Hub feed: events are posted with the key, failures never break the app, backfill resends everything', async () => {
  const received = [];
  let hubStatus = 200;
  const hub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    received.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.statusCode = hubStatus;
    res.end('{}');
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  process.env.HUB_FEED_URL = `http://127.0.0.1:${hub.address().port}/feed`;
  process.env.HUB_API_KEY = 'hub-key-123';
  try {
    assert.equal((await call('GET', '/api/admin/hub', { cookie: admin })).data.configured, true);

    // a new document and a new answer each send an event
    const extra = await upload(admin, camera.oml.id, '28 20 00 Access Control.pdf', [{ p: 1, text: 'Card readers shall be OSDP.' }]);
    const chat = (await call('POST', `/api/projects/${camera.oml.id}/chats`, { cookie: admin, body: { useArchive: false } })).data.chat;
    await ask(chat.id, admin, 'What gauge for pull boxes?');
    // contract documents and submittals are private to their project: the Hub never hears about them
    await upload(admin, camera.oml.id, 'Hub Private Contract.pdf', [{ p: 1, text: 'Private contract terms.' }], 'contract');
    await upload(admin, camera.oml.id, 'Hub Private Submittal.pdf', [{ p: 1, text: 'Private submittal data.' }], 'submittal');
    const events = received.flatMap((r) => r.body.events);
    assert.ok(events.some((e) => e.event === 'document.created' && e.data.id === extra.id && e.data.kind === 'project'));
    assert.ok(!JSON.stringify(events).includes('Hub Private'), 'private documents are not announced');
    assert.ok(events.some((e) => e.event === 'history.created' && /gauge for pull boxes/.test(e.data.title)));
    const first = received[0];
    assert.equal(first.headers.authorization, 'Bearer hub-key-123');
    assert.equal(first.body.schema, 'dinto.hub.event/1');
    assert.equal(first.body.app, 'spec-deep-search');
    assert.ok(events.every((e) => !JSON.stringify(e).includes('%PDF')), 'file contents are never sent');

    // editing an outcome sends an update
    received.length = 0;
    await call('PATCH', `/api/history/${camera.oml.id}/${camera.rfiEntry}`, { cookie: admin, body: { outcome: 'Architect confirmed in writing.' } });
    assert.ok(received.flatMap((r) => r.body.events).some((e) => e.event === 'history.updated' && /confirmed in writing/.test(e.data.outcome)));

    const test_ = (await call('POST', '/api/admin/hub/test', { cookie: admin })).data;
    assert.equal(test_.ok, true);
    const st = (await call('GET', '/api/admin/hub', { cookie: admin })).data.status;
    assert.ok(st.lastOkAt && st.okCount >= 3);

    // backfill: every document and history entry, in slices
    received.length = 0;
    const bf = (await call('POST', '/api/admin/hub/backfill', { cookie: admin, body: {} })).data;
    assert.equal(bf.ok, true);
    assert.equal(bf.done, true);
    const sent = received.flatMap((r) => r.body.events);
    assert.equal(sent.length, bf.total);
    assert.ok(sent.some((e) => e.event === 'document.created') && sent.some((e) => e.event === 'history.created'));
    assert.ok(!JSON.stringify(sent).includes('Hub Private'), 'backfill leaves private documents out too');
    assert.ok(sent.every((e) => e.event !== 'document.created' || ['project', 'other'].includes(e.data.kind)));
    assert.ok(received.every((r) => r.body.events.length <= 25));

    // a failing Hub never breaks answering; the failure is recorded for the Admin page
    hubStatus = 500;
    const out = await ask(chat.id, admin, 'What gauge for pull boxes again?');
    assert.equal(out.status, 200);
    const st2 = (await call('GET', '/api/admin/hub', { cookie: admin })).data.status;
    assert.ok(st2.failCount >= 1);
    assert.match(st2.lastError, /500/);
  } finally {
    delete process.env.HUB_FEED_URL;
    delete process.env.HUB_API_KEY;
    hub.close();
  }
});

test('Hub chats: each finished answer copies the chat to the Hub under its owner; trouble never breaks chat', async () => {
  const received = [];
  let reply = { status: 200, body: { ok: true } };
  const hub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    received.push({ url: req.url, method: req.method, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.statusCode = reply.status;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  const settle = () => new Promise((r) => setTimeout(r, 50));
  try {
    // off until both settings exist, and the admin card says so
    const off = (await call('GET', '/api/admin/hub-chats', { cookie: admin })).data;
    assert.equal(off.configured, false);
    const c0 = (await call('POST', `/api/projects/${projA.id}/chats`, { cookie: member, body: {} })).data.chat;
    await ask(c0.id, member, 'Nothing should leave for the Hub yet.');
    assert.equal(received.length, 0);
    assert.equal((await call('POST', '/api/admin/hub-chats/backfill', { cookie: admin, body: {} })).status, 400);

    // a plain-http address that is not this computer is not accepted
    process.env.HUB_ORIGIN = 'http://hub.example.com';
    process.env.CHAT_IMPORT_KEY = 'import-secret-123';
    assert.equal((await call('GET', '/api/admin/hub-chats', { cookie: admin })).data.configured, false);

    process.env.HUB_ORIGIN = `http://127.0.0.1:${hub.address().port}/`;
    const on = (await call('GET', '/api/admin/hub-chats', { cookie: admin })).data;
    assert.equal(on.configured, true);
    assert.equal(on.source, 'spec-search');
    assert.equal((await call('GET', '/api/admin/hub-chats', { cookie: member })).status, 403);

    // a finished answer sends the whole chat, owner by username, with readable citations
    const chat = (await call('POST', `/api/projects/${projA.id}/chats`, { cookie: member, body: {} })).data.chat;
    const first = await ask(chat.id, member, 'What gauge steel for pull boxes?');
    assert.equal(first.status, 200);
    await settle();
    assert.equal(received.length, 1);
    const r1 = received[0];
    assert.equal(r1.method, 'POST');
    assert.equal(r1.url, '/api/chat/import');
    assert.equal(r1.headers.authorization, 'Bearer import-secret-123');
    assert.equal(r1.body.username, 'ana');
    assert.equal(r1.body.source, 'spec-search');
    assert.equal(r1.body.externalId, chat.id);
    assert.match(r1.body.title, /^Yale OML: /);
    assert.ok(r1.body.title.length <= 80);
    assert.deepEqual(r1.body.messages.map((m) => m.role), ['user', 'assistant']);
    assert.equal(r1.body.messages[0].text, 'What gauge steel for pull boxes?');
    assert.match(r1.body.messages[1].text, /\[26 05 33 Raceway and Boxes, p\. 1\]/);
    assert.match(r1.body.messages[1].text, /\[removed document, p\. 9\]/);
    assert.ok(!r1.body.messages.some((m) => /\[ref:/.test(m.text)), 'raw citation markers are not sent');
    assert.ok(r1.body.messages.every((m) => !m.at || !Number.isNaN(Date.parse(m.at))));
    assert.ok(!JSON.stringify(r1.body).includes('%PDF'), 'file contents are never sent');

    // the next answer sends the same chat again, with everything so far (the Hub replaces its copy)
    await ask(chat.id, member, 'And the conduit supports?');
    await settle();
    assert.equal(received.length, 2);
    assert.equal(received[1].body.externalId, chat.id);
    assert.equal(received[1].body.messages.length, 4);

    // an admin adding to someone else's chat does not put it under the admin's name or change its copy
    await ask(chat.id, admin, 'Admin follow-up in Ana\'s chat.');
    await settle();
    assert.equal(received.length, 2);

    // the Hub not knowing the person is skipped, not an error, and chat still works
    reply = { status: 404, body: { error: 'Unknown username "ana".' } };
    const out = await ask(chat.id, member, 'Another one while the Hub does not know me.');
    assert.equal(out.status, 200);
    await settle();
    let st = (await call('GET', '/api/admin/hub-chats', { cookie: admin })).data.status;
    assert.ok(st.skippedCount >= 1);
    assert.match(st.lastSkipped, /no account named "ana"/);
    assert.match(st.skippedUsers.ana.reason, /ana/);
    assert.ok(!st.failCount, 'a person the Hub does not have is not counted as a failure');

    // a wrong key is a real problem and says what to fix
    reply = { status: 401, body: { error: 'Unauthorized' } };
    assert.equal((await ask(chat.id, member, 'And with a bad key.')).status, 200);
    await settle();
    st = (await call('GET', '/api/admin/hub-chats', { cookie: admin })).data.status;
    assert.ok(st.failCount >= 1);
    assert.match(st.lastError, /CHAT_IMPORT_KEY/);

    // a Hub that is down never breaks answering
    hub.close();
    const down = await ask(chat.id, member, 'And with the Hub switched off.');
    assert.equal(down.status, 200);
    await settle();
    st = (await call('GET', '/api/admin/hub-chats', { cookie: admin })).data.status;
    assert.match(st.lastError, /reach|time/i);
  } finally {
    delete process.env.HUB_ORIGIN;
    delete process.env.CHAT_IMPORT_KEY;
    delete process.env.HUB_CHAT_SOURCE;
    hub.close();
  }
});

test('Hub chats: a person whose Hub username differs can be matched by hand, and the skipped list clears once they are delivered', async () => {
  const received = [];
  const known = new Set(['ana.s']);
  const hub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    received.push(body);
    res.setHeader('content-type', 'application/json');
    // this Hub only knows Ana as "ana.s" (until the end of the test, when it learns "ana" too)
    if (!known.has(body.username)) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'Unknown username' })); }
    res.end('{"ok":true}');
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  process.env.HUB_ORIGIN = `http://127.0.0.1:${hub.address().port}`;
  process.env.CHAT_IMPORT_KEY = 'import-secret-123';
  const settle = () => new Promise((r) => setTimeout(r, 50));
  try {
    const chat = (await call('POST', `/api/projects/${projA.id}/chats`, { cookie: member, body: {} })).data.chat;
    await ask(chat.id, member, 'Question before the name is set.');
    await settle();
    let st = (await call('GET', '/api/admin/hub-chats', { cookie: admin })).data;
    assert.equal(received.at(-1).username, 'ana');
    assert.match(st.status.skippedUsers.ana.reason, /no account named "ana"/);
    assert.deepEqual(st.map, {});

    // only an admin can set it, only for a real person, only with a sensible name
    assert.equal((await call('PUT', '/api/admin/hub-chats/map', { cookie: member, body: { username: 'ana', hubUsername: 'x' } })).status, 403);
    assert.equal((await call('PUT', '/api/admin/hub-chats/map', { cookie: admin, body: { username: 'nobody-here', hubUsername: 'ana.s' } })).status, 404);
    assert.equal((await call('PUT', '/api/admin/hub-chats/map', { cookie: admin, body: { username: 'ana', hubUsername: 'has spaces' } })).status, 400);
    assert.equal((await call('PUT', '/api/admin/hub-chats/map', { cookie: admin, body: { username: 'ana', hubUsername: 'x'.repeat(101) } })).status, 400);
    // a Hub username can be an email address
    const em = await call('PUT', '/api/admin/hub-chats/map', { cookie: admin, body: { username: 'ana', hubUsername: 'Ana.S+hub@dinto.example' } });
    assert.equal(em.status, 200);
    assert.deepEqual(em.data.map, { ana: 'Ana.S+hub@dinto.example' });

    // set by hand (the name is saved in the form the person is stored in here, whatever capitals were typed)
    const set = await call('PUT', '/api/admin/hub-chats/map', { cookie: admin, body: { username: 'ANA', hubUsername: 'ana.s' } });
    assert.equal(set.status, 200);
    assert.deepEqual(set.data.map, { ana: 'ana.s' });
    st = (await call('GET', '/api/admin/hub-chats', { cookie: admin })).data;
    assert.ok(!st.status.skippedUsers?.ana, 'what was said about her before no longer applies');

    await ask(chat.id, member, 'Question after the name is set.');
    await settle();
    assert.equal(received.at(-1).username, 'ana.s');
    // clearing the name goes back to her own username
    assert.deepEqual((await call('PUT', '/api/admin/hub-chats/map', { cookie: admin, body: { username: 'ana', hubUsername: '' } })).data.map, {});
    await ask(chat.id, member, 'Question after the name is cleared.');
    await settle();
    assert.equal(received.at(-1).username, 'ana');
    st = (await call('GET', '/api/admin/hub-chats', { cookie: admin })).data;
    assert.match(st.status.skippedUsers.ana.reason, /no account named "ana"/);

    // once the Hub does know her, the next delivery takes her off the skipped list by itself
    known.add('ana');
    await ask(chat.id, member, 'Question once the Hub knows her.');
    await settle();
    assert.equal(received.at(-1).username, 'ana');
    st = (await call('GET', '/api/admin/hub-chats', { cookie: admin })).data;
    assert.ok(!st.status.skippedUsers?.ana, 'delivered, so no longer listed as skipped');
  } finally {
    delete process.env.HUB_ORIGIN;
    delete process.env.CHAT_IMPORT_KEY;
    hub.close();
  }
});

test('Hub feed: the Admin page says exactly why it is not configured', async () => {
  const why = async () => (await call('GET', '/api/admin/hub', { cookie: admin })).data;
  const keep = { u: process.env.HUB_FEED_URL, k: process.env.HUB_API_KEY };
  try {
    delete process.env.HUB_FEED_URL; delete process.env.HUB_API_KEY;
    let r = await why();
    assert.equal(r.configured, false);
    assert.match(r.problem, /HUB_FEED_URL or HUB_API_KEY/);

    process.env.HUB_API_KEY = 'a-long-enough-hub-key-123';
    assert.match((await why()).problem, /does not see HUB_FEED_URL/);

    delete process.env.HUB_API_KEY; process.env.HUB_FEED_URL = 'https://hub.example.com/api/feed';
    assert.match((await why()).problem, /does not see HUB_API_KEY/);

    process.env.HUB_API_KEY = 'a-long-enough-hub-key-123';
    process.env.HUB_FEED_URL = '"https://hub.example.com/api/feed"';
    assert.match((await why()).problem, /quotation marks/);

    process.env.HUB_FEED_URL = 'hub.example.com/api/feed';
    assert.match((await why()).problem, /not a complete web address/);

    process.env.HUB_FEED_URL = 'http://hub.example.com/api/feed';
    assert.match((await why()).problem, /has to start with https/);

    process.env.HUB_FEED_URL = 'https://hub.example.com/api/feed';
    r = await why();
    assert.equal(r.configured, true);
    assert.equal(r.problem, '');
    assert.ok(!JSON.stringify(r).includes('a-long-enough-hub-key-123'), 'the key is never shown');
  } finally {
    if (keep.u === undefined) delete process.env.HUB_FEED_URL; else process.env.HUB_FEED_URL = keep.u;
    if (keep.k === undefined) delete process.env.HUB_API_KEY; else process.env.HUB_API_KEY = keep.k;
  }
});

test('Hub chats: "Send existing chats" goes through every chat in slices and skips people the Hub lacks', async () => {
  const received = [];
  const hub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    received.push(body);
    res.setHeader('content-type', 'application/json');
    if (body.username === 'boss') { res.statusCode = 404; return res.end(JSON.stringify({ error: 'Unknown username "boss".' })); }
    res.end('{"ok":true}');
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  process.env.HUB_ORIGIN = `http://127.0.0.1:${hub.address().port}`;
  process.env.CHAT_IMPORT_KEY = 'import-secret-123';
  process.env.HUB_CHAT_SOURCE = 'Spec-Search-2'; // lower-cased for the Hub
  try {
    const adminChat = (await call('POST', `/api/projects/${projA.id}/chats`, { cookie: admin, body: {} })).data.chat;
    await ask(adminChat.id, admin, 'Admin question for the backfill.');
    received.length = 0;
    const bf = (await call('POST', '/api/admin/hub-chats/backfill', { cookie: admin, body: {} })).data;
    assert.equal(bf.ok, true);
    assert.equal(bf.done, true);
    assert.ok(bf.total >= 3);
    assert.equal(bf.offset, bf.total);
    assert.equal(bf.sent + bf.skipped, bf.total);
    assert.ok(bf.skipped >= 1, 'the admin has no Hub account here, so that chat is skipped');
    assert.ok(bf.skippedNames.includes('boss'), 'the skipped people are named');
    assert.ok(received.some((r) => r.username === 'ana') && received.some((r) => r.username === 'boss'));
    assert.ok(received.every((r) => r.source === 'spec-search-2'));
    assert.ok(received.every((r) => r.messages.length >= 1));
    // continuing from the end does nothing more
    const again = (await call('POST', '/api/admin/hub-chats/backfill', { cookie: admin, body: { offset: bf.total } })).data;
    assert.equal(again.done, true);
    assert.equal(again.sent, 0);
    assert.equal((await call('POST', '/api/admin/hub-chats/backfill', { cookie: member, body: {} })).status, 403);
  } finally {
    delete process.env.HUB_ORIGIN;
    delete process.env.CHAT_IMPORT_KEY;
    delete process.env.HUB_CHAT_SOURCE;
    hub.close();
  }
});

// A stand-in for the Hub that behaves like its document and chat receivers.
async function mockHub({ known = ['ana', 'boss'] } = {}) {
  const hub = { calls: [], docs: new Map(), status: 200, known: new Set(known) };
  hub.server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    hub.calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    res.setHeader('content-type', 'application/json');
    if (hub.status !== 200) { res.statusCode = hub.status; return res.end(JSON.stringify({ error: 'Hub trouble' })); }
    if (!hub.known.has(body.username)) { res.statusCode = 404; return res.end('{"error":"Unknown username"}'); }
    if (req.url === '/api/memory/import') {
      const key = `${body.username}:${body.source}:${body.externalId}`;
      if (req.method === 'DELETE') { hub.docs.delete(key); return res.end('{"ok":true}'); }
      const cur = body.part === 0 ? { pages: [] } : hub.docs.get(key) || { pages: [] };
      cur.pages.push(...body.pages);
      Object.assign(cur, { title: body.title, kind: body.kind, project: body.project, filename: body.filename, ready: body.final === true });
      hub.docs.set(key, cur);
    }
    res.end('{"ok":true}');
  });
  await new Promise((r) => hub.server.listen(0, '127.0.0.1', r));
  hub.origin = `http://127.0.0.1:${hub.server.address().port}`;
  hub.close = () => hub.server.close();
  return hub;
}
const hubDocCalls = (hub) => hub.calls.filter((c) => c.url === '/api/memory/import' && c.method === 'POST');
const sdsHistory = () => openStore('sds-history');
// Takes the documents a Hub test uploaded back out (with the Hub switched off), so later tests start from the same place.
async function dropDocs(...docs) {
  delete process.env.HUB_ORIGIN;
  delete process.env.CHAT_IMPORT_KEY;
  for (const d of docs) await call('DELETE', `/api/documents/${d.id}`, { cookie: member });
  for (const k of await sdsHistory().keys('hubdoc-del/')) await sdsHistory().delete(k);
}

test('Hub documents: every upload goes to its uploader\'s memory, whatever its kind; nothing leaves when the Hub is off', async () => {
  const offDoc = await upload(member, projA.id, 'Off Spec.pdf', [{ p: 1, text: 'Sent nowhere.' }]);
  assert.equal(offDoc.status, 'ready');
  assert.equal((await call('GET', '/api/admin/hub-docs', { cookie: admin })).data.configured, false);

  const hub = await mockHub();
  process.env.HUB_ORIGIN = hub.origin;
  process.env.CHAT_IMPORT_KEY = 'import-secret-123';
  try {
    const spec = await upload(member, projA.id, '26 05 33 Hub Raceway.pdf', [{ p: 1, text: 'Pull boxes shall be 12 gauge.' }, { p: 2, text: 'Conduit supports per NEC.' }]);
    const contract = await upload(member, projA.id, 'Hub General Conditions.pdf', [{ p: 1, text: 'Liquidated damages apply.' }], 'contract');
    const submittal = await upload(member, projA.id, 'Hub Camera Submittal.pdf', [{ p: 1, text: 'Camera model X1, 2 MP.' }], 'submittal');
    await new Promise((r) => setTimeout(r, 100));
    const sent = hubDocCalls(hub);
    assert.equal(sent.length, 3);
    assert.ok(sent.every((c) => c.auth === 'Bearer import-secret-123' && c.body.username === 'ana' && c.body.source === 'spec-search'));
    const by = (id) => sent.find((c) => c.body.externalId === id).body;
    assert.equal(by(spec.id).kind, 'project');
    assert.equal(by(spec.id).title, '26 05 33 Hub Raceway');
    assert.equal(by(spec.id).project, 'Yale OML');
    assert.equal(by(spec.id).part, 0);
    assert.equal(by(spec.id).final, true);
    assert.deepEqual(by(spec.id).pages.map((x) => x.p), [1, 2]);
    assert.equal(by(contract.id).kind, 'contract');
    assert.equal(by(submittal.id).kind, 'submittal');
    assert.ok(!JSON.stringify(sent).includes('%PDF'), 'the file itself is never sent');
    assert.equal(hub.docs.get(`ana:spec-search:${contract.id}`).ready, true);

    // what reached the Hub is remembered, so the status page and the catch-up know
    const st = (await call('GET', '/api/admin/hub-docs', { cookie: admin })).data;
    assert.equal(st.configured, true);
    assert.ok(st.sent >= 3);
    assert.equal(st.waiting >= 1, true, 'the document uploaded before the Hub was switched on is still waiting');
    assert.equal((await call('GET', '/api/admin/hub-docs', { cookie: member })).status, 403);
    assert.equal((await call('POST', '/api/admin/hub-docs/sync', { cookie: member, body: {} })).status, 403);

    // the one uploaded earlier goes with "Send existing documents", once
    hub.calls.length = 0;
    const sync = (await call('POST', '/api/admin/hub-docs/sync', { cookie: admin, body: {} })).data;
    assert.equal(sync.ok, true);
    assert.ok(sync.sent >= 1);
    assert.equal(sync.left, 0);
    assert.ok(hubDocCalls(hub).some((c) => c.body.externalId === offDoc.id));
    hub.calls.length = 0;
    assert.equal((await call('POST', '/api/admin/hub-docs/sync', { cookie: admin, body: {} })).data.sent, 0, 'nothing is sent twice');
    assert.equal(hubDocCalls(hub).length, 0);

    // deleting a document removes it from the Hub, and a Hub that is down only delays that
    assert.equal((await call('DELETE', `/api/documents/${submittal.id}`, { cookie: member })).status, 200);
    await new Promise((r) => setTimeout(r, 100));
    const del = hub.calls.find((c) => c.method === 'DELETE');
    assert.equal(del.body.username, 'ana');
    assert.equal(del.body.externalId, submittal.id);
    assert.ok(!hub.docs.has(`ana:spec-search:${submittal.id}`));

    hub.status = 500;
    assert.equal((await call('DELETE', `/api/documents/${contract.id}`, { cookie: member })).status, 200, 'deleting still works with the Hub down');
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(hub.docs.has(`ana:spec-search:${contract.id}`), 'still there: the removal could not be delivered');
    assert.equal((await sdsHistory().keys('hubdoc-del/')).length, 1);
    hub.status = 200;
    const later = (await call('POST', '/api/admin/hub-docs/sync', { cookie: admin, body: {} })).data;
    assert.equal(later.removed, 1);
    assert.ok(!hub.docs.has(`ana:spec-search:${contract.id}`));
    assert.equal((await sdsHistory().keys('hubdoc-del/')).length, 0);
    await dropDocs(offDoc, spec);
  } finally {
    delete process.env.HUB_ORIGIN;
    delete process.env.CHAT_IMPORT_KEY;
    hub.close();
  }
});

test('Hub documents: a failing Hub never breaks uploading, and the catch-up sends what was missed', async () => {
  const hub = await mockHub();
  process.env.HUB_ORIGIN = hub.origin;
  process.env.CHAT_IMPORT_KEY = 'import-secret-123';
  try {
    hub.status = 500;
    const doc = await upload(member, projA.id, 'Catch Up Spec.pdf', [{ p: 1, text: 'Needs a second try.' }]);
    assert.equal(doc.status, 'ready', 'the upload itself worked');
    await new Promise((r) => setTimeout(r, 100));
    let st = await sdsHistory().getJSON(`hubdoc/${doc.id}`);
    assert.equal(st.status, 'failed');
    assert.equal((await call('GET', '/api/admin/hub', { cookie: admin })).status, 200);
    assert.match((await call('GET', '/api/admin/hub-chats', { cookie: admin })).data.status.lastError, /500/);

    // the Hub is back, but a failed document waits a few minutes before the next try, so the catch-up leaves it for now...
    hub.status = 200;
    hub.calls.length = 0;
    await call('POST', '/api/admin/hub-docs/sync', { cookie: admin, body: {} });
    assert.ok(!hubDocCalls(hub).some((c) => c.body.externalId === doc.id));
    // ...and sends it once that time has passed
    await sdsHistory().setJSON(`hubdoc/${doc.id}`, { ...st, at: Date.now() - 10 * 60_000 });
    await call('POST', '/api/admin/hub-docs/sync', { cookie: admin, body: {} });
    assert.ok(hubDocCalls(hub).some((c) => c.body.externalId === doc.id));
    st = await sdsHistory().getJSON(`hubdoc/${doc.id}`);
    assert.equal(st.status, 'sent');

    // an upload cut off part way (stuck "sending") is retried after ten minutes
    await sdsHistory().setJSON(`hubdoc/${doc.id}`, { ...st, status: 'sending', at: Date.now() - 11 * 60_000 });
    hub.calls.length = 0;
    await call('POST', '/api/admin/hub-docs/sync', { cookie: admin, body: {} });
    assert.ok(hubDocCalls(hub).some((c) => c.body.externalId === doc.id));
    await dropDocs(doc);
  } finally {
    delete process.env.HUB_ORIGIN;
    delete process.env.CHAT_IMPORT_KEY;
    hub.close();
  }
});

test('Hub documents: a person the Hub does not know is skipped and listed, and typing their Hub username sends their documents', async () => {
  const hub = await mockHub({ known: ['ana.hub'] }); // the Hub has Ana as "ana.hub", not "ana"
  process.env.HUB_ORIGIN = hub.origin;
  process.env.CHAT_IMPORT_KEY = 'import-secret-123';
  try {
    const doc = await upload(member, projA.id, 'Skipped Then Sent.pdf', [{ p: 1, text: 'Ana wrote this.' }]);
    await new Promise((r) => setTimeout(r, 100));
    const st = (await call('GET', '/api/admin/hub-chats', { cookie: admin })).data;
    assert.match(st.status.skippedUsers.ana.reason, /no account named "ana"/);
    assert.equal((await sdsHistory().getJSON(`hubdoc/${doc.id}`)).status, 'skipped');
    assert.ok((await call('GET', '/api/admin/hub-docs', { cookie: admin })).data.skipped >= 1);

    await call('PUT', '/api/admin/hub-chats/map', { cookie: admin, body: { username: 'ana', hubUsername: 'ana.hub' } });
    hub.calls.length = 0;
    const sync = (await call('POST', '/api/admin/hub-docs/sync', { cookie: admin, body: {} })).data;
    assert.ok(sync.sent >= 1);
    assert.ok(hubDocCalls(hub).every((c) => c.body.username === 'ana.hub'));
    assert.equal(hub.docs.get(`ana.hub:spec-search:${doc.id}`).ready, true);
    assert.ok(!(await call('GET', '/api/admin/hub-chats', { cookie: admin })).data.status.skippedUsers?.ana);
    await call('PUT', '/api/admin/hub-chats/map', { cookie: admin, body: { username: 'ana', hubUsername: '' } });
    await dropDocs(doc);
  } finally {
    delete process.env.HUB_ORIGIN;
    delete process.env.CHAT_IMPORT_KEY;
    hub.close();
  }
});

test('Hub documents: long documents go in slices, and the rules for what still has to be sent', () => {
  const pages = Array.from({ length: 10 }, (_, i) => ({ p: i + 1, text: 'x'.repeat(400) }));
  const slices = sliceOf(pages, 1000);
  assert.deepEqual(slices.map((s) => s.length), [2, 2, 2, 2, 2]);
  assert.deepEqual(slices.flat().map((x) => x.p), pages.map((x) => x.p));
  assert.equal(sliceOf([{ p: 1, text: '   ' }]).length, 0, 'blank pages are not sent');
  assert.equal(sliceOf([{ p: 1, text: 'y'.repeat(5000) }], 1000).length, 1, 'one page is never split');

  const doc = { indexedAt: 111 };
  const now = 10_000_000;
  assert.equal(needsSending(doc, null, 'ana', now), true);
  assert.equal(needsSending(doc, { stamp: 111, hubName: 'ana', status: 'sent', at: now }, 'ana', now), false);
  assert.equal(needsSending(doc, { stamp: 222, hubName: 'ana', status: 'sent', at: now }, 'ana', now), true, 'the document changed');
  assert.equal(needsSending(doc, { stamp: 111, hubName: 'ana', status: 'sent', at: now }, 'ana.s', now), true, 'a different Hub username');
  assert.equal(needsSending(doc, { stamp: 111, hubName: 'ana', status: 'sending', at: now - 60_000 }, 'ana', now), false);
  assert.equal(needsSending(doc, { stamp: 111, hubName: 'ana', status: 'sending', at: now - 11 * 60_000 }, 'ana', now), true);
  assert.equal(needsSending(doc, { stamp: 111, hubName: 'ana', status: 'failed', at: now - 60_000 }, 'ana', now), false);
  assert.equal(needsSending(doc, { stamp: 111, hubName: 'ana', status: 'failed', at: now - 6 * 60_000 }, 'ana', now), true);
  assert.equal(needsSending(doc, { stamp: 111, hubName: 'ana', status: 'skipped', at: now - 3_600_000 }, 'ana', now), false);
  assert.equal(needsSending(doc, { stamp: 111, hubName: 'ana', status: 'skipped', at: now - 7 * 3_600_000 }, 'ana', now), true);
  assert.equal(needsSending(doc, { stamp: 111, hubName: 'ana', status: 'refused', at: now - 99 * 3_600_000 }, 'ana', now), false, 'not retried until the document changes');
});

test('Hub documents: a document over the Hub\'s limits is recorded as not taken, and is not retried every hour', async () => {
  const hub = await mockHub();
  const orig = http.createServer(async (req, res) => {
    for await (const _ of req);
    res.statusCode = 413; res.setHeader('content-type', 'application/json'); res.end('{"error":"That document is longer than the Hub keeps."}');
  });
  await new Promise((r) => orig.listen(0, '127.0.0.1', r));
  hub.close();
  process.env.HUB_ORIGIN = `http://127.0.0.1:${orig.address().port}`;
  process.env.CHAT_IMPORT_KEY = 'import-secret-123';
  try {
    const doc = await upload(member, projA.id, 'Huge Contract.pdf', [{ p: 1, text: 'Too much.' }], 'contract');
    await new Promise((r) => setTimeout(r, 100));
    const st = await sdsHistory().getJSON(`hubdoc/${doc.id}`);
    assert.equal(st.status, 'refused');
    assert.match((await call('GET', '/api/admin/hub-chats', { cookie: admin })).data.status.lastError, /Huge Contract/);
    assert.ok((await call('GET', '/api/admin/hub-docs', { cookie: admin })).data.refused >= 1);
    assert.equal(needsSending(doc, st, 'ana', Date.now() + 99 * 3_600_000), false);
    await dropDocs(doc);
  } finally {
    delete process.env.HUB_ORIGIN;
    delete process.env.CHAT_IMPORT_KEY;
    orig.close();
  }
});

test('Hub chats: the catch-up sends chats that never arrived or changed, and leaves the ones that are there', async () => {
  const hub = await mockHub();
  process.env.HUB_ORIGIN = hub.origin;
  process.env.CHAT_IMPORT_KEY = 'import-secret-123';
  try {
    hub.status = 500; // the answer finishes while the Hub is down, so its copy is missing
    const chat = (await call('POST', `/api/projects/${projA.id}/chats`, { cookie: member, body: {} })).data.chat;
    await ask(chat.id, member, 'A question while the Hub is down.');
    await new Promise((r) => setTimeout(r, 100));
    hub.status = 200;
    hub.calls.length = 0;
    const r1 = await syncChats({ budgetMs: 5000 });
    assert.ok(r1.sent >= 1);
    assert.ok(hub.calls.some((c) => c.url === '/api/chat/import' && c.body.externalId === chat.id));
    hub.calls.length = 0;
    const r2 = await syncChats({ budgetMs: 5000 });
    assert.equal(r2.sent, 0, 'it is there now');
    assert.ok(!hub.calls.some((c) => c.body.externalId === chat.id));
    // a new answer changes the chat, and the catch-up notices if that one is missed
    hub.status = 500;
    await ask(chat.id, member, 'Another while it is down.');
    await new Promise((r) => setTimeout(r, 100));
    hub.status = 200;
    hub.calls.length = 0;
    await syncChats({ budgetMs: 5000 });
    const resent = hub.calls.find((c) => c.url === '/api/chat/import' && c.body.externalId === chat.id);
    assert.ok(resent);
    assert.equal(resent.body.messages.length >= 4, true);
  } finally {
    delete process.env.HUB_ORIGIN;
    delete process.env.CHAT_IMPORT_KEY;
    hub.close();
  }
});

test('history outlives its project; clean up the scenario projects', async () => {
  const before = (await call('GET', '/api/history?q=camera', { cookie: admin })).data.entries.length;
  assert.ok(before >= 2);
  for (const id of [camera.job.id, camera.oml.id]) assert.equal((await call('DELETE', `/api/projects/${id}`, { cookie: admin })).status, 200);
  assert.equal((await call('GET', '/api/history?q=camera', { cookie: admin })).data.entries.length, before);
  // the author or an admin can still remove a bad entry
  const e = (await call('GET', `/api/history?q=camera&type=rfi`, { cookie: admin })).data.entries[0];
  assert.equal((await call('DELETE', `/api/history/${e.projectId}/${e.id}`, { cookie: admin })).status, 200);
  assert.equal((await call('GET', `/api/history/${e.projectId}/${e.id}`, { cookie: admin })).status, 404);
});

test('deleting a document removes it from search; project delete cascades', async () => {
  assert.equal((await call('DELETE', `/api/documents/${docId}`, { cookie: member })).status, 200);
  const r = await call('GET', '/api/archive/search?q=pull%20box%20gauge', { cookie: admin });
  assert.ok(!r.data.results.some((x) => x.docId === docId)); // the deleted document is gone (the other spec still matches)
  assert.equal((await call('DELETE', `/api/projects/${projB.id}`, { cookie: admin })).status, 200);
  assert.equal((await call('GET', '/api/archive/documents', { cookie: admin })).data.documents.length, 0);
});

test('chats read the bound standard revision and the contract; other revisions are labeled as not binding', async () => {
  const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
  const std = (await call('POST', '/api/library', { cookie: admin, body: { name: 'Yale Standards' } })).data.standard;
  const libUpload = async (revId, filename, text) => {
    const st = await call('POST', `/api/library/${std.id}/revisions/${revId}/documents`, { cookie: admin, body: { filename, size: 100, fileHash: hash(filename + text) } });
    const id = st.data.doc.id;
    await call('PUT', `/api/documents/${id}/parts/0`, { cookie: admin, body: Buffer.from('%PDF'), raw: true });
    await call('POST', `/api/documents/${id}/pages`, { cookie: admin, body: { batch: 0, pages: [{ p: 1, text }] } });
    return (await call('POST', `/api/documents/${id}/finalize`, { cookie: admin, body: { parts: 1, pageCount: 1 } })).data.doc;
  };
  const r1 = (await call('POST', `/api/library/${std.id}/revisions`, { cookie: admin, body: { date: '2022-03-28' } })).data.revision;
  const old = await libUpload(r1.id, '26 05 33 Raceway_20220328.pdf', 'Pull box gauge: 14 gauge steel under the 2022 Yale standard.');
  const r2 = (await call('POST', `/api/library/${std.id}/revisions`, { cookie: admin, body: { date: '2026-01-01' } })).data.revision;
  const fresh = await libUpload(r2.id, '26 05 33 Raceway_20260101.pdf', 'Pull box gauge: 12 gauge steel under the 2026 Yale standard.');
  assert.notEqual(old.id, fresh.id);

  const proj = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Awarded 2022', bidDate: '2022-06-01', awardDate: '2022-09-15' } })).data.project;
  await call('PUT', `/api/projects/${proj.id}/standards`, { cookie: admin, body: { standardId: std.id, revisionId: r1.id, basis: 'award' } });
  const contract = await upload(admin, proj.id, 'Contract Exhibit B.pdf', [{ p: 1, text: 'Pull box gauge: the contractor shall furnish dual handle pistol grip band saws.' }], 'contract');
  assert.equal(contract.kind, 'contract');
  const other = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Elsewhere', shared: true } })).data.project;
  await upload(admin, other.id, 'Elsewhere Contract.pdf', [{ p: 1, text: 'Pull box gauge: secret terms of another job.' }], 'contract');

  // project only: the bound revision and this project's contract, nothing else
  let chat = (await call('POST', `/api/projects/${proj.id}/chats`, { cookie: admin, body: { useArchive: false } })).data.chat;
  claudeCalls = [];
  await ask(chat.id, admin, 'pull box gauge?');
  let seen = claudeCalls[1].messages[2].content[0].content;
  assert.match(seen, new RegExp(`\\[doc ${old.id} \\| OTHER SPEC \\|[^\\]]*bound revision: Yale Standards, revision 2022-03-28`));
  assert.match(seen, new RegExp(`\\[doc ${contract.id} \\| CONTRACT \\|`));
  assert.ok(!seen.includes(fresh.id), 'the 2026 revision is not read');
  assert.ok(!seen.includes('secret terms'), 'another job contract is never read');
  const sys = claudeCalls[0].system.map((b) => b.text).join('\n');
  assert.match(sys, /bound to revision 2022-03-28/);
  assert.match(sys, /in effect on the award date/);
  assert.match(sys, /Newer revision in the Library: 2026-01-01/);
  assert.match(sys, /Award date: 2022-09-15/);

  // archive on: the newer revision appears, clearly not this project's
  chat = (await call('POST', `/api/projects/${proj.id}/chats`, { cookie: admin, body: { useArchive: true } })).data.chat;
  claudeCalls = [];
  await ask(chat.id, admin, 'pull box gauge?');
  seen = claudeCalls[1].messages[2].content[0].content;
  assert.match(seen, new RegExp(`\\[doc ${fresh.id} \\| OTHER SPEC \\|[^\\]]*NOT this project's revision \\(this project is bound to 2022-03-28\\)`));
  assert.ok(!seen.includes('secret terms'), 'another job contract stays private even with the archive on');

  // ticking a bound document off removes it from this project's reading, not from the Library
  await call('PATCH', `/api/projects/${proj.id}/standards/${std.id}/documents`, { cookie: admin, body: { enabled: false, ids: [old.id] } });
  chat = (await call('POST', `/api/projects/${proj.id}/chats`, { cookie: admin, body: { useArchive: false } })).data.chat;
  claudeCalls = [];
  await ask(chat.id, admin, 'pull box gauge?');
  seen = claudeCalls[1].messages[2].content[0].content;
  assert.ok(!seen.includes(old.id));
  assert.equal((await call('GET', `/api/documents/${old.id}`, { cookie: admin })).status, 200);

  for (const id of [proj.id, other.id]) await call('DELETE', `/api/projects/${id}`, { cookie: admin });
  await call('DELETE', `/api/projects/${proj.id}/standards/${std.id}`, { cookie: admin });
  await call('DELETE', `/api/library/${std.id}`, { cookie: admin });
});

test("project specs added to the Library are still read as the job's own project specs; anyone on the project can add them", async () => {
  const proj = (await call('POST', '/api/projects', { cookie: member, body: { name: 'Member job', awardDate: '2025-10-01' } })).data.project;
  const p1 = await upload(member, proj.id, '26 05 33 Raceway_20250901.pdf', [{ p: 1, text: 'Pull box gauge: the job spec requires 12 gauge steel.' }], 'project');
  const p2 = await upload(member, proj.id, '26 05 26 Grounding_20250901.pdf', [{ p: 1, text: 'Grounding: the job spec requires copper-clad rods.' }], 'project');
  const o1 = await upload(member, proj.id, 'Owner Standard_20250901.pdf', [{ p: 1, text: 'Pull box gauge: the owner standard says 14 gauge.' }], 'other');
  const adoptPath = `/api/projects/${proj.id}/standards/adopt`;

  // the files must be of the kind chosen
  assert.equal((await call('POST', adoptPath, { cookie: member, body: { role: 'project', docIds: [o1.id], newStandard: { name: 'Nope' }, revisionDate: '2025-09-01' } })).status, 400);
  assert.equal((await call('GET', '/api/library', { cookie: member })).data.standards.length, 0, 'nothing was created by the refused request');

  const r = await call('POST', adoptPath, { cookie: member, body: { role: 'project', docIds: [p1.id, p2.id], newStandard: { name: 'Member job specs' }, revisionDate: '2025-09-01' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.moved, 2);
  assert.equal(r.data.role, 'project');
  assert.equal(r.data.pinned, true);
  let now = (await call('GET', `/api/projects/${proj.id}`, { cookie: member })).data;
  assert.deepEqual(now.documents.map((d) => d.kind), ['other'], 'the project specs left the job uploads; the reference spec stayed');
  assert.equal(now.standards[0].role, 'project');
  assert.equal(now.standards[0].docs.length, 2);

  // a standard the job uses as its project specs cannot also take its reference specs
  const clash = await call('POST', adoptPath, { cookie: member, body: { role: 'other', docIds: [o1.id], standardId: r.data.standardId, revisionDate: '2025-09-01' } });
  assert.equal(clash.status, 400);
  assert.match(clash.data.error || '', /already uses/);

  // changing the revision keeps how the job uses it
  await call('POST', `/api/library/${r.data.standardId}/revisions`, { cookie: member, body: { date: '2026-03-01' } });
  const std = (await call('GET', `/api/library/${r.data.standardId}`, { cookie: member })).data.standard;
  const newest = std.revisions[0];
  const put = await call('PUT', `/api/projects/${proj.id}/standards`, { cookie: member, body: { standardId: std.id, revisionId: newest.id, basis: 'manual' } });
  assert.equal(put.status, 200);
  assert.equal(put.data.standards[0].role, 'project');
  await call('PUT', `/api/projects/${proj.id}/standards`, { cookie: member, body: { standardId: std.id, revisionId: std.revisions[1].id, basis: 'award' } });

  // the chat reads them as PROJECT SPEC (the job's own requirements), not as reference material
  const chat = (await call('POST', `/api/projects/${proj.id}/chats`, { cookie: member, body: { useArchive: false } })).data.chat;
  claudeCalls = [];
  await ask(chat.id, member, 'pull box gauge?');
  const seen = claudeCalls[1].messages[2].content[0].content;
  assert.match(seen, new RegExp(`\\[doc ${p1.id} \\| PROJECT SPEC \\|[^\\]]*bound revision: Member job specs, revision 2025-09-01`));
  assert.match(seen, new RegExp(`\\[doc ${o1.id} \\| OTHER SPEC \\|`));
  assert.match(claudeCalls[0].system.map((b) => b.text).join('\n'), /uses these files as its own PROJECT SPECS/);

  await call('DELETE', `/api/projects/${proj.id}`, { cookie: admin });
  await call('DELETE', `/api/library/${std.id}`, { cookie: admin });
});

test('a long contract of thin pages uploads: many pages per request are fine, absurd batches are refused with a clear message', async () => {
  const proj = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Long contract job' } })).data.project;
  const created = await call('POST', `/api/projects/${proj.id}/documents`, { cookie: admin, body: { filename: 'Full Contract.pdf', size: 5000, kind: 'contract' } });
  const id = created.data.doc.id;
  assert.equal((await call('PUT', `/api/documents/${id}/parts/0`, { cookie: admin, body: Buffer.from('%PDF-fake'), raw: true })).status, 200);
  const mk = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ p: from + i, text: `Page ${from + i}. Exhibit signature page, nothing else here.` }));
  // 450 thin pages in one request: the old limit (400) refused this and the upload failed with "Bad page batch."
  assert.equal((await call('POST', `/api/documents/${id}/pages`, { cookie: admin, body: { batch: 0, pages: mk(1, 450) } })).status, 200);
  assert.equal((await call('POST', `/api/documents/${id}/pages`, { cookie: admin, body: { batch: 1, pages: mk(451, 600) } })).status, 200);
  const tooMany = await call('POST', `/api/documents/${id}/pages`, { cookie: admin, body: { batch: 2, pages: mk(1, 1001) } });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.data.error, /Too many pages in one request/);
  assert.equal((await call('POST', `/api/documents/${id}/pages`, { cookie: admin, body: { batch: -1, pages: [] } })).status, 400);
  const fin = await call('POST', `/api/documents/${id}/finalize`, { cookie: admin, body: { parts: 1, pageCount: 600 } });
  assert.equal(fin.status, 200, JSON.stringify(fin.data));
  assert.equal(fin.data.doc.pages, 600);
  assert.equal(fin.data.doc.kind, 'contract');
  await call('DELETE', `/api/projects/${proj.id}`, { cookie: admin });
});

test('cannot remove or disable the last admin', async () => {
  const users = (await call('GET', '/api/admin/users', { cookie: admin })).data.users;
  const boss = users.find((u) => u.username === 'boss');
  assert.equal((await call('PATCH', `/api/admin/users/${boss.id}`, { cookie: admin, body: { role: 'member' } })).status, 400);
  assert.equal((await call('DELETE', `/api/admin/users/${boss.id}`, { cookie: admin })).status, 400);
});
