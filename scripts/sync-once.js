#!/usr/bin/env node
'use strict';
/**
 * Run one Zoho -> dashboard sync and exit. Used by the daily GitHub Actions job.
 *   node scripts/sync-once.js            sync now
 *   node scripts/sync-once.js --if-due   only if it's past 6 AM (TIME_ZONE) and we haven't synced today
 */
const config = require('../server/config');
const { Store, Syncer } = require('../server/sync');
const { ZohoClient } = require('../server/zoho');
const { todayIn } = require('../server/metrics');

const DAILY_AT = process.env.SYNC_DAILY_AT || '06:00';
const fmt = (opts) => new Intl.DateTimeFormat('en-CA', { timeZone: config.timeZone, ...opts });

(async () => {
  if (!config.zoho.clientId || !config.zoho.clientSecret || !config.zoho.refreshToken) {
    throw new Error('Zoho credentials missing: set ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET and ZOHO_REFRESH_TOKEN');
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

  const syncer = new Syncer(new ZohoClient(), store);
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
    throw new Error(syncer.status.lastError);
  }
  console.log(`[sync] ${syncer.status.message}. Data as of ${store.data.lastSync}`);
})().catch((err) => { console.error(`[sync] FAILED: ${err.message}`); process.exit(1); });
