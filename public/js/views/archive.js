import { api } from '../api.js';
import { clear, emptyState, errorBox, fmtDate, fmtDay, h, icon, spinner, fill } from '../ui.js';
import { openViewer, queryTerms } from '../viewer.js';

function highlight(text, terms) {
  const words = [...new Set(terms.filter((t) => t.length > 1))];
  if (!words.length) return [text];
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return text.split(re).map((part, i) => (i % 2 ? h('mark', {}, part) : part));
}

export async function archiveView(el, ctx) {
  el.className = 'page';
  fill(el, h('p', { class: 'muted' }, spinner(), ' Loading archive…'));
  let documents;
  try {
    ({ documents } = await api.archiveDocs());
  } catch (e) {
    fill(el, errorBox(e.message));
    return;
  }

  const results = h('div', {});
  const list = h('div', { class: 'table-wrap' });
  const filterInput = h('input', { type: 'search', placeholder: 'Filter documents…', 'aria-label': 'Filter documents' });
  const kindSelect = h('select', { 'aria-label': 'Spec type', onchange: () => { drawList(); if (queryInput.value.trim()) search(); } },
    h('option', { value: '' }, 'All specs'), h('option', { value: 'project' }, 'Project specs'), h('option', { value: 'other' }, 'Other specs'));
  const queryInput = h('input', { type: 'search', placeholder: 'Search every spec in the company archive…', 'aria-label': 'Search the archive' });
  const pages = documents.reduce((n, d) => n + (d.pages || 0), 0);

  function drawList() {
    const f = filterInput.value.toLowerCase().trim();
    const rows = documents.filter((d) => (!kindSelect.value || d.kind === kindSelect.value) && (!f || `${d.title} ${d.section} ${d.projectName} ${d.ownerName}`.toLowerCase().includes(f)));
    clear(list);
    if (!rows.length) {
      list.append(emptyState(documents.length ? 'No matches' : 'The archive is empty', documents.length ? '' : 'Upload specs to a project and they appear here.'));
      return;
    }
    list.append(h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Document'), h('th', {}, 'Type'), h('th', {}, 'Project'), h('th', {}, 'Pages'), h('th', {}, 'Added by'))),
      h('tbody', {}, rows.map((d) => h('tr', {},
        h('td', {}, h('button', { class: 'doc-title', type: 'button', onclick: () => openViewer({ docId: d.id, page: 1 }) }, d.title)),
        h('td', {}, d.kind === 'other' ? h('span', { class: 'badge accent' }, 'Other spec') : h('span', { class: 'badge' }, 'Project spec')),
        h('td', {},
          d.standardId
            ? [h('a', { href: `#/library/${d.standardId}` }, d.projectName || 'Library'), h('div', { class: 'muted small-text' }, `Revision${d.revisions.length === 1 ? '' : 's'} ${d.revisions.map((r) => fmtDay(r.date)).join(', ')}`)]
            : h('a', { href: `#/p/${d.projectId}` }, d.projectName || '—'),
          d.alsoIn?.length ? h('div', { class: 'muted small-text', title: d.alsoIn.join(', ') }, `Also stored in ${d.alsoIn.length} other place${d.alsoIn.length === 1 ? '' : 's'}`) : null),
        h('td', {}, String(d.pages), d.ocrPages ? h('span', { class: 'badge warn', style: 'margin-left:0.4rem' }, `${d.ocrPages} OCR`) : null),
        h('td', { class: 'muted' }, `${d.ownerName} · ${fmtDate(d.createdAt)}`))))));
  }

  async function search(e) {
    e?.preventDefault();
    const q = queryInput.value.trim();
    clear(results);
    if (!q) return;
    results.append(h('p', { class: 'muted' }, spinner(), ' Searching…'));
    try {
      const { results: hits, searched } = await api.archiveSearch(q, { kind: kindSelect.value });
      const terms = queryTerms(q);
      fill(results, h('div', { class: 'card', style: 'margin-bottom:1rem' },
        h('div', { class: 'card-head' }, h('h2', {}, hits.length ? `Top ${hits.length} passages` : 'No matches'), h('small', { class: 'muted' }, `Searched ${searched} document${searched === 1 ? '' : 's'}`)),
        hits.length ? hits.map((x) => h('div', { class: 'hit' },
          h('div', { class: 'meta' },
            h('button', { class: 'doc-title', type: 'button', onclick: () => openViewer({ docId: x.docId, page: x.page, terms }) }, x.title),
            h('span', { class: 'badge' }, `p.${x.page}`),
            h('span', { class: 'badge accent' }, x.projectName || 'project'),
            x.kind === 'other' ? h('span', { class: 'badge' }, 'Other spec') : null,
            x.revisionDates?.length ? h('span', { class: 'badge' }, `Revision${x.revisionDates.length === 1 ? '' : 's'} ${x.revisionDates.map(fmtDay).join(', ')}`) : null,
            x.alsoIn?.length ? h('span', { class: 'badge', title: x.alsoIn.join(', ') }, `Also in ${x.alsoIn.length} other place${x.alsoIn.length === 1 ? '' : 's'}`) : null),
          h('div', { class: 'snippet' }, highlight(x.snippet, terms)))) : h('p', { class: 'muted' }, 'Try different words, a section number, or a product name.')));
    } catch (err) {
      fill(results, errorBox(err.message));
    }
  }

  filterInput.addEventListener('input', drawList);
  fill(el, 
    h('div', { class: 'page-head' }, h('div', { class: 'grow' },
      h('h1', {}, 'Company archive'),
      h('p', { class: 'muted' }, `${documents.length} document${documents.length === 1 ? '' : 's'}, ${pages.toLocaleString()} pages, from every project and the Library. Chats can draw on all of it, but a project is only bound to the revision of a standard it is attached to.`))),
    h('form', { class: 'searchbar', onsubmit: search }, queryInput, kindSelect, h('button', { class: 'btn primary', type: 'submit' }, icon('search'), 'Search')),
    results,
    h('section', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'All documents'), h('div', { style: 'width:min(340px,100%)' }, filterInput)), list),
  );
  drawList();
  queryInput.focus();
}
