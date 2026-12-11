// Scheduled function (Netlify runs it every hour on the published site). Catches up anything that did not reach the
// Dinto Technologies Hub when it happened: a document or chat the Hub could not take at the time, an answer cut off when
// the request ended, a removal that did not go through. Does nothing when the Hub is not switched on, and little when
// everything is already there.
import { syncChats } from '../lib/hub-chats.mjs';
import { syncDocuments } from '../lib/hub-docs.mjs';

export const config = { schedule: '@hourly' };

export default async () => {
  try {
    const docs = await syncDocuments({ budgetMs: 14000 });
    const chats = await syncChats({ budgetMs: 8000 });
    console.log(`Hub catch-up: documents sent ${docs.sent}, skipped ${docs.skipped}, refused ${docs.refused}, removed ${docs.removed}, left ${docs.left}${docs.error ? ` (${docs.error})` : ''}; chats sent ${chats.sent}, skipped ${chats.skipped}, left ${chats.left}.`);
  } catch (e) {
    console.log(`Hub catch-up failed: ${e?.message || e}`);
  }
};
