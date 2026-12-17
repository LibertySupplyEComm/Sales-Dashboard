'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-hosted-'));
process.env.DEMO_MODE = 'false';
process.env.SYNC_START_DATE = '2026-01-01';

const { shouldTrigger, syncKey, validSyncKey } = require('../server/sync-trigger');
const { resolveRefreshToken } = require('../server/zoho-auth');
const { fileBackend } = require('../server/storage');
const { Store, Syncer } = require('../server/sync');

const TZ = { timeZone: 'America/New_York', dailyAt: '06:00' };
const at = (iso) => new Date(iso);

test('scheduled sync: morning refresh happens once a day after 6 AM Eastern', () => {
  const synced = { lastSync: '2026-12-02T11:04:00Z', finishedAt: '2026-12-02T11:04:00Z' };
  assert.equal(shouldTrigger(synced, at('2026-12-03T10:00:00Z'), TZ).trigger, false); // 5 AM EST
  assert.equal(shouldTrigger(synced, at('2026-12-03T11:00:00Z'), TZ).trigger, true); // 6 AM EST
  assert.equal(shouldTrigger({ lastSync: '2026-12-03T11:04:00Z' }, at('2026-12-03T15:00:00Z'), TZ).trigger, false);
  // Summer (EDT): 6 AM is 10:00 UTC.
  assert.equal(shouldTrigger({ lastSync: '2026-07-01T10:04:00Z' }, at('2026-07-02T10:00:00Z'), TZ).trigger, true);
});

test('scheduled sync: first load, partial loads, running syncs and failures', () => {
  const now = at('2026-12-03T15:00:00Z');
  assert.equal(shouldTrigger({}, now, TZ).trigger, true);
  assert.equal(shouldTrigger({ lastSync: '2026-12-03T14:00:00Z', partial: { remaining: 900 } }, now, TZ).trigger, true);
  // A run started 10 minutes ago and hasn't finished: don't start another.
  assert.equal(shouldTrigger({ triggeredAt: '2026-12-03T14:50:00Z', startedAt: '2026-12-03T14:50:01Z', finishedAt: '2026-12-03T14:00:00Z' }, now, TZ).trigger, false);
  // Requested 1 minute ago, hasn't reported in yet: give it time.
  assert.equal(shouldTrigger({ triggeredAt: '2026-12-03T14:59:00Z' }, now, TZ).trigger, false);
  // Requested 10 minutes ago and never reported starting: it failed to start, so try again.
  assert.equal(shouldTrigger({ triggeredAt: '2026-12-03T14:50:00Z' }, now, TZ).trigger, true);
  // Nothing runs longer than 17 minutes.
  assert.equal(shouldTrigger({ triggeredAt: '2026-12-03T14:30:00Z', startedAt: '2026-12-03T14:30:01Z' }, now, TZ).trigger, true);
  // It finished: a partial load continues right away.
  assert.equal(shouldTrigger({ triggeredAt: '2026-12-03T14:50:00Z', finishedAt: '2026-12-03T14:59:00Z', lastSync: '2026-12-03T14:59:00Z', partial: { remaining: 5 } }, now, TZ).trigger, true);
  // A failure waits 6 hours before retrying, so bad keys don't burn build minutes.
  assert.equal(shouldTrigger({ lastError: { message: 'x' }, finishedAt: '2026-12-03T13:00:00Z' }, now, TZ).trigger, false);
  assert.equal(shouldTrigger({ lastError: { message: 'x' }, finishedAt: '2026-12-03T08:00:00Z' }, now, TZ).trigger, true);
});

test('zoho auth: grant code is exchanged once and the refresh token is kept', async () => {
  const backend = fileBackend(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-auth-')));
  const cfg = { clientId: 'id', clientSecret: 'secret' };
  let exchanges = 0;
  const exchange = async (code) => { exchanges++; if (code === 'bad') throw new Error('invalid_code'); return `rt-${code}`; };

  await assert.rejects(resolveRefreshToken(backend, cfg, {}, exchange), /not connected/);
  assert.equal(await resolveRefreshToken(backend, cfg, { ZOHO_GRANT_CODE: 'abc' }, exchange), 'rt-abc');
  // Same (now expired) code on later builds: reuse the stored token, no new exchange.
  assert.equal(await resolveRefreshToken(backend, cfg, { ZOHO_GRANT_CODE: 'abc' }, exchange), 'rt-abc');
  assert.equal(exchanges, 1);
  // A bad new code keeps the working connection.
  assert.equal(await resolveRefreshToken(backend, cfg, { ZOHO_GRANT_CODE: 'bad' }, exchange), 'rt-abc');
  // A new valid code replaces it; an explicit refresh token always wins.
  assert.equal(await resolveRefreshToken(backend, cfg, { ZOHO_GRANT_CODE: 'new' }, exchange), 'rt-new');
  assert.equal(await resolveRefreshToken(backend, { ...cfg, refreshToken: 'env' }, {}, exchange), 'env');
});

test('sync with a time limit loads newest invoices first and resumes next run', async () => {
  const rows = [1, 2, 3, 4].map((n) => ({ invoice_id: String(n), last_modified_time: 't', date: `2026-0${n}-15` }));
  const fetched = [];
  const zoho = {
    requestCount: 0,
    async listAll(p) { return p === '/invoices' ? rows : []; },
    async get(p) {
      if (!p.startsWith('/invoices/')) return {};
      const id = p.split('/').pop(); fetched.push(id);
      return { invoice: { invoice_id: id, date: `2026-0${id}-15`, status: 'sent', customer_id: 'c', bcy_total: 100, bcy_tax_total: 0, last_modified_time: 't' } };
    },
  };
  const store = new Store(fileBackend(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-budget-'))));
  const s1 = new Syncer(zoho, store);
  s1.deadline = 0; // already out of time: loads nothing, but records what's left
  await s1.sync();
  assert.deepEqual(store.data.partial, { remaining: 4, loaded: 0, costs: 0 });
  // Allow two fetches by moving the deadline after the second one.
  const s2 = new Syncer(zoho, store, { deadline: Infinity });
  const origGet = zoho.get;
  zoho.get = async (p) => { const r = await origGet(p); if (fetched.length === 2) s2.deadline = 0; return r; };
  await s2.sync();
  assert.deepEqual(fetched, ['4', '3']);
  assert.equal(store.data.partial.remaining, 2);
  zoho.get = origGet;
  await new Syncer(zoho, store).sync();
  assert.deepEqual(fetched, ['4', '3', '2', '1']);
  assert.equal(store.data.partial, null);
  assert.equal(Object.keys(store.data.invoices).length, 4);
});

test('background sync only starts with the site\'s own key', () => {
  const env = { ZOHO_CLIENT_SECRET: 's' };
  assert.equal(validSyncKey(syncKey(env), env), true);
  assert.equal(validSyncKey('nope', env), false);
  assert.equal(validSyncKey(undefined, env), false);
  assert.equal(validSyncKey(syncKey({ ...env, ZOHO_CLIENT_SECRET: 'other' }), env), false);
});
