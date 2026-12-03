#!/usr/bin/env node
'use strict';
/** Lists the salespeople found on synced invoices, to use with `npm run add-user -- --salesperson`. */
const { Store } = require('../server/sync');
const { buildModel } = require('../server/metrics');

const model = buildModel(new Store());
if (!model.reps.length) {
  console.log('No salespeople found yet. Start the server once (npm start) and let the first Zoho sync finish.');
} else {
  console.log('Salespeople on invoices:');
  for (const r of model.reps) console.log(`  "${r.name}"  (Zoho id ${r.id || 'n/a'})`);
}
