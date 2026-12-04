// Project setup: upload this job's specs and reference standards, and tick which of them the
// project's chat, RFI review, submittal review and conflict scans read.
import { api } from '../api.js';
import { KINDS, deleteDocDialog, docsOfKind, docsTable, editDocDialog, uploadZone } from '../docs.js';
import { loadRuns, runList } from '../runs.js';
import { confirmDialog, errorBox, formModal, h, icon, spinner, toast, fill } from '../ui.js';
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
  for (const k of SPEC_KINDS) sections[k] = { count: h('small', { class: 'muted', dataset: { count: k } }), table: h('div', {}) };
  const headEl = h('div', { class: 'setup-head' });
  const summaryEl = h('div', {});
  const scansEl = h('div', {});
  const scanBtn = h('button', { class: 'btn small primary', type: 'button', onclick: conflictScan }, 'Scan for conflicts');
  const specs = () => data.documents.filter((d) => d.kind !== 'submittal');

  async function reload() {
    [data, scanEntries] = await Promise.all([api.project(projectId), loadRuns(projectId, 'conflict_scan')]);
    drawAll();
  }

  // ---- header ----
  function drawHead() {
    const p = data.project;
    fill(headEl,
      h('div', { class: 'grow' },
        p.description ? h('p', {}, p.description) : h('p', { class: 'muted' }, 'No description.'),
        h('small', { class: 'muted' }, `Owner: ${p.ownerName}`)),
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
    const ok = await confirmDialog(`Delete "${data.project.name}"? This permanently removes its ${n} document${n === 1 ? '' : 's'} (including from the company archive) and all of its chats. Its questions, reviews and RFIs stay in the company History (you can remove them there).`, { confirmLabel: 'Delete project' });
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
    const ready = data.documents.filter((d) => d.status === 'ready' && d.kind !== 'submittal');
    const targets = ids ? ready.filter((d) => ids.includes(d.id)) : ready.filter((d) => (d.kind === 'other' ? 'other' : 'project') === kind);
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

  function drawDocs() {
    for (const kind of SPEC_KINDS) {
      const docs = docsOfKind(data.documents, kind);
      const ready = docs.filter((d) => d.status === 'ready');
      const on = ready.filter((d) => d.enabled !== false).length;
      sections[kind].count.textContent = docs.length ? `${on} of ${ready.length} in use` : '';
      fill(sections[kind].table, docsTable({
        docs, kind, selectable: true,
        onToggle: (d, checked) => setEnabled({ ids: [d.id] }, checked),
        onToggleAll: (checked) => setEnabled({ kind }, checked),
        onEdit: (d) => editDocDialog(d, reload),
        onDelete: (d) => deleteDocDialog(d, reload),
      }));
    }
    const ready = specs().filter((d) => d.status === 'ready');
    const on = ready.filter((d) => d.enabled !== false).length;
    fill(summaryEl, !ready.length
      ? h('div', { class: 'notice warn' }, icon('alert'), 'No specs yet. Upload this job\'s specifications below, then open the Chat.')
      : !on
        ? h('div', { class: 'notice warn' }, icon('alert'), 'No specs are ticked, so the chat, RFI review and submittal review have nothing to read. Tick the ones to use.')
        : h('p', { class: 'muted', style: 'margin:0 0 0.9rem' }, `${on} of ${ready.length} specs are in use. Untick one to stop this project's chat, RFI review, submittal review and conflict scan from reading it. Unticked specs stay in the company archive.`));
    const others = docsOfKind(data.documents, 'other').filter((d) => d.status === 'ready' && d.enabled !== false).length;
    scanBtn.disabled = !others || !docsOfKind(data.documents, 'project').some((d) => d.status === 'ready' && d.enabled !== false);
    scanBtn.title = scanBtn.disabled ? 'Needs at least one ticked project spec and one ticked other spec' : '';
  }

  // ---- conflict scan ----
  function conflictScan() {
    formModal({
      title: 'Scan for conflicts', submitLabel: 'Start scan',
      intro: 'Compares the ticked Other specs with the ticked Project specs and lists where they disagree, with earlier cases from the company history.',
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

  function specSection(kind) {
    const meta = KINDS[kind];
    return h('div', { class: 'spec-section', dataset: { kind } },
      h('div', { class: 'row wrap' }, h('h3', { class: 'grow' }, meta.title), sections[kind].count),
      h('p', { class: 'muted small-text' }, meta.blurb),
      uploadZone({ projectId, kind, getDocs: () => data.documents, onUploaded: reload }),
      h('div', { style: 'margin-top:0.9rem' }, sections[kind].table));
  }

  function drawAll() {
    drawHead();
    drawDocs();
    drawScans();
  }

  function render() {
    // Re-read the project (a rename changes the bar), then draw the page.
    api.project(projectId).then((d) => { data = d; build(); }).catch((e) => toast(e.message, 'bad'));
  }

  function build() {
    el.className = 'project-frame';
    fill(el,
      projectBar(data.project, 'setup'),
      h('div', { class: 'page' },
        headEl,
        h('section', { class: 'card', style: 'margin-bottom:1.1rem' },
          h('div', { class: 'card-head' }, h('h2', {}, 'Specifications')),
          summaryEl, specSection('project'), specSection('other')),
        h('section', { class: 'card' },
          h('div', { class: 'card-head' }, h('h2', {}, 'Conflict scan'), scanBtn),
          h('p', { class: 'muted small-text' }, 'Finds where your Other specs (for example the owner standard) and the Project specs disagree on the same thing, before a submittal is returned or work is built wrong.'),
          scansEl)));
    drawAll();
  }

  build();
}
