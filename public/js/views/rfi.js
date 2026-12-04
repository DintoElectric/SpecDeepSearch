// RFI review: describe an issue (or paste a draft RFI) and get a ready-to-send RFI that has been
// checked against the specs and earlier RFIs. Lists this project's RFIs and how each turned out.
import { api } from '../api.js';
import { loadRuns, runList } from '../runs.js';
import { errorBox, h, spinner, toast, fill } from '../ui.js';
import { projectBar } from './projectbar.js';

export async function rfiView(el, ctx, projectId) {
  el.className = 'page';
  fill(el, h('p', { class: 'muted' }, spinner(), ' Loading RFIs…'));
  let data;
  let entries = [];
  try {
    [data, entries] = await Promise.all([api.project(projectId), loadRuns(projectId, 'rfi')]);
  } catch (e) {
    fill(el, errorBox(e.message));
    return;
  }
  const listEl = h('div', {});
  const rfis = () => data.chats.filter((c) => c.mode === 'rfi');

  async function reload() {
    [data, entries] = await Promise.all([api.project(projectId), loadRuns(projectId, 'rfi')]);
    drawList();
  }
  function drawList() {
    fill(listEl, runList({
      projectId, chats: rfis(), entries, recordLabel: 'Record the answer', onChanged: reload,
      empty: ['No RFIs yet', 'Describe an issue above. Once the design team answers, record the answer here so the next job can find it.'],
    }));
  }

  const notes = h('textarea', { rows: 6, name: 'notes', 'aria-label': 'The issue, or your draft RFI', placeholder: 'For example: the video surveillance submittal was returned because the cameras do not meet the project spec, but they meet the owner standard. Or paste the RFI you already wrote and ask for a pre-review.' });
  const start = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
    if (!notes.value.trim()) {
      toast('Describe the issue first.', 'bad');
      notes.focus();
      return;
    }
    start.disabled = true;
    try {
      const { chat } = await api.createChat(projectId, { mode: 'rfi', notes: notes.value });
      ctx.navigate(`#/p/${projectId}/c/${chat.id}`);
    } catch (e) {
      start.disabled = false;
      toast(e.message, 'bad');
    }
  } }, 'Start RFI review');

  el.className = 'project-frame';
  fill(el,
    projectBar(data.project, 'rfi'),
    h('div', { class: 'page' },
      h('div', { class: 'page-head' }, h('div', { class: 'grow' },
        h('h2', {}, 'RFI review'),
        h('p', { class: 'muted' }, 'Claude checks whether the ticked specs already answer the question, quotes any conflict between the project specs and your other specs, looks for earlier RFIs on the same topic across all jobs, and then drafts the RFI, or tightens the one you paste.'))),
      h('section', { class: 'card', style: 'margin-bottom:1.1rem' },
        h('div', { class: 'card-head' }, h('h2', {}, 'New RFI')),
        notes,
        h('div', { class: 'row', style: 'margin-top:0.7rem' }, start, h('small', { class: 'muted' }, 'Reads the specs ticked on Project setup. Nothing is sent to anyone.'))),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, 'RFIs on this project')),
        listEl)));
  drawList();
}
