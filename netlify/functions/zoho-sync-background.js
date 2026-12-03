'use strict';
/**
 * Background function (the "-background" name gives it up to 15 minutes): pulls the latest
 * Zoho Books data into Netlify Blobs. Started by the website API (the hourly 6 AM check, or an
 * admin clicking the sync pill). A long first load stops after ~13 minutes and starts the next
 * run itself, continuing where it left off. It records its progress and any failure in the
 * "sync-state" document, since function logs aren't otherwise visible.
 */
require('../../server/hosted-env');
// Lambda-style functions can't do strong-consistency reads (see api.js).
process.env.BLOBS_CONSISTENCY = process.env.BLOBS_CONSISTENCY || 'eventual';

const { connectLambda } = require('@netlify/blobs');
const { runSync } = require('../../server/run-sync');
const { Store } = require('../../server/sync');
const { validSyncKey, startSync } = require('../../server/sync-trigger');

const MAX_CHAIN = 12; // safety stop for a first load: 12 runs x 13 min
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.handler = async (event) => {
  if (process.env.STORAGE === 'netlify') connectLambda(event);
  const headers = Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const store = new Store();
  // This run's own copy of the sync-state document. Storage reads here can lag behind recent
  // writes, so after reading it once we only ever write our copy back.
  let state = {};
  try { state = (await store.backend.readKey('sync-state')) || {}; } catch (_) { /* start fresh */ }
  const note = async (fields) => {
    Object.assign(state, fields);
    try { await store.backend.writeKey('sync-state', state); } catch (err) { console.error('[sync] could not write sync-state:', err.message); }
  };
  if (!validSyncKey(headers['x-sync-key'])) {
    await note({ rejectedAt: new Date().toISOString() });
    return { statusCode: 403, body: 'Forbidden' };
  }
  const chained = headers['x-sync-chain'] === '1';
  const now = new Date().toISOString();
  // The request that started us may not be visible in our (lagging) read yet.
  const triggeredAt = Date.parse(state.triggeredAt) > (Date.parse(state.finishedAt) || 0) ? state.triggeredAt : now;
  await note({ triggeredAt, startedAt: now, running: { message: 'Starting', at: now } });

  let result;
  try {
    // Continuing a first load: give the previous run's save time to show up in storage
    // reads (they can lag up to ~60 seconds here).
    if (chained) await sleep(65 * 1000);
    await store.load();
    result = await runSync({ store, state, budgetSec: Number(process.env.SYNC_TIME_BUDGET_SEC || 720) });
  } catch (err) {
    console.error('[sync] crashed:', err);
    await note({ lastError: { message: `Sync crashed: ${err.message}`, at: new Date().toISOString() }, finishedAt: new Date().toISOString(), running: null });
    return { statusCode: 500, body: 'failed' };
  }
  console.log(`[sync] ${result.ok ? 'ok' : 'failed'}: ${result.message}`);

  // First load not finished yet: keep going right away.
  const chain = (result.state.chain || 0) + 1;
  if (result.ok && result.partial && chain < MAX_CHAIN) {
    const base = process.env.URL || process.env.SITE_URL;
    await startSync(base, (st) => store.backend.writeKey('sync-state', { ...st, chain }), result.state, 'continuing the first load', { chained: true })
      .catch((err) => console.error(`[sync] couldn't continue: ${err.message}`));
  } else if (result.state.chain) {
    await store.backend.writeKey('sync-state', { ...result.state, chain: 0 });
  }
  return { statusCode: 200, body: 'done' };
};
