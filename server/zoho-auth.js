'use strict';
/**
 * Works out which Zoho refresh token to use, so the hosted site can be connected to Zoho
 * by pasting a one-time "grant code" into Netlify instead of running a script locally.
 *
 *   1. ZOHO_REFRESH_TOKEN, if set, always wins.
 *   2. Otherwise, if ZOHO_GRANT_CODE holds a code we haven't used yet, exchange it for a
 *      refresh token and keep that in the site's private storage ("zoho-auth").
 *   3. Otherwise use the refresh token kept from an earlier exchange.
 */
const crypto = require('crypto');
const config = require('./config');

const AUTH_KEY = 'zoho-auth';

async function exchangeGrantCode(code, cfg = config.zoho) {
  const params = new URLSearchParams({
    grant_type: 'authorization_code', client_id: cfg.clientId, client_secret: cfg.clientSecret, code,
  });
  const res = await fetch(`${cfg.accountsUrl}/oauth/v2/token?${params}`, { method: 'POST' });
  const body = await res.json().catch(() => ({}));
  if (!body.refresh_token) {
    const why = body.error === 'invalid_code'
      ? 'the code has expired or was already used. In the Zoho API console, generate a new code and paste it into ZOHO_GRANT_CODE'
      : (body.error || `HTTP ${res.status}`);
    throw new Error(`Zoho did not accept the grant code: ${why}`);
  }
  return body.refresh_token;
}

async function resolveRefreshToken(backend, cfg = config.zoho, env = process.env, exchange = exchangeGrantCode) {
  if (cfg.refreshToken) return cfg.refreshToken;
  if (!cfg.clientId || !cfg.clientSecret) {
    throw new Error('Zoho is not connected yet: set ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET');
  }
  const stored = await backend.readKey(AUTH_KEY);
  const code = String(env.ZOHO_GRANT_CODE || '').trim();
  const codeId = code ? crypto.createHash('sha256').update(code).digest('hex').slice(0, 16) : null;

  if (code && (!stored || stored.code_id !== codeId)) {
    try {
      const refreshToken = await exchange(code, cfg);
      await backend.writeKey(AUTH_KEY, { refresh_token: refreshToken, code_id: codeId, connected_at: new Date().toISOString() });
      console.log('[zoho] grant code exchanged; Zoho is now connected');
      return refreshToken;
    } catch (err) {
      if (!stored) throw err;
      console.warn(`[zoho] ${err.message}; keeping the existing connection`);
    }
  }
  if (stored && stored.refresh_token) return stored.refresh_token;
  throw new Error('Zoho is not connected yet: paste a grant code from the Zoho API console into ZOHO_GRANT_CODE');
}

module.exports = { resolveRefreshToken, exchangeGrantCode, AUTH_KEY };
