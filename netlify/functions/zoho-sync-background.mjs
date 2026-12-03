/**
 * Background function (the "-background" name gives it up to 15 minutes): pulls the latest
 * Zoho Books data into Netlify Blobs. Started by the hourly scheduled function at 6 AM, or by
 * an admin clicking the sync pill. A long first load stops after ~13 minutes and starts the
 * next run itself, continuing where it left off.
 */
import '../../server/hosted-env.js';
import runSyncMod from '../../server/run-sync.js';
import syncMod from '../../server/sync.js';
import triggerMod from '../../server/sync-trigger.js';

const { runSync } = runSyncMod;
const { Store } = syncMod;
const { validSyncKey, startSync } = triggerMod;

const MAX_CHAIN = 12; // safety stop for a first load: 12 runs x 13 min

export default async (req, context) => {
  const store = new Store();
  const note = async (fields) => {
    try {
      const prev = (await store.backend.readKey('sync-state')) || {};
      await store.backend.writeKey('sync-state', { ...prev, ...fields });
    } catch (err) { console.error('[sync] could not write sync-state:', err.message); }
  };
  if (!validSyncKey(req.headers.get('x-sync-key'))) {
    await note({ rejectedAt: new Date().toISOString() });
    return new Response('Forbidden', { status: 403 });
  }
  await note({ startedAt: new Date().toISOString(), running: { message: 'Starting', at: new Date().toISOString() } });

  let result;
  try {
    await store.load();
    result = await runSync({ store, budgetSec: Number(process.env.SYNC_TIME_BUDGET_SEC || 780) });
  } catch (err) {
    console.error('[sync] crashed:', err);
    await note({ lastError: { message: `Sync crashed: ${err.message}`, at: new Date().toISOString() }, finishedAt: new Date().toISOString(), running: null });
    return new Response('failed', { status: 500 });
  }
  console.log(`[sync] ${result.ok ? 'ok' : 'failed'}: ${result.message}`);

  // First load not finished yet: keep going right away.
  const chain = (result.state.chain || 0) + 1;
  if (result.ok && result.partial && chain < MAX_CHAIN) {
    const base = process.env.URL || process.env.SITE_URL || (context && context.site && context.site.url);
    await startSync(base, (st) => store.backend.writeKey('sync-state', { ...st, chain }), result.state, 'continuing the first load')
      .catch((err) => console.error(`[sync] couldn't continue: ${err.message}`));
  } else if (result.state.chain) {
    await store.backend.writeKey('sync-state', { ...result.state, chain: 0 });
  }
  return new Response('done');
};
