import { api } from '../api.js';
import { cleanupCard } from './cleanup.js';
import { clear, confirmDialog, errorBox, fmtDate, formModal, h, icon, spinner, timeAgo, toast, fill } from '../ui.js';

export async function adminView(el, ctx) {
  el.className = 'page';
  fill(el, h('p', { class: 'muted' }, spinner(), ' Loading…'));
  let users;
  try {
    ({ users } = await api.users());
  } catch (e) {
    fill(el, errorBox(e.message));
    return;
  }
  const me = ctx.state.user;
  const cfg = ctx.state.config;
  const body = h('div', { class: 'table-wrap' });
  const reindexStatus = h('small', { class: 'muted' });

  async function reload() {
    ({ users } = await api.users());
    drawUsers();
  }

  function addUser() {
    formModal({
      title: 'Add user', submitLabel: 'Create user',
      intro: 'Give them a temporary password. They will be asked to choose their own the first time they sign in.',
      fields: [
        { name: 'displayName', label: 'Name', placeholder: 'Jane Smith' },
        { name: 'username', label: 'Username', placeholder: 'jsmith', help: 'Letters, numbers, dot, dash, underscore.' },
        { name: 'password', label: 'Temporary password', type: 'password' },
        { name: 'role', label: 'Role', type: 'select', value: 'member', options: [['member', 'Member'], ['admin', 'Admin (can manage users)']] },
      ],
      onSubmit: async (v) => {
        await api.createUser(v);
        toast(`Created ${v.username}.`, 'good');
        await reload();
      },
    });
  }

  function resetPassword(u) {
    formModal({
      title: `Reset password for ${u.username}`, submitLabel: 'Set temporary password',
      intro: 'They will be signed out and asked to choose a new password.',
      fields: [{ name: 'password', label: 'Temporary password', type: 'password' }],
      onSubmit: async (v) => {
        await api.updateUser(u.id, { password: v.password });
        toast('Password reset.', 'good');
        await reload();
      },
    });
  }

  async function act(fn) {
    try {
      await fn();
      await reload();
    } catch (e) {
      toast(e.message, 'bad');
    }
  }

  function drawUsers() {
    fill(body, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'User'), h('th', {}, 'Role'), h('th', {}, 'Status'), h('th', {}, 'Created'), h('th', {}, ''))),
      h('tbody', {}, users.map((u) => h('tr', {},
        h('td', {}, h('strong', {}, u.displayName), h('div', { class: 'muted' }, u.username)),
        h('td', {}, h('span', { class: `badge${u.role === 'admin' ? ' accent' : ''}` }, u.role)),
        h('td', {}, u.disabled ? h('span', { class: 'badge bad' }, 'Disabled') : u.mustChange ? h('span', { class: 'badge warn' }, 'Must set password') : h('span', { class: 'badge good' }, 'Active')),
        h('td', { class: 'muted' }, fmtDate(u.createdAt)),
        h('td', { class: 'actions' },
          h('button', { class: 'btn small ghost', type: 'button', onclick: () => resetPassword(u) }, 'Reset password'),
          h('button', { class: 'btn small ghost', type: 'button', onclick: () => act(() => api.updateUser(u.id, { role: u.role === 'admin' ? 'member' : 'admin' })) }, u.role === 'admin' ? 'Make member' : 'Make admin'),
          u.id !== me.id ? h('button', { class: 'btn small ghost', type: 'button', onclick: () => act(() => api.updateUser(u.id, { disabled: !u.disabled })) }, u.disabled ? 'Enable' : 'Disable') : null,
          u.id !== me.id ? h('button', { class: 'icon-btn bad', type: 'button', 'aria-label': `Delete ${u.username}`, onclick: async () => {
            if (await confirmDialog(`Delete ${u.username}? Their projects and chats stay, but they can no longer sign in.`, { confirmLabel: 'Delete user' })) act(() => api.deleteUser(u.id));
          } }, icon('trash')) : null))))));
  }

  async function reindex() {
    reindexStatus.textContent = 'Rebuilding…';
    try {
      let since;
      let total = 0;
      for (;;) {
        const r = await api.reindex(since);
        since = r.since;
        total += r.processed;
        reindexStatus.textContent = `Rebuilt ${total} document${total === 1 ? '' : 's'}${r.remaining ? `, ${r.remaining} to go…` : '.'}`;
        if (!r.remaining || !r.processed) break;
      }
    } catch (e) {
      reindexStatus.textContent = e.message;
    }
  }

  // ---- Tech Hub feed ----
  const hubBody = h('div', {});
  const msg = h('small', { class: 'muted block', style: 'margin-top:0.5rem' }); // kept across redraws so a result stays on screen
  async function drawHub() {
    let hub;
    try {
      hub = await api.hub();
    } catch (e) {
      fill(hubBody, errorBox(e.message));
      return;
    }
    const st = hub.status || {};
    const test = h('button', { class: 'btn small', type: 'button', onclick: async () => {
      msg.textContent = 'Sending…';
      try {
        const r = await api.hubTest();
        msg.textContent = r.ok ? 'The Hub accepted the test event.' : `Not delivered: ${r.error}`;
        await drawHub();
      } catch (e) {
        msg.textContent = e.message;
      }
    } }, 'Send a test event');
    const backfill = h('button', { class: 'btn small', type: 'button', onclick: async () => {
      try {
        let offset = 0;
        for (;;) {
          const r = await api.hubBackfill(offset);
          offset = r.offset;
          msg.textContent = r.ok ? `Sent ${offset} of ${r.total}${r.done ? '. Done.' : '…'}` : `Stopped at ${offset} of ${r.total}: ${r.error}`;
          if (!r.ok || r.done) break;
        }
        await drawHub();
      } catch (e) {
        msg.textContent = e.message;
      }
    } }, 'Send everything so far');
    fill(hubBody,
      h('div', { class: 'stats' },
        hub.configured ? h('span', { class: 'badge good' }, `Connected to ${hub.host}`) : h('span', { class: 'badge' }, 'Not configured'),
        st.lastOkAt ? h('span', {}, `Last delivered ${timeAgo(st.lastOkAt)} (${st.okCount || 0} events)`) : null,
        st.lastErrorAt ? h('span', { class: 'badge warn' }, `Last problem ${timeAgo(st.lastErrorAt)}: ${st.lastError}`) : null),
      hub.configured
        ? h('div', { class: 'row', style: 'margin-top:0.7rem' }, test, backfill)
        : h('small', { class: 'muted block', style: 'margin-top:0.5rem' }, 'Set HUB_FEED_URL (the Hub address plus /api/feed) and HUB_API_KEY (the same key the Hub has) in the Netlify environment variables, then redeploy, to send questions, reviews, RFIs, recorded outcomes, spec details and Library activity to the Dinto Technologies Hub. File contents are never sent, and submittals and contract documents are not announced at all.'),
      msg);
  }

  // ---- Chats copied to the Tech Hub ----
  const chatsBody = h('div', {});
  const chatsMsg = h('small', { class: 'muted block', style: 'margin-top:0.5rem' });
  async function drawHubChats() {
    let hc;
    try {
      hc = await api.hubChats();
    } catch (e) {
      fill(chatsBody, errorBox(e.message));
      return;
    }
    const st = hc.status || {};
    const send = h('button', { class: 'btn small', type: 'button', onclick: async () => {
      try {
        let offset = 0;
        for (;;) {
          const r = await api.hubChatsBackfill(offset);
          offset = r.offset;
          chatsMsg.textContent = r.ok
            ? (r.total === 0 ? 'There are no chats yet.' : `Went through ${offset} of ${r.total} chats${r.skipped ? ` (${r.skipped} skipped)` : ''}${r.done ? '. Done.' : '…'}`)
            : `Stopped at ${offset} of ${r.total}: ${r.error}`;
          if (!r.ok || r.done) break;
        }
        await drawHubChats();
      } catch (e) {
        chatsMsg.textContent = e.message;
      }
    } }, 'Send existing chats');
    fill(chatsBody,
      h('div', { class: 'stats' },
        hc.configured ? h('span', { class: 'badge good' }, `Sending to ${hc.host} as "${hc.source}"`) : h('span', { class: 'badge' }, 'Not configured'),
        st.lastOkAt ? h('span', {}, `Last chat delivered ${timeAgo(st.lastOkAt)} (${st.okCount || 0} so far)`) : null,
        st.skippedCount ? h('span', { class: 'badge warn' }, `${st.skippedCount} skipped. Last: ${st.lastSkipped}`) : null,
        st.lastErrorAt ? h('span', { class: 'badge warn' }, `Last problem ${timeAgo(st.lastErrorAt)}: ${st.lastError}`) : null),
      hc.configured
        ? h('div', { class: 'row', style: 'margin-top:0.7rem' }, send)
        : h('small', { class: 'muted block', style: 'margin-top:0.5rem' }, 'Set HUB_ORIGIN (the address of the Dinto Technologies Hub) and CHAT_IMPORT_KEY (the same secret the Hub has) in the Netlify environment variables, then redeploy, to copy each chat to the Hub after every answer. People then find them under Assistant in the Hub, and the Hub Assistant can search them. Only the questions and answers are sent, never files. A person is matched by username, so usernames here need to match their Hub usernames.'),
      hc.configured ? h('small', { class: 'muted block', style: 'margin-top:0.5rem' }, 'Each chat goes to the Hub under the username of the person who started it, and only that person can see it there. Deleting a chat here does not delete the Hub\'s copy.') : null,
      chatsMsg);
  }

  fill(el, 
    h('div', { class: 'page-head' }, h('div', { class: 'grow' }, h('h1', {}, 'Admin'), h('p', { class: 'muted' }, 'Manage who can sign in. There is no public sign-up.')),
      h('button', { class: 'btn primary', type: 'button', onclick: addUser }, icon('plus'), 'Add user')),
    h('section', { class: 'card', style: 'margin-bottom:1.1rem' }, body),
    h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'System')),
      h('div', { class: 'stats', style: 'margin-bottom:0.8rem' },
        h('span', {}, cfg.hasApiKey ? h('span', { class: 'badge good' }, 'Claude API key set') : h('span', { class: 'badge bad' }, 'Claude API key missing')),
        h('span', {}, `Chat model: ${cfg.models[cfg.defaultModel] || cfg.defaultModel}`),
        h('span', {}, `OCR model: ${cfg.ocrModel}`)),
      h('div', { class: 'row' },
        h('button', { class: 'btn small', type: 'button', onclick: reindex }, 'Rebuild search index'),
        reindexStatus),
      h('small', { class: 'muted block', style: 'margin-top:0.5rem' }, 'Use after an update that changes how search works. It re-reads the stored page text; no files are re-uploaded.')),
    cleanupCard(),
    h('section', { class: 'card', style: 'margin-top:1.1rem' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Chats in the Dinto Technologies Hub')),
      chatsBody),
    h('section', { class: 'card', style: 'margin-top:1.1rem' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Dinto Technologies Hub feed')),
      hubBody),
  );
  drawUsers();
  drawHub();
  drawHubChats();
}
