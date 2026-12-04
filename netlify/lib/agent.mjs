// The "deep search" loop. Each call to advanceTurn() performs ONE round:
//   Claude call -> run any search/read tools it asked for -> save progress.
// The browser keeps calling until the turn is done. Doing it one round per request keeps
// every request well inside Netlify's synchronous function time limit.
//
// A chat has a mode:  chat (default) | submittal_review | rfi | conflict_scan
import { callClaude, CHAT_MODELS, chatEffort, defaultChatModel } from './claude.mjs';
import { getDoc, getProject, isSpec, kindOf, listDocs, listProjects, listStandards, loadBundles, loadIndex, saveChat } from './data.mjs';
import { findRevision, revisionLabel, sortedRevisions } from './library.mjs';
import { addEntry, HISTORY_TYPES, makeEntry, searchHistory, STATUS_LABEL, TYPE_LABEL } from './history.mjs';
import { excerpt, searchBundles } from './search.mjs';
import { newId, pool } from './http.mjs';

export const MODES = ['chat', 'submittal_review', 'rfi', 'conflict_scan'];
const ROUNDS_BY_MODE = { chat: 8, rfi: 8, submittal_review: 14, conflict_scan: 14 }; // Claude calls per turn
export const maxRounds = (chat) => ROUNDS_BY_MODE[chat.mode] || ROUNDS_BY_MODE.chat;
export const MAX_ROUNDS = ROUNDS_BY_MODE.chat;
const HISTORY_LIMIT = 16;
const MAX_TOKENS = 4000; // per call; long reports continue in a follow-up call (see "continue" below)
const MAX_CONTINUES = 4;

const SYSTEM = `You are Spec Deep Search, a research assistant for an electrical contracting company. You answer questions about construction specifications (CSI Divisions 26, 27, 28 and related owner design standards) using ONLY text returned by your tools.

How to work
- Always search before answering. Plan several queries: product or category terms, CSI section numbers, synonyms (for example "pull box" / "junction box", "gauge" / "thickness"), and the exact values you expect to find.
- Use read_pages when a hit is relevant but cut off, or when you need a whole table, list or PART (for example "PART 2 - PRODUCTS").
- Documents come in three kinds. PROJECT SPEC = the specifications for the job itself (what the contractor must build to). OTHER SPEC = reference material such as an owner's design standards, company standards or guidelines. CONTRACT = the project's contract documents (agreement, general and supplementary conditions, exhibits, bid and award terms); they bind the contractor for this job. Every tool result labels each document with its kind. When asked what the project requires, answer from the project specs and the contract documents, and use other specs only as labeled reference. When asked about a standard, guideline or "other spec", answer from other specs. Never present an other spec as a project requirement or the reverse, and always say which kind each cited source is.
- Search this project's documents first. When the company archive is enabled, documents from other projects can also be found; their results are labeled with the project name. Treat those as precedent or reference, not as requirements of this project, and say so.

Contract documents
- Before you tell the user that something is not required, or that the contractor does not have to provide it, also search the contract documents (kind "contract"). Contracts often require tools, equipment, procedures, submittals, safety measures, insurance or coordination that the specs never mention, and the team has been surprised by that before. When asked what the contract requires, search several topics (scope, tools and equipment, safety, schedule, payment, change orders, claims, order of precedence) and quote exactly.
- If the contract and a spec differ, say so and look for the contract's order-of-precedence or conflict clause; quote it, and let the user and the design team decide.

Standard revisions (which edition binds this job)
- Owner standards (for example the Yale Design Standards) are re-issued over time. A job is bound to the revision that was in effect when it was awarded, unless the contract or a change order says otherwise. The "Project context" block lists which revision of each standard is attached to this project and why. Documents labeled "bound revision" are the ones that apply here.
- Documents from the archive that belong to another revision of the same standard are labeled "NOT this project's revision". Use them only to compare. Never present them as requirements of this job.
- When someone claims a newer revision applies ("the GC says we own the updated spec"): (1) say which revision this project is bound to and its date; (2) if the archive is enabled, search the newer revision and report what actually changed on that topic, quoting both; (3) search the contract documents for language about editions, such as "latest", "current", "as amended", "in effect at the time of bid" or "at the time of award", and quote it; (4) conclude with what the documents support and what to confirm, for example sending the GC the contract language or raising an RFI or change order. Do not decide it for the team.
- For comparisons (other spec / owner standard vs. project spec, or two sections) search each side separately, using the kind filter, then report where they agree, conflict, or where one is silent. Say "not found" only after at least two differently worded searches.

Conflicts and company history
- When you state what a section requires and an OTHER SPEC covers the same topic, check it. If the two differ (a different rating, model, resolution, brand, method or threshold), lead that part with "Heads-up: conflict" and quote both with citations. The team has been burned before by submittals returned "revise and resubmit" because the project spec was stricter or looser than the owner's standard.
- search_history finds the company's earlier work in this tool on any job: questions asked, answers given, submittal pre-reviews and RFIs, with the outcome when the team recorded one (for example how the design team answered an RFI). Use it (1) whenever you find a conflict, (2) when the topic is one where past jobs had issues (coordination study thresholds, emergency power routing, access control and video surveillance devices, contract stipulations, submittal requirements), and (3) before drafting an RFI.
- When history is relevant, add a short "Precedent" note: which job, when, what happened, and the recorded outcome. Say "outcome not recorded" if there is none. History is precedent from other jobs, not a requirement of this one, and it can be incomplete or wrong, so say what to confirm in the current documents. Do not cite history with [ref:] brackets. If search_history finds nothing relevant, do not mention history at all. Never invent history.

Answer format
- Lead with the direct answer, then the supporting detail. Use short bullets or a table for comparisons. Keep it concise.
- Quote exact values (sizes, gauges, percentages, voltages, NEMA/UL/NFPA references) as written, and cite every factual claim.
- Cite with [ref:DOCID:PAGE] immediately after the claim, using the 8-character document id and page number shown in tool results, for example [ref:3fa91c2e:12]. One page per bracket; use several brackets for several pages. Never invent ids or pages.
- Some documents were scanned and transcribed by OCR. If a critical number looks ambiguous, say so and tell the user to verify it on the cited page.
- If documents conflict, point out the conflict and what each says; do not silently pick one.
- You are not the engineer of record. State what the spec says and flag where the user should confirm with the design team or an RFI.`;

function modePrompt(chat, subject) {
  if (chat.mode === 'submittal_review') {
    return `MODE: SUBMITTAL PRE-REVIEW. You are checking a submittal package before the contractor sends it to the GC/CM, so that it is not returned "revise and resubmit".
Subject: ${subject ? `SUBMITTAL document id ${subject.id}, "${subject.title}"${subject.section ? ` (${subject.section})` : ''}, ${subject.pages} pages` : 'the submittal is not available; tell the user to re-upload it'}. It is the contractor's own package, NOT a specification. Read it with search_submittal and read_pages (use that document id). Cite it like any other document with [ref:ID:PAGE].

Procedure
1. Learn what is actually being submitted: search_submittal for the product, manufacturer, model or catalog numbers, ratings, certifications and listings; read_pages for cut sheets and data tables. Start with the cover, summary and data sheets. You may call several tools in one step.
2. Find the governing spec sections (the submittal title and section number are hints) with search_specs, once with kind "project" and once with kind "other"; also search kind "contract" for anything the contract adds or overrides (approved manufacturers, submittal procedure, substitutions). Read PART 1 (submittals, quality), PART 2 (products) and any testing or warranty requirements. Other specs from the Library are read at the revision this project is bound to.
3. Build the requirement list from the project spec AND any other spec on the same topic. For each requirement decide: MEETS (cite spec page and submittal page), DOES NOT MEET, NOT SHOWN (the submittal does not give the information) or UNCLEAR.
4. Conflicts: where the project spec and an other spec differ on the same item, mark it CONFLICT. Quote both values with citations, say which is stricter, and say whether the submittal meets each. Then call search_history for that topic and report any precedent.
5. Check the package against the spec's own submittal requirements (product data, shop drawings, certifications, test reports, samples, warranty, O&M, coordination, required format) and flag what is missing.

Report (concise, tables preferred)
- First line: READY TO SUBMIT, FIX BEFORE SUBMITTING, or HOLD, with one sentence why.
- Table: Requirement | Spec says | Submittal shows | Status.
- Conflicts and precedent (if any) with a recommendation, for example raise an RFI before submitting, or note on the transmittal which standard the product satisfies.
- Missing or unclear items to fix. Questions for the team.
- The design team makes the final call; say so briefly.
Finish the FIRST full report with one last line, valid JSON, nothing after it:
<meta>{"verdict":"ready|fix|hold","conflicts":0,"sections":["28 23 00"]}</meta>
Follow-up questions do not need that line.`;
  }
  if (chat.mode === 'rfi') {
    return `MODE: RFI ASSISTANT. The user describes an issue, or pastes a draft RFI. Produce a ready-to-send RFI, or pre-review their draft before it goes to the GC/CM.

Procedure
1. Search the project specs, the other specs and the contract documents (kind "contract") for what the documents already say. If the documents already answer the question, say so plainly with citations: an RFI that the documents answer is usually rejected, so offer a short note instead. If the contract answers it, cite the clause.
2. If the project spec and an other spec differ, quote both with citations.
3. Call search_history for earlier RFIs, submittal reviews and questions on the same topic. If it was answered before on another job, say what was asked and how it was answered, and use that to sharpen this RFI. Never claim it settles this job.

Output
- Drafting: an RFI with these parts: Subject; Spec references (section, paragraph or page, with [ref:] citations); Question (one issue, answerable); Background (the discrepancy, quoted); Contractor's proposed resolution; Impact on cost and schedule (write "None identified" unless the user gave numbers, and never invent numbers); Response requested by: [date].
- Then "Pre-send check": short bullets on clarity, a single issue, complete references, tone (a question, not a claim), and what to attach (cut sheet, markup).
- Pre-reviewing a draft: give the pre-send check first, then a tightened version.
Finish the first full draft or review with one last line, valid JSON, nothing after it:
<meta>{"subject":"short RFI subject","conflicts":0,"sections":["28 23 00"]}</meta>`;
  }
  if (chat.mode === 'conflict_scan') {
    return `MODE: CONFLICT SCAN. Find where OTHER SPECS (owner design standards and reference documents) and PROJECT SPECS disagree on the same topic, so the team can raise it early, before a submittal is returned or work is built wrong.

Procedure
1. list_documents with scope "project" and kind "other", then kind "project", to see what exists. Pair documents by CSI section number or topic. If the user gave a focus, limit the scan to it.
2. Also search the contract documents for requirements the specs do not repeat or that override them (tools and equipment, procedures, submittals, safety), and report any that conflict with a spec. For each pairing, search both sides for the same topics: devices and models, ratings, performance and resolution, brand requirements, installation methods, testing and acceptance, thresholds and criteria (for example coordination study criteria), emergency power routing, access control and video surveillance, contract stipulations, submittal requirements. Prioritize what drives cost or rejection.
3. Report only real discrepancies you have quoted from BOTH sides, plus items an other spec requires that the project spec is silent on (label those "project spec silent"). Do not guess.
4. For each one, call search_history and attach precedent when there is some.
5. Your rounds are limited. Say which pairings you covered and which remain, so the user can run another scan with a narrower focus.

Report: a table with # | Topic | Project spec says | Other spec says | Stricter | Risk | Precedent. Then "Recommended actions" (RFI now, note on the submittal, or confirm with the owner).
Finish with one last line, valid JSON, nothing after it:
<meta>{"conflicts":0,"sections":["28 23 00"]}</meta>`;
  }
  return '';
}

const TOOLS = [
  {
    name: 'search_specs',
    description:
      'Keyword search across specification pages (project specs and other specs). Returns the best-matching passages with document id, title, kind, page number and project. Call it several times with different wording. Section numbers such as "26 05 33" work as the query or in the section filter.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search words, e.g. "pull box steel gauge" or "voltage drop feeders branch circuits".' },
        section: { type: 'string', description: 'Optional CSI section filter such as "26 05 33"; limits results to documents whose title or section matches.' },
        scope: { type: 'string', enum: ['project', 'all'], description: '"project" = this project only. "all" = also the company archive (only if enabled for this chat). Default "all" when the archive is enabled.' },
        kind: { type: 'string', enum: ['project', 'other', 'contract', 'any'], description: '"project" = project specs only, "other" = other specs (owner standards, guidelines, reference) only, "contract" = this project\'s contract documents only, "any" = all of them (default).' },
        limit: { type: 'integer', description: 'Number of passages to return (1-15, default 8).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_pages',
    description: 'Read the full text of one or more consecutive pages of a document (maximum 4 pages per call).',
    input_schema: {
      type: 'object',
      properties: {
        document_id: { type: 'string', description: 'The 8-character document id from a search result or list_documents.' },
        start_page: { type: 'integer' },
        end_page: { type: 'integer', description: 'Optional; defaults to start_page.' },
      },
      required: ['document_id', 'start_page'],
    },
  },
  {
    name: 'list_documents',
    description: 'List the documents available to search (id, title, kind, section, pages, project). Use it to see what is in the library or to find a document id.',
    input_schema: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Optional words to filter by title, section or project name.' },
        scope: { type: 'string', enum: ['project', 'all'] },
        kind: { type: 'string', enum: ['project', 'other', 'contract', 'any'], description: 'Limit to project specs, other specs or contract documents. Default "any".' },
      },
    },
  },
  {
    name: 'search_history',
    description:
      "Search the company's earlier work in this tool across every job: questions asked, answers given, submittal pre-reviews and RFIs, with the recorded outcome when there is one. Use it for precedent when specs conflict, before drafting an RFI, and for topics where past jobs had issues. Results are precedent from other jobs, not requirements.",
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Topic words, e.g. "video surveillance camera resolution" or "emergency power generator routing".' },
        type: { type: 'string', enum: ['question', 'submittal_review', 'rfi', 'conflict_scan', 'any'], description: 'Limit to one kind of entry. Default "any".' },
        limit: { type: 'integer', description: 'Number of entries (1-8, default 5).' },
      },
      required: ['query'],
    },
  },
];

const SUBMITTAL_TOOL = {
  name: 'search_submittal',
  description: 'Keyword search inside the submittal being reviewed only. Returns matching passages with page numbers.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Words to look for, e.g. "resolution", "model number", "UL listing", "operating temperature".' },
      limit: { type: 'integer', description: 'Number of passages (1-15, default 8).' },
    },
    required: ['query'],
  },
};

const toolsFor = (chat) => (chat.mode === 'submittal_review' ? [...TOOLS, SUBMITTAL_TOOL] : TOOLS);

const digits = (s) => String(s || '').replace(/\D/g, '');

// What a project's chats read:
//   - the project's own specs (project and other kinds; the ones switched off on Project setup are skipped)
//   - the project's contract documents (always)
//   - the Library standards attached to the project, at the revision the project is bound to (minus unticked files)
//   - with the company archive on: other projects' specs and every other Library document (labeled as not binding)
// Contract documents and submittals of OTHER projects are never included.
async function scopeDocs(chat, requested, ctx) {
  const useAll = chat.useArchive && requested !== 'project';
  const lib = ctx.library;
  const own = (await listDocs({ projectId: chat.projectId, readyOnly: true })).filter((d) => kindOf(d) !== 'submittal' && !(d.enabled === false && isSpec(d)));
  const bound = (await pool([...lib.bound.keys()], 8, (id) => getDoc(id))).filter((d) => d && d.status === 'ready');
  let docs = [...own, ...bound];
  if (useAll) {
    const have = new Set(docs.map((d) => d.id));
    docs = docs.concat((await listDocs({ readyOnly: true, specsOnly: true })).filter((d) => d.projectId !== chat.projectId && !have.has(d.id)));
  }
  return { docs, useAll };
}

/** Which Library documents this project is bound to, and what every Library document is (for labels and the context block). */
async function loadLibraryContext(chat) {
  const project = await getProject(chat.projectId);
  const standards = await listStandards();
  const bound = new Map(); // docId -> { standardName, revisionDate, revisionLabel, basis }
  const all = new Map(); // docId -> { standardId, standardName, dates: [...] }
  const pins = [];
  for (const std of standards) {
    for (const rev of std.revisions) {
      for (const id of rev.docIds) {
        const cur = all.get(id) || { standardId: std.id, standardName: std.name, dates: [] };
        cur.dates.push(rev.date);
        all.set(id, cur);
      }
    }
  }
  for (const pin of project?.standards || []) {
    const std = standards.find((x) => x.id === pin.standardId);
    const rev = std && findRevision(std, pin.revisionId);
    if (!rev) continue;
    const off = new Set(pin.off || []);
    for (const id of rev.docIds) if (!off.has(id)) bound.set(id, { standardName: std.name, revisionDate: rev.date, revisionLabel: revisionLabel(rev), basis: pin.basis, role: pin.role === 'project' ? 'project' : 'other' });
    const newer = sortedRevisions(std).filter((r) => r.date > rev.date);
    pins.push({ std, rev, pin, newer });
  }
  return { project, bound, all, pins };
}

const BASIS_TEXT = { bid: 'in effect on the bid date', award: 'in effect on the award date', manual: 'chosen by the team' };

/** The per-project facts Claude needs to judge which revision binds: dates, pinned revisions, newer ones. */
function projectContextText(lib) {
  const { project, pins } = lib;
  if (!project) return '';
  const lines = ['Project context'];
  lines.push(`- Project: ${project.name}. Bid date: ${project.bidDate || 'not recorded'}. Award date: ${project.awardDate || 'not recorded'}.`);
  if (!pins.length) lines.push('- No Library standards are attached to this project.');
  for (const { std, rev, pin, newer } of pins) {
    lines.push(`- ${std.name}: this project is bound to revision ${rev.date}${rev.label ? ` ("${rev.label}")` : ''}, ${BASIS_TEXT[pin.basis] || BASIS_TEXT.manual}${pin.chosenBy ? ` (chosen by ${pin.chosenBy})` : ''}.${pin.role === 'project' ? ' This project uses these files as its own PROJECT SPECS.' : ''}`
      + (newer.length ? ` Newer revision${newer.length === 1 ? '' : 's'} in the Library: ${newer.map((r) => r.date).join(', ')}. These do not apply unless the contract or a change order says so.` : ' It is the newest revision in the Library.'));
  }
  return lines.join('\n');
}

const KIND_LABEL = { project: 'PROJECT SPEC', other: 'OTHER SPEC', submittal: 'SUBMITTAL', contract: 'CONTRACT' };
// What a document is FOR THIS PROJECT: a Library file bound to the project as its own project specs counts as a project spec.
const roleOf = (doc, ctx) => ctx.library?.bound.get(doc.id)?.role || kindOf(doc);
const wantKind = (k) => (k === 'project' || k === 'other' || k === 'contract' ? k : null);
const noRefs = (s) => String(s || '').replace(/\[ref:[0-9a-f]{8}:\d+\]/g, '');
const dateOf = (ms) => new Date(ms).toISOString().slice(0, 10);

function label(doc, chat, ctx) {
  let where;
  const bound = ctx.library?.bound.get(doc.id);
  const lib = ctx.library?.all.get(doc.id);
  if (bound) where = `bound revision: ${bound.standardName}, revision ${bound.revisionDate}${bound.revisionLabel && !/^Revision /.test(bound.revisionLabel) ? ` (${bound.revisionLabel})` : ''} (applies to this project)`;
  else if (lib) {
    const pin = ctx.library.pins.find((x) => x.std.id === lib.standardId);
    where = `archive: Library ${lib.standardName}, revision ${[...new Set(lib.dates)].sort().join(' / ')} - NOT this project's revision${pin ? ` (this project is bound to ${pin.rev.date})` : ' (this standard is not attached to this project)'}`;
  } else where = doc.projectId === chat.projectId ? 'this project' : `archive: ${ctx.projectNames.get(doc.projectId) || 'other project'}`;
  return `[doc ${doc.id} | ${KIND_LABEL[roleOf(doc, ctx)]} | ${doc.title}${doc.section ? ` (${doc.section})` : ''}${doc.docDate ? ` (file dated ${doc.docDate})` : ''} | ${where}]`;
}

async function runTool(block, chat, ctx) {
  const input = block.input || {};
  try {
    if (block.name === 'search_specs') {
      const query = String(input.query || '').trim();
      if (!query) return { text: 'Error: query is empty.', error: true };
      let { docs, useAll } = await scopeDocs(chat, input.scope, ctx);
      const kind = wantKind(input.kind);
      if (kind) docs = docs.filter((d) => roleOf(d, ctx) === kind);
      if (input.section) {
        const want = digits(input.section);
        const words = String(input.section).toLowerCase();
        docs = docs.filter((d) => (want && digits(`${d.section} ${d.title} ${d.filename}`).includes(want)) || `${d.title} ${d.filename}`.toLowerCase().includes(words));
      }
      if (!docs.length) {
        ctx.events.push({ type: 'search', query, scope: useAll ? 'all' : 'project', kind, hits: 0 });
        return { text: kind ? `No ${KIND_LABEL[kind].toLowerCase()}s are available in that scope (none uploaded, or none checked for use on the Project setup page). Try kind "any", or tell the user to upload or check them.` : 'No documents are available in that scope (none uploaded, or none checked for use on the Project setup page). Tell the user to upload specifications or check them on the Project setup page.' };
      }
      const bundles = await loadBundles(docs);
      const k = Math.min(15, Math.max(1, Number(input.limit) || 8));
      const hits = searchBundles(bundles, query, { k, boostProjectId: chat.projectId });
      ctx.events.push({ type: 'search', query, scope: useAll ? 'all' : 'project', kind, hits: hits.length });
      if (!hits.length) return { text: `No passages matched "${query}" in ${docs.length} document(s). Try different words, synonyms or a section number.` };
      const lines = [`${hits.length} passage(s) for "${query}" across ${docs.length} document(s):`, ''];
      for (const h of hits) {
        ctx.seen.add(h.doc.id);
        lines.push(`${label(h.doc, chat, ctx)} page ${h.p}`);
        lines.push(excerpt(h.text, query, 900));
        lines.push('');
      }
      return { text: lines.join('\n') };
    }

    if (block.name === 'search_submittal') {
      const query = String(input.query || '').trim();
      if (!query) return { text: 'Error: query is empty.', error: true };
      if (!ctx.subject) return { text: 'Error: there is no submittal attached to this chat.', error: true };
      const bundles = await loadBundles([ctx.subject]);
      const k = Math.min(15, Math.max(1, Number(input.limit) || 8));
      const hits = searchBundles(bundles, query, { k });
      ctx.events.push({ type: 'search', query, scope: 'submittal', kind: 'submittal', hits: hits.length });
      ctx.seen.add(ctx.subject.id);
      if (!hits.length) return { text: `No passages in the submittal matched "${query}". Try other words, or read_pages.` };
      const lines = [`${hits.length} passage(s) in the submittal for "${query}":`, ''];
      for (const h of hits) {
        lines.push(`${label(h.doc, chat, ctx)} page ${h.p}`);
        lines.push(excerpt(h.text, query, 900));
        lines.push('');
      }
      return { text: lines.join('\n') };
    }

    if (block.name === 'read_pages') {
      const { docs } = await scopeDocs(chat, 'all', ctx);
      const id = String(input.document_id || '').trim();
      const doc = docs.find((d) => d.id === id) || (ctx.subject && ctx.subject.id === id ? ctx.subject : null);
      if (!doc) return { text: 'Error: no such document id in this scope. Use an id from search results or list_documents.', error: true };
      const ix = await loadIndex(doc);
      const start = Math.max(1, Math.floor(Number(input.start_page) || 1));
      const end = Math.min(start + 3, Math.floor(Number(input.end_page) || start), doc.pages || start);
      ctx.seen.add(doc.id);
      ctx.events.push({ type: 'read', doc: doc.title, pages: start === end ? `${start}` : `${start}-${end}` });
      const out = [];
      for (let p = start; p <= end; p++) {
        const page = ix?.pages.find((x) => x.p === p);
        out.push(`${label(doc, chat, ctx)} page ${p}\n${page ? page.text.slice(0, 7000) : '(no text on this page)'}`);
      }
      return { text: out.join('\n\n') };
    }

    if (block.name === 'list_documents') {
      let { docs } = await scopeDocs(chat, input.scope, ctx);
      const lk = wantKind(input.kind);
      if (lk) docs = docs.filter((d) => roleOf(d, ctx) === lk);
      const f = String(input.filter || '').toLowerCase().trim();
      if (f) docs = docs.filter((d) => `${d.title} ${d.section} ${ctx.projectNames.get(d.projectId) || ''} ${ctx.library.all.get(d.id)?.standardName || ''}`.toLowerCase().includes(f));
      ctx.events.push({ type: 'list', count: docs.length });
      docs.slice(0, 120).forEach((d) => ctx.seen.add(d.id));
      const rows = docs.slice(0, 120).map((d) => `${label(d, chat, ctx)} ${d.pages} pages`);
      return { text: rows.length ? `${docs.length} document(s):\n${rows.join('\n')}` : 'No documents found.' };
    }

    if (block.name === 'search_history') {
      const query = String(input.query || '').trim();
      if (!query) return { text: 'Error: query is empty.', error: true };
      const type = HISTORY_TYPES.includes(input.type) ? input.type : null;
      const limit = Math.min(8, Math.max(1, Number(input.limit) || 5));
      const hits = await searchHistory(query, { type, excludeChatId: chat.id, limit });
      ctx.events.push({ type: 'history', query, hits: hits.length });
      if (!hits.length) return { text: `No earlier history matched "${query}". Do not mention history in your answer.` };
      const lines = [`${hits.length} earlier item(s) for "${query}". These are precedent from other work, not requirements:`, ''];
      for (const { entry: e } of hits) {
        const status = e.outcomeStatus ? STATUS_LABEL[e.outcomeStatus] : 'not recorded';
        lines.push(`[history ${e.id} | ${TYPE_LABEL[e.type]} | ${e.projectName}${e.projectId === chat.projectId ? ' (this project)' : ''} | ${dateOf(e.createdAt)} | outcome: ${status}]`);
        lines.push(`Title: ${e.title}`);
        if (e.question && e.question !== e.title) lines.push(`Asked: ${noRefs(e.question).slice(0, 500)}`);
        lines.push(`Result at the time: ${noRefs(e.answer).replace(/\s+/g, ' ').slice(0, 800)}`);
        if (e.outcome) lines.push(`Recorded outcome: ${e.outcome}`);
        lines.push('');
      }
      return { text: lines.join('\n') };
    }

    return { text: `Error: unknown tool ${block.name}`, error: true };
  } catch (e) {
    console.error('tool error', block.name, e);
    return { text: `Error while running ${block.name}: ${e.message}`, error: true };
  }
}

const REF = /\[ref:([0-9a-f]{8}):(\d+)\]/g;

function extractSources(text, seen, docById) {
  const out = [];
  const have = new Set();
  for (const m of text.matchAll(REF)) {
    const key = `${m[1]}:${m[2]}`;
    if (have.has(key) || !seen.has(m[1]) || !docById.has(m[1])) continue;
    have.add(key);
    out.push({ docId: m[1], page: Number(m[2]) });
  }
  return out;
}

/** Remove the <meta>{...}</meta> line the report modes end with; returns the parsed JSON (or null). */
export function takeMeta(answer) {
  let meta = null;
  const cleaned = answer.replace(/<meta>\s*([\s\S]*?)\s*<\/meta>/gi, (_, body) => {
    try { meta = JSON.parse(body); } catch { /* ignore a malformed line */ }
    return '';
  });
  return { answer: cleaned.trim(), meta: meta && typeof meta === 'object' ? meta : null };
}

function historyMessages(chat) {
  return chat.messages
    .filter((m) => m.text)
    .slice(-HISTORY_LIMIT)
    .map((m) => ({ role: m.role, content: m.text }));
}

const ENTRY_TYPE = { chat: 'question', submittal_review: 'submittal_review', rfi: 'rfi', conflict_scan: 'conflict_scan' };

/** Log the finished answer to the company history. Never throws: history must not break answering. */
async function logHistory(chat, message, userText, meta, docById, subject) {
  try {
    const mode = chat.mode || 'chat';
    const firstAnswer = chat.messages.filter((m) => m.role === 'assistant').length === 1;
    if (mode === 'chat' ? !(message.events || []).some((e) => e.type === 'search' || e.type === 'read') : !(meta || firstAnswer)) return null;
    const project = await getProject(chat.projectId);
    if (!project) return null;
    const sections = [
      ...message.sources.map((s) => docById.get(s.docId)?.section),
      ...(Array.isArray(meta?.sections) ? meta.sections.map(String) : []),
    ];
    const subjectLine = String(meta?.subject || '').replace(/\s+/g, ' ').trim();
    const title =
      mode === 'submittal_review' ? `Submittal review: ${subject?.title || 'submittal'}`
      : mode === 'rfi' ? `RFI: ${subjectLine || userText}`
      : mode === 'conflict_scan' ? `Conflict scan: ${userText.replace(/^.*?focus:\s*/i, '').slice(0, 100) || project.name}`
      : userText;
    const entry = makeEntry({
      type: ENTRY_TYPE[mode], chat, project, question: userText, answer: message.text, sources: message.sources, sections, title,
      flags: {
        ...(Number.isFinite(Number(meta?.conflicts)) && meta?.conflicts !== undefined ? { conflicts: Number(meta.conflicts) } : {}),
        ...(['ready', 'fix', 'hold'].includes(meta?.verdict) ? { verdict: meta.verdict } : {}),
        ...(subject ? { submittalId: subject.id } : {}),
      },
    });
    await addEntry(entry, { actor: { id: chat.userId, displayName: chat.userName }, project });
    return entry.id;
  } catch (e) {
    console.error('history log failed', e);
    return null;
  }
}

/**
 * Start a new turn (text given) or continue the pending one (text omitted).
 * Returns { done, events, message? }
 */
export async function advanceTurn(chat, { text } = {}) {
  const mode = MODES.includes(chat.mode) ? chat.mode : 'chat';
  if (text) {
    const userMsg = { id: newId(), role: 'user', text: text.slice(0, 8000), ts: Date.now() };
    const history = historyMessages(chat);
    chat.messages.push(userMsg);
    if (mode === 'chat' && chat.messages.filter((m) => m.role === 'user').length === 1) chat.title = text.replace(/\s+/g, ' ').slice(0, 70);
    chat.startText = null;
    chat.pending = {
      api: [...history, { role: 'user', content: userMsg.text }],
      round: 0,
      events: [],
      seen: [],
      parts: [],
      continues: 0,
      usage: { input: 0, output: 0 },
      startedAt: Date.now(),
    };
    // Save now so a failed Claude call can be retried without losing the question.
    await saveChat(chat);
  }
  if (!chat.pending) return { done: true, events: [], message: null };

  const pending = chat.pending;
  const projectNames = new Map((await listProjects()).map((p) => [p.id, p.name]));
  const allDocs = await listDocs({ readyOnly: true });
  const docById = new Map(allDocs.map((d) => [d.id, d]));
  let subject = null;
  if (chat.subjectDocId) {
    const d = await getDoc(chat.subjectDocId);
    if (d && d.status === 'ready' && d.projectId === chat.projectId && !isSpec(d)) subject = d;
  }
  const library = await loadLibraryContext(chat);
  const ctx = { events: [], seen: new Set(pending.seen), projectNames, subject, library };

  const model = CHAT_MODELS[chat.model] ? chat.model : defaultChatModel();
  const rounds = maxRounds(chat);
  const lastRound = pending.round >= rounds - 1;

  const system = [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }];
  const extra = modePrompt({ ...chat, mode }, subject);
  if (extra) system.push({ type: 'text', text: extra });
  const projectContext = projectContextText(library);
  if (projectContext) system.push({ type: 'text', text: projectContext });

  const body = {
    model,
    max_tokens: MAX_TOKENS,
    system,
    tools: toolsFor({ ...chat, mode }),
    messages: pending.api,
    output_config: { effort: chatEffort() },
  };
  if (lastRound) body.tool_choice = { type: 'none' };

  const resp = await callClaude(body);
  pending.round++;
  pending.usage.input += resp.usage?.input_tokens || 0;
  pending.usage.output += resp.usage?.output_tokens || 0;

  // Keep the assistant turn exactly as returned (including any thinking blocks).
  pending.api.push({ role: 'assistant', content: resp.content });
  const toolUses = (resp.content || []).filter((b) => b.type === 'tool_use');

  if (toolUses.length && resp.stop_reason !== 'refusal') {
    const results = await Promise.all(toolUses.map((b) => runTool(b, chat, ctx)));
    const blocks = toolUses.map((b, i) => ({
      type: 'tool_result',
      tool_use_id: b.id,
      content: results[i].text,
      ...(results[i].error ? { is_error: true } : {}),
    }));
    if (pending.round >= rounds - 1) {
      blocks.push({ type: 'text', text: 'Search budget used up. Write the best answer you can from what you found, cite it, and say what you could not confirm.' });
    }
    pending.api.push({ role: 'user', content: blocks });
    pending.events.push(...ctx.events);
    pending.seen = [...ctx.seen];
    await saveChat(chat);
    return { done: false, events: ctx.events };
  }

  // Text answer (possibly cut off by the per-call token limit).
  const segment = (resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  pending.parts = pending.parts || [];
  pending.parts.push(segment);

  // Long reports: a single call must stay well inside the function time limit, so when a call stops
  // at the token limit, ask for the rest in a follow-up call and join the pieces.
  if (resp.stop_reason === 'max_tokens' && segment.trim() && (pending.continues || 0) < MAX_CONTINUES) {
    pending.continues = (pending.continues || 0) + 1;
    pending.api[pending.api.length - 1] = { role: 'assistant', content: segment };
    pending.api.push({ role: 'user', content: 'Continue exactly where you stopped. Do not repeat anything you already wrote.' });
    pending.events.push(...ctx.events);
    pending.seen = [...ctx.seen];
    await saveChat(chat);
    return { done: false, events: ctx.events };
  }

  // Final answer
  let answer = pending.parts.join('').trim();
  if (resp.stop_reason === 'refusal') answer = answer || 'Claude declined to answer this request.';
  if (resp.stop_reason === 'max_tokens') answer += '\n\n_(The answer was cut off. Ask me to continue or narrow the question.)_';
  if (!answer) answer = 'I could not produce an answer. Please try rephrasing the question.';
  const taken = takeMeta(answer);
  answer = taken.answer || answer;

  const userText = [...chat.messages].reverse().find((m) => m.role === 'user')?.text || '';
  const message = {
    id: newId(),
    role: 'assistant',
    text: answer,
    sources: extractSources(answer, ctx.seen, docById),
    events: [...pending.events, ...ctx.events],
    model,
    usage: pending.usage,
    ts: Date.now(),
  };
  chat.messages.push(message);
  chat.pending = null;
  if (mode === 'rfi' && taken.meta?.subject && chat.messages.filter((m) => m.role === 'assistant').length === 1) {
    chat.title = `RFI: ${String(taken.meta.subject).replace(/\s+/g, ' ').trim()}`.slice(0, 70);
  }
  const historyId = await logHistory(chat, message, userText, taken.meta, docById, subject);
  if (historyId) message.historyId = historyId;
  if (taken.meta) message.meta = taken.meta;
  await saveChat(chat);
  return { done: true, events: ctx.events, message };
}
