// Shared pieces for pages that manage documents: the upload box, the document table,
// and the edit / delete dialogs. Used by Project setup (project specs, other specs, contract documents),
// Submittal review and the Library (files inside a standard's revision).
import { api } from './api.js';
import { ingestFile } from './ingest.js';
import { confirmDialog, emptyState, fmtBytes, fmtDate, fmtDay, formModal, h, icon, spinner, toast, fill } from './ui.js';
import { openViewer } from './viewer.js';

export const ACCEPT = ['.pdf', '.txt', '.md', '.csv'];

// Four kinds of document live in a project. "project" = the job's own specifications;
// "other" = reference material such as owner design standards; "submittal" = your own packages;
// "contract" = the contract documents. Submittals and contract documents are private to the project.
export const KINDS = {
  project: {
    title: 'Project specs',
    blurb: "This job's own specifications (Division 26, 27, 28 and so on).",
    drop: 'Drop project spec files here',
    empty: ['No project specs yet', "Drop this job's specification PDFs in the box above. Scanned pages are read automatically."],
  },
  other: {
    title: 'Other specs',
    blurb: 'Reference material to compare against: owner design standards, company guidelines, outside standards. For an owner standard that other jobs use too (for example Yale), use Add to Library so it is stored once, or attach it from the Library.',
    drop: 'Drop other spec files here',
    empty: ['No other specs uploaded', 'Drop reference files in the box above, or attach a standard from the Library, so chats can compare them with the project specs.'],
  },
  contract: {
    title: 'Contract documents',
    blurb: 'The agreement, general and supplementary conditions, exhibits and addenda. Chats read these together with the specs, so a clause such as a required tool or procedure is found before it surprises you.',
    drop: 'Drop contract documents here',
    note: 'Kept with this project only. Contract documents are not added to the company archive.',
    empty: ['No contract documents yet', 'Upload the contract and its exhibits so chats, RFI review and submittal review can check them.'],
  },
  submittal: {
    title: 'Submittals',
    blurb: 'Your own submittal packages. Pre-review one against the specs before it goes to the GC/CM.',
    drop: 'Drop submittal files here',
    note: 'Kept with this project only. Submittals are not added to the company archive.',
    empty: ['No submittals yet', 'Add a submittal package, then click Pre-review to check it against the specs.'],
  },
};
const PRIVATE = ['submittal', 'contract'];
const kindKey = (d) => (['other', 'submittal', 'contract'].includes(d.kind) ? d.kind : 'project');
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
 * The drop box plus its progress list.
 *   projectId   upload into this project as `kind`           (Project setup, Submittal review)
 *   target      or { standardId, revisionId } to upload into a Library revision
 *   getDocs()   the documents already shown (to skip an obvious repeat before uploading)
 *   onUploaded  runs after each file that was stored or matched
 */
export function uploadZone({ projectId, target, kind = 'project', getDocs, onUploaded, title, drop: dropText, note }) {
  const meta = { ...KINDS[kind], ...(title ? { title } : {}), ...(dropText ? { drop: dropText } : {}), ...(note !== undefined ? { note } : {}) };
  const toLibrary = !!target;
  const queueEl = h('div', { class: 'queue' });

  function queueItem(file) {
    const state = h('span', {}, 'Waiting…');
    const bar = h('i', { style: 'width:0%' });
    const close = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Dismiss', hidden: true }, icon('x', 14));
    const extra = h('div', { class: 'row wrap queue-actions' });
    const el = h('div', { class: 'queue-item' },
      h('div', { class: 'row' }, h('div', { class: 'name grow' }, file.name), h('small', { class: 'muted' }, `${meta.title} · ${fmtBytes(file.size)}`), close),
      h('div', { class: 'state' }, state),
      extra,
      h('div', { class: 'bar' }, bar));
    close.addEventListener('click', () => el.remove());
    queueEl.append(el);
    return {
      status({ label, done, total }) {
        fill(state, spinner(), ` ${label}${total > 1 ? ` ${done}/${total}` : ''}`);
        bar.style.width = `${total ? Math.round((done / total) * 100) : 5}%`;
      },
      done(text) {
        el.classList.add('done');
        fill(state, text);
        fill(extra);
        bar.style.width = '100%';
        setTimeout(() => el.remove(), 6000);
      },
      /** Not stored because it already exists: say where, and (optionally) offer a way forward. */
      skipped(text, ...actions) {
        el.classList.add('skipped');
        fill(state, text);
        fill(extra, ...actions);
        bar.style.width = '100%';
        close.hidden = false;
      },
      fail(message) {
        el.classList.add('error');
        fill(state, message);
        close.hidden = false;
      },
      reset() {
        el.classList.remove('skipped', 'error', 'done');
        fill(extra);
        close.hidden = true;
        bar.style.width = '0%';
      },
    };
  }

  function whereText(dup) {
    if (dup.standardId) return `the Library (${dup.standardName}${dup.revisionDates?.length ? `, revision${dup.revisionDates.length === 1 ? '' : 's'} ${dup.revisionDates.map(fmtDay).join(', ')}` : ''})`;
    return dup.projectName ? `project "${dup.projectName}"` : 'the archive';
  }

  async function runUpload(file, item, { force = false } = {}) {
    uploadsRunning++;
    try {
      const r = await ingestFile(file, toLibrary ? target : { projectId }, { kind, force, onStatus: (s) => item.status(s) });
      if (r.duplicate) {
        const dup = r.duplicate;
        if (dup.sameProject) {
          item.skipped(`Already in this project ("${dup.title}"), so it was not added again.`);
        } else if (dup.standardId) {
          item.skipped(`This exact file is already in ${whereText(dup)}. Attach that standard to this project instead of uploading it again.`,
            h('a', { class: 'btn small', href: `#/library/${dup.standardId}` }, icon('layers', 14), 'Open in Library'));
        } else {
          item.skipped(`The same file is already stored in ${whereText(dup)}.`,
            h('button', { class: 'btn small', type: 'button', onclick: async () => { item.reset(); chain = chain.then(() => runUpload(file, item, { force: true })); } }, 'Add it to this project anyway'));
        }
        return;
      }
      if (r.reused) {
        const msg = r.alreadyInRevision ? 'Already in this revision, nothing to add.' : 'This file was already in the bundle (from another revision), so it was added to this revision without storing it again.';
        item.done(msg);
        await onUploaded?.();
        toast(msg, 'info'); // the Library page redraws after an upload, which clears the queue, so say it here too
        return;
      }
      const swapped = r.replaced?.length;
      const note = PRIVATE.includes(kind) ? 'Ready.' : toLibrary
        ? `Ready.${swapped ? ` It replaces ${swapped === 1 ? 'the earlier version' : `${swapped} earlier versions`} in this revision (older revisions keep theirs).` : ''}`
        : 'Ready. Added to the company archive.';
      item.done(note);
      await onUploaded?.();
      if (toLibrary && swapped) toast(note, 'info');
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
      const dup = getDocs?.().find((d) => d.filename === f.name && d.size === f.size && d.status === 'ready');
      if (dup) {
        toast(`${f.name} is already ${toLibrary ? 'in this revision' : `in this project (under ${KINDS[kindKey(dup)].title})`}.`, 'info');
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
 * A table of documents.
 *   selectable: show a "use" checkbox per row (onToggle(doc, checked)) and one in the header (onToggleAll(checked))
 *   actions(doc): extra buttons for the row; the Edit and Delete buttons appear only when onEdit / onDelete are given
 *   empty: [title, text] shown when there are no documents (defaults to the kind's own)
 *   label: names the "use all" checkbox
 */
export function docsTable({ docs, kind, selectable = false, onToggle, onToggleAll, actions, onEdit, onDelete, empty, label }) {
  if (!docs.length) return emptyState(...(empty || KINDS[kind].empty));
  const usable = docs.filter((d) => d.status === 'ready' || d.status === undefined);
  const on = usable.filter((d) => d.enabled !== false).length;
  const all = h('input', {
    type: 'checkbox', checked: usable.length > 0 && on === usable.length, indeterminate: on > 0 && on < usable.length,
    disabled: !usable.length, 'aria-label': `Use all ${(label || KINDS[kind]?.title || 'documents').toLowerCase()}`, title: 'Use all / none',
    onchange: (e) => onToggleAll?.(e.target.checked),
  });
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, selectable ? h('th', { class: 'check-col' }, all) : null, h('th', {}, 'Document'), h('th', {}, 'Pages'), h('th', {}, 'Added'), h('th', {}, ''))),
    h('tbody', {}, docs.map((d) => {
      const off = selectable && d.enabled === false;
      const ready = d.status === 'ready' || d.status === undefined;
      return h('tr', { class: off ? 'off' : '', dataset: { doc: d.id } },
        selectable ? h('td', { class: 'check-col' }, ready
          ? h('input', { type: 'checkbox', checked: d.enabled !== false, 'aria-label': `Use ${d.title}`, onchange: (e) => onToggle?.(d, e.target.checked) })
          : null) : null,
        h('td', {},
          ready
            ? h('button', { class: 'doc-title', type: 'button', onclick: () => openViewer({ docId: d.id, page: 1 }) }, d.title)
            : h('span', {}, d.title),
          d.section && !d.title.includes(d.section) ? h('div', { class: 'muted' }, d.section) : null,
          d.docDate ? h('div', { class: 'muted small-text' }, `File dated ${fmtDay(d.docDate)}`) : null),
        h('td', {}, ready
          ? [String(d.pages), d.ocrPages ? h('span', { class: 'badge warn', style: 'margin-left:0.4rem', title: 'Pages read by OCR' }, `${d.ocrPages} OCR`) : null]
          : h('span', { class: 'badge bad' }, 'Incomplete')),
        h('td', { class: 'muted' }, `${d.ownerName || ''}${d.ownerName ? ' · ' : ''}${fmtDate(d.createdAt)}`),
        h('td', { class: 'actions' },
          actions?.(d),
          onEdit && ready ? h('button', { class: 'icon-btn', type: 'button', title: 'Edit', 'aria-label': `Edit ${d.title}`, onclick: () => onEdit(d) }, icon('edit')) : null,
          onDelete ? h('button', { class: 'icon-btn bad', type: 'button', title: 'Delete', 'aria-label': `Delete ${d.title}`, onclick: () => onDelete(d) }, icon('trash')) : null));
    }))));
}

export function editDocDialog(d, onDone) {
  formModal({
    title: 'Edit document', submitLabel: 'Save',
    fields: [
      { name: 'title', label: 'Title', value: d.title },
      { name: 'section', label: 'CSI section (optional)', value: d.section, placeholder: '26 05 33' },
      {
        name: 'kind', type: 'select', label: 'Type', value: kindKey(d),
        options: [['project', 'Project spec'], ['other', 'Other spec (reference)'], ['contract', 'Contract document (private to this project)'], ['submittal', 'Submittal (not a spec)']],
      },
    ],
    onSubmit: async (v) => {
      await api.updateDoc(d.id, v);
      await onDone?.();
    },
  });
}

export async function deleteDocDialog(d, onDone) {
  const privateKind = PRIVATE.includes(d.kind);
  if (!(await confirmDialog(`Delete "${d.title}"?${privateKind ? '' : ' It will also disappear from the company archive.'}`))) return;
  try {
    await api.deleteDoc(d.id);
    await onDone?.();
  } catch (e) {
    toast(e.message, 'bad');
  }
}
