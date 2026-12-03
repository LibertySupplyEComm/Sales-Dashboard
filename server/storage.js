'use strict';
/**
 * Where the synced Zoho data lives.
 *   file    - data/cache.json on local disk (default; for running on your own machine/server)
 *   netlify - Netlify Blobs (private to the site). Used by the hosted site; the data is
 *             refreshed by the site's build, which the scheduled function triggers each morning.
 * Besides the main data, backends hold small named JSON documents (sync state, Zoho login).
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
    async readKey(key) {
      try { return JSON.parse(fs.readFileSync(path.join(dir, `${key}.json`), 'utf8')); } catch (_) { return null; }
    },
    async writeKey(key, value) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify(value), { mode: 0o600 });
    },
  };
}

function netlifyBackend() {
  const { getStore } = require('@netlify/blobs');
  // On Netlify (functions and builds) the site is detected automatically; anywhere else
  // pass NETLIFY_SITE_ID + NETLIFY_AUTH_TOKEN.
  // Strong (always-fresh) reads need the newer function format; Lambda-style functions
  // (the API) set BLOBS_CONSISTENCY=eventual, where reads can lag up to ~60 seconds.
  const opts = { name: 'sales-dashboard', consistency: process.env.BLOBS_CONSISTENCY || 'strong' };
  if (process.env.NETLIFY_SITE_ID && process.env.NETLIFY_AUTH_TOKEN) {
    opts.siteID = process.env.NETLIFY_SITE_ID;
    opts.token = process.env.NETLIFY_AUTH_TOKEN;
  }
  // Don't cache the store: in Lambda-style functions each request brings its own short-lived
  // Blobs token (connectLambda), so a store created on an earlier request stops working.
  const s = () => getStore(opts);
  return {
    kind: 'netlify',
    read: () => s().get(KEY, { type: 'json' }),
    write: (data) => s().setJSON(KEY, data),
    async etag() { const m = await s().getMetadata(KEY); return m ? m.etag : null; },
    readKey: (key) => s().get(key, { type: 'json' }),
    writeKey: (key, value) => s().setJSON(key, value),
  };
}

function backendFromConfig() {
  return config.storage === 'netlify' ? netlifyBackend() : fileBackend();
}

module.exports = { fileBackend, netlifyBackend, backendFromConfig };
