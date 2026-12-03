'use strict';
/**
 * Netlify Function serving every /api/* route. Data is read from Netlify Blobs, where the
 * daily GitHub Actions job (.github/workflows/daily-sync.yml) writes it each morning.
 */
process.env.SERVERLESS = 'true';
process.env.STORAGE = process.env.STORAGE || 'netlify';
process.env.DATA_DIR = process.env.DATA_DIR || '/tmp/sales-dashboard';

const serverless = require('serverless-http');
const config = require('../../server/config');
const auth = require('../../server/auth');
const { Store } = require('../../server/sync');
const { createApp } = require('../../server/app');

const store = new Store();
let loaded = false;
let lastCheck = 0;

async function beforeData() {
  if (config.demoMode) return;
  if (!loaded) { await store.load(); loaded = true; lastCheck = Date.now(); return; }
  // Warm function: re-check at most once a minute whether the morning sync wrote new data.
  if (Date.now() - lastCheck > 60 * 1000) { lastCheck = Date.now(); await store.refreshIfChanged(); }
}

if (config.demoMode) {
  const { generateDemoData } = require('../../server/demo');
  store.replaceAll(generateDemoData(config.sync.startDate));
  if (!auth.loadUsers().length) {
    auth.upsertUser({ username: 'sales', password: 'demo', name: 'Sales Team', role: 'admin' });
    auth.upsertUser({ username: 'dom', password: 'demo', name: 'Dom Pedota', role: 'rep', salesperson_name: 'Dom Pedota' });
  }
}

const syncStatus = () => (config.demoMode
  ? { state: 'demo', lastSync: store.data.lastSync }
  : {
    state: store.data.lastError ? 'error' : store.data.lastSync ? 'scheduled' : 'waiting',
    lastSync: store.data.lastSync,
    lastError: store.data.lastError ? store.data.lastError.message : null,
    canTrigger: false,
  });

const handle = serverless(createApp({ store, syncStatus, beforeData }));

exports.handler = async (event, context) => {
  if (config.storage === 'netlify' && !config.demoMode) require('@netlify/blobs').connectLambda(event);
  return handle(event, context);
};
