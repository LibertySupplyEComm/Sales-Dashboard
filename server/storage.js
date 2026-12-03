'use strict';
/**
 * Where the synced Zoho data lives.
 *   file    - data/cache.json on local disk (default; for running on your own machine/server)
 *   netlify - Netlify Blobs (private to the site). Used by the hosted site and by the
 *             GitHub Actions job that refreshes the data every morning.
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');

const KEY = 'zoho-cache';

function fileBackend(dir = config.dataDir) {
  const file = path.join(dir, 'cache.json');
  return {
    kind: 'file',
    async read() {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
    },
    async write(data) {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, file);
    },
    async etag() {
      try { return String(fs.statSync(file).mtimeMs); } catch (_) { return null; }
    },
  };
}

function netlifyBackend() {
  const { getStore } = require('@netlify/blobs');
  // Inside Netlify Functions the site is detected automatically; elsewhere (GitHub Actions)
  // pass NETLIFY_SITE_ID + NETLIFY_AUTH_TOKEN.
  const opts = { name: 'sales-dashboard', consistency: 'strong' };
  if (process.env.NETLIFY_SITE_ID && process.env.NETLIFY_AUTH_TOKEN) {
    opts.siteID = process.env.NETLIFY_SITE_ID;
    opts.token = process.env.NETLIFY_AUTH_TOKEN;
  }
  let store;
  const s = () => (store = store || getStore(opts));
  return {
    kind: 'netlify',
    read: () => s().get(KEY, { type: 'json' }),
    write: (data) => s().setJSON(KEY, data),
    async etag() { const m = await s().getMetadata(KEY); return m ? m.etag : null; },
  };
}

function backendFromConfig() {
  return config.storage === 'netlify' ? netlifyBackend() : fileBackend();
}

module.exports = { fileBackend, netlifyBackend, backendFromConfig };
