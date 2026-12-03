'use strict';
/**
 * Runs every hour (schedule in netlify.toml). Asks the website API whether the Zoho data is
 * due for its 6 AM refresh (or a first load still has invoices left); the API starts the
 * background sync if so. Kept tiny on purpose: no storage access of its own.
 */
const { syncKey } = require('../../server/sync-trigger');

exports.handler = async () => {
  const base = (process.env.URL || process.env.SITE_URL || '').replace(/\/$/, '');
  if (!base) return { statusCode: 200, body: 'Site URL unknown: set SITE_URL' };
  const res = await fetch(`${base}/api/internal/scheduled-sync`, { method: 'POST', headers: { 'x-sync-key': syncKey() } });
  const body = await res.text();
  console.log(`[scheduled-sync] ${res.status} ${body}`);
  return { statusCode: 200, body };
};
