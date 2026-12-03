/**
 * Runs every hour on Netlify. When the Zoho data is due for its morning refresh (after
 * SYNC_DAILY_AT, default 06:00 in TIME_ZONE, and not yet refreshed today), or a first load
 * is still in progress, it starts a site build through the build hook. The build runs the
 * Zoho sync (scripts/sync-once.js --build).
 */
import { getStore } from '@netlify/blobs';
import syncTrigger from '../../server/sync-trigger.js';

const { shouldTrigger, triggerBuild } = syncTrigger;

export default async () => {
  const hook = process.env.SYNC_BUILD_HOOK;
  if (!hook) return new Response('SYNC_BUILD_HOOK is not set');
  if (!process.env.ZOHO_CLIENT_ID) return new Response('Zoho is not connected yet');

  const store = getStore({ name: 'sales-dashboard', consistency: 'strong' });
  const state = (await store.get('sync-state', { type: 'json' })) || {};
  const decision = shouldTrigger(state, new Date(), {
    timeZone: process.env.TIME_ZONE || 'America/New_York',
    dailyAt: process.env.SYNC_DAILY_AT || '06:00',
  });
  if (!decision.trigger) return new Response(`Not due: ${decision.reason}`);

  await triggerBuild(hook, (st) => store.setJSON('sync-state', st), state, 'Daily Zoho sync');
  return new Response(`Started a sync build: ${decision.reason}`);
};

export const config = { schedule: '@hourly' };
