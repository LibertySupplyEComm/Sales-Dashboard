/**
 * Runs every hour on Netlify. When the Zoho data is due for its morning refresh (after
 * SYNC_DAILY_AT, default 06:00 in TIME_ZONE, and not yet refreshed today), or a first load
 * still has invoices left, it starts the background sync function.
 */
import { getStore } from '@netlify/blobs';
import syncTrigger from '../../server/sync-trigger.js';

const { shouldTrigger, startSync } = syncTrigger;

export default async (_req, context) => {
  if (!process.env.ZOHO_CLIENT_ID) return new Response('Zoho is not connected yet');

  const store = getStore({ name: 'sales-dashboard', consistency: 'strong' });
  const state = (await store.get('sync-state', { type: 'json' })) || {};
  const decision = shouldTrigger(state, new Date(), {
    timeZone: process.env.TIME_ZONE || 'America/New_York',
    dailyAt: process.env.SYNC_DAILY_AT || '06:00',
  });
  if (!decision.trigger) return new Response(`Not due: ${decision.reason}`);

  const base = process.env.URL || process.env.SITE_URL || (context && context.site && context.site.url);
  await startSync(base, (st) => store.setJSON('sync-state', { ...st, chain: 0 }), state, decision.reason);
  return new Response(`Started the Zoho sync: ${decision.reason}`);
};

export const config = { schedule: '@hourly' };
