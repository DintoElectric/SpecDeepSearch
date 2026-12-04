// App shell and router. Hash routes:
//   #/  #/archive  #/library  #/library/:id  #/history  #/admin
//   #/p/:project (chat)  #/p/:project/c/:chat  #/p/:project/setup  #/p/:project/rfi  #/p/:project/submittals
import { api } from './api.js';
import { clear, formModal, h, icon, toast, fill } from './ui.js';
import { renderForcePassword, renderLogin } from './views/login.js';
import { projectsView } from './views/projects.js';
import { setupView } from './views/setup.js';
import { rfiView } from './views/rfi.js';
import { submittalsView } from './views/submittals.js';
import { chatView } from './views/chat.js';
import { archiveView } from './views/archive.js';
import { libraryView, needsAttention, standardView } from './views/library.js';
import { historyView } from './views/history.js';
import { adminView } from './views/admin.js';

const root = document.getElementById('app');
const state = { user: null, config: null };
const ctx = { state, navigate: (hash) => { location.hash = hash; } };
let viewToken = 0;

async function boot() {
  try {
    const cfg = await api.config();
    state.user = cfg.user;
    state.config = cfg;
  } catch {
    state.user = null;
  }
  window.addEventListener('hashchange', render);
  window.addEventListener('sds:signed-out', () => { state.user = null; render(); });
  window.addEventListener('sds:password-change', render);
  window.addEventListener('sds:library-changed', refreshLibraryDot);
  render();
}

async function afterSignIn(user) {
  state.user = user;
  try {
    state.config = await api.config();
  } catch {
    /* password change may still be pending */
  }
  location.hash = '#/';
  render();
}

async function signOut() {
  await api.logout().catch(() => {});
  state.user = null;
  location.hash = '#/';
  render();
}

function changePasswordDialog() {
  formModal({
    title: 'Change password', submitLabel: 'Change password',
    fields: [
      { name: 'current', label: 'Current password', type: 'password' },
      { name: 'next', label: 'New password', type: 'password', help: 'At least 8 characters.' },
    ],
    onSubmit: async (v) => {
      await api.changePassword(v.current, v.next);
      toast('Password changed.', 'good');
    },
  });
}

function shell(active) {
  const link = (href, label, iconName, key) => h('a', { href, class: active === key ? 'active' : '' }, icon(iconName, 15), label);
  const content = h('main', { id: 'view' });
  fill(root, 
    h('header', { class: 'topbar' },
      h('a', { class: 'brand', href: '#/' }, icon('bolt', 20), 'Spec Deep Search'),
      h('nav', { class: 'nav' },
        link('#/', 'Projects', 'folder', 'projects'),
        link('#/archive', 'Archive', 'archive', 'archive'),
        link('#/library', 'Library', 'layers', 'library'),
        link('#/history', 'History', 'clock', 'history'),
        state.user.role === 'admin' ? link('#/admin', 'Admin', 'users', 'admin') : null),
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn small ghost', type: 'button', onclick: changePasswordDialog, title: 'Change password' }, icon('lock', 14), state.user.displayName),
      h('button', { class: 'btn small', type: 'button', onclick: signOut }, 'Sign out')),
    content);
  return content;
}

async function render() {
  const token = ++viewToken;
  if (!state.user) return renderLogin(root, afterSignIn);
  if (state.user.mustChange) {
    return renderForcePassword(root, state.user, (u) => { state.user = u; location.hash = '#/'; render(); }, signOut);
  }
  if (!state.config) {
    try { state.config = await api.config(); } catch { /* shown by views */ }
  }

  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  let view;
  let active = 'projects';
  if (parts[0] === 'archive') { view = (el) => archiveView(el, ctx); active = 'archive'; }
  else if (parts[0] === 'library' && parts[1]) { view = (el) => standardView(el, ctx, parts[1]); active = 'library'; }
  else if (parts[0] === 'library') { view = (el) => libraryView(el, ctx); active = 'library'; }
  else if (parts[0] === 'history') { view = (el) => historyView(el, ctx); active = 'history'; }
  else if (parts[0] === 'admin' && state.user.role === 'admin') { view = (el) => adminView(el, ctx); active = 'admin'; }
  else if (parts[0] === 'p' && parts[1] && parts[2] === 'c' && parts[3]) view = (el) => chatView(el, ctx, parts[1], parts[3]);
  else if (parts[0] === 'p' && parts[1] && parts[2] === 'setup') view = (el) => setupView(el, ctx, parts[1]);
  else if (parts[0] === 'p' && parts[1] && parts[2] === 'rfi') view = (el) => rfiView(el, ctx, parts[1]);
  else if (parts[0] === 'p' && parts[1] && parts[2] === 'submittals') view = (el) => submittalsView(el, ctx, parts[1]);
  else if (parts[0] === 'p' && parts[1]) view = (el) => chatView(el, ctx, parts[1], null);
  else view = (el) => projectsView(el, ctx);

  const content = shell(active);
  if (token !== viewToken) return;
  refreshLibraryDot();
  await view(content);
}

// A dot on the Library link when a standard has an update alert or its check is due.
async function refreshLibraryDot() {
  try {
    const { standards } = await api.library();
    const link = document.querySelector('.nav a[href="#/library"]');
    if (!link) return;
    link.querySelector('.nav-dot')?.remove();
    if (needsAttention(standards)) link.append(h('span', { class: 'nav-dot', title: 'A standard needs attention', 'aria-label': 'needs attention' }));
  } catch { /* the link works without it */ }
}

boot();
