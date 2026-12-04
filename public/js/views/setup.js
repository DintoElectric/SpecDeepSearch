// Project setup: this job's dates, its specs, the owner standards it is bound to (from the Library),
// its contract documents, and which of them the project's chat, RFI review, submittal review and conflict scans read.
import { api } from '../api.js';
import { KINDS, deleteDocDialog, docsOfKind, docsTable, editDocDialog, uploadZone } from '../docs.js';
import { loadRuns, runList } from '../runs.js';
import { attachDialog, standardsBlock } from '../standards.js';
import { confirmDialog, errorBox, fmtDay, formModal, h, icon, spinner, toast, fill } from '../ui.js';
import { adoptDialog } from './cleanup.js';
import { projectBar } from './projectbar.js';

const SPEC_KINDS = ['project', 'other'];

export async function setupView(el, ctx, projectId) {
  el.className = 'page';
  fill(el, h('p', { class: 'muted' }, spinner(), ' Loading project…'));
  let data;
  let scanEntries = [];
  try {
    [data, scanEntries] = await Promise.all([api.project(projectId), loadRuns(projectId, 'conflict_scan')]);
  } catch (e) {
    fill(el, errorBox(e.message));
    return;
  }
  const me = ctx.state.user;
  const canManage = () => me.role === 'admin' || data.project.ownerId === me.id;
  const sections = {};
  for (const k of [...SPEC_KINDS, 'contract']) sections[k] = { count: h('small', { class: 'muted', dataset: { count: k } }), files: h('small', { class: 'muted' }), table: h('div', {}), addBtn: null };
  const openFolders = new Set(); // which spec folders are open; kept while the page redraws
  const headEl = h('div', { class: 'setup-head' });
  const summaryEl = h('div', {});
  const standardsEls = { project: h('div', {}), other: h('div', {}) };
  const scansEl = h('div', {});
  const scanBtn = h('button', { class: 'btn small primary', type: 'button', onclick: conflictScan }, 'Scan for conflicts');
  const specs = () => data.documents.filter((d) => d.kind === 'project' || d.kind === 'other');
  const boundDocs = () => data.standards.flatMap((p) => (p.docs || []).map((d) => ({ ...d, enabled: !(p.off || []).includes(d.id) })));

  async function reload() {
    [data, scanEntries] = await Promise.all([api.project(projectId), loadRuns(projectId, 'conflict_scan')]);
    drawAll();
  }
  // After ticking a standard's files: update the numbers, leave the open lists alone.
  async function softRefresh() {
    try {
      const d = await api.project(projectId);
      data.standards = d.standards;
      drawSummary();
    } catch { /* the next full load shows the truth */ }
  }
  const standardsChanged = async (opts) => (opts?.soft ? softRefresh() : reload());

  // ---- header ----
  function drawHead() {
    const p = data.project;
    fill(headEl,
      h('div', { class: 'grow' },
        p.description ? h('p', {}, p.description) : h('p', { class: 'muted' }, 'No description.'),
        h('small', { class: 'muted' }, `Owner: ${p.ownerName}`),
        h('div', { class: 'dates', style: 'margin-top:0.35rem' },
          p.bidDate ? h('span', { class: 'badge' }, `Bid ${fmtDay(p.bidDate)}`) : null,
          p.awardDate ? h('span', { class: 'badge accent' }, `Awarded ${fmtDay(p.awardDate)}`) : null,
          !p.bidDate && !p.awardDate
            ? h('span', { class: 'muted small-text' }, 'No bid or award date yet. ', canManage() ? h('button', { class: 'linklike', type: 'button', onclick: editProject }, 'Add them') : null,
              ' (they pick which revision of an owner standard binds this job).')
            : null)),
      canManage() ? h('div', { class: 'row' },
        h('button', { class: 'btn small', type: 'button', onclick: editProject }, icon('edit', 14), 'Edit project'),
        h('button', { class: 'btn small danger', type: 'button', onclick: removeProject }, icon('trash', 14), 'Delete project')) : null);
  }

  function editProject() {
    const p = data.project;
    formModal({
      title: 'Edit project', submitLabel: 'Save',
      fields: [
        { name: 'name', label: 'Project name', value: p.name },
        { name: 'description', label: 'Description', type: 'textarea', value: p.description },
        { name: 'bidDate', type: 'date', label: 'Bid date', value: p.bidDate || '' },
        {
          name: 'awardDate', type: 'date', label: 'Award date', value: p.awardDate || '',
          help: 'A job is bound to the revision of an owner standard (such as Yale\'s) that was in effect when it was awarded. These dates are used to suggest it.',
        },
        { name: 'shared', type: 'checkbox', label: 'Share this project with everyone', value: p.shared },
      ],
      onSubmit: async (v) => {
        await api.updateProject(p.id, v);
        render();
      },
    });
  }

  async function removeProject() {
    const n = data.documents.length;
    const ok = await confirmDialog(`Delete "${data.project.name}"? This permanently removes its ${n} document${n === 1 ? '' : 's'} (including from the company archive) and all of its chats. Standards from the Library stay in the Library. Its questions, reviews and RFIs stay in the company History (you can remove them there).`, { confirmLabel: 'Delete project' });
    if (!ok) return;
    try {
      await api.deleteProject(data.project.id);
      toast('Project deleted.', 'good');
      ctx.navigate('#/');
    } catch (e) {
      toast(e.message, 'bad');
    }
  }

  // ---- which specs are in use ----
  async function setEnabled({ ids, kind }, enabled) {
    const ready = specs().filter((d) => d.status === 'ready');
    const targets = ids ? ready.filter((d) => ids.includes(d.id)) : ready.filter((d) => d.kind === kind);
    const before = targets.map((d) => [d, d.enabled]);
    targets.forEach((d) => { d.enabled = enabled; });
    drawDocs();
    try {
      await api.setSpecsEnabled(projectId, { ...(ids ? { ids } : { kind }), enabled });
    } catch (e) {
      before.forEach(([d, v]) => { d.enabled = v; });
      drawDocs();
      toast(e.message, 'bad');
    }
  }

  function drawSummary() {
    const own = specs().filter((d) => d.status === 'ready');
    const bound = boundDocs();
    const total = own.length + bound.length;
    const on = own.filter((d) => d.enabled !== false).length + bound.filter((d) => d.enabled).length;
    const contracts = docsOfKind(data.documents, 'contract').filter((d) => d.status === 'ready').length;
    fill(summaryEl, !total
      ? h('div', { class: 'notice warn' }, icon('alert'), 'No specs yet. Upload this job\'s specifications below (and attach the owner standard from the Library), then open the Chat.')
      : !on
        ? h('div', { class: 'notice warn' }, icon('alert'), 'No specs are ticked, so the chat, RFI review and submittal review have nothing to read. Tick the ones to use.')
        : h('p', { class: 'muted', style: 'margin:0 0 0.9rem' }, `${on} of ${total} specs are in use${contracts ? `, plus ${contracts} contract document${contracts === 1 ? '' : 's'} (always read)` : ''}. Untick a spec to stop this project's chat, RFI review, submittal review and conflict scan from reading it. Unticked specs stay in the company archive.`));
    const ownOn = (kind) => own.filter((d) => d.kind === kind && d.enabled !== false).length;
    const otherOn = ownOn('other') + bound.filter((d) => d.enabled).length;
    scanBtn.disabled = !otherOn || !ownOn('project');
    scanBtn.title = scanBtn.disabled ? 'Needs at least one ticked project spec and one ticked other spec' : '';
  }

  function drawDocs() {
    for (const kind of SPEC_KINDS) {
      const docs = docsOfKind(data.documents, kind);
      const ready = docs.filter((d) => d.status === 'ready');
      const on = ready.filter((d) => d.enabled !== false).length;
      sections[kind].count.textContent = docs.length ? `${on} of ${ready.length} in use` : '';
      sections[kind].files.textContent = docs.length ? `${docs.length} file${docs.length === 1 ? '' : 's'}` : 'empty';
      if (sections[kind].addBtn) {
        sections[kind].addBtn.disabled = !ready.length;
        sections[kind].addBtn.title = ready.length ? `Store these ${KINDS[kind].title.toLowerCase()} in the company Library, with a revision date` : `Upload ${KINDS[kind].title.toLowerCase()} first`;
      }
      fill(sections[kind].table, docsTable({
        docs, kind, selectable: true,
        onToggle: (d, checked) => setEnabled({ ids: [d.id] }, checked),
        onToggleAll: (checked) => setEnabled({ kind }, checked),
        onEdit: (d) => editDocDialog(d, reload),
        onDelete: (d) => deleteDocDialog(d, reload),
      }));
    }
    const contracts = docsOfKind(data.documents, 'contract');
    sections.contract.count.textContent = contracts.length ? `${contracts.length} document${contracts.length === 1 ? '' : 's'}, always read` : '';
    fill(sections.contract.table, docsTable({
      docs: contracts, kind: 'contract',
      onEdit: (d) => editDocDialog(d, reload),
      onDelete: (d) => deleteDocDialog(d, reload),
    }));
    drawSummary();
  }

  function drawStandards() {
    for (const role of SPEC_KINDS) {
      const pins = data.standards.filter((p) => (p.role === 'project' ? 'project' : 'other') === role);
      const block = standardsBlock({ project: data.project, pins, role, onChanged: standardsChanged });
      fill(standardsEls[role], block ? [h('h4', { style: 'margin:0.2rem 0 0.4rem' }, role === 'project' ? 'Project specs stored in the Library' : 'Standards from the Library'), block] : null);
    }
  }

  // ---- conflict scan ----
  function conflictScan() {
    formModal({
      title: 'Scan for conflicts', submitLabel: 'Start scan',
      intro: 'Compares the ticked Other specs with the ticked Project specs (and checks the contract documents) and lists where they disagree, with earlier cases from the company history.',
      fields: [{ name: 'notes', type: 'textarea', label: 'Focus (optional)', placeholder: 'For example: Division 28 video surveillance and access control. Leave blank to scan the highest-risk topics.' }],
      onSubmit: async (v) => {
        const { chat } = await api.createChat(projectId, { mode: 'conflict_scan', notes: v.notes });
        ctx.navigate(`#/p/${projectId}/c/${chat.id}`);
      },
    });
  }

  function drawScans() {
    fill(scansEl, runList({
      projectId, chats: data.chats.filter((c) => c.mode === 'conflict_scan'), entries: scanEntries, onChanged: reload,
      empty: ['No scans yet', 'Run one after you have uploaded and ticked both project specs and other specs.'],
    }));
  }

  // One folder per kind of spec: closed it is a single line, open it shows the upload box and the files.
  // "Add to Library" sits under the folder and stores those specs once in the company Library, with a revision date.
  function specSection(kind) {
    const meta = KINDS[kind];
    const isOther = kind === 'other';
    const folder = h('details', { class: 'folder', dataset: { folder: kind }, open: openFolders.has(kind) || !docsOfKind(data.documents, kind).length },
      h('summary', {}, icon('folder', 18), h('h3', { class: 'folder-name' }, meta.title), sections[kind].files, h('span', { class: 'grow' }), sections[kind].count),
      h('div', { class: 'folder-body' },
        h('p', { class: 'muted small-text', style: 'margin-top:0' }, meta.blurb),
        uploadZone({ projectId, kind, getDocs: () => data.documents, onUploaded: reload }),
        h('div', { style: 'margin-top:0.9rem' }, sections[kind].table)));
    if (folder.open) openFolders.add(kind);
    folder.addEventListener('toggle', () => { if (folder.open) openFolders.add(kind); else openFolders.delete(kind); });
    const addBtn = h('button', { class: 'btn small', type: 'button', onclick: () => adoptDialog({ projectId, role: kind, lockProject: true, onDone: render }) }, icon('layers', 14), 'Add to Library');
    sections[kind].addBtn = addBtn;
    return h('div', { class: 'spec-section', dataset: { kind } },
      folder,
      h('div', { class: 'folder-actions row wrap' },
        addBtn,
        isOther ? h('button', { class: 'btn small', type: 'button', onclick: () => attachDialog({ project: data.project, onDone: reload }) }, icon('layers', 14), 'Attach from Library') : null),
      h('div', { class: 'std-section' }, standardsEls[kind]));
  }

  function drawAll() {
    drawHead();
    drawStandards();
    drawDocs();
    drawScans();
  }

  function render() {
    // Re-read the project (a rename changes the bar), then draw the page.
    api.project(projectId).then((d) => { data = d; build(); }).catch((e) => toast(e.message, 'bad'));
  }

  function build() {
    el.className = 'project-frame';
    const meta = KINDS.contract;
    fill(el,
      projectBar(data.project, 'setup'),
      h('div', { class: 'page' },
        headEl,
        h('section', { class: 'card', style: 'margin-bottom:1.1rem' },
          h('div', { class: 'card-head' }, h('h2', {}, 'Specifications')),
          summaryEl, specSection('project'), specSection('other')),
        h('section', { class: 'card', style: 'margin-bottom:1.1rem' },
          h('div', { class: 'card-head' }, h('h2', {}, meta.title), sections.contract.count),
          h('p', { class: 'muted small-text' }, meta.blurb),
          uploadZone({ projectId, kind: 'contract', getDocs: () => data.documents, onUploaded: reload }),
          h('div', { style: 'margin-top:0.9rem' }, sections.contract.table)),
        h('section', { class: 'card' },
          h('div', { class: 'card-head' }, h('h2', {}, 'Conflict scan'), scanBtn),
          h('p', { class: 'muted small-text' }, 'Finds where your Other specs (for example the owner standard) and the Project specs disagree on the same thing, before a submittal is returned or work is built wrong.'),
          scansEl)));
    drawAll();
  }

  build();
}
