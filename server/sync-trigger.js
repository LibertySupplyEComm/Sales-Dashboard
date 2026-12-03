'use strict';
/**
 * Hosted site: decides when to run a Zoho sync, and starts one by calling the site's
 * background function (which may run up to 15 minutes). Shared by the hourly scheduled
 * function and the admin "sync now" button. Syncing this way doesn't deploy the site, so it
 * doesn't use Netlify's per-deploy credits.
 */
const crypto = require('crypto');

const HOUR = 60 * 60 * 1000;

function localParts(date, timeZone) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  return { day, hhmm };
}

/**
 * Is a sync run in progress? A run is started (triggeredAt), reports in when it begins
 * (startedAt) and when it ends (finishedAt), and lasts at most 15 minutes (plus a 65-second
 * pause when continuing a first load). A start that never reported in within 3 minutes failed.
 */
function isRunning(state, now = new Date()) {
  const t = Date.parse(state.triggeredAt);
  if (!t || Date.parse(state.finishedAt) > t) return false;
  const age = now - t;
  if (age > 17 * 60 * 1000) return false;
  const started = Date.parse(state.startedAt) >= t - 5000;
  return started || age < 3 * 60 * 1000;
}

/** state = the "sync-state" document written by server/run-sync.js. */
function shouldTrigger(state, now, { timeZone = 'America/New_York', dailyAt = '06:00' } = {}) {
  const since = (iso) => (iso ? now - Date.parse(iso) : Infinity);
  if (isRunning(state, now)) return { trigger: false, reason: 'a sync is already running' };
  if (state.lastError && since(state.finishedAt) < 6 * HOUR) {
    return { trigger: false, reason: 'the last attempt failed; retrying within 6 hours' };
  }
  if (!state.lastSync) return { trigger: true, reason: 'first load' };
  if (state.partial) return { trigger: true, reason: 'continuing the first load' };
  const t = localParts(now, timeZone);
  if (t.hhmm >= dailyAt && localParts(new Date(state.lastSync), timeZone).day !== t.day) {
    return { trigger: true, reason: 'morning refresh' };
  }
  return { trigger: false, reason: 'already up to date today' };
}

/** Shared secret so only the site itself can start the background sync. */
function syncKey(env = process.env) {
  // Only use values every function type sees (SITE_ID isn't set in the newer format).
  return crypto.createHash('sha256').update(`sales-dashboard-sync:${env.ZOHO_CLIENT_SECRET || ''}`).digest('hex');
}

function validSyncKey(given, env = process.env) {
  const want = Buffer.from(syncKey(env));
  const got = Buffer.from(String(given || ''));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/**
 * Start the background sync. saveState(obj) persists the "sync-state" document.
 * baseUrl: the site's URL (Netlify sets URL in functions).
 */
async function startSync(baseUrl, saveState, state, reason = 'sync', { chained = false } = {}) {
  if (!baseUrl) throw new Error('Site URL unknown: set SITE_URL');
  await saveState({ ...state, triggeredAt: new Date().toISOString(), triggerReason: reason });
  const headers = { 'x-sync-key': syncKey() };
  if (chained) headers['x-sync-chain'] = '1';
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/.netlify/functions/zoho-sync-background`, { method: 'POST', headers });
  if (!res.ok) throw new Error(`Starting the sync failed: HTTP ${res.status}`);
}

module.exports = { shouldTrigger, isRunning, startSync, syncKey, validSyncKey };
