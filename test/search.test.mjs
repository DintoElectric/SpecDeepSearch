import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, chunkText, excerpt, searchBundles, tokenize } from '../netlify/lib/search.mjs';

const doc = (id, title, projectId = 'p1') => ({ id, title, section: '', filename: `${title}.pdf`, projectId });

test('tokenize stems plurals and drops stop words', () => {
  assert.deepEqual(tokenize('The conductors shall be grounded'), ['conductor', 'ground']);
  assert.deepEqual(tokenize('26 05 33 boxes'), ['26', '05', '33', 'box']);
});

test('long pages split into overlapping chunks that point into the page text', () => {
  const text = Array.from({ length: 120 }, (_, i) => `Line ${i} about conduit supports and hangers.`).join('\n');
  const ix = buildIndex([{ p: 1, text }]);
  assert.ok(ix.chunks.length > 1);
  for (const c of ix.chunks) assert.ok(chunkText(ix, c).length > 0);
  assert.equal(ix.pages.length, 1);
});

test('ranks the passage that actually answers the question first', () => {
  const a = buildIndex([
    { p: 1, text: 'PART 2 PRODUCTS. Pull boxes shall be fabricated of 12 gauge galvanized steel with screw-on covers.' },
    { p: 2, text: 'Conduit hangers shall be spaced per NEC. Boxes for lighting fixtures are listed.' },
  ]);
  const b = buildIndex([{ p: 1, text: 'Panelboards shall be dead-front with copper bus. Voltage drop shall not exceed 3 percent.' }]);
  const hits = searchBundles([{ doc: doc('aaaaaaaa', 'Raceway and Boxes'), index: a }, { doc: doc('bbbbbbbb', 'Panelboards'), index: b }], 'pull box steel gauge');
  assert.equal(hits[0].doc.id, 'aaaaaaaa');
  assert.equal(hits[0].p, 1);
});

test('exact phrase and section-number queries find the right document', () => {
  const a = buildIndex([{ p: 4, text: 'Maximum voltage drop for feeders is 2 percent and for branch circuits 3 percent.' }]);
  const b = buildIndex([{ p: 9, text: 'Voltage ratings of cable insulation are listed. Drop cords are not permitted.' }]);
  const hits = searchBundles([{ doc: doc('aaaaaaaa', 'Conductors'), index: a }, { doc: doc('bbbbbbbb', 'Cables'), index: b }], 'voltage drop');
  assert.equal(hits[0].doc.id, 'aaaaaaaa');
});

test('passages from the current project are boosted over the archive', () => {
  const text = 'Surge protective devices shall have a 20 kA nominal discharge current rating.';
  const mine = buildIndex([{ p: 1, text }]);
  const other = buildIndex([{ p: 1, text }]);
  const hits = searchBundles(
    [{ doc: doc('11111111', 'SPD other', 'other'), index: other }, { doc: doc('22222222', 'SPD mine', 'mine'), index: mine }],
    'surge protective device',
    { boostProjectId: 'mine' },
  );
  assert.equal(hits[0].doc.id, '22222222');
});

test('no matches returns an empty list; excerpt centers on a match', () => {
  const ix = buildIndex([{ p: 1, text: 'Nothing relevant here.' }]);
  assert.deepEqual(searchBundles([{ doc: doc('aaaaaaaa', 'X'), index: ix }], 'transformer impedance'), []);
  const long = `${'filler '.repeat(120)}the NEMA 12 enclosure requirement ${'tail '.repeat(100)}`;
  assert.match(excerpt(long, 'NEMA enclosure', 300), /NEMA/);
});
