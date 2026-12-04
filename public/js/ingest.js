// Upload pipeline (runs in the browser):
//   1. create the document record
//   2. send the original file up in ~3 MB slices (Netlify functions accept ~4.5 MB bodies)
//   3. read the text of every PDF page with pdf.js; pages with no text layer are
//      rendered to an image and transcribed by Claude (OCR)
//   4. send the page text, then finalize (the server builds the search index)
import * as pdfjs from '/vendor/pdfjs/pdf.min.mjs';
import { api } from './api.js';

pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';

const PDF_OPTIONS = {
  cMapUrl: '/vendor/pdfjs/cmaps/',
  cMapPacked: true,
  standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
  wasmUrl: '/vendor/pdfjs/wasm/',
  iccUrl: '/vendor/pdfjs/iccs/',
};

const MIN_TEXT_CHARS = 40; // fewer than this on a page => treat as scanned and OCR it
const OCR_CONCURRENCY = 3;
const TEXT_PAGE_CHARS = 3000;
const BATCH_BYTES = 700_000;
const BATCH_PAGES = 150; // a long contract is mostly thin pages (signature pages, exhibit covers): cap the page count too, not only the bytes

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function retry(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (e.name === 'AbortError' || (e.status && e.status < 500 && e.status !== 429)) throw e;
      await sleep(900 * (i + 1));
    }
  }
  throw last;
}

async function pool(items, limit, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i], i);
      }
    }),
  );
}

function check(signal) {
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
}

// Rebuild reading order from pdf.js text items (adds spaces/newlines from positions).
async function pageText(page) {
  const { items } = await page.getTextContent();
  let out = '';
  let prev = null;
  for (const it of items) {
    if (typeof it.str !== 'string') continue;
    if (prev && it.str) {
      const lineH = Math.max(prev.height || 0, it.height || 0, 1);
      const dy = Math.abs(it.transform[5] - prev.transform[5]);
      if (dy > lineH * 0.5) {
        if (!out.endsWith('\n')) out += dy > lineH * 1.8 ? '\n\n' : '\n';
      } else {
        const gap = it.transform[4] - (prev.transform[4] + prev.width);
        if (gap > lineH * 0.15 && !out.endsWith(' ') && !it.str.startsWith(' ')) out += gap > lineH * 2.5 ? '   ' : ' ';
      }
    }
    out += it.str;
    if (it.hasEOL && !out.endsWith('\n')) out += '\n';
    if (it.str) prev = it;
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function renderJpeg(page) {
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(2.2, 1800 / Math.max(base.width, base.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport }).promise;
  let quality = 0.82;
  let blob;
  do {
    blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
    quality -= 0.15;
  } while (blob.size > 3_000_000 && quality > 0.3);
  canvas.width = canvas.height = 0;
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function uploadParts(docId, file, partSize, signal, onProgress) {
  const count = Math.max(1, Math.ceil(file.size / partSize));
  let sent = 0;
  await pool([...Array(count).keys()], 3, async (n) => {
    check(signal);
    const blob = file.slice(n * partSize, Math.min(file.size, (n + 1) * partSize));
    await retry(() => api.putPart(docId, n, blob, signal));
    sent++;
    onProgress?.(sent, count);
  });
  return count;
}

async function sendPages(docId, pages, signal) {
  let batch = [];
  let size = 0;
  let n = 0;
  const flush = async () => {
    if (!batch.length) return;
    await retry(() => api.postPages(docId, n++, batch, signal));
    batch = [];
    size = 0;
  };
  for (const page of pages) {
    batch.push(page);
    size += page.text.length + 40;
    if (size > BATCH_BYTES || batch.length >= BATCH_PAGES) await flush();
  }
  await flush();
}

function splitPlainText(text) {
  const pages = [];
  const paras = text.replace(/\r\n/g, '\n').split(/\n{2,}/);
  let cur = '';
  for (const p of paras) {
    if (cur && cur.length + p.length > TEXT_PAGE_CHARS) {
      pages.push(cur);
      cur = '';
    }
    cur += (cur ? '\n\n' : '') + p;
    while (cur.length > TEXT_PAGE_CHARS * 1.5) {
      pages.push(cur.slice(0, TEXT_PAGE_CHARS));
      cur = cur.slice(TEXT_PAGE_CHARS);
    }
  }
  if (cur.trim()) pages.push(cur);
  return pages.map((t, i) => ({ p: i + 1, text: t.trim() }));
}

/** SHA-256 of the file's bytes (hex), so the server can tell that this exact file is already stored. '' if the browser cannot. */
async function fileHashOf(file) {
  try {
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return '';
  }
}

/**
 * Process and upload one file. onStatus({ phase, label, done, total }) drives the progress UI.
 *   target: a project id, or { projectId } for a project, or { standardId, revisionId } for a Library revision
 *   force:  store it even if the same file is already stored somewhere else
 * Resolves with one of
 *   { doc, replaced }          the finished document (replaced = older documents of this revision it took the place of)
 *   { duplicate }              the same file/text is already stored (nothing was kept); duplicate says where
 *   { reused, alreadyInRevision }  Library only: the bundle already held this file, so nothing new was stored
 * On failure the half-made document is removed.
 */
export async function ingestFile(file, target, { kind = 'project', force = false, onStatus = () => {}, signal } = {}) {
  const t = typeof target === 'string' ? { projectId: target } : target;
  const ext = (file.name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
  onStatus({ phase: 'start', label: 'Checking for an existing copy…' });
  const fileHash = await fileHashOf(file);
  const body = { filename: file.name, size: file.size, kind, fileHash, ...(force ? { force: true } : {}) };
  const created = t.revisionId ? await api.createLibraryDoc(t.standardId, t.revisionId, body) : await api.createDoc(t.projectId, body);
  if (created.duplicate) return { duplicate: created.duplicate };
  if (created.reused) return { reused: created.reused, alreadyInRevision: created.alreadyInRevision };
  const { doc, partSize } = created;

  try {
    // Start sending the original right away; text extraction happens while it uploads.
    const uploading = uploadParts(doc.id, file, partSize, signal, (done, total) => {
      onStatus({ phase: 'upload', label: 'Uploading file', done, total });
    });
    uploading.catch(() => {}); // failures are reported when we await it below

    let pages = [];
    let ocrCount = 0;
    let pageCount = 0;

    if (ext === '.pdf') {
      const data = new Uint8Array(await file.arrayBuffer());
      const task = pdfjs.getDocument({ data, ...PDF_OPTIONS });
      const pdf = await task.promise;
      pageCount = pdf.numPages;
      const needOcr = [];
      for (let i = 1; i <= pdf.numPages; i++) {
        check(signal);
        const page = await pdf.getPage(i);
        const text = await pageText(page);
        if (text.replace(/\s/g, '').length >= MIN_TEXT_CHARS) pages.push({ p: i, text });
        else needOcr.push(i);
        page.cleanup();
        onStatus({ phase: 'text', label: 'Reading text', done: i, total: pdf.numPages });
      }

      if (needOcr.length) {
        let finished = 0;
        onStatus({ phase: 'ocr', label: `Reading ${needOcr.length} scanned page${needOcr.length === 1 ? '' : 's'} (OCR)`, done: 0, total: needOcr.length });
        await pool(needOcr, OCR_CONCURRENCY, async (i) => {
          check(signal);
          const page = await pdf.getPage(i);
          const image = await renderJpeg(page);
          page.cleanup();
          const { text } = await retry(() => api.ocr(image, signal), 3);
          if (text && text.replace(/\s/g, '').length > 0) {
            pages.push({ p: i, text, ocr: true });
            ocrCount++;
          }
          finished++;
          onStatus({ phase: 'ocr', label: `Reading ${needOcr.length} scanned page${needOcr.length === 1 ? '' : 's'} (OCR)`, done: finished, total: needOcr.length });
        });
      }
      await task.destroy();
    } else {
      pages = splitPlainText(await file.text());
      pageCount = pages.length;
    }

    if (!pages.length) throw new Error('No readable text was found in this file.');
    pages.sort((a, b) => a.p - b.p);

    check(signal);
    onStatus({ phase: 'save', label: 'Saving text', done: 0, total: 1 });
    await sendPages(doc.id, pages, signal);
    const parts = await uploading;
    onStatus({ phase: 'index', label: 'Building search index', done: 0, total: 1 });
    const fin = await retry(() => api.finalizeDoc(doc.id, { parts, pageCount, ocrPages: ocrCount, ...(force ? { force: true } : {}) }), 2);
    if (fin.duplicate) {
      api.deleteDoc(doc.id).catch(() => {});
      return { duplicate: fin.duplicate };
    }
    if (fin.reused) return { reused: fin.reused, replaced: fin.replaced };
    onStatus({ phase: 'done', label: 'Ready', done: 1, total: 1 });
    return { doc: fin.doc, replaced: fin.replaced || [] };
  } catch (e) {
    api.deleteDoc(doc.id).catch(() => {});
    throw e;
  }
}
