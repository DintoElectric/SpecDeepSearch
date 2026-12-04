import { api } from '../api.js';
import { clear, emptyState, errorBox, fmtDate, formModal, h, icon, spinner, fill } from '../ui.js';

export function newProjectDialog(navigate) {
  formModal({
    title: 'New project',
    submitLabel: 'Create project',
    intro: 'A project holds the specs for one job, the chat about them, and its RFI and submittal reviews. You will land on Project setup to upload the specs.',
    fields: [
      { name: 'name', label: 'Project name', placeholder: 'e.g. Yale Osborn Memorial Labs' },
      { name: 'description', label: 'Description (optional)', type: 'textarea' },
      { name: 'bidDate', type: 'date', label: 'Bid date (optional)' },
      {
        name: 'awardDate', type: 'date', label: 'Award date (optional)',
        help: 'A job is bound to the revision of an owner standard (such as Yale\'s) that was in effect when it was awarded. You can add or change the dates on Project setup.',
      },
      {
        name: 'shared', type: 'checkbox', label: 'Share this project with everyone',
        help: 'Shared projects can be opened by every user. Either way, uploaded specs are added to the company archive.',
      },
    ],
    onSubmit: async (data) => {
      const { project } = await api.createProject(data);
      navigate(`#/p/${project.id}/setup`);
    },
  });
}

export async function projectsView(el, ctx) {
  el.className = 'page';
  fill(el, h('p', { class: 'muted' }, spinner(), ' Loading projects…'));
  let projects;
  try {
    ({ projects } = await api.projects());
  } catch (e) {
    fill(el, errorBox(e.message));
    return;
  }

  const newBtn = h('button', { class: 'btn primary', type: 'button', onclick: () => newProjectDialog(ctx.navigate) }, icon('plus'), 'New project');
  fill(el, 
    h('div', { class: 'page-head' },
      h('div', { class: 'grow' },
        h('h1', {}, 'Projects'),
        h('p', { class: 'muted' }, 'Each project has its own specs and chats. Every spec you upload also joins the company archive, so any chat can draw on it.')),
      newBtn),
    projects.length
      ? h('div', { class: 'grid' }, projects.map((p) =>
        h('a', { class: 'card project-card', href: `#/p/${p.id}` },
          h('div', { class: 'row' }, h('h3', { class: 'grow' }, p.name), p.shared ? h('span', { class: 'badge accent' }, icon('globe', 12), 'Shared') : h('span', { class: 'badge' }, icon('lock', 12), 'Private')),
          h('p', {}, p.description || 'No description'),
          h('div', { class: 'stats' },
            h('span', {}, `${p.docCount} document${p.docCount === 1 ? '' : 's'}`),
            h('span', {}, `${p.pageCount} pages`),
            h('span', {}, `Owner: ${p.ownerName}`),
            h('span', {}, `Updated ${fmtDate(p.updatedAt)}`)))))
      : emptyState('No projects yet', 'Create a project, upload its specifications on Project setup, then chat, review RFIs and pre-review submittals.', h('button', { class: 'btn primary', type: 'button', onclick: () => newProjectDialog(ctx.navigate) }, icon('plus'), 'Create your first project')),
  );
}
