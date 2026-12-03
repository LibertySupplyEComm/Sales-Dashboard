#!/usr/bin/env node
'use strict';
/**
 * One-time helper: exchange a Zoho "Self Client" grant code for a refresh token.
 *   npm run zoho-token -- <grant-code>
 * Requires ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET in .env. Prints the refresh token to paste into .env.
 */
const config = require('../server/config');
const { exchangeGrantCode } = require('../server/zoho-auth');

(async () => {
  const code = process.argv[2];
  if (!code) { console.error('Usage: npm run zoho-token -- <grant-code>'); process.exit(1); }
  const refreshToken = await exchangeGrantCode(code, config.zoho);
  console.log('\nAdd this line to your .env file:\n');
  console.log(`ZOHO_REFRESH_TOKEN=${refreshToken}\n`);
})().catch((err) => { console.error(err.message); process.exit(1); });
