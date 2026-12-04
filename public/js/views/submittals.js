// Submittal review: upload submittal packages and pre-review each one against the specs before it
// goes to the GC/CM. Lists this project's pre-reviews with their verdicts and how each turned out.
import { api } from '../api.js';
import { KINDS, deleteDocDialog, docsOfKind, docsTable, editDocDialog, uploadZone } from '../docs.js';
import { loadRuns, runList } from '../runs.js';
import { errorBox, formModal, h, spinner, fill } from '../ui.js';
import { projectBar } from './projectbar.js';

export async function submittalsView(el, ctx, projectId) {
  el.className = 'page';
  fill(el, h('p', { class: 'muted' }, spinner(), ' Loading submittals…'));
  let data;
  let entries = [];
  try {
    [data, entries] = await Promise.all([api.project(projectId), loadRuns(projectId, 'submittal_review')]);
  } catch (e) {
    fill(el, errorBox(e.message));
    return;
  }
  const tableEl = h('div', {});
  const reviewsEl = h('div', {});

  async function reload() {
    [data, entries] = await Promise.all([api.project(projectId), loadRuns(projectId, 'submittal_review')]);
    draw();
  }

  function review(d) {
    formModal({
      title: `Pre-review: ${d.title}`, submitLabel: 'Start review',
      intro: 'Claude reads the submittal, checks it against the ticked project specs and other specs, flags conflicts between them, and looks for earlier cases in the company history. Nothing is sent to anyone.',
      fields: [{ name: 'notes', type: 'textarea', label: 'Notes (optional)', placeholder: 'Product or manufacturer, spec section, anything in particular to check' }],
      onSubmit: async (v) => {
        const { chat } = await api.createChat(projectId, { mode: 'submittal_review', docId: d.id, notes: v.notes });
        ctx.navigate(`#/p/${projectId}/c/${chat.id}`);
      },
    });
  }

  function draw() {
    fill(tableEl, docsTable({
      docs: docsOfKind(data.documents, 'submittal'), kind: 'submittal',
      actions: (d) => (d.status === 'ready' ? h('button', { class: 'btn small primary', type: 'button', onclick: () => review(d) }, 'Pre-review') : null),
      onEdit: (d) => editDocDialog(d, reload),
      onDelete: (d) => deleteDocDialog(d, reload),
    }));
    fill(reviewsEl, runList({
      projectId, chats: data.chats.filter((c) => c.mode === 'submittal_review'), entries, recordLabel: 'Record outcome', onChanged: reload,
      empty: ['No pre-reviews yet', 'Click Pre-review next to a submittal. When the GC/CM or design team responds, record the outcome so the next job can find it.'],
    }));
  }

  el.className = 'project-frame';
  fill(el,
    projectBar(data.project, 'submittals'),
    h('div', { class: 'page' },
      h('div', { class: 'page-head' }, h('div', { class: 'grow' },
        h('h2', {}, 'Submittal review'),
        h('p', { class: 'muted' }, 'Pre-review a submittal against the ticked project specs and other specs before it goes to the GC/CM, so it is not returned revise and resubmit. Where the project spec and the owner standard disagree, Claude says so and shows the earlier case if you have one.'))),
      h('section', { class: 'card', style: 'margin-bottom:1.1rem' },
        h('div', { class: 'card-head' }, h('h2', {}, KINDS.submittal.title)),
        h('div', { class: 'spec-section', dataset: { kind: 'submittal' } },
          uploadZone({ projectId, kind: 'submittal', getDocs: () => data.documents, onUploaded: reload }),
          h('div', { style: 'margin-top:0.9rem' }, tableEl))),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, 'Pre-reviews')),
        reviewsEl)));
  draw();
}
