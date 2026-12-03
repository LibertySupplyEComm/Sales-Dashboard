#!/usr/bin/env node
'use strict';
/**
 * Run one Zoho -> dashboard sync and exit.
 *   node scripts/sync-once.js            sync now (fails with exit 1 on error)
 *   node scripts/sync-once.js --build    as part of the Netlify build: never fails the build,
 *                                        skips quietly until Zoho is connected, and stops after
 *                                        SYNC_TIME_BUDGET_SEC (default 12 min) so a long first
 *                                        load continues in the next run instead of timing out.
 *   node scripts/sync-once.js --if-due   only if it's past 6 AM (TIME_ZONE) and we haven't synced today
 *
 * The hosted site's scheduled function (netlify/functions/scheduled-sync.mjs) starts a build
 * every morning, and again each hour while a first load is still in progress.
 */
const config = require('../server/config');
const { Store, Syncer } = require('../server/sync');
const { ZohoClient } = require('../server/zoho');
const { resolveRefreshToken } = require('../server/zoho-auth');
const { todayIn } = require('../server/metrics');

const BUILD = process.argv.includes('--build');
const DAILY_AT = process.env.SYNC_DAILY_AT || '06:00';
const BUDGET_SEC = Number(process.env.SYNC_TIME_BUDGET_SEC || (BUILD ? 720 : 0));
const fmt = (opts) => new Intl.DateTimeFormat('en-CA', { timeZone: config.timeZone, ...opts });

async function writeState(store, extra = {}) {
  const prev = (await store.backend.readKey('sync-state')) || {};
  await store.backend.writeKey('sync-state', {
    ...prev,
    lastSync: store.data.lastSync,
    partial: store.data.partial || null,
    lastError: store.data.lastError || null,
    finishedAt: new Date().toISOString(),
    ...extra,
  });
}

async function main() {
  if (BUILD && config.demoMode) { console.log('[sync] demo mode - skipping Zoho sync'); return; }
  if (BUILD && (!config.zoho.clientId || !config.zoho.clientSecret)) {
    console.log('[sync] Zoho is not connected yet (ZOHO_CLIENT_ID / ZOHO_CLIENT_SECRET not set) - skipping sync');
    return;
  }
  const store = await new Store().load();
  console.log(`[sync] storage=${store.backend.kind}, last sync ${store.data.lastSync || 'never'}`);

  if (process.argv.includes('--if-due')) {
    const now = fmt({ hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    const lastDay = store.data.lastSync ? fmt({ year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(store.data.lastSync)) : null;
    if (now < DAILY_AT || lastDay === todayIn()) {
      console.log(`[sync] not due (local time ${now}, last synced ${lastDay || 'never'}) - skipping`);
      return;
    }
  }

  let syncer;
  try {
    const refreshToken = await resolveRefreshToken(store.backend);
    const deadline = BUDGET_SEC > 0 ? Date.now() + BUDGET_SEC * 1000 : Infinity;
    syncer = new Syncer(new ZohoClient({ ...config.zoho, refreshToken }), store, { deadline });
  } catch (err) {
    store.data.lastError = { message: err.message, at: new Date().toISOString() };
    await writeState(store);
    if (store.data.lastSync) await store.save(); // keep the error visible on the dashboard
    throw err;
  }

  const timer = setInterval(() => {
    const s = syncer.status;
    console.log(`[sync] ${s.message}${s.progress ? ` ${s.progress.done}/${s.progress.total}` : ''}`);
  }, 15000);
  store.data.lastError = null;
  await syncer.sync();
  clearInterval(timer);

  if (syncer.status.state === 'error') {
    store.data.lastError = { message: syncer.status.lastError, at: new Date().toISOString() };
    await store.save();
    await writeState(store);
    throw new Error(syncer.status.lastError);
  }
  await writeState(store);
  console.log(`[sync] ${syncer.status.message}. Data as of ${store.data.lastSync}`);
}

main().catch((err) => {
  console.error(`[sync] FAILED: ${err.message}`);
  // In a build, a Zoho problem shouldn't stop the site from deploying: the dashboard keeps
  // the last good data and shows the error.
  process.exit(BUILD ? 0 : 1);
});
