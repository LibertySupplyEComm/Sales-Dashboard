'use strict';
/**
 * Netlify Function serving every /api/* route. Data is read from Netlify Blobs, where the
 * site's build writes it (scripts/sync-once.js --build). The hourly scheduled function
 * (scheduled-sync.mjs) starts that build each morning; admins can also start it with the
 * sync pill.
 */
process.env.SERVERLESS = 'true';
process.env.STORAGE = process.env.STORAGE || 'netlify';
process.env.DATA_DIR = process.env.DATA_DIR || '/tmp/sales-dashboard';

const serverless = require('serverless-http');
const config = require('../../server/config');
const auth = require('../../server/auth');
const { Store } = require('../../server/sync');
const { createApp } = require('../../server/app');
const { triggerBuild } = require('../../server/sync-trigger');

const store = new Store();
let loaded = false;
let lastCheck = 0;
let syncState = {};

async function refresh(force = false) {
  if (!loaded) { await store.load(); loaded = true; }
  else if (force || Date.now() - lastCheck > 60 * 1000) await store.refreshIfChanged();
  else return;
  lastCheck = Date.now();
  syncState = (await store.backend.readKey('sync-state')) || {};
}

async function beforeData() {
  if (!config.demoMode) await refresh();
}

if (config.demoMode) {
  const { generateDemoData } = require('../../server/demo');
  store.replaceAll(generateDemoData(config.sync.startDate));
  if (!auth.loadUsers().length) {
    auth.upsertUser({ username: 'sales', password: 'demo', name: 'Sales Team', role: 'admin' });
    auth.upsertUser({ username: 'dom', password: 'demo', name: 'Dom Pedota', role: 'rep', salesperson_name: 'Dom Pedota' });
  }
}

const hook = process.env.SYNC_BUILD_HOOK;

function syncStatus() {
  if (config.demoMode) return { state: 'demo', lastSync: store.data.lastSync };
  const triggered = Date.parse(syncState.triggeredAt) || 0;
  const running = triggered > (Date.parse(syncState.finishedAt) || 0) && Date.now() - triggered < 30 * 60 * 1000;
  const lastError = syncState.lastError || store.data.lastError;
  let state = 'waiting';
  if (running) state = 'syncing';
  else if (lastError) state = 'error';
  else if (store.data.lastSync) state = 'scheduled';
  return {
    state,
    message: running ? 'Updating from Zoho…' : '',
    lastSync: store.data.lastSync,
    lastError: lastError ? lastError.message : null,
    partial: store.data.partial || null,
    connected: !!process.env.ZOHO_CLIENT_ID,
    canTrigger: !!hook,
  };
}

const triggerSync = hook ? () => ({
  hosted: (async () => {
    await refresh(true);
    if (syncStatus().state === 'syncing') return; // one at a time
    await triggerBuild(hook, (st) => store.backend.writeKey('sync-state', st), syncState, 'Sync now (dashboard)');
    syncState = (await store.backend.readKey('sync-state')) || {};
  })(),
}) : null;

const handle = serverless(createApp({ store, syncStatus, triggerSync, beforeData }));

exports.handler = async (event, context) => {
  if (config.storage === 'netlify' && !config.demoMode) require('@netlify/blobs').connectLambda(event);
  return handle(event, context);
};
