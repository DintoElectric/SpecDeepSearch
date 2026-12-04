// Shared pieces for pages that manage a project's documents: the upload box, the document table,
// and the edit / delete dialogs. Used by Project setup (project + other specs) and Submittal review.
import { api } from './api.js';
import { ingestFile } from './ingest.js';
import { confirmDialog, emptyState, fmtBytes, fmtDate, formModal, h, icon, spinner, toast, fill } from './ui.js';
import { openViewer } from './viewer.js';

export const ACCEPT = ['.pdf', '.txt', '.md', '.csv'];

// Three kinds of document live in a project. "project" = the job's own specifications;
// "other" = reference material such as owner design standards; "submittal" = your own packages.
export const KINDS = {
  project: {
    title: 'Project specs',
    blurb: "This job's own specifications (Division 26, 27, 28 and so on).",
    drop: 'Drop project spec files here',
    empty: ['No project specs yet', "Drop this job's specification PDFs in the box above. Scanned pages are read automatically."],
  },
  other: {
    title: 'Other specs',
    blurb: 'Reference material to compare against: owner design standards, company guidelines, outside standards.',
    drop: 'Drop other spec files here',
    empty: ['No other specs yet', 'Add owner standards or guidelines here so chats can compare them with the project specs.'],
  },
  submittal: {
    title: 'Submittals',
    blurb: 'Your own submittal packages. Pre-review one against the specs before it goes to the GC/CM.',
    drop: 'Drop submittal files here',
    note: 'Kept with this project only. Submittals are not added to the company archive.',
    empty: ['No submittals yet', 'Add a submittal package, then click Pre-review to check it against the specs.'],
  },
};
const kindKey = (d) => (d.kind === 'other' || d.kind === 'submittal' ? d.kind : 'project');
export const docsOfKind = (documents, kind) => documents.filter((d) => kindKey(d) === kind);

// ---- uploads --------------------------------------------------------------------------
let uploadsRunning = 0;
window.addEventListener('beforeunload', (e) => {
  if (uploadsRunning > 0) {
    e.preventDefault();
    e.returnValue = '';
  }
});
let chain = Promise.resolve(); // one file at a time, so OCR and uploads do not pile up

/**
 * The drop box plus its progress list for one kind of document.
 * getDocs() returns the project's current documents (to skip duplicates); onUploaded() runs after each file.
 */
export function uploadZone({ projectId, kind, getDocs, onUploaded }) {
  const meta = KINDS[kind];
  const queueEl = h('div', { class: 'queue' });

  function queueItem(file) {
    const state = h('span', {}, 'Waiting…');
    const bar = h('i', { style: 'width:0%' });
    const close = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Dismiss', hidden: true }, icon('x', 14));
    const el = h('div', { class: 'queue-item' },
      h('div', { class: 'row' }, h('div', { class: 'name grow' }, file.name), h('small', { class: 'muted' }, `${meta.title} · ${fmtBytes(file.size)}`), close),
      h('div', { class: 'state' }, state),
      h('div', { class: 'bar' }, bar));
    close.addEventListener('click', () => el.remove());
    queueEl.append(el);
    return {
      status({ label, done, total }) {
        fill(state, spinner(), ` ${label}${total > 1 ? ` ${done}/${total}` : ''}`);
        bar.style.width = `${total ? Math.round((done / total) * 100) : 5}%`;
      },
      done() {
        el.classList.add('done');
        fill(state, kind === 'submittal' ? 'Ready.' : 'Ready. Added to the company archive.');
        bar.style.width = '100%';
        setTimeout(() => el.remove(), 5000);
      },
      fail(message) {
        el.classList.add('error');
        fill(state, message);
        close.hidden = false;
      },
    };
  }

  async function runUpload(file, item) {
    uploadsRunning++;
    try {
      await ingestFile(file, projectId, { kind, onStatus: (s) => item.status(s) });
      item.done();
      await onUploaded?.();
    } catch (e) {
      console.error(e);
      item.fail(e.message || 'Upload failed.');
    } finally {
      uploadsRunning--;
    }
  }

  function enqueue(files) {
    for (const f of files) {
      const ext = (f.name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
      if (!ACCEPT.includes(ext)) {
        toast(`${f.name}: only PDF, TXT, MD and CSV files are supported.`, 'bad');
        continue;
      }
      const dup = getDocs().find((d) => d.filename === f.name && d.size === f.size && d.status === 'ready');
      if (dup) {
        toast(`${f.name} is already in this project (under ${KINDS[kindKey(dup)].title}).`, 'info');
        continue;
      }
      const item = queueItem(f);
      chain = chain.then(() => runUpload(f, item));
    }
  }

  const input = h('input', { type: 'file', multiple: true, accept: ACCEPT.join(','), onchange: (e) => { enqueue([...e.target.files]); e.target.value = ''; } });
  const drop = h('label', { class: 'dropzone' }, input, icon('upload', 20),
    h('div', {}, h('strong', {}, meta.drop), ' or click to choose'),
    h('small', {}, `PDF, TXT, MD, CSV. Scanned pages are read with OCR. ${meta.note || 'Files join the company archive.'}`));
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => enqueue([...e.dataTransfer.files]));
  return h('div', { class: 'upload-zone' }, drop, queueEl);
}

// ---- table ----------------------------------------------------------------------------
/**
 * The documents of one kind.
 *   selectable: show a "use" checkbox per row (onToggle(doc, checked)) and one in the header (onToggleAll(checked))
 *   actions(doc): extra buttons for the row
 */
export function docsTable({ docs, kind, selectable = false, onToggle, onToggleAll, actions, onEdit, onDelete }) {
  if (!docs.length) return emptyState(KINDS[kind].empty[0], KINDS[kind].empty[1]);
  const usable = docs.filter((d) => d.status === 'ready');
  const on = usable.filter((d) => d.enabled !== false).length;
  const all = h('input', {
    type: 'checkbox', checked: usable.length > 0 && on === usable.length, indeterminate: on > 0 && on < usable.length,
    disabled: !usable.length, 'aria-label': `Use all ${KINDS[kind].title.toLowerCase()}`, title: 'Use all / none',
    onchange: (e) => onToggleAll?.(e.target.checked),
  });
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, selectable ? h('th', { class: 'check-col' }, all) : null, h('th', {}, 'Document'), h('th', {}, 'Pages'), h('th', {}, 'Added'), h('th', {}, ''))),
    h('tbody', {}, docs.map((d) => {
      const off = selectable && d.enabled === false;
      return h('tr', { class: off ? 'off' : '', dataset: { doc: d.id } },
        selectable ? h('td', { class: 'check-col' }, d.status === 'ready'
          ? h('input', { type: 'checkbox', checked: d.enabled !== false, 'aria-label': `Use ${d.title}`, onchange: (e) => onToggle?.(d, e.target.checked) })
          : null) : null,
        h('td', {},
          d.status === 'ready'
            ? h('button', { class: 'doc-title', type: 'button', onclick: () => openViewer({ docId: d.id, page: 1 }) }, d.title)
            : h('span', {}, d.title),
          d.section && !d.title.includes(d.section) ? h('div', { class: 'muted' }, d.section) : null),
        h('td', {}, d.status === 'ready'
          ? [String(d.pages), d.ocrPages ? h('span', { class: 'badge warn', style: 'margin-left:0.4rem', title: 'Pages read by OCR' }, `${d.ocrPages} OCR`) : null]
          : h('span', { class: 'badge bad' }, 'Incomplete')),
        h('td', { class: 'muted' }, `${d.ownerName} · ${fmtDate(d.createdAt)}`),
        h('td', { class: 'actions' },
          actions?.(d),
          d.status === 'ready' ? h('button', { class: 'icon-btn', type: 'button', title: 'Edit', 'aria-label': `Edit ${d.title}`, onclick: () => onEdit?.(d) }, icon('edit')) : null,
          h('button', { class: 'icon-btn bad', type: 'button', title: 'Delete', 'aria-label': `Delete ${d.title}`, onclick: () => onDelete?.(d) }, icon('trash'))));
    }))));
}

export function editDocDialog(d, onDone) {
  formModal({
    title: 'Edit document', submitLabel: 'Save',
    fields: [
      { name: 'title', label: 'Title', value: d.title },
      { name: 'section', label: 'CSI section (optional)', value: d.section, placeholder: '26 05 33' },
      { name: 'kind', type: 'select', label: 'Type', value: kindKey(d), options: [['project', 'Project spec'], ['other', 'Other spec (reference)'], ['submittal', 'Submittal (not a spec)']] },
    ],
    onSubmit: async (v) => {
      await api.updateDoc(d.id, v);
      await onDone?.();
    },
  });
}

export async function deleteDocDialog(d, onDone) {
  if (!(await confirmDialog(`Delete "${d.title}"?${d.kind === 'submittal' ? '' : ' It will also disappear from the company archive.'}`))) return;
  try {
    await api.deleteDoc(d.id);
    await onDone?.();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

