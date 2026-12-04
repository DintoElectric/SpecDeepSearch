// The strip across the top of every page inside a project: where you are, and the four places to go.
import { h, icon } from '../ui.js';

const TABS = [
  ['chat', 'Chat', (id) => `#/p/${id}`],
  ['setup', 'Project setup', (id) => `#/p/${id}/setup`],
  ['rfi', 'RFI review', (id) => `#/p/${id}/rfi`],
  ['submittals', 'Submittal review', (id) => `#/p/${id}/submittals`],
];

/** active: 'chat' | 'setup' | 'rfi' | 'submittals' */
export function projectBar(project, active) {
  return h('div', { class: 'project-bar' },
    h('a', { class: 'crumb', href: '#/' }, icon('back', 14), 'Projects'),
    h('h1', {}, project.name),
    project.shared ? h('span', { class: 'badge accent' }, icon('globe', 12), 'Shared') : h('span', { class: 'badge' }, icon('lock', 12), 'Private'),
    h('nav', { class: 'project-tabs', 'aria-label': 'Project sections' },
      TABS.map(([key, label, href]) => h('a', { href: href(project.id), class: `ptab${active === key ? ' active' : ''}`, 'aria-current': active === key ? 'page' : null }, label))));
}
