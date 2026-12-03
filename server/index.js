'use strict';
/**
 * Long-running server (your own machine / a VPS). Syncs from Zoho once a day at
 * SYNC_DAILY_AT (default 06:00 local time), and admins can trigger a sync any time.
 * For the hosted version see netlify/functions/api.js.
 */
const config = require('./config');
const auth = require('./auth');
const { Store, Syncer } = require('./sync');
const { ZohoClient } = require('./zoho');
const { todayIn } = require('./metrics');
const { createApp } = require('./app');

function localDate(iso, tz = config.timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}
function localHHMM(tz = config.timeZone) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
}

async function main() {
  const store = new Store();
  let syncer = null;

  if (config.demoMode) {
    const { generateDemoData } = require('./demo');
    store.replaceAll(generateDemoData(config.sync.startDate));
    if (!auth.loadUsers().length) {
      auth.upsertUser({ username: 'sales', password: 'demo', name: 'Sales Team', role: 'admin' });
      auth.upsertUser({ username: 'dom', password: 'demo', name: 'Dom Pedota', role: 'rep', salesperson_name: 'Dom Pedota' });
      console.log('[demo] created demo logins: sales / demo (whole business) and dom / demo (Dom only)');
    }
    console.log('[demo] DEMO MODE - showing generated sample data, not Zoho.');
  } else {
    await store.load();
    syncer = new Syncer(new ZohoClient(), store);
    if (config.sync.dailyAt) {
      // Sync now if we've never synced; then once a day at the set time.
      // After a failed attempt, wait 30 minutes before retrying.
      let lastAttempt = 0;
      const due = () => Date.now() - lastAttempt > 30 * 60 * 1000 && (!store.data.lastSync
        || (localHHMM() >= config.sync.dailyAt && localDate(store.data.lastSync) !== todayIn()));
      const tick = () => { if (due() && !syncer.running) { lastAttempt = Date.now(); syncer.sync(); } };
      tick();
      setInterval(tick, 60 * 1000);
      console.log(`[sync] daily at ${config.sync.dailyAt} (${config.timeZone})`);
    } else {
      syncer.sync();
      setInterval(() => syncer.sync(), config.sync.intervalMinutes * 60 * 1000);
    }
    if (!auth.loadUsers().length) console.warn('[auth] No users yet. Set DASHBOARD_USER_1 (see README) or run: npm run add-user -- --username sales --role admin');
  }

  const syncStatus = () => (config.demoMode
    ? { state: 'demo', message: 'Demo data', lastSync: store.data.lastSync }
    : { ...syncer.status, lastSync: store.data.lastSync, canTrigger: true });

  const app = createApp({ store, syncStatus, triggerSync: syncer ? () => syncer.sync() : null });
  app.listen(config.port, () => console.log(`Sales dashboard running at http://localhost:${config.port}`));
}

main().catch((err) => { console.error(err); process.exit(1); });
