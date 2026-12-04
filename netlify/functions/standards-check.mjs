// Scheduled function (Netlify runs it once a day on the published site).
// It only does work for standards whose check is due (default: every 90 days, set per standard on the Library page),
// so most days it finishes immediately. Findings raise an alert in the app; nothing is changed automatically.
import { listStandards } from '../lib/data.mjs';
import { flushFeed } from '../lib/feed.mjs';
import { isDue, runCheck } from '../lib/standards-check.mjs';

export const config = { schedule: '@daily' };

export default async () => {
  const ran = [];
  try {
    for (const std of await listStandards()) {
      if (!isDue(std)) continue;
      try {
        const r = await runCheck(std.id, { by: 'auto' });
        ran.push(`${std.name}: ${r.result}${r.error ? ` (${r.error})` : ''}`);
      } catch (e) {
        ran.push(`${std.name}: failed (${e?.message || e})`);
      }
    }
  } finally {
    await flushFeed();
  }
  console.log(ran.length ? `Standards update check: ${ran.join(' | ')}` : 'Standards update check: nothing due.');
};
