// API routes for the company Library (standards with dated revisions) and for pinning them to projects.
// Registered from netlify/functions/api.mjs so they share its router and helpers.
//
// Who may do what:
//   - any signed-in user: read the Library, create a standard, add a revision or files to an UNPINNED revision,
//     pin a standard to a project they can open, record a manual check
//   - any user who can open a project: move that project's specs (project or other) into a Library revision
//   - admins only: change a standard's web address / watch list / check interval (the server fetches that address),
//     delete a standard or revision, change a revision that a project already reads
import { HttpError } from './http.mjs';
import {
  LIBRARY_ID, canAccessProject, deleteDoc, deleteStandard, getDoc, getProject, getStandard, listDocs, listProjects, listStandards, saveDoc, saveProject,
  updateStandard,
} from './data.mjs';
import {
  addRevision, adoptIntoLibrary, pinRole, backfillHashes, clampDays, cleanUrl, compareRevisions, createStandard, docsOfRevision, findDuplicateGroups,
  findRevision, isoDate, pinnedBy, pinsOf, placeInRevision, pruneOrphans, removeExtraCopies, revisionLabel, sortedRevisions, suggestRevisions,
} from './library.mjs';
import { acknowledgeUpdate, checkState, recordManualCheck, runCheck } from './standards-check.mjs';
import { findDuplicate } from './library.mjs';
import { emit, makeEvent } from './feed.mjs';

const HASH = /^[0-9a-f]{64}$/;

/** Short, safe description of a revision for lists. */
const revBrief = (r) => (r ? { id: r.id, date: r.date, label: revisionLabel(r), docCount: r.docIds.length } : null);

async function standardForClient(std, { projects = null, user = null, withDocs = false, forProject = null } = {}) {
  const sorted = sortedRevisions(std);
  const pinned = projects ? pinnedBy(projects, std.id) : [];
  const out = {
    id: std.id, name: std.name, publisher: std.publisher, sourceUrl: std.sourceUrl, watch: std.watch, intervalDays: std.intervalDays,
    createdAt: std.createdAt, updatedAt: std.updatedAt, createdBy: std.createdBy,
    check: checkState(std),
    latest: revBrief(sorted[0]),
    revisionCount: std.revisions.length,
    projectCount: pinned.length,
    revisions: await Promise.all(sorted.map(async (r) => ({
      ...revBrief(r), note: r.note, createdAt: r.createdAt, createdBy: r.createdBy, carriedFrom: r.carriedFrom,
      projects: pinnedBy(projects || [], std.id, r.id).filter((p) => !user || canAccessProject(user, p)).map((p) => ({ id: p.id, name: p.name })),
      projectCount: pinnedBy(projects || [], std.id, r.id).length,
      ...(withDocs ? { documents: (await docsOfRevision(r)).map(docBrief) } : {}),
    }))),
  };
  if (forProject) {
    const s = suggestRevisions(std, forProject);
    out.suggest = { bid: revBrief(s.bid), award: revBrief(s.award) };
    out.pin = (forProject.standards || []).find((p) => p.standardId === std.id) || null;
  }
  return out;
}

export const docBrief = (d) => ({
  id: d.id, title: d.title, section: d.section, filename: d.filename, pages: d.pages, docDate: d.docDate || '',
  ocrPages: d.ocrPages || 0, createdAt: d.createdAt,
});

export function registerLibraryRoutes({ route, readJson, clean, requireProject, makeUploadDoc, partSize }) {
  const isAdmin = (u) => u.role === 'admin';

  async function requireStandard(id) {
    const std = await getStandard(id);
    if (!std) throw new HttpError(404, 'Standard not found.');
    return std;
  }

  /** Changing a revision that a project already reads needs an admin; otherwise anyone may. */
  async function assertEditable(user, std, rev) {
    if (isAdmin(user)) return;
    const pinned = pinnedBy(await listProjects(), std.id, rev.id);
    if (pinned.length) {
      throw new HttpError(403, `${pinned.length === 1 ? 'A project reads' : `${pinned.length} projects read`} this revision, so only an admin can change it. Add a new revision instead.`);
    }
  }

  // ---- standards --------------------------------------------------------------------------
  route('GET', '/api/library', async ({ user }) => {
    const [standards, projects] = await Promise.all([listStandards(), listProjects()]);
    return { standards: await Promise.all(standards.map((s) => standardForClient(s, { projects, user }))) };
  });

  route('POST', '/api/library', async ({ req, user }) => {
    const b = await readJson(req, 10_000);
    // The web address is fetched by the server, so only admins may set it.
    const std = await createStandard({
      name: b.name, publisher: b.publisher,
      ...(isAdmin(user) ? { sourceUrl: b.sourceUrl, watch: b.watch, intervalDays: b.intervalDays } : {}),
    }, user);
    emit([makeEvent('standard.created', { id: std.id, name: std.name, publisher: std.publisher, updatedAt: std.updatedAt }, { actor: user })]);
    return { standard: await standardForClient(std, { projects: [], user }) };
  });

  route('GET', '/api/library/:id', async ({ user, params, url }) => {
    const std = await requireStandard(params.id);
    const forProjectId = url.searchParams.get('project');
    const forProject = forProjectId ? await requireProject(user, forProjectId) : null;
    return { standard: await standardForClient(std, { projects: await listProjects(), user, withDocs: true, forProject }) };
  });

  route('PATCH', '/api/library/:id', async ({ req, user, params }) => {
    await requireStandard(params.id);
    const b = await readJson(req, 10_000);
    if (!isAdmin(user) && (b.sourceUrl !== undefined || b.watch !== undefined || b.intervalDays !== undefined)) {
      throw new HttpError(403, 'Only an admin can change the web address or the update check.');
    }
    const std = await updateStandard(params.id, (cur) => {
      if (b.name !== undefined) cur.name = clean(b.name, 100) || cur.name;
      if (b.publisher !== undefined) cur.publisher = clean(b.publisher, 100);
      if (b.sourceUrl !== undefined) cur.sourceUrl = cleanUrl(b.sourceUrl);
      if (b.watch !== undefined) cur.watch = clean(b.watch, 100);
      if (b.intervalDays !== undefined) cur.intervalDays = clampDays(b.intervalDays);
      cur.updatedAt = Date.now();
      return cur;
    });
    return { standard: await standardForClient(std, { projects: await listProjects(), user }) };
  });

  route('DELETE', '/api/library/:id', async ({ params }) => {
    const std = await requireStandard(params.id);
    const pinned = pinnedBy(await listProjects(), std.id);
    if (pinned.length) {
      throw new HttpError(409, `${pinned.length} project${pinned.length === 1 ? ' still reads' : 's still read'} this standard (${pinned.slice(0, 4).map((p) => p.name).join(', ')}). Remove it from them first.`);
    }
    for (const d of await listDocs({ projectId: LIBRARY_ID })) if (d.standardId === std.id) await deleteDoc(d);
    await deleteStandard(std);
    return { ok: true };
  }, { admin: true });

  // ---- update check ------------------------------------------------------------------------
  // Look at the standard's website now. Rate limited so nobody can hammer the owner's site.
  route('POST', '/api/library/:id/check', async ({ user, params }) => {
    const std = await requireStandard(params.id);
    if (std.check?.lastAttemptAt && Date.now() - std.check.lastAttemptAt < 60_000) throw new HttpError(429, 'It was just checked. Give it a minute.');
    return runCheck(std.id, { by: user.displayName });
  });

  // "I looked at the website / compared the files myself."
  route('POST', '/api/library/:id/check/manual', async ({ req, user, params }) => {
    await requireStandard(params.id);
    const b = await readJson(req, 10_000);
    return { state: await recordManualCheck(params.id, user, { note: b.note, changed: b.changed === true }) };
  });

  // Reviewed what the checker found (added a revision, or decided it does not matter).
  route('POST', '/api/library/:id/check/ack', async ({ req, user, params }) => {
    await requireStandard(params.id);
    const b = await readJson(req, 10_000);
    return { state: await acknowledgeUpdate(params.id, user, { note: b.note }) };
  });

  // ---- revisions --------------------------------------------------------------------------
  route('POST', '/api/library/:id/revisions', async ({ req, user, params }) => {
    const b = await readJson(req, 10_000);
    const rev = await addRevision(params.id, { date: b.date, label: b.label, note: b.note, baseRevisionId: b.baseRevisionId }, user);
    const std = await getStandard(params.id);
    emit([makeEvent('standard.revision_added', { id: rev.id, standardId: std.id, standardName: std.name, date: rev.date, label: revisionLabel(rev), updatedAt: Date.now() }, { actor: user })]);
    return { revision: { ...revBrief(rev), note: rev.note, createdAt: rev.createdAt } };
  });

  route('PATCH', '/api/library/:id/revisions/:rid', async ({ req, user, params }) => {
    const std0 = await requireStandard(params.id);
    const rev0 = findRevision(std0, params.rid);
    if (!rev0) throw new HttpError(404, 'Revision not found.');
    const b = await readJson(req, 10_000);
    if (b.date !== undefined && isoDate(b.date) !== rev0.date) await assertEditable(user, std0, rev0); // a date decides which jobs it belongs to
    const std = await updateStandard(params.id, (cur) => {
      const rev = findRevision(cur, params.rid);
      if (b.label !== undefined) rev.label = clean(b.label, 80);
      if (b.note !== undefined) rev.note = clean(b.note, 500);
      if (b.date !== undefined) {
        const d = isoDate(b.date);
        if (!d) throw new HttpError(400, 'Enter the revision date (YYYY-MM-DD).');
        if (cur.revisions.some((r) => r.id !== rev.id && r.date === d)) throw new HttpError(409, `There is already a revision dated ${d}.`);
        rev.date = d;
      }
      cur.updatedAt = Date.now();
      return cur;
    });
    return { revision: revBrief(findRevision(std, params.rid)) };
  });

  route('DELETE', '/api/library/:id/revisions/:rid', async ({ params }) => {
    const std = await requireStandard(params.id);
    const rev = findRevision(std, params.rid);
    if (!rev) throw new HttpError(404, 'Revision not found.');
    const pinned = pinnedBy(await listProjects(), std.id, rev.id);
    if (pinned.length) throw new HttpError(409, `${pinned.length} project${pinned.length === 1 ? ' reads' : 's read'} this revision (${pinned.slice(0, 4).map((p) => p.name).join(', ')}). Move them to another revision first.`);
    await updateStandard(std.id, (cur) => {
      cur.revisions = cur.revisions.filter((r) => r.id !== rev.id);
      cur.updatedAt = Date.now();
      return cur;
    });
    return { ok: true, removedDocuments: await pruneOrphans(std.id) };
  }, { admin: true });

  route('GET', '/api/library/:id/compare', async ({ params, url }) => {
    const std = await requireStandard(params.id);
    return { compare: await compareRevisions(std, url.searchParams.get('a'), url.searchParams.get('b')) };
  });

  // Start an upload into a revision. The file then travels through the ordinary upload routes
  // (PUT parts, POST pages, finalize); finalize puts the document into the revision.
  route('POST', '/api/library/:id/revisions/:rid/documents', async ({ req, user, params }) => {
    const std = await requireStandard(params.id);
    const rev = findRevision(std, params.rid);
    if (!rev) throw new HttpError(404, 'Revision not found.');
    await assertEditable(user, std, rev);
    const b = await readJson(req, 20_000);
    const twin = await findDuplicate({ fileHash: b.fileHash, standardId: std.id });
    if (twin) {
      const replaced = await placeInRevision(std.id, rev.id, twin);
      await pruneOrphans(std.id);
      return { reused: docBrief(twin), alreadyInRevision: rev.docIds.includes(twin.id), replaced: replaced.length };
    }
    const doc = makeUploadDoc(user, b, { projectId: LIBRARY_ID, kind: 'other', extra: { standardId: std.id, targetRevisionId: rev.id } });
    await saveDoc(doc);
    return { doc, partSize };
  });

  route('DELETE', '/api/library/:id/revisions/:rid/documents/:docId', async ({ user, params }) => {
    const std = await requireStandard(params.id);
    const rev = findRevision(std, params.rid);
    if (!rev) throw new HttpError(404, 'Revision not found.');
    await assertEditable(user, std, rev);
    if (!rev.docIds.includes(params.docId)) throw new HttpError(404, 'That document is not in this revision.');
    await updateStandard(std.id, (cur) => {
      const r = findRevision(cur, rev.id);
      r.docIds = r.docIds.filter((id) => id !== params.docId);
      cur.updatedAt = Date.now();
      return cur;
    });
    return { ok: true, removedDocuments: await pruneOrphans(std.id) };
  });

  // ---- cleanup (admin): duplicates in the archive and moving reference specs into the Library --------------
  route('POST', '/api/admin/hashes', async () => backfillHashes(), { admin: true });

  route('GET', '/api/admin/duplicates', async () => findDuplicateGroups({ projects: await listProjects(), standards: await listStandards() }), { admin: true });

  // Same file twice in one project: keep one copy, delete the extras (old ids keep opening the kept copy).
  route('POST', '/api/admin/duplicates/remove', async ({ req }) => {
    const b = await readJson(req, 20_000);
    const removeIds = Array.isArray(b.removeIds) ? b.removeIds.map(String).slice(0, 200) : [];
    if (!b.keepId || !removeIds.length) throw new HttpError(400, 'Choose the copy to keep and the copies to remove.');
    return { removed: await removeExtraCopies({ keepId: String(b.keepId), removeIds }) };
  }, { admin: true });

  // Move a project's specs ("other" reference specs or the job's own "project" specs) into a Library standard's
  // revision and bind the project to it. The bound files keep their role for that project.
  // Body: { docIds?, role: 'project'|'other', standardId | newStandard: { name, publisher }, revisionId | revisionDate (+ revisionLabel) }
  async function adopt(user, project, b) {
    const role = b.role === 'project' ? 'project' : 'other';
    const wanted = Array.isArray(b.docIds) ? new Set(b.docIds.map(String)) : null;
    const docs = (await listDocs({ projectId: project.id, readyOnly: true })).filter((d) => !wanted || wanted.has(d.id));
    if (!docs.some((d) => (d.kind || 'project') === role)) throw new HttpError(400, `Choose at least one of this project's ${role === 'project' ? 'project specs' : 'other specs'}.`);
    const existing = b.standardId ? await requireStandard(String(b.standardId)) : null;
    const present = existing && (project.standards || []).find((p) => p.standardId === existing.id);
    if (present && pinRole(present) !== role) {
      throw new HttpError(400, `This project already uses ${existing.name} as ${pinRole(present) === 'project' ? 'project specs' : 'other (reference) specs'}. Choose a different standard, or a new one.`);
    }
    const std = existing || await createStandard({ name: b.newStandard?.name, publisher: b.newStandard?.publisher }, user);
    let rev = b.revisionId ? findRevision(std, String(b.revisionId)) : std.revisions.find((r) => r.date === isoDate(b.revisionDate));
    if (!rev) {
      if (b.revisionId) throw new HttpError(404, 'Revision not found.');
      // a revision made here holds only what was moved in: an older revision's files are not silently carried over
      rev = await addRevision(std.id, { date: b.revisionDate, label: b.revisionLabel, baseRevisionId: 'none', note: `Created from the project's own ${role === 'project' ? 'project specs' : 'other specs'}` }, user);
    } else {
      await assertEditable(user, std, rev);
    }
    const out = await adoptIntoLibrary({ stdId: std.id, revId: rev.id, project, docs, user, pin: b.pin !== false, role });
    project.updatedAt = Date.now();
    await saveProject(project);
    await pruneOrphans(std.id);
    return {
      standardId: std.id, standardName: (await getStandard(std.id)).name, revisionId: rev.id, revisionDate: rev.date, role,
      moved: out.moved.length, merged: out.merged.length, pinned: out.pinned, keptOtherRevision: !!out.kept, replaced: out.replaced.length,
    };
  }

  // The admin cleanup tools name the project in the body ...
  route('POST', '/api/admin/library/adopt', async ({ req, user }) => {
    const b = await readJson(req, 30_000);
    const project = await getProject(String(b.projectId || ''));
    if (!project) throw new HttpError(404, 'Project not found.');
    return adopt(user, project, b);
  }, { admin: true });

  // ... and the "Add to Library" button under each folder on Project setup works on the open project, for anyone who can open it.
  route('POST', '/api/projects/:id/standards/adopt', async ({ req, user, params }) => {
    const project = await requireProject(user, params.id);
    return adopt(user, project, await readJson(req, 30_000));
  });

  // ---- projects: bid/award dates and pinned standards --------------------------------------
  route('PUT', '/api/projects/:id/standards', async ({ req, user, params }) => {
    const project = await requireProject(user, params.id);
    const b = await readJson(req, 10_000);
    const std = await requireStandard(String(b.standardId || ''));
    const rev = findRevision(std, String(b.revisionId || ''));
    if (!rev) throw new HttpError(400, 'Choose which revision of the standard this project is bound to.');
    const basis = ['bid', 'award', 'manual'].includes(b.basis) ? b.basis : 'manual';
    const prev = (project.standards || []).find((p) => p.standardId === std.id);
    const role = b.role === 'project' || b.role === 'other' ? b.role : pinRole(prev); // changing the revision keeps how the project uses it
    const pin = {
      standardId: std.id, revisionId: rev.id, basis, role, chosenAt: Date.now(), chosenBy: user.displayName,
      off: prev && prev.revisionId === rev.id ? prev.off || [] : [],
      note: clean(b.note, 300),
    };
    project.standards = [...(project.standards || []).filter((p) => p.standardId !== std.id), pin];
    project.updatedAt = Date.now();
    await saveProject(project);
    emit([makeEvent('project.standard_pinned', { id: `${project.id}:${std.id}`, standardId: std.id, standardName: std.name, revisionId: rev.id, revisionDate: rev.date, basis, updatedAt: Date.now() }, { actor: user, project })]);
    return { standards: await pinsOf(project, { withDocs: false }) };
  });

  route('DELETE', '/api/projects/:id/standards/:standardId', async ({ user, params }) => {
    const project = await requireProject(user, params.id);
    project.standards = (project.standards || []).filter((p) => p.standardId !== params.standardId);
    project.updatedAt = Date.now();
    await saveProject(project);
    return { standards: await pinsOf(project, { withDocs: false }) };
  });

  // Check individual documents of a pinned standard on or off for this project: { enabled, ids? } (no ids = all).
  route('PATCH', '/api/projects/:id/standards/:standardId/documents', async ({ req, user, params }) => {
    const project = await requireProject(user, params.id);
    const b = await readJson(req, 20_000);
    if (typeof b.enabled !== 'boolean') throw new HttpError(400, 'Say whether the documents should be used.');
    const pin = (project.standards || []).find((p) => p.standardId === params.standardId);
    if (!pin) throw new HttpError(404, 'This standard is not attached to the project.');
    const std = await requireStandard(pin.standardId);
    const rev = findRevision(std, pin.revisionId);
    const ids = Array.isArray(b.ids) ? b.ids.map(String).filter((id) => rev?.docIds.includes(id)) : [...(rev?.docIds || [])];
    const off = new Set(pin.off || []);
    for (const id of ids) (b.enabled ? off.delete(id) : off.add(id));
    pin.off = [...off];
    project.updatedAt = Date.now();
    await saveProject(project);
    return { enabled: b.enabled, off: pin.off };
  });
}

/** Parse a bid/award date from a request body ('' clears it). */
export function dateField(v) {
  if (v === undefined || v === '' || v === null) return '';
  const d = isoDate(v);
  if (!d) throw new HttpError(400, 'Dates must look like 2024-09-01.');
  return d;
}
