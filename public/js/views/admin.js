import { api } from '../api.js';
import { clear, confirmDialog, errorBox, fmtDate, formModal, h, icon, spinner, toast, fill } from '../ui.js';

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
  );
  drawUsers();
}
