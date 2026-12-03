// Keyword search (BM25) over page text. Chosen on purpose: spec questions are full of
// exact terms (section numbers, product names, gauges, standards), which keyword
// search handles well, and it needs no extra API key or vector database.

const STOP = new Set(
  'a an and are as at be but by for from has have if in into is it its of on or such that the their then there these they this to was were will with within shall must may not no any all each per than also can could should would which who whom whose when where what how do does did been being'.split(
    ' ',
  ),
);

export function stem(t) {
  if (t.length > 4 && t.endsWith('ies')) return t.slice(0, -3) + 'y';
  if (t.length > 4 && /(xes|ches|shes|sses|zes)$/.test(t)) t = t.slice(0, -2); // boxes -> box, switches -> switch
  else if (t.length > 3 && t.endsWith('s') && !/(ss|us|is)$/.test(t)) t = t.slice(0, -1);
  if (t.length > 5 && t.endsWith('ing')) return t.slice(0, -3);
  if (t.length > 4 && t.endsWith('ed')) return t.slice(0, -2);
  return t;
}

export function tokenize(text, { keepStop = false } = {}) {
  const raw = String(text || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  const out = [];
  for (const t of raw) {
    if (!keepStop && STOP.has(t)) continue;
    out.push(stem(t));
  }
  return out;
}

export const normalizeForPhrase = (s) => (String(s || '').toLowerCase().match(/[a-z0-9]+/g) || []).join(' ');

const CHUNK = 1500;
const OVERLAP = 200;
const SINGLE_MAX = 2200;

// Split one page into [start, end) windows. Most pages stay whole.
function windows(text) {
  if (text.length <= SINGLE_MAX) return [[0, text.length]];
  const out = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + CHUNK, text.length);
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end);
      const sp = text.lastIndexOf(' ', end);
      const cut = Math.max(nl, sp);
      if (cut > start + CHUNK * 0.6) end = cut;
    }
    out.push([start, end]);
    if (end >= text.length) break;
    start = Math.max(end - OVERLAP, start + 1);
  }
  return out;
}

function termFreq(tokens) {
  const tf = {};
  for (const t of tokens) tf[t] = (tf[t] || 0) + 1;
  return tf;
}

// pages: [{p, text}]  ->  { v, pages, chunks:[{p,s,e,len,tf}] }
// Chunks point into the page text by offset so text is stored once.
export function buildIndex(pages) {
  const clean = pages.map(({ p, text, ocr }) => ({
    p,
    text: String(text || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim(),
    ...(ocr ? { ocr: true } : {}),
  }));
  const chunks = [];
  for (const page of clean) {
    if (!page.text) continue;
    for (const [s, e] of windows(page.text)) {
      const tokens = tokenize(page.text.slice(s, e));
      if (!tokens.length) continue;
      chunks.push({ p: page.p, s, e, len: tokens.length, tf: termFreq(tokens) });
    }
  }
  return { v: 1, pages: clean, chunks };
}

export function chunkText(index, chunk) {
  const page = index.pages.find((x) => x.p === chunk.p);
  return page ? page.text.slice(chunk.s, chunk.e) : '';
}

/**
 * Score chunks across several documents.
 * bundles: [{ doc, index }]  (doc = metadata, index = buildIndex output)
 * opts: { k, boostProjectId, boost }
 */
export function searchBundles(bundles, query, { k = 8, boostProjectId = null, boost = 1.25 } = {}) {
  const qTokens = [...new Set(tokenize(query))];
  if (!qTokens.length) return [];
  const phrase = normalizeForPhrase(query);

  let N = 0;
  let totalLen = 0;
  const df = Object.create(null);
  for (const t of qTokens) df[t] = 0;
  for (const { index } of bundles) {
    for (const c of index.chunks) {
      N++;
      totalLen += c.len;
      for (const t of qTokens) if (c.tf[t]) df[t]++;
    }
  }
  if (!N) return [];
  const avg = totalLen / N;
  const k1 = 1.4;
  const b = 0.75;
  const idf = (t) => Math.log(1 + (N - df[t] + 0.5) / (df[t] + 0.5));

  const hits = [];
  for (const { doc, index } of bundles) {
    const titleTokens = new Set(tokenize(`${doc.title || ''} ${doc.section || ''} ${doc.filename || ''}`));
    const titleHit = qTokens.some((t) => titleTokens.has(t) && !/^\d+$/.test(t));
    for (const c of index.chunks) {
      let score = 0;
      let matched = 0;
      for (const t of qTokens) {
        const f = c.tf[t];
        if (!f) continue;
        matched++;
        score += idf(t) * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * c.len) / avg)));
      }
      if (!score) continue;
      // Reward chunks that contain more of the distinct query words.
      score *= 0.6 + 0.4 * (matched / qTokens.length);
      const text = chunkText(index, c);
      if (qTokens.length > 1 && normalizeForPhrase(text).includes(phrase)) score *= 1.35;
      if (titleHit) score *= 1.15;
      if (boostProjectId && doc.projectId === boostProjectId) score *= boost;
      hits.push({ doc, p: c.p, score, text });
    }
  }
  hits.sort((a, z) => z.score - a.score);

  // Keep results varied: one hit per page, best-scoring first.
  const out = [];
  const perPage = new Map();
  for (const h of hits) {
    const key = `${h.doc.id}:${h.p}`;
    const n = perPage.get(key) || 0;
    if (n >= 1) continue;
    perPage.set(key, n + 1);
    out.push(h);
    if (out.length >= k) break;
  }
  return out;
}

// Pull out a readable excerpt around the first matching query word.
export function excerpt(text, query, max = 380) {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const raw = (String(query).toLowerCase().match(/[a-z0-9]+/g) || []).filter((t) => !STOP.has(t));
  const lower = flat.toLowerCase();
  let pos = -1;
  for (const t of raw) {
    const i = lower.indexOf(t);
    if (i >= 0 && (pos < 0 || i < pos)) pos = i;
  }
  const start = Math.max(0, (pos < 0 ? 0 : pos) - 120);
  const slice = flat.slice(start, start + max);
  return (start > 0 ? '… ' : '') + slice + (start + max < flat.length ? ' …' : '');
}
