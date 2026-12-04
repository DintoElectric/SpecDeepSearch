// Library standards as seen from one project: the "Standards from the Library" block on Project setup,
// and the dialog that binds a project to a revision (suggesting the one in effect at bid and at award).
import { api } from './api.js';
import { docsTable } from './docs.js';
import { confirmDialog, fmtDay, h, icon, modal, spinner, toast, fill } from './ui.js';

export const BASIS = {
  bid: 'in effect on the bid date',
  award: 'in effect on the award date',
  manual: 'chosen by the team',
};

/** Pick which revision of a standard binds this project. Calls onDone() after saving. */
export async function attachDialog({ project, current = null, onDone }) {
  let list;
  try {
    ({ standards: list } = await api.library());
  } catch (e) {
    toast(e.message, 'bad');
    return;
  }
  const withRevisions = list.filter((s) => s.revisionCount > 0);
  if (!withRevisions.length) {
    modal({
      title: 'Attach a standard from the Library',
      content: h('div', {},
        h('p', {}, list.length ? 'None of the standards in the Library has a revision with files yet.' : 'The Library is empty.'),
        h('p', { class: 'muted' }, 'Add the standard once (for example the Yale Design Standards, as a bundle of files with a revision date) and every project can use it.'),
        h('a', { class: 'btn primary', href: '#/library' }, icon('layers', 14), 'Open the Library')),
    });
    return;
  }

  const select = h('select', { 'aria-label': 'Standard' }, withRevisions.map((s) => h('option', { value: s.id, selected: s.id === current?.standardId }, `${s.name}${s.publisher ? ` (${s.publisher})` : ''}`)));
  const body = h('div', { class: 'rev-choices' });
  const error = h('div', { class: 'form-error', role: 'alert' });
  const save = h('button', { class: 'btn primary', type: 'button', disabled: true }, 'Use this revision');
  const m = modal({ title: current ? 'Change the revision' : 'Attach a standard from the Library', content: null, wide: true });
  let chosen = null;
  let std = null;

  async function pick() {
    chosen = null;
    save.disabled = true;
    fill(body, h('p', { class: 'muted' }, spinner(), ' Loading revisions…'));
    try {
      ({ standard: std } = await api.standard(select.value, project.id));
    } catch (e) {
      fill(body, h('p', { class: 'form-error' }, e.message));
      return;
    }
    const award = std.suggest?.award;
    const bid = std.suggest?.bid;
    const newest = std.revisions[0];
    const existing = std.pin && std.pin.standardId === std.id ? std.pin.revisionId : null;
    // Preselect only when the project's own dates give a clear answer; otherwise make the person choose.
    chosen = existing || award?.id || (!project.awardDate && bid?.id) || null;
    const notes = [];
    if (!project.awardDate) notes.push(h('div', { class: 'notice warn' }, icon('alert'), h('span', {}, 'This project has no award date. A job is bound to the revision in effect when it was awarded, so set the dates first (Edit project) to get a suggestion, or choose carefully below.')));
    else if (!award) notes.push(h('div', { class: 'notice warn' }, icon('alert'), h('span', {}, `No revision in the Library was in effect on the award date (${fmtDay(project.awardDate)}). The earliest is ${fmtDay(std.revisions[std.revisions.length - 1].date)}. Choose one manually.`)));
    fill(body,
      ...notes,
      h('div', { class: 'rev-list' }, std.revisions.map((r) => {
        const tags = [];
        if (award?.id === r.id) tags.push(h('span', { class: 'badge good' }, `In effect at award (${fmtDay(project.awardDate)})`));
        if (bid?.id === r.id) tags.push(h('span', { class: 'badge accent' }, `In effect at bid (${fmtDay(project.bidDate)})`));
        if (newest.id === r.id) tags.push(h('span', { class: 'badge' }, 'Newest'));
        if (existing === r.id) tags.push(h('span', { class: 'badge warn' }, 'Current choice'));
        const radio = h('input', {
          type: 'radio', name: 'rev', value: r.id, checked: chosen === r.id,
          onchange: () => { chosen = r.id; save.disabled = false; },
        });
        return h('label', { class: 'rev-choice' }, radio,
          h('div', { class: 'grow' },
            h('strong', {}, fmtDay(r.date)), r.label ? h('span', { class: 'muted' }, ` ${r.label}`) : null,
            h('div', { class: 'muted small-text' }, `${r.docCount} file${r.docCount === 1 ? '' : 's'}${r.note ? ` · ${r.note}` : ''}`)),
          h('div', { class: 'row wrap' }, tags));
      })),
      h('p', { class: 'muted small-text' }, 'The project reads only this revision. Newer revisions in the Library do not apply to it unless the contract or a change order says so.'));
    save.disabled = !chosen;
  }

  save.addEventListener('click', async () => {
    if (!chosen) return;
    save.disabled = true;
    error.textContent = '';
    const basis = std.suggest?.award?.id === chosen ? 'award' : std.suggest?.bid?.id === chosen ? 'bid' : 'manual';
    try {
      await api.pinStandard(project.id, { standardId: std.id, revisionId: chosen, basis });
      m.close();
      toast('Standard attached.', 'good');
      await onDone?.();
    } catch (e) {
      error.textContent = e.message;
      save.disabled = false;
    }
  });
  select.addEventListener('change', pick);
  m.box.querySelector('.modal-body').append(
    h('div', { class: 'form' },
      h('label', { class: 'field' }, h('span', { class: 'label' }, 'Standard'), select),
      body, error,
      h('div', { class: 'modal-actions flush' }, h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, 'Cancel'), save)));
  await pick();
}

/**
 * The standards attached to a project, with the files of the bound revision (tick to use).
 *   pins      data.standards from GET /api/projects/:id (already limited to the role being drawn)
 *   role      'other' (reference standards) or 'project' (the job's own specs that were added to the Library)
 *   onChanged reload the page after attach / change / remove
 */
export function standardsBlock({ project, pins, onChanged, role = 'other' }) {
  if (!pins.length) {
    if (role === 'project') return null;
    return h('div', { class: 'std-empty' },
      h('p', { class: 'muted small-text' }, 'No Library standard is attached. If this job is bound to an owner standard that other jobs use too (for example Yale), attach it here instead of uploading it again, and pick the revision in effect when the job was awarded.'));
  }
  return h('div', { class: 'std-blocks' }, pins.map((pin) => {
    if (pin.missing) {
      return h('div', { class: 'std-block missing' },
        h('div', { class: 'row' }, icon('alert'), h('strong', { class: 'grow' }, 'A standard that was attached is no longer in the Library'),
          h('button', { class: 'btn small', type: 'button', onclick: () => remove(pin) }, 'Remove')));
    }
    const off = new Set(pin.off || []);
    const docs = (pin.docs || []).map((d) => ({ ...d, enabled: !off.has(d.id) }));
    const on = docs.filter((d) => d.enabled).length;
    const countEl = h('small', { class: 'muted' }, `${on} of ${docs.length} in use`);

    async function toggle(ids, enabled) {
      docs.filter((d) => !ids || ids.includes(d.id)).forEach((d) => { d.enabled = enabled; });
      draw();
      try {
        await api.setStandardDocsEnabled(project.id, pin.standardId, { enabled, ...(ids ? { ids } : {}) });
        onChanged?.({ soft: true });
      } catch (e) {
        toast(e.message, 'bad');
        onChanged?.();
      }
    }
    const tableEl = h('div', {});
    function draw() {
      countEl.textContent = `${docs.filter((d) => d.enabled).length} of ${docs.length} in use`;
      fill(tableEl, docsTable({
        docs, kind: 'other', selectable: true, label: `${pin.standardName} files`,
        empty: ['This revision has no files', 'Open the standard in the Library to add them.'],
        onToggle: (d, checked) => toggle([d.id], checked),
        onToggleAll: (checked) => toggle(null, checked),
      }));
    }
    draw();

    return h('div', { class: 'std-block', dataset: { standard: pin.standardId } },
      h('div', { class: 'row wrap' },
        icon('layers', 18),
        h('strong', {}, pin.standardName),
        h('span', { class: 'badge accent', title: pin.revisionLabel }, `Revision ${fmtDay(pin.revisionDate)}`),
        h('small', { class: 'muted grow' }, `${BASIS[pin.basis] || BASIS.manual}${pin.chosenBy ? `, chosen by ${pin.chosenBy}` : ''}`),
        h('a', { class: 'btn small', href: `#/library/${pin.standardId}` }, 'Open in Library'),
        h('button', { class: 'btn small', type: 'button', onclick: () => attachDialog({ project, current: pin, onDone: onChanged }) }, 'Change revision'),
        h('button', { class: 'btn small danger', type: 'button', onclick: () => remove(pin) }, 'Remove')),
      pin.newerRevisions
        ? h('div', { class: 'notice info' }, icon('alert'), h('span', {}, `The Library has ${pin.newerRevisions === 1 ? 'a newer revision' : `${pin.newerRevisions} newer revisions`} (latest ${fmtDay(pin.latestRevisionDate)}). This project stays on ${fmtDay(pin.revisionDate)}. A newer revision applies only if the contract or a change order says so.`))
        : null,
      pin.alert
        ? h('div', { class: 'notice warn' }, icon('alert'), h('span', {}, 'The owner\'s website may have changed since the Library was last updated. ', h('a', { href: `#/library/${pin.standardId}` }, 'Review it in the Library'), '.'))
        : null,
      h('details', { class: 'std-files' },
        h('summary', {}, 'Files in this revision ', countEl),
        tableEl));
  }));

  async function remove(pin) {
    const ok = await confirmDialog(`Stop using ${pin.standardName || 'this standard'} for ${project.name}? The files stay in the Library.`, { confirmLabel: 'Remove', title: 'Remove standard' });
    if (!ok) return;
    try {
      await api.unpinStandard(project.id, pin.standardId);
      await onChanged?.();
    } catch (e) {
      toast(e.message, 'bad');
    }
  }
}
