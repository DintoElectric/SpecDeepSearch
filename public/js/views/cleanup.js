// Admin tools for tidying the archive:
//   - find files stored more than once (same words), remove extra copies inside one project
//   - move a project's reference specs (for example a Yale spec uploaded to a job) into a Library standard,
//     bind the project to that revision, and merge identical files so each is stored once
import { api } from '../api.js';
import { confirmDialog, errorBox, fmtDay, h, icon, modal, spinner, toast, fill } from '../ui.js';

const todayIso = () => new Date().toISOString().slice(0, 10);

/** Move reference specs ("other") of one project into a revision of a Library standard. */
export async function adoptDialog({ projectId = null, onDone } = {}) {
  let projects;
  let standards;
  try {
    [{ projects }, { standards }] = await Promise.all([api.projects(), api.library()]);
  } catch (e) {
    toast(e.message, 'bad');
    return;
  }
  const withOther = projects; // docs are listed after a project is chosen
  const projectSelect = h('select', { 'aria-label': 'Project' }, withOther.map((p) => h('option', { value: p.id, selected: p.id === projectId }, p.name)));
  const docsEl = h('div', { class: 'adopt-docs' });
  const stdSelect = h('select', { 'aria-label': 'Standard' }, [...standards.map((s) => h('option', { value: s.id }, s.name)), h('option', { value: '__new' }, 'A new standard…')]);
  const nameInput = h('input', { type: 'text', placeholder: 'Yale Design Standards', 'aria-label': 'New standard name' });
  const nameRow = h('label', { class: 'field' }, h('span', { class: 'label' }, 'New standard name'), nameInput);
  const dateInput = h('input', { type: 'date', value: todayIso(), 'aria-label': 'Revision date' });
  const labelInput = h('input', { type: 'text', placeholder: 'Optional name, for example 2022 standards', 'aria-label': 'Revision name' });
  const hint = h('small', { class: 'muted' });
  const error = h('div', { class: 'form-error', role: 'alert' });
  const go = h('button', { class: 'btn primary', type: 'submit' }, 'Move into the Library');
  let docs = [];
  const picked = new Set();

  function suggestDate() {
    const dates = docs.filter((d) => picked.has(d.id) && d.docDate).map((d) => d.docDate).sort();
    const proj = projects.find((p) => p.id === projectSelect.value);
    dateInput.value = dates.pop() || proj?.awardDate || todayIso();
    const s = standards.find((x) => x.id === stdSelect.value);
    const existing = s?.revisions?.find((r) => r.date === dateInput.value);
    hint.textContent = existing ? `${s.name} already has a revision dated ${fmtDay(dateInput.value)}: the files are added to it.` : 'A new revision with this date is created (it holds only these files). Use the newest date on the files, or the day they were downloaded.';
  }

  async function loadDocs() {
    fill(docsEl, h('p', { class: 'muted' }, spinner(), ' Loading…'));
    picked.clear();
    try {
      const { documents } = await api.project(projectSelect.value);
      docs = documents.filter((d) => d.kind === 'other' && d.status === 'ready');
    } catch (e) {
      fill(docsEl, errorBox(e.message));
      return;
    }
    docs.forEach((d) => picked.add(d.id));
    fill(docsEl, docs.length
      ? h('div', { class: 'checklist' }, docs.map((d) => h('label', { class: 'check' },
        h('input', { type: 'checkbox', checked: true, onchange: (e) => { if (e.target.checked) picked.add(d.id); else picked.delete(d.id); suggestDate(); } }),
        h('span', {}, d.title, d.docDate ? h('small', { class: 'muted' }, ` (file dated ${fmtDay(d.docDate)})`) : null))))
      : h('p', { class: 'muted' }, 'This project has no uploaded reference specs ("Other specs") to move.'));
    go.disabled = !docs.length;
    suggestDate();
  }

  const m = modal({ title: 'Move reference specs into the Library', content: null, wide: true });
  const form = h('form', { class: 'form' },
    h('p', { class: 'muted' }, 'The files leave the project\'s own uploads and join the standard as one dated revision. The project is bound to that revision (its ticks carry over), so it keeps reading exactly these files. A file the standard already holds is merged into it, and earlier citations still open.'),
    h('label', { class: 'field' }, h('span', { class: 'label' }, 'Project'), projectSelect),
    h('div', { class: 'field' }, h('span', { class: 'label' }, 'Files to move'), docsEl),
    h('label', { class: 'field' }, h('span', { class: 'label' }, 'Standard'), stdSelect),
    nameRow,
    h('label', { class: 'field' }, h('span', { class: 'label' }, 'Revision date'), dateInput, hint),
    h('label', { class: 'field' }, h('span', { class: 'label' }, 'Revision name (optional)'), labelInput),
    error,
    h('div', { class: 'modal-actions flush' }, h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, 'Cancel'), go));
  m.box.querySelector('.modal-body').append(form);
  const syncNew = () => { nameRow.hidden = stdSelect.value !== '__new'; suggestDate(); };
  stdSelect.addEventListener('change', syncNew);
  dateInput.addEventListener('input', () => { const s = standards.find((x) => x.id === stdSelect.value); const ex = s?.revisions?.find((r) => r.date === dateInput.value); if (ex) hint.textContent = `${s.name} already has a revision dated ${fmtDay(dateInput.value)}: the files are added to it.`; });
  projectSelect.addEventListener('change', loadDocs);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.textContent = '';
    if (!picked.size) { error.textContent = 'Choose at least one file.'; return; }
    if (stdSelect.value === '__new' && !nameInput.value.trim()) { error.textContent = 'Name the new standard.'; return; }
    if (!dateInput.value) { error.textContent = 'Choose the revision date.'; return; }
    go.disabled = true;
    try {
      const r = await api.adoptIntoLibrary({
        projectId: projectSelect.value, docIds: [...picked], revisionDate: dateInput.value, revisionLabel: labelInput.value,
        ...(stdSelect.value === '__new' ? { newStandard: { name: nameInput.value } } : { standardId: stdSelect.value }),
      });
      m.close();
      toast(`Moved ${r.moved} file${r.moved === 1 ? '' : 's'}${r.merged ? `, merged ${r.merged} that the standard already held` : ''} into ${r.standardName} (${fmtDay(r.revisionDate)}).${r.pinned ? ' The project is bound to it.' : r.keptOtherRevision ? ' The project is already bound to a different revision of this standard, so it was left as it was.' : ''}`, 'good', 9000);
      await onDone?.();
    } catch (err) {
      error.textContent = err.message;
      go.disabled = false;
    }
  });
  syncNew();
  await loadDocs();
}

/** The admin "Archive cleanup" card. */
export function cleanupCard() {
  const body = h('div', {});
  const status = h('small', { class: 'muted block', style: 'margin-top:0.5rem' });
  const results = h('div', { style: 'margin-top:0.8rem' });
  const scan = h('button', { class: 'btn small primary', type: 'button', onclick: runScan }, icon('search', 14), 'Scan for duplicates');

  async function runScan() {
    scan.disabled = true;
    fill(results);
    try {
      status.textContent = 'Reading older documents…';
      for (let guard = 0; guard < 200; guard++) {
        const r = await api.backfillHashes();
        if (!r.remaining) break;
        status.textContent = `Reading older documents… ${r.remaining} left`;
      }
      status.textContent = 'Comparing…';
      draw(await api.duplicates());
      status.textContent = '';
    } catch (e) {
      status.textContent = '';
      fill(results, errorBox(e.message));
    } finally {
      scan.disabled = false;
    }
  }

  function draw(r) {
    if (!r.groups.length) {
      fill(results, h('div', { class: 'notice good' }, icon('check'), `No duplicates found among ${r.total} documents.`));
      return;
    }
    fill(results,
      h('p', {}, `${r.extraCopies} extra cop${r.extraCopies === 1 ? 'y' : 'ies'} of ${r.groups.length} file${r.groups.length === 1 ? '' : 's'} (about ${r.extraPages.toLocaleString()} page${r.extraPages === 1 ? '' : 's'} stored more than once).`),
      r.groups.map(groupEl));
  }

  function groupEl(g) {
    const first = g.docs[0];
    const projectsInGroup = [...new Map(g.docs.filter((d) => d.projectId !== 'library').map((d) => [d.projectId, d.where])).entries()];
    let action;
    if (g.action === 'remove_extras') {
      let keep = g.keepId;
      action = h('div', { class: 'row wrap' },
        h('select', { 'aria-label': 'Copy to keep', onchange: (e) => { keep = e.target.value; } }, g.docs.map((d, i) => h('option', { value: d.id, selected: d.id === g.keepId }, `Keep ${d.filename || d.title}${i === 0 ? ' (oldest)' : ''}`))),
        h('button', { class: 'btn small', type: 'button', onclick: async () => {
          if (!(await confirmDialog(`Delete ${g.docs.length - 1} extra cop${g.docs.length === 2 ? 'y' : 'ies'} of "${first.title}"? Earlier chat citations still open the copy you keep.`, { confirmLabel: 'Remove extras' }))) return;
          try {
            await api.removeDuplicates({ keepId: keep, removeIds: g.docs.filter((d) => d.id !== keep).map((d) => d.id) });
            toast('Extra copies removed.', 'good');
            draw(await api.duplicates());
          } catch (e) { toast(e.message, 'bad'); }
        } }, 'Remove extra copies'));
    } else if (g.action === 'move_to_library' || g.action === 'library') {
      action = h('div', { class: 'row wrap' },
        h('small', { class: 'muted' }, g.action === 'library' ? 'A copy is already in the Library. Replace the project copies with it:' : 'Reference spec in several places. Move it into a Library standard:'),
        projectsInGroup.map(([pid, name]) => h('button', { class: 'btn small', type: 'button', onclick: () => adoptDialog({ projectId: pid, onDone: async () => draw(await api.duplicates()) }) }, `Move ${name}'s specs…`)));
    } else {
      action = h('small', { class: 'muted' }, 'Each job keeps its own copy of its project specs. The archive search shows this file once.');
    }
    return h('div', { class: 'dup-group' },
      h('div', { class: 'row wrap' }, h('strong', { class: 'grow' }, first.title), h('span', { class: 'badge' }, `${g.docs.length} copies`), h('span', { class: 'badge' }, `${first.pages} pages`)),
      h('ul', { class: 'findings' }, g.docs.map((d) => h('li', {}, d.where, d.docDate ? h('span', { class: 'muted' }, ` · file dated ${fmtDay(d.docDate)}`) : null, h('span', { class: 'muted' }, ` · ${d.filename}`)))),
      action);
  }

  fill(body,
    h('p', { class: 'muted small-text' }, 'Finds files that are stored more than once (same words, even if the file bytes differ). Nothing is deleted until you choose. Reference specs that several jobs share belong in the Library, stored once with a revision date.'),
    h('div', { class: 'row wrap' }, scan,
      h('button', { class: 'btn small', type: 'button', onclick: () => adoptDialog() }, 'Move a project\'s reference specs into the Library…')),
    status, results);
  return h('section', { class: 'card', style: 'margin-top:1.1rem' }, h('div', { class: 'card-head' }, h('h2', {}, 'Archive cleanup')), body);
}
