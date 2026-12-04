// The Library: owner standards and other documents that many jobs share (for example the Yale Design Standards),
// stored once as a bundle of files with dated revisions. A job is bound to the revision in effect when it was awarded.
//   #/library          the list
//   #/library/:id      one standard: is it current, and its revisions
import { api } from '../api.js';
import { docsTable, uploadZone } from '../docs.js';
import { confirmDialog, emptyState, errorBox, fmtDay, formModal, h, icon, modal, spinner, timeAgo, toast, fill } from '../ui.js';

const todayIso = () => new Date().toISOString().slice(0, 10);

const FINDING = {
  newer: 'Dated newer than the Library copy',
  changed: 'Changed on the website',
  added: 'New on the website',
  removed: 'No longer listed',
};
const RESULT_TEXT = {
  unchanged: 'Nothing new found',
  baseline: 'First look recorded',
  changed: 'Something looks different',
  error: 'Could not check',
  manual: 'Checked by hand: no change',
  manual_changed: 'Checked by hand: found a change',
  acknowledged: 'Reviewed',
};

/** A short status badge for a standard's update check. */
export function checkBadge(check) {
  if (check.pending) return h('span', { class: 'badge warn' }, icon('alert', 12), 'Update detected');
  if (check.lastResult === 'error' && check.overdue) return h('span', { class: 'badge bad' }, 'Check failed');
  if (check.overdue) return h('span', { class: 'badge warn' }, check.lastCheckedAt ? 'Check due' : 'Never checked');
  if (check.lastCheckedAt) return h('span', { class: 'badge good' }, `Checked ${timeAgo(check.lastCheckedAt)}`);
  return h('span', { class: 'badge' }, 'Not checked');
}

/** True when any standard needs attention (an alert, or a check that is due). Used for the dot on the nav link. */
export const needsAttention = (standards) => standards.some((s) => s.check.pending || s.check.overdue);

// ---- list ------------------------------------------------------------------------------
export async function libraryView(el, ctx) {
  el.className = 'page';
  fill(el, h('p', { class: 'muted' }, spinner(), ' Loading the Library…'));
  let standards;
  try {
    ({ standards } = await api.library());
  } catch (e) {
    fill(el, errorBox(e.message));
    return;
  }
  const isAdmin = ctx.state.user.role === 'admin';

  function newStandard() {
    formModal({
      title: 'New standard', submitLabel: 'Create',
      intro: 'A standard is one bundle of files from an owner or publisher, such as the Yale Design Standards. You add its files as a dated revision next.',
      fields: [
        { name: 'name', label: 'Name', placeholder: 'Yale Design Standards' },
        { name: 'publisher', label: 'Publisher (optional)', placeholder: 'Yale University' },
        ...(isAdmin ? [
          { name: 'sourceUrl', label: 'Web page to check for updates (optional)', placeholder: 'https://…', help: 'The page that lists the standard\'s files. The app looks at it now and then.' },
          { name: 'watch', label: 'Divisions to watch', value: '26,27,28', help: 'Comma-separated CSI division numbers. The table of contents and general files are always watched.' },
        ] : []),
      ],
      onSubmit: async (v) => {
        const { standard } = await api.createStandard(v);
        ctx.navigate(`#/library/${standard.id}`);
      },
    });
  }

  fill(el,
    h('div', { class: 'page-head' },
      h('div', { class: 'grow' },
        h('h1', {}, 'Library'),
        h('p', { class: 'muted' }, 'Standards that many jobs share, stored once with dated revisions. A job is bound to the revision that was in effect when it was awarded, so a later update does not change what you own.')),
      h('button', { class: 'btn primary', type: 'button', onclick: newStandard }, icon('plus'), 'New standard')),
    standards.length
      ? h('div', { class: 'grid' }, standards.map((s) =>
        h('a', { class: 'card project-card', href: `#/library/${s.id}`, dataset: { standard: s.id } },
          h('div', { class: 'row' }, h('h3', { class: 'grow' }, s.name), checkBadge(s.check)),
          h('p', {}, s.publisher || 'No publisher'),
          h('div', { class: 'stats' },
            s.latest ? h('span', {}, `Latest revision ${fmtDay(s.latest.date)}`) : h('span', {}, 'No revisions yet'),
            h('span', {}, `${s.revisionCount} revision${s.revisionCount === 1 ? '' : 's'}`),
            h('span', {}, `${s.projectCount} project${s.projectCount === 1 ? '' : 's'} bound`)))))
      : emptyState('The Library is empty', 'Add a standard (for example the Yale Design Standards), then upload its files as a dated revision. New projects can attach it instead of uploading it again.',
        h('button', { class: 'btn primary', type: 'button', onclick: newStandard }, icon('plus'), 'Add the first standard')));
}

// ---- one standard ------------------------------------------------------------------------
export async function standardView(el, ctx, id) {
  el.className = 'page';
  fill(el, h('p', { class: 'muted' }, spinner(), ' Loading…'));
  const me = ctx.state.user;
  const isAdmin = me.role === 'admin';
  let std;
  const open = new Set(); // revisions whose files are shown
  const adding = new Set(); // revisions with the upload box open

  async function load() {
    ({ standard: std } = await api.standard(id));
  }
  try {
    await load();
  } catch (e) {
    fill(el, errorBox(e.message));
    return;
  }
  const refresh = async () => { await load(); draw(); window.dispatchEvent(new CustomEvent('sds:library-changed')); };

  const checkEl = h('div', {});
  const revsEl = h('div', {});

  // ---- header actions ----
  function edit() {
    formModal({
      title: 'Edit standard', submitLabel: 'Save',
      fields: [
        { name: 'name', label: 'Name', value: std.name },
        { name: 'publisher', label: 'Publisher', value: std.publisher },
        ...(isAdmin ? [
          { name: 'sourceUrl', label: 'Web page to check for updates', value: std.sourceUrl, placeholder: 'https://…', help: 'Leave blank to turn the automatic check off (you can still record manual checks).' },
          { name: 'watch', label: 'Divisions to watch', value: std.watch, help: 'Comma-separated CSI division numbers, for example 26,27,28. The table of contents and general files are always watched.' },
          { name: 'intervalDays', label: 'Check every (days)', value: String(std.intervalDays), help: '90 is about every three months. Between 7 and 365.' },
        ] : []),
      ],
      onSubmit: async (v) => {
        await api.updateStandard(id, v);
        await refresh();
      },
    });
  }
  async function remove() {
    if (!(await confirmDialog(`Delete ${std.name} and all of its revisions and files from the Library? This cannot be undone.`, { confirmLabel: 'Delete standard' }))) return;
    try {
      await api.deleteStandard(id);
      toast('Standard deleted.', 'good');
      ctx.navigate('#/library');
    } catch (e) {
      toast(e.message, 'bad');
    }
  }

  // ---- is it current? ----
  function drawCheck() {
    const c = std.check;
    const items = c.pending?.items || [];
    const status = [];
    if (c.pending) {
      status.push(h('div', { class: 'notice warn' }, icon('alert'),
        h('div', { class: 'grow' },
          h('strong', {}, 'The owner\'s files may have been updated. '), c.pending.summary ? `${c.pending.summary}.` : '',
          h('ul', { class: 'findings' }, items.slice(0, 30).map((f) => h('li', {},
            h('span', { class: 'badge' }, FINDING[f.kind] || f.kind), ' ',
            f.url ? h('a', { href: f.url, target: '_blank', rel: 'noopener noreferrer' }, f.name) : f.name,
            f.detail ? h('span', { class: 'muted' }, ` (${f.detail})`) : null))),
          items.length > 30 ? h('small', { class: 'muted' }, `…and ${items.length - 30} more.`) : null,
          h('p', { class: 'small-text' }, 'Download the new files from the owner\'s website and add them below as a new revision. Projects already bound to an older revision keep reading that one. Then acknowledge this alert.'),
          h('button', { class: 'btn small', type: 'button', onclick: acknowledge }, icon('check', 14), 'Acknowledge'))));
    } else if (c.lastResult === 'error') {
      status.push(h('div', { class: 'notice bad' }, icon('alert'), h('span', {}, `The last automatic check could not read the website: ${c.lastError}. This is not "unchanged". Check the page yourself and record it, or try again.`)));
    } else if (c.lastCheckedAt) {
      status.push(h('p', { class: 'muted' }, `${RESULT_TEXT[c.lastResult] || 'Checked'}. Checked ${timeAgo(c.lastCheckedAt)}${c.lastCheckedBy ? ` by ${c.lastCheckedBy === 'auto' ? 'the automatic check' : c.lastCheckedBy}` : ''}.`));
    } else {
      status.push(h('p', { class: 'muted' }, 'Not checked yet.'));
    }
    if (c.overdue && !c.pending) status.push(h('div', { class: 'notice info' }, icon('clock'), h('span', {}, c.lastCheckedAt ? `A check is due (every ${std.intervalDays} days).` : 'No check has been recorded yet.')));

    const checkNow = h('button', { class: 'btn small primary', type: 'button', onclick: runCheck }, icon('refresh', 14), 'Check the website now');
    async function runCheck() {
      checkNow.disabled = true;
      fill(checkNow, spinner(), ' Checking…');
      try {
        const r = await api.checkStandard(id);
        toast(r.result === 'error' ? `Could not check: ${r.error}` : r.result === 'changed' ? `Found something: ${r.summary}` : r.result === 'baseline' ? `Looked at ${r.checked} files. Nothing to compare with yet.` : `Nothing new (${r.checked} files looked at).`, r.result === 'error' ? 'bad' : r.result === 'changed' ? 'info' : 'good', 7000);
        await refresh();
      } catch (e) {
        toast(e.message, 'bad');
        await refresh();
      }
    }
    function record() {
      formModal({
        title: 'Record a manual check', submitLabel: 'Record',
        intro: `Use this when you looked at the ${std.name} website yourself. It restarts the ${std.intervalDays}-day reminder.`,
        fields: [
          { name: 'note', label: 'What you checked (optional)', type: 'textarea', placeholder: 'For example: compared the Division 26 dates on the site with our files.' },
          { name: 'changed', type: 'checkbox', label: 'I found files that are newer or different', help: 'Add them below as a new revision.' },
        ],
        onSubmit: async (v) => {
          await api.recordCheck(id, v);
          toast(v.changed ? 'Recorded. Add the new files as a new revision below.' : 'Recorded.', 'good');
          await refresh();
        },
      });
    }
    function acknowledge() {
      formModal({
        title: 'Acknowledge', submitLabel: 'Acknowledge',
        intro: 'This clears the alert. The same findings are not raised again.',
        fields: [{ name: 'note', label: 'Note (optional)', type: 'textarea', placeholder: 'For example: added revision 2026-01-01, or reviewed and not relevant to our jobs.' }],
        onSubmit: async (v) => {
          await api.acknowledgeCheck(id, v);
          await refresh();
        },
      });
    }

    fill(checkEl,
      h('div', { class: 'card-head' },
        h('h2', {}, 'Is it current?'), checkBadge(c)),
      ...status,
      h('div', { class: 'row wrap', style: 'margin-top:0.6rem' },
        std.sourceUrl ? checkNow : null,
        h('button', { class: 'btn small', type: 'button', onclick: record }, 'I checked it myself'),
        std.sourceUrl ? h('a', { class: 'btn small', href: std.sourceUrl, target: '_blank', rel: 'noopener noreferrer' }, icon('external', 14), 'Open the website') : null),
      h('p', { class: 'muted small-text', style: 'margin-top:0.6rem' },
        std.sourceUrl
          ? `The app looks at the website automatically about every ${std.intervalDays} days. ${c.lastCheckedAt ? `Next check due ${new Date(c.dueAt).toLocaleDateString()}.` : 'The first check is due now.'} It reads the page's file list and dates only (nothing is downloaded), so a silent change to a file with the same name and size can be missed. The owner's website is the final word: do not rely on downloaded copies alone.`
          : isAdmin ? 'No web address is set, so there is no automatic check. Add one under Edit, or record manual checks.' : 'No web address is set, so there is no automatic check. An admin can add one. You can record manual checks.'),
      (c.log || []).length
        ? h('details', {}, h('summary', {}, 'Recent checks'),
          h('ul', { class: 'findings' }, c.log.map((l) => h('li', {}, `${new Date(l.at).toLocaleDateString()} · ${l.by === 'auto' ? 'automatic' : l.by} · ${RESULT_TEXT[l.result] || l.result}${l.summary ? `: ${l.summary}` : ''}`))))
        : null);
  }

  // ---- revisions ----
  function newRevision() {
    const others = std.revisions;
    formModal({
      title: 'New revision', submitLabel: 'Create revision',
      intro: 'A revision is the whole standard as it stood on a date. It starts with the files of an earlier revision, so you only upload what changed.',
      fields: [
        { name: 'date', type: 'date', label: 'Revision date', value: todayIso(), help: 'The date on the owner\'s files (the newest one), or the day this version was issued. Jobs awarded on or after this date, until the next revision, are bound to it.' },
        { name: 'label', label: 'Name (optional)', placeholder: '2026 update' },
        { name: 'note', label: 'Note (optional)', placeholder: 'Where it came from, what changed' },
        {
          name: 'baseRevisionId', type: 'select', label: 'Start with', value: '',
          options: [['', 'The revision just before this date (recommended)'], ...others.map((r) => [r.id, `Files of ${fmtDay(r.date)}${r.label ? ` (${r.label})` : ''}`]), ['none', 'Nothing (empty)']],
        },
      ],
      onSubmit: async (v) => {
        if (!v.date) throw new Error('Choose the revision date.');
        const { revision } = await api.addRevision(id, v);
        open.add(revision.id);
        adding.add(revision.id);
        toast('Revision created. Upload the files that are new or changed.', 'good');
        await refresh();
      },
    });
  }

  async function compare(newer, older) {
    const body = h('div', {}, h('p', { class: 'muted' }, spinner(), ' Comparing…'));
    const m = modal({ title: `${fmtDay(older.date)} → ${fmtDay(newer.date)}`, content: body, wide: true });
    try {
      const { compare: c } = await api.compareRevisions(id, older.id, newer.id);
      const row = (d) => h('li', {}, h('strong', {}, d.title), d.docDate ? h('span', { class: 'muted' }, ` (file dated ${fmtDay(d.docDate)})`) : null);
      fill(body,
        h('p', {}, `${c.same} file${c.same === 1 ? ' is' : 's are'} identical in both revisions.`),
        c.changed.length ? h('div', {}, h('h4', {}, `Replaced by a newer version (${c.changed.length})`),
          h('ul', { class: 'findings' }, c.changed.map((x) => h('li', {}, h('strong', {}, x.to.title),
            h('span', { class: 'muted' }, ` ${x.from.docDate ? fmtDay(x.from.docDate) : 'earlier'} → ${x.to.docDate ? fmtDay(x.to.docDate) : 'newer'}; ${x.pagesDiffer} of ${Math.max(x.pagesFrom, x.pagesTo)} page${Math.max(x.pagesFrom, x.pagesTo) === 1 ? '' : 's'} differ`))))) : null,
        c.added.length ? h('div', {}, h('h4', {}, `Added (${c.added.length})`), h('ul', { class: 'findings' }, c.added.map(row))) : null,
        c.removed.length ? h('div', {}, h('h4', {}, `Not in the newer revision (${c.removed.length})`), h('ul', { class: 'findings' }, c.removed.map(row))) : null,
        !c.changed.length && !c.added.length && !c.removed.length ? h('p', { class: 'muted' }, 'No differences.') : null);
    } catch (e) {
      fill(body, errorBox(e.message));
    }
  }

  function editRevision(r) {
    formModal({
      title: `Revision ${fmtDay(r.date)}`, submitLabel: 'Save',
      fields: [
        { name: 'label', label: 'Name', value: r.label === `Revision ${r.date}` ? '' : r.label },
        { name: 'note', label: 'Note', value: r.note || '' },
        { name: 'date', type: 'date', label: 'Revision date', value: r.date, help: r.projectCount ? 'Projects read this revision, so only an admin can change its date.' : 'Changing the date changes which jobs it applies to.' },
      ],
      onSubmit: async (v) => { await api.updateRevision(id, r.id, v); await refresh(); },
    });
  }
  async function deleteRevision(r) {
    if (!(await confirmDialog(`Delete the ${fmtDay(r.date)} revision? Files that no other revision uses are deleted too.`, { confirmLabel: 'Delete revision' }))) return;
    try {
      await api.deleteRevision(id, r.id);
      await refresh();
    } catch (e) {
      toast(e.message, 'bad');
    }
  }
  async function removeFile(r, d) {
    if (!(await confirmDialog(`Remove "${d.title}" from the ${fmtDay(r.date)} revision? Other revisions keep it.`, { confirmLabel: 'Remove' }))) return;
    try {
      await api.removeFromRevision(id, r.id, d.id);
      await refresh();
    } catch (e) {
      toast(e.message, 'bad');
    }
  }

  function drawRevisions() {
    if (!std.revisions.length) {
      fill(revsEl, emptyState('No revisions yet', 'Create the first revision, then upload the standard\'s files into it. Use the date on the owner\'s files.',
        h('button', { class: 'btn primary', type: 'button', onclick: newRevision }, icon('plus'), 'Create the first revision')));
      return;
    }
    fill(revsEl, std.revisions.map((r, i) => {
      const older = std.revisions[i + 1];
      const locked = r.projectCount > 0 && !isAdmin;
      const isOpen = open.has(r.id);
      const docs = r.documents || [];
      const files = isOpen ? h('div', { class: 'rev-files' },
        adding.has(r.id) && !locked
          ? uploadZone({
            target: { standardId: id, revisionId: r.id }, kind: 'other', title: 'Library files', drop: 'Drop this revision\'s files here',
            note: 'Files are stored once. One that matches a file already in the bundle is not stored again.',
            getDocs: () => docs, onUploaded: refresh,
          }) : null,
        docsTable({
          docs, kind: 'other', label: 'files', empty: ['No files in this revision yet', 'Use Add files to upload them.'],
          onDelete: locked ? null : (d) => removeFile(r, d),
        })) : null;
      return h('div', { class: 'rev-card', dataset: { revision: r.id } },
        h('div', { class: 'row wrap' },
          h('h3', { class: 'grow' }, fmtDay(r.date), r.label && r.label !== `Revision ${r.date}` ? h('span', { class: 'muted' }, ` ${r.label}`) : null),
          i === 0 ? h('span', { class: 'badge good' }, 'Latest') : null,
          h('span', { class: 'badge' }, `${r.docCount} file${r.docCount === 1 ? '' : 's'}`)),
        r.note ? h('p', { class: 'muted small-text' }, r.note) : null,
        h('p', { class: 'small-text' }, r.projectCount
          ? `Used by ${r.projects.map((p) => p.name).join(', ')}${r.projectCount > r.projects.length ? ` and ${r.projectCount - r.projects.length} other project${r.projectCount - r.projects.length === 1 ? '' : 's'} you cannot open` : ''}.`
          : 'No project is bound to this revision yet.'),
        locked ? h('p', { class: 'muted small-text' }, 'A project reads this revision, so it is locked. Add a new revision for newer files.') : null,
        h('div', { class: 'row wrap' },
          h('button', { class: 'btn small', type: 'button', onclick: () => { if (isOpen) { open.delete(r.id); adding.delete(r.id); } else open.add(r.id); drawRevisions(); } }, isOpen ? 'Hide files' : 'Show files'),
          locked ? null : h('button', { class: 'btn small', type: 'button', onclick: () => { open.add(r.id); adding.add(r.id); drawRevisions(); } }, icon('upload', 14), 'Add files'),
          older ? h('button', { class: 'btn small', type: 'button', onclick: () => compare(r, older) }, `Compare with ${fmtDay(older.date)}`) : null,
          h('button', { class: 'btn small', type: 'button', onclick: () => editRevision(r) }, icon('edit', 14), 'Edit'),
          isAdmin ? h('button', { class: 'btn small danger', type: 'button', onclick: () => deleteRevision(r) }, icon('trash', 14), 'Delete') : null),
        files);
    }));
  }

  function draw() {
    fill(el,
      h('div', { class: 'page-head' },
        h('div', { class: 'grow' },
          h('a', { class: 'crumb', href: '#/library' }, icon('back', 14), 'Library'),
          h('h1', {}, std.name),
          h('p', { class: 'muted' }, std.publisher || 'No publisher', std.sourceUrl ? [' · ', h('a', { href: std.sourceUrl, target: '_blank', rel: 'noopener noreferrer' }, 'website')] : null,
            ` · ${std.projectCount} project${std.projectCount === 1 ? '' : 's'} bound`)),
        h('div', { class: 'row' },
          h('button', { class: 'btn small', type: 'button', onclick: edit }, icon('edit', 14), 'Edit'),
          isAdmin ? h('button', { class: 'btn small danger', type: 'button', onclick: remove }, icon('trash', 14), 'Delete') : null)),
      h('section', { class: 'card', style: 'margin-bottom:1.1rem' }, checkEl),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, 'Revisions'), h('button', { class: 'btn small primary', type: 'button', onclick: newRevision }, icon('plus', 14), 'New revision')),
        h('p', { class: 'muted small-text' }, 'Each revision is the standard as it stood on a date. A file that did not change is stored once and shared by every revision that uses it.'),
        revsEl));
    drawCheck();
    drawRevisions();
  }
  draw();
}
