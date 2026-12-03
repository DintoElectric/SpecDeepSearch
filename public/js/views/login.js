import { api } from '../api.js';
import { clear, h, icon } from '../ui.js';

function card(children) {
  return h(
    'div', { class: 'auth-wrap' },
    h('div', { class: 'auth-card' }, h('div', { class: 'brand' }, icon('bolt', 20), 'Spec Deep Search'), children),
  );
}

export function renderLogin(root, onSignedIn) {
  clear(root);
  const error = h('div', { class: 'form-error', role: 'alert' });
  const username = h('input', { type: 'text', name: 'username', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true });
  const password = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true });
  const button = h('button', { class: 'btn primary', type: 'submit' }, 'Sign in');

  const form = h(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        button.disabled = true;
        error.textContent = '';
        try {
          const { user } = await api.login(username.value, password.value);
          onSignedIn(user);
        } catch (err) {
          error.textContent = err.message;
          button.disabled = false;
          password.select();
        }
      },
    },
    h('label', { class: 'field' }, h('span', { class: 'label' }, 'Username'), username),
    h('label', { class: 'field' }, h('span', { class: 'label' }, 'Password'), password),
    error,
    button,
  );
  root.append(card([h('p', { class: 'muted' }, 'Sign in to search your specifications.'), form]));
  username.focus();
}

export function renderForcePassword(root, user, onDone, onSignOut) {
  clear(root);
  const error = h('div', { class: 'form-error', role: 'alert' });
  const current = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const next = h('input', { type: 'password', autocomplete: 'new-password', required: true, minlength: 8 });
  const again = h('input', { type: 'password', autocomplete: 'new-password', required: true });
  const button = h('button', { class: 'btn primary', type: 'submit' }, 'Save new password');

  const form = h(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        if (next.value !== again.value) {
          error.textContent = 'The new passwords do not match.';
          return;
        }
        button.disabled = true;
        try {
          const { user: updated } = await api.changePassword(current.value, next.value);
          onDone(updated);
        } catch (err) {
          error.textContent = err.message;
          button.disabled = false;
        }
      },
    },
    h('label', { class: 'field' }, h('span', { class: 'label' }, 'Current (temporary) password'), current),
    h('label', { class: 'field' }, h('span', { class: 'label' }, 'New password'), next, h('small', { class: 'muted' }, 'At least 8 characters.')),
    h('label', { class: 'field' }, h('span', { class: 'label' }, 'Repeat new password'), again),
    error,
    button,
    h('p', { class: 'muted', style: 'margin-top:0.9rem;text-align:center' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); onSignOut(); } }, 'Sign out')),
  );
  root.append(card([h('p', { class: 'muted' }, `Welcome, ${user.displayName}. Choose your own password to continue.`), form]));
  current.focus();
}
