#!/usr/bin/env node
'use strict';
/**
 * Run one Zoho -> dashboard sync and exit (exit 1 on error).
 *   node scripts/sync-once.js            sync now
 *   node scripts/sync-once.js --if-due   only if it's past 6 AM (TIME_ZONE) and we haven't synced today
 * Set STORAGE=netlify plus NETLIFY_SITE_ID / NETLIFY_AUTH_TOKEN to sync the hosted site's data
 * from your own machine. The hosted site normally syncs itself (netlify/functions/).
 */
const config = require('../server/config');
const { Store } = require('../server/sync');
const { runSync } = require('../server/run-sync');
const { todayIn } = require('../server/metrics');

const DAILY_AT = process.env.SYNC_DAILY_AT || '06:00';
const fmt = (opts) => new Intl.DateTimeFormat('en-CA', { timeZone: config.timeZone, ...opts });

(async () => {
  const store = await new Store().load();
  if (process.argv.includes('--if-due')) {
    const now = fmt({ hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    const lastDay = store.data.lastSync ? fmt({ year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(store.data.lastSync)) : null;
    if (now < DAILY_AT || lastDay === todayIn()) {
      console.log(`[sync] not due (local time ${now}, last synced ${lastDay || 'never'}) - skipping`);
      return;
    }
  }
  const result = await runSync({ store, budgetSec: Number(process.env.SYNC_TIME_BUDGET_SEC || 0) });
  if (!result.ok) throw new Error(result.message);
})().catch((err) => { console.error(`[sync] FAILED: ${err.message}`); process.exit(1); });
