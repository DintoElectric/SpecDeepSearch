// History: every question, submittal pre-review and RFI from every job. Chats search this to
// warn about issues seen before; recording an outcome here is how the answer gets remembered.
import { api } from '../api.js';
import { htmlToFragment, renderAnswer } from '../markdown.js';
import { clear, confirmDialog, emptyState, errorBox, fmtDate, formModal, h, icon, spinner, toast, fill } from '../ui.js';
import { openViewer } from '../viewer.js';

export const TYPE_LABEL = { question: 'Question', submittal_review: 'Submittal review', rfi: 'RFI', conflict_scan: 'Conflict scan' };
export const STATUS_LABEL = {
  open: 'Open', answered: 'Answered', approved: 'Approved', approved_as_noted: 'Approved as noted',
  revise_resubmit: 'Revise and resubmit', rejected: 'Rejected',
};
const STATUS_OPTIONS = [
  ['', 'No outcome yet'], ['open', 'Open (waiting for an answer)'], ['answered', 'Answered'], ['approved', 'Approved'],
  ['approved_as_noted', 'Approved as noted'], ['revise_resubmit', 'Revise and resubmit'], ['rejected', 'Rejected'],
];
export const statusClass = (s) => (['answered', 'approved', 'approved_as_noted'].includes(s) ? 'good' : ['revise_resubmit', 'rejected'].includes(s) ? 'bad' : 'warn');
export const VERDICT = { ready: ['Ready to submit', 'good'], fix: ['Fix before submitting', 'warn'], hold: ['Hold', 'bad'] };

/** Dialog to record how an RFI or submittal turned out. Used here and from the chat page. */
export async function outcomeDialog(projectId, id, onSaved) {
  let entry;
  try {
    ({ entry } = await api.historyEntry(projectId, id));
  } catch (e) {
    toast(e.message, 'bad');
    return;
  }
  formModal({
    title: 'Record outcome', submitLabel: 'Save',
    intro: `${entry.title}. Write what happened so the next job can learn from it: how the design team answered, whether the submittal was approved, and what finally resolved it.`,
    fields: [
      { name: 'outcomeStatus', type: 'select', label: 'Status', value: entry.outcomeStatus || '', options: STATUS_OPTIONS },
      { name: 'outcome', type: 'textarea', label: 'What happened', value: entry.outcome, placeholder: 'For example: Architect confirmed the owner standard governs. The 2 MP cameras were accepted and the submittal was approved on resubmittal.' },
    ],
    onSubmit: async (v) => {
      const r = await api.updateHistory(projectId, id, v);
      onSaved?.(r.entry);
      toast('Outcome saved.', 'good');
    },
  });
}

export async function historyView(el, ctx) {
  el.className = 'page';
  fill(el, h('p', { class: 'muted' }, spinner(), ' Loading history…'));
  let docMap = new Map();
  try {
    const a = await api.archiveDocs();
    docMap = new Map(a.documents.map((d) => [d.id, d]));
  } catch { /* citations will show as unavailable */ }

  const me = ctx.state.user;
  const queryInput = h('input', { type: 'search', placeholder: 'Search past questions, reviews and RFIs, e.g. "camera resolution"', 'aria-label': 'Search history' });
  const typeSelect = h('select', { 'aria-label': 'Type' }, h('option', { value: '' }, 'All types'), Object.entries(TYPE_LABEL).map(([v, l]) => h('option', { value: v }, l)));
  const statusSelect = h('select', { 'aria-label': 'Outcome' }, h('option', { value: '' }, 'Any outcome'), Object.entries(STATUS_LABEL).map(([v, l]) => h('option', { value: v }, l)));
  const listEl = h('div', {});
  const noteEl = h('small', { class: 'muted' });

  async function load() {
    fill(listEl, h('p', { class: 'muted' }, spinner(), ' Loading…'));
    try {
      const r = await api.history({ q: queryInput.value.trim(), type: typeSelect.value, status: statusSelect.value, limit: 100 });
      noteEl.textContent = r.q ? `${r.entries.length} result${r.entries.length === 1 ? '' : 's'} for "${r.q}"` : `${r.entries.length} most recent`;
      draw(r.entries);
    } catch (e) {
      fill(listEl, errorBox(e.message));
    }
  }

  function draw(entries) {
    if (!entries.length) {
      fill(listEl, emptyState('Nothing here yet', 'Questions, submittal reviews and RFIs are logged automatically as you use the app.'));
      return;
    }
    fill(listEl, ...entries.map(card));
  }

  function card(e) {
    const detail = h('div', { class: 'hist-detail', hidden: true });
    const outcomeEl = h('div', {});
    const statusEl = h('span', {});
    function drawOutcome() {
      fill(statusEl, e.outcomeStatus ? h('span', { class: `badge ${statusClass(e.outcomeStatus)}` }, STATUS_LABEL[e.outcomeStatus]) : null);
      fill(outcomeEl, e.outcome ? h('div', { class: 'outcome' }, h('strong', {}, 'Outcome'), e.outcomeBy ? ` (recorded by ${e.outcomeBy})` : '', ': ', e.outcome) : null);
    }
    drawOutcome();
    let loaded = false;
    async function toggle(btn) {
      if (!detail.hidden) {
        detail.hidden = true;
        btn.textContent = 'Details';
        return;
      }
      detail.hidden = false;
      btn.textContent = 'Hide details';
      if (loaded) return;
      fill(detail, spinner());
      try {
        const { entry } = await api.historyEntry(e.projectId, e.id);
        loaded = true;
        fill(detail,
          entry.question ? h('div', { class: 'hist-q' }, h('strong', {}, 'Asked: '), entry.question) : null,
          h('div', { class: 'answer' }, htmlToFragment(renderAnswer(entry.answer || '', docMap))));
      } catch (err) {
        fill(detail, errorBox(err.message));
      }
    }
    const canDelete = me.role === 'admin' || e.userName === me.displayName;
    const detailBtn = h('button', { class: 'btn small ghost', type: 'button', onclick: () => toggle(detailBtn) }, 'Details');
    const verdict = e.flags?.verdict ? VERDICT[e.flags.verdict] : null;
    const card_ = h('article', { class: 'card hist', dataset: { id: e.id } },
      h('div', { class: 'row wrap' },
        h('span', { class: 'badge accent' }, TYPE_LABEL[e.type] || e.type),
        e.flags?.conflicts > 0 ? h('span', { class: 'badge warn' }, `${e.flags.conflicts} conflict${e.flags.conflicts === 1 ? '' : 's'}`) : null,
        verdict ? h('span', { class: `badge ${verdict[1]}` }, verdict[0]) : null,
        statusEl,
        h('span', { class: 'grow' }),
        h('small', { class: 'muted' }, `${e.projectName} · ${e.userName} · ${fmtDate(e.createdAt)}`)),
      h('h3', { class: 'hist-title' }, e.title),
      h('p', { class: 'muted hist-excerpt' }, e.snippet || e.answerExcerpt || ''),
      outcomeEl,
      h('div', { class: 'row wrap' },
        detailBtn,
        h('button', { class: 'btn small', type: 'button', onclick: () => outcomeDialog(e.projectId, e.id, (u) => { Object.assign(e, { outcome: u.outcome, outcomeStatus: u.outcomeStatus, outcomeBy: u.outcomeBy }); drawOutcome(); }) }, e.outcome || e.outcomeStatus ? 'Edit outcome' : 'Record outcome'),
        canDelete ? h('button', { class: 'icon-btn bad', type: 'button', 'aria-label': `Delete ${e.title}`, onclick: async () => {
          if (!(await confirmDialog('Remove this entry from the history? Chats will no longer find it.', { confirmLabel: 'Remove' }))) return;
          try {
            await api.deleteHistory(e.projectId, e.id);
            card_.remove();
          } catch (err) {
            toast(err.message, 'bad');
          }
        } }, icon('trash')) : null),
      detail);
    detail.addEventListener('click', (ev) => {
      const a = ev.target.closest('a.cite');
      if (!a) return;
      ev.preventDefault();
      openViewer({ docId: a.dataset.doc, page: Number(a.dataset.page) });
    });
    return card_;
  }

  fill(el,
    h('div', { class: 'page-head' }, h('div', { class: 'grow' },
      h('h1', {}, 'History'),
      h('p', { class: 'muted' }, 'Every question, submittal pre-review and RFI from every job. Chats search this to warn you about issues seen before, even on a private project. Record outcomes (how the design team answered, whether a submittal was approved) so the answer is there next time.'))),
    h('form', { class: 'searchbar', onsubmit: (e) => { e.preventDefault(); load(); } }, queryInput, typeSelect, statusSelect, h('button', { class: 'btn primary', type: 'submit' }, icon('search', 14), 'Search')),
    h('div', { style: 'margin:-0.4rem 0 0.8rem' }, noteEl),
    listEl);
  typeSelect.addEventListener('change', load);
  statusSelect.addEventListener('change', load);
  await load();
}
