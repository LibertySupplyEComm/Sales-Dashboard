'use strict';
/**
 * Hosted site: decides when to start a Zoho sync build, and starts one through the
 * Netlify build hook. Shared by the hourly scheduled function and the admin "sync now" button.
 */
const HOUR = 60 * 60 * 1000;

function localParts(date, timeZone) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  return { day, hhmm };
}

/** state = the "sync-state" document written by scripts/sync-once.js. */
function shouldTrigger(state, now, { timeZone = 'America/New_York', dailyAt = '06:00' } = {}) {
  const since = (iso) => (iso ? now - Date.parse(iso) : Infinity);
  if (since(state.triggeredAt) < 50 * 60 * 1000 && !(Date.parse(state.finishedAt) > Date.parse(state.triggeredAt))) {
    return { trigger: false, reason: 'a sync build is already running' };
  }
  if (state.lastError && since(state.finishedAt) < 6 * HOUR) {
    return { trigger: false, reason: 'the last attempt failed; retrying within 6 hours' };
  }
  if (!state.lastSync) return { trigger: true, reason: 'first load' };
  if (state.partial) return { trigger: true, reason: 'continuing the first load' };
  const t = localParts(now, timeZone);
  if (t.hhmm >= dailyAt && localParts(new Date(state.lastSync), timeZone).day !== t.day) {
    return { trigger: true, reason: 'morning refresh' };
  }
  return { trigger: false, reason: 'already up to date today' };
}

/** saveState(obj) persists the "sync-state" document. */
async function triggerBuild(hook, saveState, state, title = 'Zoho sync') {
  const res = await fetch(`${hook}?trigger_title=${encodeURIComponent(title)}`, { method: 'POST', body: '{}' });
  if (!res.ok) throw new Error(`Build hook returned HTTP ${res.status}`);
  await saveState({ ...state, triggeredAt: new Date().toISOString() });
}

module.exports = { shouldTrigger, triggerBuild };
