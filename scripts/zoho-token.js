#!/usr/bin/env node
'use strict';
/**
 * One-time helper: exchange a Zoho "Self Client" grant code for a refresh token.
 *   npm run zoho-token -- <grant-code>
 * Requires ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET in .env. Prints the refresh token to paste into .env.
 */
const config = require('../server/config');

(async () => {
  const code = process.argv[2];
  if (!code) { console.error('Usage: npm run zoho-token -- <grant-code>'); process.exit(1); }
  const params = new URLSearchParams({ grant_type: 'authorization_code', client_id: config.zoho.clientId, client_secret: config.zoho.clientSecret, code });
  const res = await fetch(`${config.zoho.accountsUrl}/oauth/v2/token?${params}`, { method: 'POST' });
  const body = await res.json();
  if (!body.refresh_token) { console.error('Zoho did not return a refresh token:', body.error || body); process.exit(1); }
  console.log('\nAdd this line to your .env file:\n');
  console.log(`ZOHO_REFRESH_TOKEN=${body.refresh_token}\n`);
})();
