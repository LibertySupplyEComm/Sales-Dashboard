#!/usr/bin/env node
'use strict';
/** Lists the salespeople found on synced invoices, to use as the rep's Zoho salesperson name. */
const { Store } = require('../server/sync');
const { buildModel } = require('../server/metrics');

(async () => {
  const model = buildModel(await new Store().load());
  if (!model.reps.length) {
    console.log('No salespeople found yet. Run a Zoho sync first (npm start, or npm run sync).');
    return;
  }
  console.log('Salespeople on invoices:');
  for (const r of model.reps) console.log(`  "${r.name}"  (Zoho id ${r.id || 'n/a'})`);
})();
