import { api } from '../api.js';
import { htmlToFragment, renderAnswer, citeLabel } from '../markdown.js';
import { clear, confirmDialog, errorBox, h, icon, spinner, timeAgo, toast, fill } from '../ui.js';
import { openViewer } from '../viewer.js';

const SUGGESTIONS = [
  'What are the submittal requirements in these specs?',
  'What conduit types and minimum sizes are allowed?',
  'Summarize the grounding and bonding requirements.',
  'What does the spec say about voltage drop?',
  'Compare the other specs with the project specs on grounding. Where do they conflict?',
];

const docTitle = (d) => (d ? `${d.title}${d.kind === 'other' ? ' (other spec)' : ''}` : '');

function eventLabel(ev) {
  if (ev.type === 'search') {
    const where = [ev.kind === 'other' ? 'other specs' : ev.kind === 'project' ? 'project specs' : '', ev.scope === 'all' ? 'all documents' : ''].filter(Boolean).join(', ');
    return `Searched "${ev.query}"${where ? ` (${where})` : ''} — ${ev.hits} passage${ev.hits === 1 ? '' : 's'}`;
  }
  if (ev.type === 'read') return `Read ${ev.doc}, page ${ev.pages}`;
  if (ev.type === 'list') return `Listed documents (${ev.count})`;
  return 'Working';
}

export async function chatView(el, ctx, projectId, chatId) {
  el.className = 'chat-shell';
  fill(el, h('div', { class: 'page' }, h('p', { class: 'muted' }, spinner(), ' Loading chat…')));

  let project, chats, chat, documents, archiveDocs;
  try {
    const [p, c, a] = await Promise.all([api.project(projectId), api.chat(chatId), api.archiveDocs()]);
    ({ project, chats, documents } = p);
    chat = c.chat;
    archiveDocs = a.documents;
  } catch (e) {
    el.className = 'page';
    fill(el, errorBox(e.message));
    return;
  }
  const docMap = new Map(archiveDocs.map((d) => [d.id, d]));
  let running = false;
  let stopRequested = false;

  // ---- left rail ----
  const railList = h('div', { class: 'rail-list' });
  function drawRail() {
    fill(railList, ...chats.map((c) =>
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
    h('a', { class: 'crumb', href: `#/p/${projectId}` }, icon('back', 14), project.name),
    h('button', { class: 'btn primary', type: 'button', onclick: async () => {
      const { chat: c } = await api.createChat(projectId, { useArchive: chat.useArchive, model: chat.model }).catch((e) => (toast(e.message, 'bad'), {}));
      if (c) ctx.navigate(`#/p/${projectId}/c/${c.id}`);
    } }, icon('plus'), 'New chat'),
    railList);

  // ---- header ----
  const titleEl = h('h2', {}, chat.title);
  const archiveBox = h('input', { type: 'checkbox', checked: chat.useArchive, onchange: async (e) => {
    chat.useArchive = e.target.checked;
    await api.updateChat(chat.id, { useArchive: chat.useArchive }).catch((err) => toast(err.message, 'bad'));
    drawNotices();
  } });
  const modelSelect = h('select', { 'aria-label': 'Model', onchange: async (e) => {
    chat.model = e.target.value;
    await api.updateChat(chat.id, { model: chat.model }).catch((err) => toast(err.message, 'bad'));
  } }, Object.entries(ctx.state.config.models).map(([id, label]) => h('option', { value: id, selected: id === chat.model }, label)));
  const head = h('div', { class: 'chat-head' },
    titleEl,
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
    const mine = documents.filter((d) => d.status === 'ready').length;
    if (!mine && !chat.useArchive) noticeEl.append(h('div', { class: 'notice warn' }, icon('alert'), 'This project has no specs yet. Upload files on the project page, or turn on the company archive to search other projects.'));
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
    return h('div', { class: 'msg assistant' }, answer, foot);
  }

  function drawMessages() {
    clear(inner);
    if (!chat.messages.length) {
      inner.append(h('div', { class: 'empty', style: 'margin-top:12vh;border:0' },
        h('h3', {}, 'Ask about your specifications'),
        h('p', { class: 'muted' }, chat.useArchive ? 'Searches this project first, then the company archive.' : 'Searches this project only.'),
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
  const input = h('textarea', { rows: 1, placeholder: 'Ask about the specs… (Enter to send, Shift+Enter for a new line)', 'aria-label': 'Question' });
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
    if (!text || running) return;
    input.value = '';
    input.style.height = 'auto';
    chat.messages.push({ id: `tmp-${Date.now()}`, role: 'user', text, ts: Date.now() });
    drawMessages();
    await run({ text, useArchive: chat.useArchive, model: chat.model });
  }

  async function run(firstBody) {
    running = true;
    stopRequested = false;
    setSendLabel();
    const stepsEl = h('div', {});
    const live = h('div', { class: 'msg assistant working' }, h('div', { class: 'step' }, spinner(), h('span', {}, 'Searching the specs…')), stepsEl);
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

  el.className = 'chat-shell';
  fill(el, rail, h('div', { class: 'chat-main' }, head, noticeEl, scroller, composer));
  drawRail();
  drawNotices();
  drawMessages();
  input.focus();
}
