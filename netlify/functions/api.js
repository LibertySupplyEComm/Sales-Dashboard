'use strict';
/**
 * Netlify Function serving every /api/* route. Data is read from Netlify Blobs, where the
 * background sync function (zoho-sync-background.js) writes it. The hourly scheduled
 * function (scheduled-sync.mjs) starts that sync each morning; admins can also start it
 * with the sync pill.
 */
require('../../server/hosted-env');
// connectLambda() can't do strong-consistency reads; the data changes once a day, so a read
// that lags by up to a minute is fine here.
process.env.BLOBS_CONSISTENCY = process.env.BLOBS_CONSISTENCY || 'eventual';

const serverless = require('serverless-http');
const config = require('../../server/config');
const auth = require('../../server/auth');
const { Store } = require('../../server/sync');
const { createApp } = require('../../server/app');
const { startSync, shouldTrigger, isRunning, validSyncKey } = require('../../server/sync-trigger');
const { exchangeGrantCode, AUTH_KEY } = require('../../server/zoho-auth');

const store = new Store();
let loaded = false;
let lastCheck = 0;
let syncState = {};
let zohoLinked = false;

async function refresh(force = false) {
  if (!loaded) { await store.load(); loaded = true; }
  else if (force || Date.now() - lastCheck > (syncState.running ? 15 : 60) * 1000) await store.refreshIfChanged();
  else return;
  lastCheck = Date.now();
  syncState = (await store.backend.readKey('sync-state')) || {};
  zohoLinked = !!process.env.ZOHO_REFRESH_TOKEN || !!((await store.backend.readKey(AUTH_KEY)) || {}).refresh_token;
}

async function beforeData() {
  if (config.demoMode) return;
  try {
    await refresh();
  } catch (err) {
    if (!loaded) throw err;
    // Couldn't check for newer data: keep serving the copy we have.
    console.error('[api] refresh failed, serving cached data:', err.message);
    lastCheck = Date.now();
  }
}

if (config.demoMode) {
  const { generateDemoData } = require('../../server/demo');
  store.replaceAll(generateDemoData(config.sync.startDate));
  if (!auth.loadUsers().length) {
    auth.upsertUser({ username: 'sales', password: 'demo', name: 'Sales Team', role: 'admin' });
    auth.upsertUser({ username: 'dom', password: 'demo', name: 'Dom Pedota', role: 'rep', salesperson_name: 'Dom Pedota' });
  }
}


function syncStatus() {
  if (config.demoMode) return { state: 'demo', lastSync: store.data.lastSync };
  const running = isRunning(syncState);
  const lastError = syncState.lastError || store.data.lastError;
  let state = 'waiting';
  if (running) state = 'syncing';
  else if (lastError) state = 'error';
  else if (store.data.lastSync) state = 'scheduled';
  const live = running && syncState.running;
  return {
    state,
    message: running ? (live && live.message) || 'Updating from Zoho…' : '',
    progress: live && live.progress ? live.progress : null,
    startedAt: syncState.startedAt || null,
    rejectedAt: syncState.rejectedAt || null,
    lastSync: store.data.lastSync,
    lastError: lastError ? lastError.message : null,
    partial: store.data.partial || null,
    keysSet: !!(process.env.ZOHO_CLIENT_ID && process.env.ZOHO_CLIENT_SECRET),
    connected: zohoLinked,
    canTrigger: zohoLinked,
  };
}

let siteUrl = process.env.URL || process.env.SITE_URL;

const triggerSync = config.demoMode ? null : () => ({
  hosted: (async () => {
    await refresh(true);
    if (!zohoLinked) return; // nothing to sync until Zoho is connected
    if (syncStatus().state === 'syncing') return; // one at a time
    await startSync(siteUrl, (st) => store.backend.writeKey('sync-state', { ...st, chain: 0 }), syncState, 'sync now (dashboard)');
    syncState = (await store.backend.readKey('sync-state')) || {};
  })(),
});

// Admin pastes a one-time Zoho grant code into the dashboard; we swap it for a refresh
// token kept in the site's private storage, then start the first sync.
async function connectZoho(code) {
  if (!process.env.ZOHO_CLIENT_ID || !process.env.ZOHO_CLIENT_SECRET) {
    throw new Error('Zoho keys missing: add ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET in Netlify first');
  }
  const refreshToken = await exchangeGrantCode(code, config.zoho);
  await store.backend.writeKey(AUTH_KEY, { refresh_token: refreshToken, connected_at: new Date().toISOString(), via: 'dashboard' });
  zohoLinked = true;
  if (syncState.lastError) syncState = { ...syncState, lastError: null, finishedAt: syncState.finishedAt };
  await triggerSync().hosted;
}

// Called by the hourly scheduled function (scheduled-sync.js), which proves itself with the
// shared sync key: start the background sync if the 6 AM refresh (or a first load) is due.
async function scheduledCheck(key) {
  if (!validSyncKey(key)) return { status: 403, body: { error: 'Forbidden' } };
  await refresh(true);
  if (!zohoLinked) return { status: 200, body: { started: false, reason: 'Zoho is not connected yet' } };
  const decision = shouldTrigger(syncState, new Date(), { timeZone: config.timeZone, dailyAt: process.env.SYNC_DAILY_AT || '06:00' });
  if (decision.trigger) {
    await startSync(siteUrl, (st) => store.backend.writeKey('sync-state', { ...st, chain: 0 }), syncState, decision.reason);
  }
  return { status: 200, body: { started: decision.trigger, reason: decision.reason } };
}

const handle = serverless(createApp({
  store, syncStatus, triggerSync, beforeData, scheduledCheck: config.demoMode ? null : scheduledCheck, connectZoho: config.demoMode ? null : connectZoho,
}));

exports.handler = async (event, context) => {
  if (!siteUrl && event.headers && event.headers.host) siteUrl = `https://${event.headers.host}`;
  if (config.storage === 'netlify' && !config.demoMode) require('@netlify/blobs').connectLambda(event);
  return handle(event, context);
};
