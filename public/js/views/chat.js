import { api } from '../api.js';
import { htmlToFragment, renderAnswer, citeLabel } from '../markdown.js';
import { clear, confirmDialog, errorBox, h, icon, spinner, timeAgo, toast, fill } from '../ui.js';
import { openViewer } from '../viewer.js';
import { outcomeDialog, VERDICT } from './history.js';
import { projectBar } from './projectbar.js';

const SUGGESTIONS = [
  'What does the contract require us to provide (tools, equipment, procedures)?',
  'What are the submittal requirements in these specs?',
  'What conduit types and minimum sizes are allowed?',
  'Summarize the grounding and bonding requirements.',
  'What does the spec say about voltage drop?',
  'Compare the other specs with the project specs on grounding. Where do they conflict?',
];

const MODE_INFO = {
  submittal_review: { badge: 'Submittal pre-review', working: 'Reading the submittal and the specs…', placeholder: 'Ask a follow-up about this review… (Enter to send)' },
  rfi: { badge: 'RFI', working: 'Checking the specs and past RFIs…', placeholder: 'Ask for changes, for example "shorten it" or "add cost impact language"… (Enter to send)' },
  conflict_scan: { badge: 'Conflict scan', working: 'Comparing other specs with project specs…', placeholder: 'Run it again narrower, for example "Division 26 grounding only"… (Enter to send)' },
};
// Each kind of chat has its own rail, "new" button and tab in the project bar.
const GROUPS = {
  chat: { tab: 'chat', label: 'Chats', newLabel: 'New chat', newHref: (id) => `#/p/${id}` },
  rfi: { tab: 'rfi', label: 'RFIs', newLabel: 'New RFI', newHref: (id) => `#/p/${id}/rfi` },
  submittal_review: { tab: 'submittals', label: 'Submittal reviews', newLabel: 'New review', newHref: (id) => `#/p/${id}/submittals` },
  conflict_scan: { tab: 'setup', label: 'Conflict scans', newLabel: 'New scan', newHref: (id) => `#/p/${id}/setup` },
};

const docTitle = (d) => (d ? `${d.title}${d.kind === 'other' ? ' (other spec)' : d.kind === 'submittal' ? ' (submittal)' : d.kind === 'contract' ? ' (contract)' : ''}` : '');

function eventLabel(ev) {
  if (ev.type === 'search') {
    const where = [ev.kind === 'submittal' ? 'the submittal' : ev.kind === 'other' ? 'other specs' : ev.kind === 'project' ? 'project specs' : ev.kind === 'contract' ? 'contract documents' : '', ev.scope === 'all' ? 'all documents' : ''].filter(Boolean).join(', ');
    return `Searched "${ev.query}"${where ? ` (${where})` : ''} — ${ev.hits} passage${ev.hits === 1 ? '' : 's'}`;
  }
  if (ev.type === 'read') return `Read ${ev.doc}, page ${ev.pages}`;
  if (ev.type === 'list') return `Listed documents (${ev.count})`;
  if (ev.type === 'history') return `Checked company history for "${ev.query}" — ${ev.hits} item${ev.hits === 1 ? '' : 's'}`;
  return 'Working';
}

// chatId null = the project's chat page with no chat open yet: a chat is created when the first question is sent.
export async function chatView(el, ctx, projectId, chatId) {
  el.className = 'page';
  fill(el, h('p', { class: 'muted' }, spinner(), ' Loading chat…'));

  let project, chats, chat, documents, archiveDocs, standards;
  try {
    const [p, c, a] = await Promise.all([api.project(projectId), chatId ? api.chat(chatId) : null, api.archiveDocs()]);
    ({ project, chats, documents } = p);
    standards = p.standards || [];
    chat = c ? c.chat : { id: null, mode: 'chat', title: 'New chat', useArchive: true, model: ctx.state.config.defaultModel, messages: [], pending: null };
    archiveDocs = a.documents;
  } catch (e) {
    fill(el, errorBox(e.message));
    return;
  }
  chat.mode = chat.mode || 'chat';
  const group = GROUPS[chat.mode] || GROUPS.chat;
  const docMap = new Map(archiveDocs.map((d) => [d.id, d]));
  // Submittals and contract documents are not in the archive; add this project's so their citations open.
  for (const d of documents) if (d.kind === 'submittal' || d.kind === 'contract') docMap.set(d.id, d);
  let running = false;
  let stopRequested = false;
  let creating = ''; // the first question of a new chat while the chat is being made

  // How many of this project's specs the chat reads (ticked on Project setup).
  function scope() {
    const specs = documents.filter((d) => (d.kind === 'project' || d.kind === 'other') && d.status === 'ready');
    const bound = standards.flatMap((p) => (p.docs || []).map((d) => ({ ...d, enabled: !(p.off || []).includes(d.id) })));
    const contracts = documents.filter((d) => d.kind === 'contract' && d.status === 'ready').length;
    return { total: specs.length + bound.length, on: specs.filter((d) => d.enabled !== false).length + bound.filter((d) => d.enabled).length, contracts };
  }
  function scopeChip() {
    const { total, on, contracts } = scope();
    return h('a', { class: `scope-chip${total && !on ? ' none' : ''}`, href: `#/p/${projectId}/setup`, title: 'Choose which specs this project reads' },
      total ? `${on} of ${total} specs in use${contracts ? ` + ${contracts} contract doc${contracts === 1 ? '' : 's'}` : ''}` : 'No specs yet', ' · ', h('span', {}, 'change'));
  }

  // ---- left rail ----
  const railList = h('div', { class: 'rail-list' });
  const railChats = () => chats.filter((c) => (c.mode || 'chat') === chat.mode);
  function drawRail() {
    if (!railChats().length) {
      fill(railList, h('p', { class: 'muted small-text', style: 'padding:0.3rem 0.6rem' }, 'Nothing here yet.'));
      return;
    }
    fill(railList, ...railChats().map((c) =>
      h('div', { class: `rail-item${c.id === chat.id ? ' active' : ''}` },
        h('a', { href: `#/p/${projectId}/c/${c.id}` }, h('span', { class: 't', dataset: { chat: c.id } }, c.title), h('span', { class: 's' }, `${c.userName} · ${timeAgo(c.updatedAt)}`)),
        h('button', { class: 'icon-btn bad', type: 'button', 'aria-label': `Delete chat ${c.title}`, onclick: async () => {
          if (!(await confirmDialog(`Delete the chat "${c.title}"?`))) return;
          try {
            await api.deleteChat(c.id);
          } catch (e) {
            toast(e.message, 'bad');
            return;
          }
          if (c.id === chat.id) {
            ctx.navigate(`#/p/${projectId}`);
          } else {
            chats = chats.filter((x) => x.id !== c.id);
            drawRail();
          }
        } }, icon('trash', 14)))));
  }
  const rail = h('aside', { class: 'chat-rail' },
    h('a', { class: 'btn primary', href: group.newHref(projectId) }, icon('plus'), group.newLabel),
    h('div', { class: 'rail-title' }, group.label),
    railList);

  // ---- header ----
  const titleEl = h('h2', {}, chat.title);
  const archiveBox = h('input', { type: 'checkbox', checked: chat.useArchive, onchange: async (e) => {
    chat.useArchive = e.target.checked;
    if (chat.id) await api.updateChat(chat.id, { useArchive: chat.useArchive }).catch((err) => toast(err.message, 'bad'));
    drawNotices();
    if (!chat.messages.length && !running) drawMessages();
  } });
  const modelSelect = h('select', { 'aria-label': 'Model', onchange: async (e) => {
    chat.model = e.target.value;
    if (chat.id) await api.updateChat(chat.id, { model: chat.model }).catch((err) => toast(err.message, 'bad'));
  } }, Object.entries(ctx.state.config.models).map(([id, label]) => h('option', { value: id, selected: id === chat.model }, label)));
  const head = h('div', { class: 'chat-head' },
    MODE_INFO[chat.mode] ? h('span', { class: 'badge accent' }, MODE_INFO[chat.mode].badge) : null,
    titleEl,
    scopeChip(),
    h('label', { class: 'switch', title: 'Also search specs uploaded to every other project' }, archiveBox, icon('archive', 14), 'Company archive'),
    modelSelect);

  // ---- messages ----
  const noticeEl = h('div', {});
  const inner = h('div', { class: 'messages-inner' });
  const scroller = h('div', { class: 'messages' }, inner);
  const scrollDown = () => requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; });

  function drawNotices() {
    clear(noticeEl);
    if (!ctx.state.config.hasApiKey) noticeEl.append(h('div', { class: 'notice bad' }, icon('alert'), 'The Claude API key is not configured on the server, so chat will not work yet. See the README (Environment variables).'));
    const { total, on } = scope();
    if (!on && !chat.useArchive) {
      noticeEl.append(h('div', { class: 'notice warn' }, icon('alert'), h('span', {}, total
        ? 'No specs are ticked for this project, so there is nothing to read. '
        : 'This project has no specs yet. '),
      h('a', { href: `#/p/${projectId}/setup` }, 'Open Project setup'), ' to upload or tick specs, or turn on the company archive to search other projects.'));
    }
  }

  function sourcesRow(m) {
    if (!m.sources?.length) return null;
    return h('div', { style: 'margin-bottom:0.5rem' }, 'Sources: ', ...m.sources.map((s) =>
      h('a', { href: '#', class: 'cite', dataset: { doc: s.docId, page: s.page }, title: docTitle(docMap.get(s.docId)) }, citeLabel(docMap.get(s.docId), s.page))));
  }

  function messageEl(m) {
    if (m.role === 'user') return h('div', { class: 'msg user' }, m.text);
    const answer = h('div', { class: 'answer' }, htmlToFragment(renderAnswer(m.text, docMap)));
    const steps = (m.events || []).length;
    const foot = h('div', { class: 'msg-foot' },
      sourcesRow(m),
      steps ? h('details', {}, h('summary', {}, `How I searched (${steps} step${steps === 1 ? '' : 's'})`), h('ol', { class: 'steps' }, m.events.map((ev) => h('li', {}, eventLabel(ev))))) : null,
      m.usage?.input ? h('div', { style: 'margin-top:0.3rem' }, `${(m.usage.input + m.usage.output).toLocaleString()} tokens · ${ctx.state.config.models[m.model] || m.model}`) : null);
    const verdict = m.meta?.verdict ? VERDICT[m.meta.verdict] : null;
    return h('div', { class: 'msg assistant' }, verdict ? h('div', { class: `verdict ${verdict[1]}` }, verdict[0]) : null, answer, foot, actionsRow(m));
  }

  // After a review or an RFI: record how it turned out, or turn a review's conflicts into an RFI.
  function actionsRow(m) {
    if (!m.historyId || !['submittal_review', 'rfi'].includes(chat.mode)) return null;
    const buttons = [
      h('button', { class: 'btn small', type: 'button', onclick: () => outcomeDialog(projectId, m.historyId) }, chat.mode === 'rfi' ? 'Record the answer' : 'Record outcome'),
    ];
    if (chat.mode === 'submittal_review') {
      buttons.push(h('button', { class: 'btn small', type: 'button', onclick: async () => {
        try {
          const text = `Draft an RFI from this submittal pre-review of "${chat.title.replace(/^Review: /, '')}". Use the conflicts and precedent it found.\n\n${m.text.slice(0, 6000)}`;
          const { chat: c } = await api.createChat(projectId, { mode: 'rfi', startText: text });
          ctx.navigate(`#/p/${projectId}/c/${c.id}`);
        } catch (e) {
          toast(e.message, 'bad');
        }
      } }, 'Draft RFI from this review'));
    }
    return h('div', { class: 'msg-actions' }, buttons);
  }

  function drawMessages() {
    clear(inner);
    if (!chat.messages.length && chat.startText) {
      inner.append(h('div', { class: 'empty', style: 'margin-top:12vh;border:0' }, h('p', { class: 'muted' }, spinner(), ' Starting…')));
    } else if (creating) {
      inner.append(h('div', { class: 'msg user' }, creating), h('div', { class: 'empty', style: 'border:0' }, h('p', { class: 'muted' }, spinner(), ' Starting…')));
    } else if (!chat.messages.length) {
      inner.append(h('div', { class: 'empty', style: 'margin-top:12vh;border:0' },
        h('h3', {}, 'Ask about your specifications'),
        h('p', { class: 'muted' }, chat.useArchive ? 'Searches this project\'s ticked specs first, then the company archive.' : 'Searches this project\'s ticked specs only.'),
        h('div', { class: 'suggestions' }, SUGGESTIONS.map((s) => h('button', { class: 'chip-btn', type: 'button', onclick: () => send(s) }, s)))));
    } else {
      inner.append(...chat.messages.map(messageEl));
    }
    if (chat.pending && !running) {
      inner.append(h('div', { class: 'notice warn' }, icon('alert'), h('span', { class: 'grow' }, 'The last question did not finish.'),
        h('button', { class: 'btn small', type: 'button', onclick: () => run({}) }, 'Resume')));
    }
    scrollDown();
  }

  // Citation clicks (works for answers and source rows)
  scroller.addEventListener('click', (e) => {
    const a = e.target.closest('a.cite');
    if (!a) return;
    e.preventDefault();
    openViewer({ docId: a.dataset.doc, page: Number(a.dataset.page) });
  });

  // ---- composer ----
  const input = h('textarea', { rows: 1, placeholder: MODE_INFO[chat.mode]?.placeholder || 'Ask about the specs… (Enter to send, Shift+Enter for a new line)', 'aria-label': 'Question' });
  input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 200)}px`; });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send(input.value);
    }
  });
  const sendBtn = h('button', { class: 'btn primary', type: 'button', onclick: () => (running ? (stopRequested = true) : send(input.value)) });
  function setSendLabel() {
    fill(sendBtn, running ? [icon('stop'), 'Stop'] : [icon('send'), 'Send']);
  }
  setSendLabel();
  const composer = h('div', { class: 'composer' }, h('div', { class: 'composer-inner' }, input, sendBtn));

  // ---- running a question ----
  async function send(text) {
    text = String(text || '').trim();
    if (!text || running || creating) return;
    input.value = '';
    input.style.height = 'auto';
    if (!chat.id) {
      // First question on the project's chat page: make the chat, then open it. It sends the question itself.
      creating = text;
      drawMessages();
      try {
        const { chat: c } = await api.createChat(projectId, { useArchive: chat.useArchive, model: chat.model, startText: text });
        ctx.navigate(`#/p/${projectId}/c/${c.id}`);
      } catch (e) {
        creating = '';
        input.value = text;
        drawMessages();
        toast(e.message, 'bad');
      }
      return;
    }
    chat.messages.push({ id: `tmp-${Date.now()}`, role: 'user', text, ts: Date.now() });
    drawMessages();
    await run({ text, useArchive: chat.useArchive, model: chat.model });
  }

  async function run(firstBody) {
    running = true;
    stopRequested = false;
    setSendLabel();
    const stepsEl = h('div', {});
    const live = h('div', { class: 'msg assistant working' }, h('div', { class: 'step' }, spinner(), h('span', {}, MODE_INFO[chat.mode]?.working || 'Searching the specs…')), stepsEl);
    drawMessagesKeepPending();
    inner.append(live);
    scrollDown();
    const addEvents = (events) => {
      for (const ev of events || []) stepsEl.append(h('div', { class: 'step' }, icon('search', 14), h('span', {}, eventLabel(ev))));
      scrollDown();
    };
    try {
      let res = await api.turn(chat.id, firstBody);
      addEvents(res.events);
      while (!res.done) {
        if (stopRequested) {
          live.remove();
          inner.append(h('div', { class: 'notice' }, icon('alert'), 'Stopped. Ask another question, or press Resume to finish this one.'));
          chat.pending = { round: 1 };
          return;
        }
        res = await api.turn(chat.id, {});
        addEvents(res.events);
      }
      live.remove();
      chat.pending = null;
      chat.messages.push(res.message);
      if (res.chat?.title) {
        chat.title = res.chat.title;
        titleEl.textContent = chat.title;
        const rt = railList.querySelector(`[data-chat="${chat.id}"]`);
        if (rt) rt.textContent = chat.title;
      }
      drawMessages();
    } catch (e) {
      live.remove();
      chat.pending = chat.pending || { round: 1 };
      inner.append(h('div', { class: 'notice bad' }, icon('alert'), h('span', { class: 'grow' }, e.message),
        e.status && e.status < 500 && e.status !== 429 ? null : h('button', { class: 'btn small', type: 'button', onclick: () => run({}) }, 'Try again')));
      scrollDown();
    } finally {
      running = false;
      setSendLabel();
      input.focus();
    }
  }

  function drawMessagesKeepPending() {
    clear(inner);
    inner.append(...chat.messages.map(messageEl));
  }

  el.className = 'project-frame chat-frame';
  fill(el, projectBar(project, group.tab), h('div', { class: 'chat-shell' }, rail, h('div', { class: 'chat-main' }, head, noticeEl, scroller, composer)));
  drawRail();
  drawNotices();
  drawMessages();
  input.focus();
  // Guided chats (pre-review, RFI, conflict scan) start themselves with the message prepared for them.
  if (chat.startText && !chat.messages.length && !chat.pending) {
    const first = chat.startText;
    chat.startText = null;
    send(first);
  }
}
