// Source viewer: shows the extracted text of one page (with optional highlighting) and can
// open the original PDF at that page.
import { api } from './api.js';
import { clear, h, icon, modal, spinner, toast, fill } from './ui.js';

const blobUrls = new Map(); // docId -> object URL of the reassembled original

async function originalUrl(docId, parts) {
  if (blobUrls.has(docId)) return blobUrls.get(docId);
  const buffers = new Array(parts);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(3, parts) }, async () => {
      while (next < parts) {
        const i = next++;
        buffers[i] = await api.getPart(docId, i);
      }
    }),
  );
  const url = URL.createObjectURL(new Blob(buffers, { type: 'application/pdf' }));
  blobUrls.set(docId, url);
  return url;
}

export async function openOriginal(docId, parts, page) {
  const win = window.open('', '_blank'); // opened now so the browser treats it as a click
  if (win) win.document.title = 'Loading PDF…';
  try {
    const url = await originalUrl(docId, parts);
    if (win) win.location.href = `${url}#page=${page}`;
    else window.open(`${url}#page=${page}`, '_blank');
  } catch (e) {
    win?.close();
    toast(e.message || 'Could not open the PDF.', 'bad');
  }
}

function highlight(text, terms) {
  const words = [...new Set((terms || []).map((t) => t.toLowerCase()).filter((t) => t.length > 1))];
  if (!words.length) return [text];
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return text.split(re).map((part, i) => (i % 2 ? h('mark', {}, part) : part));
}

export function queryTerms(q) {
  return String(q || '').toLowerCase().match(/[a-z0-9]+/g) || [];
}

export function openViewer({ docId, page = 1, terms = [] }) {
  const content = h('div', { class: 'viewer' }, h('div', { class: 'viewer-loading' }, spinner(), ' Loading…'));
  modal({ title: 'Source page', content, wide: true });
  let current = page;

  async function load(p) {
    try {
      const data = await api.docPage(docId, p);
      current = data.p;
      render(data);
    } catch (e) {
      fill(content, h('div', { class: 'notice bad' }, e.message));
    }
  }

  function render(data) {
    const { doc } = data;
    const total = data.total || 1;
    const input = h('input', {
      class: 'page-input', type: 'number', min: 1, max: total, value: current, 'aria-label': 'Page number',
      onchange: (e) => load(Math.min(total, Math.max(1, Number(e.target.value) || 1))),
    });
    const nav = h(
      'div', { class: 'viewer-nav' },
      h('button', { class: 'btn small', type: 'button', disabled: current <= 1, onclick: () => load(current - 1) }, icon('back'), 'Prev'),
      h('span', {}, 'Page ', input, ` of ${total}`),
      h('button', { class: 'btn small', type: 'button', disabled: current >= total, onclick: () => load(current + 1) }, 'Next', h('span', { class: 'flip' }, icon('back'))),
      doc.ext === '.pdf' && doc.parts
        ? h('button', { class: 'btn small primary push', type: 'button', onclick: () => openOriginal(doc.id, doc.parts, current) }, icon('external'), 'Open original PDF')
        : null,
    );
    fill(content, 
      h('div', { class: 'viewer-head' }, h('strong', {}, doc.title), doc.kind === 'other' ? h('span', { class: 'badge accent' }, 'Other spec') : doc.kind === 'submittal' ? h('span', { class: 'badge' }, 'Submittal') : doc.kind === 'contract' ? h('span', { class: 'badge warn' }, 'Contract') : null, h('span', { class: 'muted' }, [doc.section, doc.projectName].filter(Boolean).join(' · '))),
      nav,
      data.ocr ? h('div', { class: 'notice warn' }, 'This page was scanned. The text below was read by OCR, so double-check numbers against the original PDF.') : null,
      h('pre', { class: 'page-text' }, data.text ? highlight(data.text, terms) : '(No text was found on this page.)'),
    );
  }

  load(current);
}
