// A list of a project's guided chats (RFIs, submittal pre-reviews, conflict scans) with what came of each.
import { api } from './api.js';
import { STATUS_LABEL, VERDICT, outcomeDialog, statusClass } from './views/history.js';
import { confirmDialog, emptyState, h, icon, timeAgo, toast } from './ui.js';

/** History entries for one kind of work in this project. A failure just means no badges. */
export async function loadRuns(projectId, type) {
  try {
    return (await api.history({ project: projectId, type, limit: 200 })).entries;
  } catch {
    return [];
  }
}

/**
 * chats: this project's chats of one mode. entries: history entries of that type (matched by chat).
 * recordLabel: label for the "record what happened" button, or null for no button.
 */
export function runList({ projectId, chats, entries, empty, recordLabel, onChanged }) {
  if (!chats.length) return emptyState(empty[0], empty[1]);
  const byChat = new Map(entries.map((e) => [e.chatId, e]));
  return h('div', { class: 'runs' }, chats.map((c) => {
    const e = byChat.get(c.id);
    const verdict = e?.flags?.verdict ? VERDICT[e.flags.verdict] : null;
    const href = `#/p/${projectId}/c/${c.id}`;
    return h('div', { class: 'run', dataset: { chat: c.id } },
      h('div', { class: 'run-main' },
        h('a', { class: 'run-title', href }, c.title),
        h('div', { class: 'row wrap run-badges' },
          verdict ? h('span', { class: `badge ${verdict[1]}` }, verdict[0]) : null,
          e?.flags?.conflicts > 0 ? h('span', { class: 'badge warn' }, `${e.flags.conflicts} conflict${e.flags.conflicts === 1 ? '' : 's'}`) : null,
          e?.outcomeStatus ? h('span', { class: `badge ${statusClass(e.outcomeStatus)}` }, STATUS_LABEL[e.outcomeStatus]) : null,
          h('small', { class: 'muted' }, `${c.userName} · ${timeAgo(c.updatedAt)}`)),
        e?.outcome ? h('div', { class: 'outcome' }, h('strong', {}, 'Outcome'), ': ', e.outcome) : null),
      h('div', { class: 'run-actions' },
        h('a', { class: 'btn small', href }, 'Open'),
        e && recordLabel ? h('button', { class: 'btn small', type: 'button', onclick: () => outcomeDialog(projectId, e.id, () => onChanged?.()) }, e.outcome || e.outcomeStatus ? 'Edit outcome' : recordLabel) : null,
        h('button', { class: 'icon-btn bad', type: 'button', 'aria-label': `Delete ${c.title}`, onclick: async () => {
          if (!(await confirmDialog(`Delete "${c.title}"? Its entry stays in the company History.`))) return;
          try {
            await api.deleteChat(c.id);
            await onChanged?.();
          } catch (err) {
            toast(err.message, 'bad');
          }
        } }, icon('trash'))));
  }));
}
