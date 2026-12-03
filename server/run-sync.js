'use strict';
/**
 * One Zoho -> dashboard sync run, shared by the CLI (scripts/sync-once.js) and the hosted
 * site's background function (netlify/functions/zoho-sync-background.js).
 * Records the outcome in the "sync-state" document so the site and the scheduler can see it.
 */
const config = require('./config');
const { Store, Syncer } = require('./sync');
const { ZohoClient } = require('./zoho');
const { resolveRefreshToken } = require('./zoho-auth');

/**
 * Write the "sync-state" document. With `local` (the caller's own copy of the state), that
 * copy is updated and written as-is; this avoids re-reading storage, whose reads can lag
 * behind recent writes on the hosted site and would drop fields like startedAt.
 */
async function writeState(store, extra = {}, local = null) {
  const prev = local || (await store.backend.readKey('sync-state')) || {};
  const state = {
    ...prev,
    lastSync: store.data.lastSync,
    partial: store.data.partial || null,
    lastError: store.data.lastError || null,
    finishedAt: new Date().toISOString(),
    running: null,
    ...extra,
  };
  if (local) { Object.keys(local).forEach((k) => delete local[k]); Object.assign(local, state); }
  await store.backend.writeKey('sync-state', state);
  return state;
}

/**
 * @param budgetSec  stop loading invoice details after this many seconds (0 = no limit);
 *                   the rest load on the next run
 * @param log        progress logger
 * @param state      optional: the caller's own copy of the sync-state document (see writeState)
 * @returns { ok, message, partial, state }
 */
async function runSync({ budgetSec = 0, log = console.log, store: given, state: local = null } = {}) {
  const store = given || await new Store().load();
  log(`[sync] storage=${store.backend.kind}, last sync ${store.data.lastSync || 'never'}`);

  let syncer;
  try {
    const refreshToken = await resolveRefreshToken(store.backend);
    const deadline = budgetSec > 0 ? Date.now() + budgetSec * 1000 : Infinity;
    syncer = new Syncer(new ZohoClient({ ...config.zoho, refreshToken }), store, { deadline });
  } catch (err) {
    store.data.lastError = { message: err.message, at: new Date().toISOString() };
    if (store.data.lastSync) await store.save(); // keep the error visible on the dashboard
    return { ok: false, message: err.message, state: await writeState(store, {}, local) };
  }

  // Report progress every 15s: to the log, and to the sync-state document so the site can
  // show "Syncing Zoho… 150/692" (and so a stuck run is visible without function logs).
  const timer = setInterval(() => {
    const s = syncer.status;
    log(`[sync] ${s.message}${s.progress ? ` ${s.progress.done}/${s.progress.total}` : ''}`);
    const running = { message: s.message, progress: s.progress, at: new Date().toISOString() };
    (local ? Promise.resolve(local) : store.backend.readKey('sync-state'))
      .then((prev) => {
        if (local) local.running = running;
        return store.backend.writeKey('sync-state', { ...(prev || {}), running });
      })
      .catch(() => {});
  }, 15000);
  store.data.lastError = null;
  try { await syncer.sync(); } finally { clearInterval(timer); }

  if (syncer.status.state === 'error') {
    store.data.lastError = { message: syncer.status.lastError, at: new Date().toISOString() };
    await store.save();
    return { ok: false, message: syncer.status.lastError, state: await writeState(store, {}, local) };
  }
  log(`[sync] ${syncer.status.message}. Data as of ${store.data.lastSync}`);
  return { ok: true, message: syncer.status.message, partial: store.data.partial, state: await writeState(store, {}, local) };
}

module.exports = { runSync, writeState };
