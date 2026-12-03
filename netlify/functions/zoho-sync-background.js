'use strict';
/**
 * Background function (the "-background" name gives it up to 15 minutes): pulls the latest
 * Zoho Books data into Netlify Blobs. Started by the hourly scheduled function at 6 AM, or by
 * an admin clicking the sync pill. A long first load stops after ~13 minutes and starts the
 * next run itself, continuing where it left off.
 */
process.env.SERVERLESS = 'true';
process.env.STORAGE = process.env.STORAGE || 'netlify';
process.env.DATA_DIR = process.env.DATA_DIR || '/tmp/sales-dashboard';

const { connectLambda } = require('@netlify/blobs');
const { runSync } = require('../../server/run-sync');
const { Store } = require('../../server/sync');
const { validSyncKey, startSync } = require('../../server/sync-trigger');

const MAX_CHAIN = 12; // safety stop for a first load: 12 runs x 13 min

exports.handler = async (event) => {
  const headers = Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  if (!validSyncKey(headers['x-sync-key'])) return { statusCode: 403, body: 'Forbidden' };
  if (process.env.STORAGE === 'netlify') connectLambda(event);

  const store = await new Store().load();
  const result = await runSync({ store, budgetSec: Number(process.env.SYNC_TIME_BUDGET_SEC || 780) });
  console.log(`[sync] ${result.ok ? 'ok' : 'failed'}: ${result.message}`);

  // First load not finished yet: keep going right away.
  const chain = (result.state.chain || 0) + 1;
  if (result.ok && result.partial && chain < MAX_CHAIN) {
    const base = process.env.URL || process.env.SITE_URL;
    await startSync(base, (st) => store.backend.writeKey('sync-state', { ...st, chain }), result.state, 'continuing the first load')
      .catch((err) => console.error(`[sync] couldn't continue: ${err.message}`));
  } else if (result.state.chain) {
    await store.backend.writeKey('sync-state', { ...result.state, chain: 0 });
  }
  return { statusCode: 200, body: 'done' };
};
