// Update check: reads a (fake) standards web page, notices newer or changed files, raises an alert that a person
// acknowledges, and reports a site problem as "could not check" rather than "unchanged".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';

let api, dataDir, site, siteUrl, check, admin, std;
const hashOf = (s) => crypto.createHash('sha256').update(s).digest('hex');

// What the fake website serves right now (the tests change it between checks).
const web = { status: 200, files: [], extraLinks: '' };
const link = (name, text) => `<li><a href="/files/${encodeURIComponent(name)}">${text || name}</a></li>`;

before(async () => {
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'sds-check-test-'));
  site = http.createServer((req, res) => {
    if (req.url.startsWith('/files/')) {
      const name = decodeURIComponent(req.url.slice(7));
      const f = web.files.find((x) => x.name === name);
      if (!f) { res.statusCode = 404; return res.end(); }
      res.setHeader('last-modified', new Date(`${f.modified}T12:00:00Z`).toUTCString());
      res.setHeader('content-length', String(f.length));
      res.setHeader('content-type', 'application/pdf');
      return res.end(req.method === 'HEAD' ? undefined : Buffer.alloc(f.length));
    }
    if (req.url.startsWith('/standards')) {
      res.statusCode = web.status;
      res.setHeader('content-type', 'text/html');
      return res.end(`<html><body><h1>Design Standards</h1><ul>${web.files.map((f) => link(f.name, f.text)).join('')}</ul>${web.extraLinks}<a href="/about">About</a></body></html>`);
    }
    res.statusCode = 404; res.end();
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  siteUrl = `http://127.0.0.1:${site.address().port}/standards`;
  Object.assign(process.env, {
    LOCAL_DATA_DIR: dataDir, SESSION_SECRET: 'test-secret-test-secret-test-secret', ADMIN_USERNAME: 'boss', ADMIN_PASSWORD: 'boss-password-1',
    ANTHROPIC_API_KEY: 'test-key', SDS_ALLOW_LOCAL_FETCH: '1',
  });
  delete process.env.HUB_FEED_URL;
  api = (await import('../netlify/functions/api.mjs')).default;
  check = await import('../netlify/lib/standards-check.mjs');
});
after(() => { site?.close(); rmSync(dataDir, { recursive: true, force: true }); });

async function call(method, p, { body, cookie, raw } = {}) {
  const headers = { 'x-sds': '1' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined && !raw) headers['content-type'] = 'application/json';
  const res = await api(new Request(`https://example.test${p}`, { method, headers, body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined }));
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, data, setCookie: res.headers.get('set-cookie') };
}

const file = (name, modified, length = 1000, text) => ({ name, modified, length, text });

test('set up: a standard with a 2022 revision and a web address (admin only)', async () => {
  const r = await call('POST', '/api/auth/login', { body: { username: 'boss', password: 'boss-password-1' } });
  admin = r.setCookie.split(';')[0];
  std = (await call('POST', '/api/library', { cookie: admin, body: { name: 'Yale Design Standards', sourceUrl: siteUrl, watch: '26, 28', intervalDays: 90 } })).data.standard;
  assert.equal(std.sourceUrl, siteUrl);
  assert.equal(std.check.overdue, true); // never checked
  assert.equal(std.check.lastCheckedAt, null);
  const rev = (await call('POST', `/api/library/${std.id}/revisions`, { cookie: admin, body: { date: '2022-03-28' } })).data.revision;
  const start = await call('POST', `/api/library/${std.id}/revisions/${rev.id}/documents`, { cookie: admin, body: { filename: '26 24 04 Panelboards_20220328_FINAL.pdf', size: 100, fileHash: hashOf('pb') } });
  const id = start.data.doc.id;
  await call('PUT', `/api/documents/${id}/parts/0`, { cookie: admin, body: Buffer.from('%PDF'), raw: true });
  await call('POST', `/api/documents/${id}/pages`, { cookie: admin, body: { batch: 0, pages: [{ p: 1, text: 'Panelboards 25 percent spare.' }] } });
  assert.equal((await call('POST', `/api/documents/${id}/finalize`, { cookie: admin, body: { parts: 1, pageCount: 1 } })).status, 200);
});

test('page parsing keeps only the watched divisions plus the general documents', () => {
  const html = [
    link('26 24 04 Panelboards_20240901_FINAL.pdf', 'Panelboards'), link('27 10 00 Telecom.pdf'), link('28 00 00  Fire Alarm  Sept 25  FINAL.pdf'),
    link('Design Standards Table of Contents 2026_08.pdf', 'Table of Contents*'), link('Cover sheet.pdf'),
    '<a href="/x.docx">doc</a><a href="mailto:a@b.c">mail</a>',
  ].join('');
  const items = check.extractItems(html, 'https://example.edu/standards', '26, 28');
  assert.deepEqual(items.map((i) => i.section || i.title), ['26 24 04', '28 00 00', 'Design Standards Table of Contents 2026 08']);
  assert.equal(items[0].docDate, '2024-09-01');
  assert.equal(items[1].docDate, '2025-09-01');
  assert.equal(check.extractItems(html, 'https://example.edu/standards', '').length, 5);
});

test('first check: records a baseline and flags a file dated newer than the Library copy', async () => {
  web.files = [
    file('26 24 04 Panelboards_20240901_FINAL.pdf', '2024-09-01', 5000, 'Panelboards'),
    file('26 05 26 Grounding and Bonding_06_15_16.pdf', '2016-06-15', 3000),
    file('28 00 00  Fire Alarm  Sept 25  FINAL.pdf', '2025-09-12', 8000),
    file('27 10 00 Telecom.pdf', '2025-01-01', 100),
    file('Design Standards Table of Contents 2026_08.pdf', '2026-08-03', 700, 'Table of Contents*'),
  ];
  const r = await call('POST', `/api/library/${std.id}/check`, { cookie: admin });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.result, 'changed');
  assert.equal(r.data.checked, 4); // division 27 is not on the watch list
  assert.equal(r.data.findings.length, 1);
  assert.equal(r.data.findings[0].kind, 'newer');
  assert.match(r.data.findings[0].detail, /online 2024-09-01, Library 2022-03-28/);
  assert.match(r.data.summary, /1 document is dated newer/);
  assert.equal(r.data.state.lastResult, 'changed');
  assert.ok(r.data.state.lastCheckedAt);
  assert.equal(r.data.state.overdue, false);
  // the Library page and project pins see the alert
  const list = (await call('GET', '/api/library', { cookie: admin })).data.standards[0];
  assert.equal(list.check.pending.items.length, 1);
  // checking again straight away is refused (be polite to the owner's website)
  assert.equal((await call('POST', `/api/library/${std.id}/check`, { cookie: admin })).status, 429);
});

test('acknowledging clears the alert and the same finding does not come back', async () => {
  const ack = await call('POST', `/api/library/${std.id}/check/ack`, { cookie: admin, body: { note: 'Added the 2024 Panelboards to revision 2026' } });
  assert.equal(ack.status, 200);
  assert.equal(ack.data.state.pending, null);
  assert.equal((await call('POST', `/api/library/${std.id}/check/ack`, { cookie: admin, body: {} })).status, 409);
  const r = await check.runCheck(std.id, { by: 'auto' });
  assert.equal(r.result, 'unchanged');
  assert.equal(r.findings.length, 0);
});

test('later checks notice renamed, re-saved, added and removed files', async () => {
  web.files = [
    file('26 24 04 Panelboards_20260301_FINAL.pdf', '2026-03-01', 5200, 'Panelboards'), // renamed with a new date
    file('26 05 26 Grounding and Bonding_06_15_16.pdf', '2026-02-10', 3000), // same name, replaced file
    file('26 56 00 Exterior Lighting_20211124_FINAL.pdf', '2021-11-24', 900), // new
    file('Design Standards Table of Contents 2026_08.pdf', '2026-08-03', 700, 'Table of Contents*'),
  ]; // Fire Alarm is gone
  const r = await check.runCheck(std.id, { by: 'auto' });
  assert.equal(r.result, 'changed');
  const kinds = Object.fromEntries(r.findings.map((f) => [f.kind, (r.findings.filter((x) => x.kind === f.kind)).length]));
  assert.equal(kinds.changed, 2);
  assert.equal(kinds.added, 1);
  assert.equal(kinds.removed, 1);
  assert.ok(!kinds.newer || kinds.newer === 1); // the new Panelboards file is newer than the Library copy
  assert.match(r.summary, /changed on the website/);
  assert.ok(r.findings.find((f) => f.kind === 'changed' && /renamed from/.test(f.detail)));
  assert.ok(r.findings.find((f) => f.kind === 'changed' && /file itself changed/.test(f.detail)));
});

test('a site problem is "could not check", never "unchanged", and does not reset the clock', async () => {
  const before = (await call('GET', `/api/library/${std.id}`, { cookie: admin })).data.standard.check.lastCheckedAt;
  web.status = 503;
  let r = await check.runCheck(std.id, { by: 'auto' });
  assert.equal(r.result, 'error');
  assert.match(r.error, /503/);
  web.status = 200;
  web.files = [file('26 24 04 Panelboards_20260301_FINAL.pdf', '2026-03-01', 5200)]; // a layout change leaves almost nothing recognizable
  r = await check.runCheck(std.id, { by: 'auto' });
  assert.equal(r.result, 'error');
  assert.match(r.error, /layout/);
  const state = (await call('GET', `/api/library/${std.id}`, { cookie: admin })).data.standard.check;
  assert.equal(state.lastCheckedAt, before);
  assert.equal(state.lastResult, 'error');
  assert.ok(state.lastError);
});

test('the schedule runs a check only when it is due, and a person can record a manual check', async () => {
  let s = await (await import('../netlify/lib/data.mjs')).getStandard(std.id);
  assert.equal(check.isDue(s, Date.now()), false); // attempted today
  assert.equal(check.isDue(s, Date.now() + 2 * 86_400_000), false); // last good check was recent, 90 day interval
  assert.equal(check.isDue(s, Date.now() + 91 * 86_400_000), true);
  assert.equal(check.isDue({ ...s, sourceUrl: '' }, Date.now() + 400 * 86_400_000), false); // no web address: manual only

  const m = await call('POST', `/api/library/${std.id}/check/manual`, { cookie: admin, body: { note: 'Compared the site against our files, no change' } });
  assert.equal(m.status, 200);
  assert.equal(m.data.state.lastCheckedBy, 'Administrator');
  assert.equal(m.data.state.lastResult, 'manual');
  assert.match(m.data.state.log[0].summary, /no change/);
  s = await (await import('../netlify/lib/data.mjs')).getStandard(std.id);
  assert.equal(check.isDue(s, Date.now() + 80 * 86_400_000), false); // the manual check restarted the clock
});

test('the checker refuses addresses that point inside a network', async () => {
  delete process.env.SDS_ALLOW_LOCAL_FETCH;
  for (const u of ['http://localhost/x', 'http://127.0.0.1/', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://169.254.169.254/latest', 'http://[::1]/', 'ftp://example.com/']) {
    assert.throws(() => check.assertFetchable(u), /cannot be checked|not valid/, u);
  }
  assert.doesNotThrow(() => check.assertFetchable('https://facilities.yale.edu/contractor-consultant-resources/design-guidelines/yale-university-design-standards-capital-project'));
  process.env.SDS_ALLOW_LOCAL_FETCH = '1';
});
