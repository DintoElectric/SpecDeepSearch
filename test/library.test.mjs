// Library: standards bundled once with dated revisions, pinned to projects by bid/award date,
// duplicate protection, and private contract documents.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { parseDocDate, revisionInEffect, sectionKey } from '../netlify/lib/library.mjs';

let api, dataDir;

before(async () => {
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'sds-lib-test-'));
  Object.assign(process.env, {
    LOCAL_DATA_DIR: dataDir,
    SESSION_SECRET: 'test-secret-test-secret-test-secret',
    ADMIN_USERNAME: 'boss',
    ADMIN_PASSWORD: 'boss-password-1',
    ANTHROPIC_API_KEY: 'test-key',
  });
  delete process.env.HUB_FEED_URL;
  api = (await import('../netlify/functions/api.mjs')).default;
});
after(() => rmSync(dataDir, { recursive: true, force: true }));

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
const hashOf = (s) => crypto.createHash('sha256').update(s).digest('hex');

let admin, member, std, rev1, rev2, rev3;

/** Push one file through the whole upload pipeline. `start` is the first request; returns its result and the finalize result. */
async function push(cookie, startPath, { filename, text, kind, force = false, hash }) {
  const fileHash = hash || hashOf(`file:${filename}:${text}`);
  const start = await call('POST', startPath, { cookie, body: { filename, size: 2000, fileHash, ...(kind ? { kind } : {}), ...(force ? { force: true } : {}) } });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  if (!start.data.doc) return { start: start.data };
  const id = start.data.doc.id;
  assert.equal((await call('PUT', `/api/documents/${id}/parts/0`, { cookie, body: Buffer.from('%PDF-fake'), raw: true })).status, 200);
  assert.equal((await call('POST', `/api/documents/${id}/pages`, { cookie, body: { batch: 0, pages: [{ p: 1, text }] } })).status, 200);
  const fin = await call('POST', `/api/documents/${id}/finalize`, { cookie, body: { parts: 1, pageCount: 1, ...(force ? { force: true } : {}) } });
  assert.equal(fin.status, 200, JSON.stringify(fin.data));
  return { start: start.data, fin: fin.data };
}

test('file names carry the revision date: Yale-style names parse to dates', () => {
  assert.equal(parseDocDate('26 24 04 Panelboards_20240901_FINAL.pdf'), '2024-09-01');
  assert.equal(parseDocDate('26 05 53 Identification of Electrical Systems_08_01_17.pdf'), '2017-08-01');
  assert.equal(parseDocDate('28 00 00  Fire Alarm  Sept 25  FINAL.pdf'), '2025-09-01');
  assert.equal(parseDocDate('Introduction and General Guidelines REV26_01.pdf'), '2026-01-01');
  assert.equal(parseDocDate('Design Standards Table of Contents 2026_08.pdf'), '2026-08-01');
  assert.equal(parseDocDate('26 05 33 Raceway and Boxes.pdf'), '');
  // the section number is not mistaken for a date, and one section keeps one identity across dated versions
  assert.equal(sectionKey({ section: '26 24 04', title: 'Panelboards' }), sectionKey({ section: '26 24 04', title: 'Panelboards 2' }));
  assert.equal(sectionKey({ section: '', title: 'Introduction and General Guidelines REV26 01' }), sectionKey({ section: '', title: 'Introduction and General Guidelines' }));
});

test('the revision in effect on a date is the newest one dated on or before it', () => {
  const s = { revisions: [{ id: 'a', date: '2022-03-28', createdAt: 1 }, { id: 'b', date: '2026-01-01', createdAt: 2 }] };
  assert.equal(revisionInEffect(s, '2022-03-27'), null);
  assert.equal(revisionInEffect(s, '2022-03-28').id, 'a');
  assert.equal(revisionInEffect(s, '2025-12-31').id, 'a');
  assert.equal(revisionInEffect(s, '2026-01-01').id, 'b');
  assert.equal(revisionInEffect(s, ''), null);
});

test('sign in; create a standard; only admins can set the web address it is checked at', async () => {
  const r = await call('POST', '/api/auth/login', { body: { username: 'boss', password: 'boss-password-1' } });
  admin = cookieOf(r);
  const mk = await call('POST', '/api/admin/users', { cookie: admin, body: { username: 'sam', displayName: 'Sam', password: 'sam-password-12', role: 'member' } });
  assert.equal(mk.status, 200, JSON.stringify(mk.data));
  const login = await call('POST', '/api/auth/login', { body: { username: 'sam', password: 'sam-password-12' } });
  const changed = await call('POST', '/api/auth/password', { cookie: cookieOf(login), body: { current: 'sam-password-12', next: 'sam-password-34-x' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  member = cookieOf(changed);

  const created = await call('POST', '/api/library', { cookie: member, body: { name: 'Yale Design Standards', publisher: 'Yale University', sourceUrl: 'https://169.254.169.254/' } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  std = created.data.standard;
  assert.equal(std.sourceUrl, ''); // a member cannot point the server at an address
  assert.equal((await call('PATCH', `/api/library/${std.id}`, { cookie: member, body: { sourceUrl: 'https://facilities.yale.edu/x' } })).status, 403);
  const ok = await call('PATCH', `/api/library/${std.id}`, { cookie: admin, body: { sourceUrl: 'https://facilities.yale.edu/x', intervalDays: 90 } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.standard.sourceUrl, 'https://facilities.yale.edu/x');
  assert.equal((await call('PATCH', `/api/library/${std.id}`, { cookie: admin, body: { sourceUrl: 'file:///etc/passwd' } })).status, 400);
});

test('a revision bundles its documents; the next revision carries unchanged ones and replaces updated ones', async () => {
  rev1 = (await call('POST', `/api/library/${std.id}/revisions`, { cookie: member, body: { date: '2022-03-28', label: '2022 standards' } })).data.revision;
  const dup = await call('POST', `/api/library/${std.id}/revisions`, { cookie: member, body: { date: '2022-03-28' } });
  assert.equal(dup.status, 409);
  assert.equal((await call('POST', `/api/library/${std.id}/revisions`, { cookie: member, body: { date: 'soon' } })).status, 400);

  const up = (rid, filename, text) => push(member, `/api/library/${std.id}/revisions/${rid}/documents`, { filename, text });
  await up(rev1.id, '26 24 04 Panelboards_20220328_FINAL.pdf', 'Panelboards shall have 25 percent spare capacity.');
  await up(rev1.id, '26 05 26 Grounding and Bonding_06_15_16.pdf', 'Ground rods shall be copper-clad.');
  await up(rev1.id, '26 29 23 Variable Frequency Drives 1.pdf', 'VFD one: bypass required.');
  await up(rev1.id, '26 29 23 Variable Frequency Drives.pdf', 'VFD two: harmonic filter required.'); // same section uploaded fresh: both kept

  let detail = (await call('GET', `/api/library/${std.id}`, { cookie: member })).data.standard;
  assert.equal(detail.revisions.length, 1);
  assert.equal(detail.revisions[0].documents.length, 4);
  const panel1 = detail.revisions[0].documents.find((d) => d.section === '26 24 04');
  assert.equal(panel1.docDate, '2022-03-28');

  rev2 = (await call('POST', `/api/library/${std.id}/revisions`, { cookie: member, body: { date: '2026-01-01', label: '2026 standards' } })).data.revision;
  assert.equal(rev2.docCount, 4); // carried over, stored once
  const r = await up(rev2.id, '26 24 04 Panelboards_20260101_FINAL.pdf', 'Panelboards shall have 30 percent spare capacity.');
  assert.equal(r.fin.replaced.length, 1);

  detail = (await call('GET', `/api/library/${std.id}`, { cookie: member })).data.standard;
  const [newest, oldest] = detail.revisions; // newest first
  assert.equal(newest.date, '2026-01-01');
  assert.equal(newest.documents.length, 4);
  assert.equal(oldest.documents.length, 4);
  assert.notEqual(newest.documents.find((d) => d.section === '26 24 04').id, oldest.documents.find((d) => d.section === '26 24 04').id);
  assert.equal(newest.documents.find((d) => d.section === '26 05 26').id, oldest.documents.find((d) => d.section === '26 05 26').id); // shared, not copied

  const cmp = (await call('GET', `/api/library/${std.id}/compare?a=${rev1.id}&b=${rev2.id}`, { cookie: member })).data.compare;
  assert.equal(cmp.changed.length, 1);
  assert.equal(cmp.changed[0].to.section, '26 24 04');
  assert.equal(cmp.changed[0].pagesDiffer, 1);
  assert.equal(cmp.same, 3);
  assert.equal(cmp.added.length + cmp.removed.length, 0);
});

test('uploading a file the bundle already holds adds nothing', async () => {
  const same = await call('POST', `/api/library/${std.id}/revisions/${rev2.id}/documents`, {
    cookie: member, body: { filename: 'x.pdf', size: 10, fileHash: hashOf('file:26 05 26 Grounding and Bonding_06_15_16.pdf:Ground rods shall be copper-clad.') },
  });
  assert.equal(same.status, 200);
  assert.ok(same.data.reused);
  assert.equal(same.data.alreadyInRevision, true);
  // different file bytes, same words: caught when the text is read
  const again = await push(member, `/api/library/${std.id}/revisions/${rev2.id}/documents`, { filename: 'Grounding resaved.pdf', text: 'Ground rods shall be copper-clad.' });
  assert.ok(again.fin.reused);
  const detail = (await call('GET', `/api/library/${std.id}`, { cookie: member })).data.standard;
  assert.equal(detail.revisions[0].documents.length, 4);
});

test('a project is bound to the revision in effect when it was awarded, and can see newer ones', async () => {
  const proj = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'OML', shared: true, bidDate: '2022-06-01', awardDate: '2022-09-15' } })).data.project;
  assert.equal(proj.awardDate, '2022-09-15');
  assert.equal((await call('PATCH', `/api/projects/${proj.id}`, { cookie: admin, body: { awardDate: 'sometime' } })).status, 400);

  const info = (await call('GET', `/api/library/${std.id}?project=${proj.id}`, { cookie: member })).data.standard;
  assert.equal(info.suggest.bid.id, rev1.id);
  assert.equal(info.suggest.award.id, rev1.id);
  assert.equal(info.pin, null);

  const pin = await call('PUT', `/api/projects/${proj.id}/standards`, { cookie: member, body: { standardId: std.id, revisionId: rev1.id, basis: 'award' } });
  assert.equal(pin.status, 200, JSON.stringify(pin.data));
  assert.equal(pin.data.standards[0].newerRevisions, 1);

  const got = (await call('GET', `/api/projects/${proj.id}`, { cookie: member })).data;
  assert.equal(got.standards.length, 1);
  assert.equal(got.standards[0].revisionDate, '2022-03-28');
  assert.equal(got.standards[0].docs.length, 4);
  assert.equal(got.standards[0].latestRevisionDate, '2026-01-01');

  // a project awarded later is suggested the newer revision
  const later = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Later job', shared: true, awardDate: '2026-02-01' } })).data.project;
  const s2 = (await call('GET', `/api/library/${std.id}?project=${later.id}`, { cookie: member })).data.standard;
  assert.equal(s2.suggest.award.id, rev2.id);
  assert.equal(s2.suggest.bid, null);

  // tick documents off
  const first = got.standards[0].docs[0].id;
  const off = await call('PATCH', `/api/projects/${proj.id}/standards/${std.id}/documents`, { cookie: member, body: { enabled: false, ids: [first, 'not-a-doc'] } });
  assert.deepEqual(off.data.off, [first]);
  assert.equal((await call('GET', `/api/projects/${proj.id}`, { cookie: member })).data.standards[0].off.length, 1);
  rev3 = { proj, later };
});

test('a revision that a project reads is protected; library files cannot be deleted one by one', async () => {
  assert.equal((await call('DELETE', `/api/library/${std.id}/revisions/${rev1.id}`, { cookie: admin })).status, 409);
  assert.equal((await call('PATCH', `/api/library/${std.id}/revisions/${rev1.id}`, { cookie: member, body: { label: 'changed' } })).status, 200); // label only: harmless
  assert.equal((await call('PATCH', `/api/library/${std.id}/revisions/${rev1.id}`, { cookie: member, body: { date: '2022-04-01' } })).status, 403); // the date decides who is bound to it
  const detail = (await call('GET', `/api/library/${std.id}`, { cookie: member })).data.standard;
  const old = detail.revisions.find((r) => r.id === rev1.id);
  assert.equal((await call('POST', `/api/library/${std.id}/revisions/${rev1.id}/documents`, { cookie: member, body: { filename: 'n.pdf', size: 5 } })).status, 403);
  assert.equal((await call('DELETE', `/api/documents/${old.documents[0].id}`, { cookie: admin })).status, 409);
  assert.equal((await call('DELETE', `/api/library/${std.id}`, { cookie: admin })).status, 409);
});

test('the archive shows each library file once, named for its standard and revisions', async () => {
  const docs = (await call('GET', '/api/archive/documents', { cookie: member })).data.documents;
  const lib = docs.filter((d) => d.standardId === std.id);
  assert.equal(lib.length, 5); // 4 in the 2022 revision plus the one replaced in 2026
  assert.ok(lib.every((d) => d.projectName === 'Library: Yale Design Standards'));
  const ground = lib.find((d) => d.section === '26 05 26');
  assert.deepEqual(ground.revisions.map((r) => r.date), ['2022-03-28', '2026-01-01']); // in both revisions, stored once
  const hits = (await call('GET', '/api/archive/search?q=panelboards%20spare%20capacity', { cookie: member })).data.results;
  assert.ok(hits.length >= 1);
  assert.ok(hits.every((h) => h.projectName.startsWith('Library:')));
});

test('the same file is not stored twice across projects; "add anyway" is a choice', async () => {
  const a = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Job A', shared: true } })).data.project;
  const b = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Job B', shared: true } })).data.project;
  const first = await push(admin, `/api/projects/${a.id}/documents`, { filename: '26 05 33 Raceway.pdf', text: 'Raceway and boxes spec text.' });
  assert.ok(first.fin.doc.contentHash);
  const again = await push(admin, `/api/projects/${a.id}/documents`, { filename: '26 05 33 Raceway.pdf', text: 'Raceway and boxes spec text.' });
  assert.equal(again.start.duplicate.sameProject, true);
  assert.equal(again.start.duplicate.where, 'Project: Job A');
  const other = await push(admin, `/api/projects/${b.id}/documents`, { filename: '26 05 33 Raceway.pdf', text: 'Raceway and boxes spec text.' });
  assert.equal(other.start.duplicate.projectId, a.id);
  const resaved = await push(admin, `/api/projects/${b.id}/documents`, { filename: 'Raceway resaved.pdf', text: 'Raceway  and boxes   spec text.' });
  assert.equal(resaved.fin.duplicate.projectName, 'Job A'); // same words, different bytes
  await call('DELETE', `/api/documents/${resaved.fin.doc.id}`, { cookie: admin });
  const forced = await push(admin, `/api/projects/${b.id}/documents`, { filename: '26 05 33 Raceway.pdf', text: 'Raceway and boxes spec text.', force: true });
  assert.ok(forced.fin.doc.id);
});

test('contract documents are private to the project and stay out of the company archive', async () => {
  const priv = (await call('POST', '/api/projects', { cookie: admin, body: { name: 'Private job' } })).data.project;
  const c = await push(admin, `/api/projects/${priv.id}/documents`, { filename: 'Contract Exhibit B.pdf', text: 'Contractor shall provide dual handle pistol grip band saws.', kind: 'contract' });
  assert.equal(c.fin.doc.kind, 'contract');
  assert.equal((await call('GET', `/api/documents/${c.fin.doc.id}`, { cookie: member })).status, 403);
  assert.equal((await call('GET', `/api/documents/${c.fin.doc.id}/pages/1`, { cookie: admin })).status, 200);
  const archive = (await call('GET', '/api/archive/documents', { cookie: admin })).data.documents;
  assert.ok(!archive.some((d) => d.id === c.fin.doc.id));
  const search = (await call('GET', '/api/archive/search?q=pistol%20grip%20band%20saws', { cookie: admin })).data.results;
  assert.equal(search.length, 0);
  // the same contract file uploaded again to the same project is caught; a different project may hold its own copy
  const again = await push(admin, `/api/projects/${priv.id}/documents`, { filename: 'Contract Exhibit B.pdf', text: 'Contractor shall provide dual handle pistol grip band saws.', kind: 'contract' });
  assert.ok(again.start.duplicate);
  const project = (await call('GET', `/api/projects/${priv.id}`, { cookie: admin })).data;
  assert.equal(project.documents.filter((d) => d.kind === 'contract').length, 1);
});

test('removing a project releases its pin; an unused standard can then be deleted', async () => {
  assert.equal((await call('DELETE', `/api/projects/${rev3.proj.id}/standards/${std.id}`, { cookie: member })).status, 200);
  assert.equal((await call('DELETE', `/api/library/${std.id}/revisions/${rev1.id}`, { cookie: admin })).status, 200);
  const detail = (await call('GET', `/api/library/${std.id}`, { cookie: member })).data.standard;
  assert.equal(detail.revisions.length, 1);
  assert.equal(detail.revisions[0].documents.length, 4); // the 2022 Panelboards copy is gone, the shared ones stay
  assert.equal((await call('DELETE', `/api/library/${std.id}`, { cookie: admin })).status, 200);
  assert.equal((await call('GET', '/api/library', { cookie: member })).data.standards.length, 0);
});

test('cleanup: older documents get hashes, duplicates are found, and reference specs move into a Library standard', async () => {
  const data = await import('../netlify/lib/data.mjs');
  const mk = async (name, extra = {}) => (await call('POST', '/api/projects', { cookie: admin, body: { name, shared: true, ...extra } })).data.project;
  const oml = await mk('OML cleanup', { awardDate: '2022-09-15' });
  const job2 = await mk('Job2 cleanup', { awardDate: '2026-02-01' });
  const yale1 = 'Yale: Panelboards shall be 42 circuit, 25 percent spare.';
  const yale2 = 'Yale: Grounding rods copper-clad, 10 feet.';
  const newer = 'Yale 2026: Panelboards shall be 42 circuit, 30 percent spare.';

  // the same Yale files uploaded as "Other specs" in two jobs (force = the user chose "add anyway" back then)
  const a1 = (await push(admin, `/api/projects/${oml.id}/documents`, { filename: '26 24 04 Panelboards_20220328_FINAL.pdf', text: yale1, kind: 'other', force: true })).fin.doc;
  const a2 = (await push(admin, `/api/projects/${oml.id}/documents`, { filename: '26 05 26 Grounding_06_15_16.pdf', text: yale2, kind: 'other', force: true })).fin.doc;
  const a3 = (await push(admin, `/api/projects/${oml.id}/documents`, { filename: '26 05 26 Grounding copy.pdf', text: yale2, kind: 'other', force: true })).fin.doc; // same project twice
  const b1 = (await push(admin, `/api/projects/${job2.id}/documents`, { filename: '26 24 04 Panelboards_20220328_FINAL.pdf', text: yale1, kind: 'other', force: true })).fin.doc;
  const b2 = (await push(admin, `/api/projects/${job2.id}/documents`, { filename: '26 24 04 Panelboards_20260101_FINAL.pdf', text: newer, kind: 'other', force: true })).fin.doc;
  const spec = (await push(admin, `/api/projects/${oml.id}/documents`, { filename: '26 05 33 Raceway.pdf', text: 'Raceway: job spec.', force: true })).fin.doc;
  const spec2 = (await push(admin, `/api/projects/${job2.id}/documents`, { filename: '26 05 33 Raceway.pdf', text: 'Raceway: job spec.', force: true })).fin.doc;
  await call('PATCH', `/api/projects/${oml.id}/documents`, { cookie: admin, body: { enabled: false, ids: [a2.id] } }); // OML had switched this one off

  // pretend these were uploaded before hashes existed
  for (const d of [a1, a2, a3, b1, b2]) { const cur = await data.getDoc(d.id); delete cur.contentHash; delete cur.docDate; await data.saveDoc(cur); }
  let scan = (await call('GET', '/api/admin/duplicates', { cookie: admin })).data;
  assert.equal(scan.missing, 5);
  assert.equal((await call('GET', '/api/admin/duplicates', { cookie: member })).status, 403);
  const filled = (await call('POST', '/api/admin/hashes', { cookie: admin, body: {} })).data;
  assert.equal(filled.processed, 5);
  assert.equal(filled.remaining, 0);
  assert.equal((await data.getDoc(b2.id)).docDate, '2026-01-01');

  scan = (await call('GET', '/api/admin/duplicates', { cookie: admin })).data;
  assert.equal(scan.missing, 0);
  const byAction = (act) => scan.groups.filter((g) => g.action === act);
  assert.equal(byAction('move_to_library').length, 1); // panelboards 2022: the same reference spec in OML and Job2
  assert.equal(byAction('remove_extras').length, 1); // grounding: twice in OML
  const jobsGroup = scan.groups.find((g) => g.docs.some((d) => d.id === spec.id));
  assert.equal(jobsGroup.action, 'jobs'); // the raceway job spec in two jobs: each keeps its own
  assert.deepEqual(jobsGroup.docs.map((d) => d.id).sort(), [spec.id, spec2.id].sort());
  const grounding = scan.groups.find((g) => g.docs.some((d) => d.id === a2.id));
  assert.equal(grounding.docs.length, 2);

  // the archive shows the job spec once
  const search = (await call('GET', '/api/archive/search?q=raceway%20job%20spec', { cookie: admin })).data.results.filter((r) => /job spec/.test(r.snippet));
  assert.equal(search.length, 1);
  assert.equal(search[0].alsoIn.length, 1);

  // same-project copies: keep one, delete the rest; the removed id still opens the kept document
  assert.equal((await call('POST', '/api/admin/duplicates/remove', { cookie: admin, body: { keepId: a2.id, removeIds: [b1.id] } })).status, 400); // not in the same project
  const rm = await call('POST', '/api/admin/duplicates/remove', { cookie: admin, body: { keepId: a2.id, removeIds: [a3.id] } });
  assert.deepEqual(rm.data.removed, [a3.id]);
  assert.equal((await call('GET', `/api/documents/${a3.id}`, { cookie: member })).data.doc.id, a2.id);

  // move OML's reference specs into a new standard, dated by its newest file
  const adopt = await call('POST', '/api/admin/library/adopt', { cookie: admin, body: { projectId: oml.id, docIds: [a1.id, a2.id, 'bogus'], newStandard: { name: 'Yale Standards (moved)' }, revisionDate: '2022-03-28' } });
  assert.equal(adopt.status, 200, JSON.stringify(adopt.data));
  assert.equal(adopt.data.moved, 2);
  assert.equal(adopt.data.pinned, true);
  const omlNow = (await call('GET', `/api/projects/${oml.id}`, { cookie: admin })).data;
  assert.ok(!omlNow.documents.some((d) => d.kind === 'other'), 'the reference specs left the project');
  assert.equal(omlNow.documents.filter((d) => d.kind !== 'other').length, 1);
  assert.equal(omlNow.standards[0].standardName, 'Yale Standards (moved)');
  assert.equal(omlNow.standards[0].revisionDate, '2022-03-28');
  assert.deepEqual(omlNow.standards[0].off, [a2.id]); // switched off before, still switched off

  // Job2 uploaded the same 2022 file plus a newer one: the identical file merges, the newer one starts the 2026 revision
  const stdId = adopt.data.standardId;
  const j1 = await call('POST', '/api/admin/library/adopt', { cookie: admin, body: { projectId: job2.id, docIds: [b1.id], standardId: stdId, revisionDate: '2022-03-28' } });
  assert.equal(j1.data.merged, 1);
  assert.equal(j1.data.moved, 0);
  assert.equal((await call('GET', `/api/documents/${b1.id}`, { cookie: member })).data.doc.id, a1.id); // old citation still opens
  const j2 = await call('POST', '/api/admin/library/adopt', { cookie: admin, body: { projectId: job2.id, docIds: [b2.id], standardId: stdId, revisionDate: '2026-01-01' } });
  assert.equal(j2.status, 200, JSON.stringify(j2.data));
  assert.equal(j2.data.keptOtherRevision, true); // Job2 is already bound to the 2022 revision: not silently moved
  const std2 = (await call('GET', `/api/library/${stdId}`, { cookie: admin })).data.standard;
  assert.equal(std2.revisions.length, 2);
  assert.equal(std2.revisions[0].documents.length, 1); // the 2026 revision holds only what was moved into it
  assert.equal(std2.revisions[1].documents.length, 2);

  scan = (await call('GET', '/api/admin/duplicates', { cookie: admin })).data;
  assert.ok(!scan.groups.some((g) => g.docs.some((d) => d.id === a1.id)), 'the Panelboards 2022 file is stored once now');
  for (const id of [oml.id, job2.id]) { await call('DELETE', `/api/projects/${id}/standards/${stdId}`, { cookie: admin }); await call('DELETE', `/api/projects/${id}`, { cookie: admin }); }
  await call('DELETE', `/api/library/${stdId}`, { cookie: admin });
});
