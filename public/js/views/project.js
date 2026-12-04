import { api } from '../api.js';
import { ingestFile } from '../ingest.js';
import { clear, confirmDialog, emptyState, errorBox, fmtBytes, fmtDate, formModal, h, icon, spinner, timeAgo, toast, fill } from '../ui.js';
import { openViewer } from '../viewer.js';

const ACCEPT = ['.pdf', '.txt', '.md', '.csv'];

// Two kinds of spec live in every project. "project" = the job's own specifications;
// "other" = reference material such as owner design standards or company guidelines.
const KINDS = {
  project: {
    title: 'Project specs',
    blurb: "This job's own specifications (Division 26, 27, 28 and so on).",
    drop: 'Drop project spec files here',
    empty: ['No project specs yet', "Drop this job's specification PDFs in the box above. Scanned pages are read automatically."],
  },
  other: {
    title: 'Other specs',
    blurb: 'Reference material to compare against: owner design standards, company guidelines, outside standards.',
    drop: 'Drop other spec files here',
    empty: ['No other specs yet', 'Add owner standards or guidelines here so chats can compare them with the project specs.'],
  },
};
const KIND_KEYS = Object.keys(KINDS);
let uploadsRunning = 0;
window.addEventListener('beforeunload', (e) => {
  if (uploadsRunning > 0) {
    e.preventDefault();
    e.returnValue = '';
  }
});

export async function projectView(el, ctx, projectId) {
  el.className = 'page';
  fill(el, h('p', { class: 'muted' }, spinner(), ' Loading project…'));
  let data;
  try {
    data = await api.project(projectId);
  } catch (e) {
    fill(el, errorBox(e.message));
    return;
  }
  const me = ctx.state.user;
  const canManage = () => me.role === 'admin' || data.project.ownerId === me.id;
  const zones = {};
  for (const k of KIND_KEYS) zones[k] = { queueEl: h('div', { class: 'queue' }), docsBody: h('div', { class: 'table-wrap' }), countEl: h('small', { class: 'muted' }) };
  const chatsBody = h('div', {});
  const headEl = h('div', { class: 'page-head' });

  async function reload() {
    data = await api.project(projectId);
    drawHead();
    drawDocs();
    drawChats();
  }

  // ---- header ----
  function drawHead() {
    const p = data.project;
    fill(headEl, 
      h('div', { class: 'grow' },
        h('a', { class: 'crumb', href: '#/' }, icon('back', 14), 'Projects'),
        h('div', { class: 'row wrap' }, h('h1', {}, p.name), p.shared ? h('span', { class: 'badge accent' }, icon('globe', 12), 'Shared') : h('span', { class: 'badge' }, icon('lock', 12), 'Private')),
        p.description ? h('p', { class: 'muted' }, p.description) : null,
        h('small', { class: 'muted' }, `Owner: ${p.ownerName}`)),
      canManage() ? h('div', { class: 'row' },
        h('button', { class: 'btn small', type: 'button', onclick: editProject }, icon('edit', 14), 'Edit'),
        h('button', { class: 'btn small danger', type: 'button', onclick: removeProject }, icon('trash', 14), 'Delete')) : null,
    );
  }

  function editProject() {
    const p = data.project;
    formModal({
      title: 'Edit project', submitLabel: 'Save',
      fields: [
        { name: 'name', label: 'Project name', value: p.name },
        { name: 'description', label: 'Description', type: 'textarea', value: p.description },
        { name: 'shared', type: 'checkbox', label: 'Share this project with everyone', value: p.shared },
      ],
      onSubmit: async (v) => {
        await api.updateProject(p.id, v);
        await reload();
      },
    });
  }

  async function removeProject() {
    const n = data.documents.length;
    const ok = await confirmDialog(`Delete "${data.project.name}"? This permanently removes its ${n} document${n === 1 ? '' : 's'} (including from the company archive) and all of its chats.`, { confirmLabel: 'Delete project' });
    if (!ok) return;
    try {
      await api.deleteProject(data.project.id);
      toast('Project deleted.', 'good');
      ctx.navigate('#/');
    } catch (e) {
      toast(e.message, 'bad');
    }
  }

  // ---- documents ----
  function drawDocs() {
    for (const kind of KIND_KEYS) {
      const docs = data.documents.filter((d) => (d.kind === 'other' ? 'other' : 'project') === kind);
      const { docsBody, countEl } = zones[kind];
      clear(docsBody);
      countEl.textContent = docs.length ? `${docs.length} document${docs.length === 1 ? '' : 's'}` : '';
      if (!docs.length) {
        docsBody.append(emptyState(KINDS[kind].empty[0], KINDS[kind].empty[1]));
        continue;
      }
      docsBody.append(
        h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Document'), h('th', {}, 'Pages'), h('th', {}, 'Added'), h('th', {}, ''))),
          h('tbody', {}, docs.map((d) =>
            h('tr', {},
              h('td', {},
                d.status === 'ready'
                  ? h('button', { class: 'doc-title', type: 'button', onclick: () => openViewer({ docId: d.id, page: 1 }) }, d.title)
                  : h('span', {}, d.title),
                d.section && !d.title.includes(d.section) ? h('div', { class: 'muted' }, d.section) : null),
              h('td', {}, d.status === 'ready'
                ? [String(d.pages), d.ocrPages ? h('span', { class: 'badge warn', style: 'margin-left:0.4rem', title: 'Pages read by OCR' }, `${d.ocrPages} OCR`) : null]
                : h('span', { class: 'badge bad' }, 'Incomplete')),
              h('td', { class: 'muted' }, `${d.ownerName} · ${fmtDate(d.createdAt)}`),
              h('td', { class: 'actions' },
                d.status === 'ready' ? h('button', { class: 'icon-btn', type: 'button', title: 'Edit', 'aria-label': `Edit ${d.title}`, onclick: () => editDoc(d) }, icon('edit')) : null,
                h('button', { class: 'icon-btn bad', type: 'button', title: 'Delete', 'aria-label': `Delete ${d.title}`, onclick: () => deleteDoc(d) }, icon('trash')))))),
        ),
      );
    }
  }

  function editDoc(d) {
    formModal({
      title: 'Edit document', submitLabel: 'Save',
      fields: [
        { name: 'title', label: 'Title', value: d.title },
        { name: 'section', label: 'CSI section (optional)', value: d.section, placeholder: '26 05 33' },
        { name: 'kind', type: 'select', label: 'Type', value: d.kind === 'other' ? 'other' : 'project', options: [['project', 'Project spec'], ['other', 'Other spec (reference)']] },
      ],
      onSubmit: async (v) => {
        await api.updateDoc(d.id, v);
        await reload();
      },
    });
  }

  async function deleteDoc(d) {
    if (!(await confirmDialog(`Delete "${d.title}"? It will also disappear from the company archive.`))) return;
    try {
      await api.deleteDoc(d.id);
      await reload();
    } catch (e) {
      toast(e.message, 'bad');
    }
  }

  // ---- uploads ----
  let chain = Promise.resolve();
  function enqueue(files, kind) {
    const accepted = [];
    for (const f of files) {
      const ext = (f.name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
      if (!ACCEPT.includes(ext)) {
        toast(`${f.name}: only PDF, TXT, MD and CSV files are supported.`, 'bad');
        continue;
      }
      if (data.documents.some((d) => d.filename === f.name && d.size === f.size && d.status === 'ready')) {
        toast(`${f.name} is already in this project (under ${KINDS[data.documents.find((d) => d.filename === f.name && d.size === f.size)?.kind === 'other' ? 'other' : 'project'].title}).`, 'info');
        continue;
      }
      accepted.push(f);
    }
    for (const file of accepted) {
      const item = queueItem(file, kind);
      chain = chain.then(() => runUpload(file, kind, item));
    }
  }

  function queueItem(file, kind) {
    const state = h('span', {}, 'Waiting…');
    const bar = h('i', { style: 'width:0%' });
    const close = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Dismiss', hidden: true }, icon('x', 14));
    const el = h('div', { class: 'queue-item' },
      h('div', { class: 'row' }, h('div', { class: 'name grow' }, file.name), h('small', { class: 'muted' }, `${KINDS[kind].title} · ${fmtBytes(file.size)}`), close),
      h('div', { class: 'state' }, state),
      h('div', { class: 'bar' }, bar));
    close.addEventListener('click', () => el.remove());
    zones[kind].queueEl.append(el);
    return {
      status({ label, done, total }) {
        fill(state, spinner(), ` ${label}${total > 1 ? ` ${done}/${total}` : ''}`);
        bar.style.width = `${total ? Math.round((done / total) * 100) : 5}%`;
      },
      done() {
        el.classList.add('done');
        fill(state, 'Ready. Added to the company archive.');
        bar.style.width = '100%';
        setTimeout(() => el.remove(), 5000);
      },
      fail(message) {
        el.classList.add('error');
        fill(state, message);
        close.hidden = false;
      },
    };
  }

  async function runUpload(file, kind, item) {
    uploadsRunning++;
    try {
      await ingestFile(file, projectId, { kind, onStatus: (s) => item.status(s) });
      item.done();
      await reload();
    } catch (e) {
      console.error(e);
      item.fail(e.message || 'Upload failed.');
    } finally {
      uploadsRunning--;
    }
  }

  function dropzone(kind) {
    const input = h('input', { type: 'file', multiple: true, accept: ACCEPT.join(','), onchange: (e) => { enqueue([...e.target.files], kind); e.target.value = ''; } });
    const drop = h('label', { class: 'dropzone' }, input, icon('upload', 20), h('div', {}, h('strong', {}, KINDS[kind].drop), ' or click to choose'), h('small', {}, 'PDF, TXT, MD, CSV. Scanned pages are read with OCR. Files join the company archive.'));
    ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
    drop.addEventListener('drop', (e) => enqueue([...e.dataTransfer.files], kind));
    return drop;
  }

  function specSection(kind) {
    const z = zones[kind];
    return h('div', { class: 'spec-section', dataset: { kind } },
      h('div', { class: 'row wrap' }, h('h3', { class: 'grow' }, KINDS[kind].title), z.countEl),
      h('p', { class: 'muted small-text' }, KINDS[kind].blurb),
      dropzone(kind), z.queueEl, h('div', { style: 'margin-top:0.9rem' }, z.docsBody));
  }

  // ---- chats ----
  async function newChat() {
    try {
      const { chat } = await api.createChat(projectId, { useArchive: true });
      ctx.navigate(`#/p/${projectId}/c/${chat.id}`);
    } catch (e) {
      toast(e.message, 'bad');
    }
  }

  function drawChats() {
    clear(chatsBody);
    if (!data.chats.length) {
      chatsBody.append(emptyState('No chats yet', 'Ask a question about your specs.'));
      return;
    }
    chatsBody.append(...data.chats.map((c) =>
      h('div', { class: 'rail-item' },
        h('a', { href: `#/p/${projectId}/c/${c.id}` }, h('span', { class: 't' }, c.title), h('span', { class: 's' }, `${c.userName} · ${timeAgo(c.updatedAt)}`)),
        h('button', { class: 'icon-btn bad', type: 'button', 'aria-label': `Delete chat ${c.title}`, onclick: async () => {
          if (!(await confirmDialog(`Delete the chat "${c.title}"?`))) return;
          await api.deleteChat(c.id).catch((e) => toast(e.message, 'bad'));
          await reload();
        } }, icon('trash')))));
  }

  fill(el, 
    headEl,
    h('div', { class: 'two-col' },
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, 'Specifications')),
        specSection('project'), specSection('other')),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, 'Chats'), h('button', { class: 'btn primary small', type: 'button', onclick: newChat }, icon('plus', 14), 'New chat')),
        chatsBody)),
  );
  drawHead();
  drawDocs();
  drawChats();
}
