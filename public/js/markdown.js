// Renders Claude's answers: Markdown -> sanitized HTML, with [ref:DOCID:PAGE] turned into
// clickable citation chips that open the source page.
import { marked } from '/vendor/marked.esm.js';
import DOMPurify from '/vendor/purify.es.mjs';

const REF = /\[ref:([0-9a-f]{8}):(\d+)\]/g;

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A' && !node.classList.contains('cite')) {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function citeLabel(doc, page) {
  const base = doc ? doc.section || doc.title.slice(0, 22) : 'source';
  return `${base} · p.${page}`;
}

/** docMap: Map(docId -> { title, section }) */
export function renderAnswer(text, docMap) {
  const withChips = String(text).replace(REF, (_, id, page) => {
    const doc = docMap.get(id);
    if (!doc) return `<span class="cite dead" title="Source no longer available">source · p.${page}</span>`;
    return `<a href="#" class="cite" data-doc="${id}" data-page="${page}" title="${esc(doc.title)}${doc.kind === 'other' ? ' [other spec]' : doc.kind === 'submittal' ? ' [submittal]' : ''} (page ${page})">${esc(citeLabel(doc, page))}</a>`;
  });
  const html = marked.parse(withChips, { gfm: true, breaks: false });
  return DOMPurify.sanitize(html, { ADD_ATTR: ['data-doc', 'data-page'], FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'button'] });
}

// Turn sanitized HTML into a DOM fragment without touching innerHTML on live elements.
export function htmlToFragment(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html; // already sanitized by DOMPurify above
  return tpl.content;
}
