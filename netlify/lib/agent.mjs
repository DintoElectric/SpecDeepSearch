// The "deep search" loop. Each call to advanceTurn() performs ONE round:
//   Claude call -> run any search/read tools it asked for -> save progress.
// The browser keeps calling until the turn is done. Doing it one round per request keeps
// every request well inside Netlify's synchronous function time limit.
import { callClaude, CHAT_MODELS, chatEffort, defaultChatModel } from './claude.mjs';
import { kindOf, listDocs, listProjects, loadBundles, loadIndex, saveChat } from './data.mjs';
import { excerpt, searchBundles } from './search.mjs';
import { newId } from './http.mjs';

export const MAX_ROUNDS = 8; // Claude calls per question (the last one must be the answer)
const HISTORY_LIMIT = 16;

const SYSTEM = `You are Spec Deep Search, a research assistant for an electrical contracting company. You answer questions about construction specifications (CSI Divisions 26, 27, 28 and related owner design standards) using ONLY text returned by your tools.

How to work
- Always search before answering. Plan several queries: product or category terms, CSI section numbers, synonyms (for example "pull box" / "junction box", "gauge" / "thickness"), and the exact values you expect to find.
- Use read_pages when a hit is relevant but cut off, or when you need a whole table, list or PART (for example "PART 2 - PRODUCTS").
- Documents come in two kinds. PROJECT SPEC = the specifications for the job itself (what the contractor must build to). OTHER SPEC = reference material uploaded alongside it, such as an owner's design standards, company standards or guidelines. Every tool result labels each document with its kind. When asked what the project requires, answer from project specs and use other specs only as labeled reference. When asked about a standard, guideline or "other spec", answer from other specs. Never present an other spec as a project requirement or the reverse, and always say which kind each cited source is.
- Search this project's documents first. When the company archive is enabled, documents from other projects can also be found; their results are labeled with the project name. Treat those as precedent or reference, not as requirements of this project, and say so.
- For comparisons (other spec / owner standard vs. project spec, or two sections) search each side separately, using the kind filter, then report where they agree, conflict, or where one is silent. Say "not found" only after at least two differently worded searches.

Answer format
- Lead with the direct answer, then the supporting detail. Use short bullets or a table for comparisons. Keep it concise.
- Quote exact values (sizes, gauges, percentages, voltages, NEMA/UL/NFPA references) as written, and cite every factual claim.
- Cite with [ref:DOCID:PAGE] immediately after the claim, using the 8-character document id and page number shown in tool results, for example [ref:3fa91c2e:12]. One page per bracket; use several brackets for several pages. Never invent ids or pages.
- Some documents were scanned and transcribed by OCR. If a critical number looks ambiguous, say so and tell the user to verify it on the cited page.
- If documents conflict, point out the conflict and what each says; do not silently pick one.
- You are not the engineer of record. State what the spec says and flag where the user should confirm with the design team or an RFI.`;

const TOOLS = [
  {
    name: 'search_specs',
    description:
      'Keyword search across specification pages. Returns the best-matching passages with document id, title, page number and project. Call it several times with different wording. Section numbers such as "26 05 33" work as the query or in the section filter.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search words, e.g. "pull box steel gauge" or "voltage drop feeders branch circuits".' },
        section: { type: 'string', description: 'Optional CSI section filter such as "26 05 33"; limits results to documents whose title or section matches.' },
        scope: { type: 'string', enum: ['project', 'all'], description: '"project" = this project only. "all" = also the company archive (only if enabled for this chat). Default "all" when the archive is enabled.' },
        kind: { type: 'string', enum: ['project', 'other', 'any'], description: '"project" = project specs only, "other" = other specs (owner standards, guidelines, reference) only, "any" = both (default).' },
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
    description: 'List the documents available to search (id, title, section, pages, project). Use it to see what is in the library or to find a document id.',
    input_schema: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Optional words to filter by title, section or project name.' },
        scope: { type: 'string', enum: ['project', 'all'] },
        kind: { type: 'string', enum: ['project', 'other', 'any'], description: 'Limit to project specs or other specs. Default "any".' },
      },
    },
  },
];

const digits = (s) => String(s || '').replace(/\D/g, '');

async function scopeDocs(chat, requested) {
  const useAll = chat.useArchive && requested !== 'project';
  const docs = await listDocs({ projectId: useAll ? null : chat.projectId, readyOnly: true });
  return { docs, useAll };
}

const KIND_LABEL = { project: 'PROJECT SPEC', other: 'OTHER SPEC' };
const wantKind = (k) => (k === 'project' || k === 'other' ? k : null);

function label(doc, chat, projectNames) {
  const where = doc.projectId === chat.projectId ? 'this project' : `archive: ${projectNames.get(doc.projectId) || 'other project'}`;
  return `[doc ${doc.id} | ${KIND_LABEL[kindOf(doc)]} | ${doc.title}${doc.section ? ` (${doc.section})` : ''} | ${where}]`;
}

async function runTool(block, chat, ctx) {
  const input = block.input || {};
  try {
    if (block.name === 'search_specs') {
      const query = String(input.query || '').trim();
      if (!query) return { text: 'Error: query is empty.', error: true };
      let { docs, useAll } = await scopeDocs(chat, input.scope);
      const kind = wantKind(input.kind);
      if (kind) docs = docs.filter((d) => kindOf(d) === kind);
      if (input.section) {
        const want = digits(input.section);
        const words = String(input.section).toLowerCase();
        docs = docs.filter((d) => (want && digits(`${d.section} ${d.title} ${d.filename}`).includes(want)) || `${d.title} ${d.filename}`.toLowerCase().includes(words));
      }
      if (!docs.length) {
        ctx.events.push({ type: 'search', query, scope: useAll ? 'all' : 'project', kind, hits: 0 });
        return { text: kind ? `No ${KIND_LABEL[kind].toLowerCase()}s are available in that scope. Try kind "any", or ask the user to upload them.` : 'No documents are available in that scope. Ask the user to upload specifications.' };
      }
      const bundles = await loadBundles(docs);
      const k = Math.min(15, Math.max(1, Number(input.limit) || 8));
      const hits = searchBundles(bundles, query, { k, boostProjectId: chat.projectId });
      ctx.events.push({ type: 'search', query, scope: useAll ? 'all' : 'project', kind, hits: hits.length });
      if (!hits.length) return { text: `No passages matched "${query}" in ${docs.length} document(s). Try different words, synonyms or a section number.` };
      const lines = [`${hits.length} passage(s) for "${query}" across ${docs.length} document(s):`, ''];
      for (const h of hits) {
        ctx.seen.add(h.doc.id);
        lines.push(`${label(h.doc, chat, ctx.projectNames)} page ${h.p}`);
        lines.push(excerpt(h.text, query, 900));
        lines.push('');
      }
      return { text: lines.join('\n') };
    }

    if (block.name === 'read_pages') {
      const { docs } = await scopeDocs(chat, 'all');
      const doc = docs.find((d) => d.id === String(input.document_id || '').trim());
      if (!doc) return { text: 'Error: no such document id in this scope. Use an id from search results or list_documents.', error: true };
      const ix = await loadIndex(doc);
      const start = Math.max(1, Math.floor(Number(input.start_page) || 1));
      const end = Math.min(start + 3, Math.floor(Number(input.end_page) || start), doc.pages || start);
      ctx.seen.add(doc.id);
      ctx.events.push({ type: 'read', doc: doc.title, pages: start === end ? `${start}` : `${start}-${end}` });
      const out = [];
      for (let p = start; p <= end; p++) {
        const page = ix?.pages.find((x) => x.p === p);
        out.push(`${label(doc, chat, ctx.projectNames)} page ${p}\n${page ? page.text.slice(0, 7000) : '(no text on this page)'}`);
      }
      return { text: out.join('\n\n') };
    }

    if (block.name === 'list_documents') {
      let { docs } = await scopeDocs(chat, input.scope);
      const lk = wantKind(input.kind);
      if (lk) docs = docs.filter((d) => kindOf(d) === lk);
      const f = String(input.filter || '').toLowerCase().trim();
      if (f) docs = docs.filter((d) => `${d.title} ${d.section} ${ctx.projectNames.get(d.projectId) || ''}`.toLowerCase().includes(f));
      ctx.events.push({ type: 'list', count: docs.length });
      docs.slice(0, 120).forEach((d) => ctx.seen.add(d.id));
      const rows = docs.slice(0, 120).map((d) => `${label(d, chat, ctx.projectNames)} ${d.pages} pages`);
      return { text: rows.length ? `${docs.length} document(s):\n${rows.join('\n')}` : 'No documents found.' };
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

function historyMessages(chat) {
  return chat.messages
    .filter((m) => m.text)
    .slice(-HISTORY_LIMIT)
    .map((m) => ({ role: m.role, content: m.text }));
}

/**
 * Start a new turn (text given) or continue the pending one (text omitted).
 * Returns { done, events, message? }
 */
export async function advanceTurn(chat, { text } = {}) {
  if (text) {
    const userMsg = { id: newId(), role: 'user', text: text.slice(0, 8000), ts: Date.now() };
    const history = historyMessages(chat);
    chat.messages.push(userMsg);
    if (chat.messages.filter((m) => m.role === 'user').length === 1) chat.title = text.replace(/\s+/g, ' ').slice(0, 70);
    chat.pending = {
      api: [...history, { role: 'user', content: userMsg.text }],
      round: 0,
      events: [],
      seen: [],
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
  const ctx = { events: [], seen: new Set(pending.seen), projectNames };

  const model = CHAT_MODELS[chat.model] ? chat.model : defaultChatModel();
  const lastRound = pending.round >= MAX_ROUNDS - 1;

  const body = {
    model,
    max_tokens: 8000,
    system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
    tools: TOOLS,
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
    if (pending.round >= MAX_ROUNDS - 1) {
      blocks.push({ type: 'text', text: 'Search budget used up. Write the best answer you can from what you found, cite it, and say what you could not confirm.' });
    }
    pending.api.push({ role: 'user', content: blocks });
    pending.events.push(...ctx.events);
    pending.seen = [...ctx.seen];
    await saveChat(chat);
    return { done: false, events: ctx.events };
  }

  // Final answer
  let answer = (resp.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
  if (resp.stop_reason === 'refusal') answer = answer || 'Claude declined to answer this request.';
  if (resp.stop_reason === 'max_tokens') answer += '\n\n_(The answer was cut off. Ask me to continue or narrow the question.)_';
  if (!answer) answer = 'I could not produce an answer. Please try rephrasing the question.';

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
  await saveChat(chat);
  return { done: true, events: ctx.events, message };
}
