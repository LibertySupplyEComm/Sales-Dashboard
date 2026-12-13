'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
process.env.DATA_DIR = require('fs').mkdtempSync(path.join(os.tmpdir(), 'sd-pnl-'));
process.env.DEMO_MODE = 'false';

const { buildPnl, classify } = require('../server/pnl');

test('expense accounts land on the right P&L line', () => {
  assert.deepStrictEqual(classify('Shipping & postage'), { line: 'shipping' });
  assert.deepStrictEqual(classify('Cost of labor - COGS'), { line: 'labor' });
  assert.strictEqual(classify('Cost of Goods Sold').group, 'Other');
  assert.strictEqual(classify('Purchases').group, 'Other');
  assert.strictEqual(classify('Furniture and Equipment').group, 'Equipment & assets');
  assert.strictEqual(classify('Rent').group, 'Rent & facilities');
  assert.strictEqual(classify('Fuel/Mileage Expenses').group, 'Vehicles & travel');
  assert.strictEqual(classify('Vehicle expenses').group, 'Vehicles & travel');
  assert.strictEqual(classify('Software & apps').group, 'Phone, internet & software');
  assert.strictEqual(classify('Some New Account').group, 'Taxes & general');
});

test('monthly P&L: revenue − product cost − shipping − labor = gross profit; − operating expenses = net', () => {
  const ex = (date, account_name, amount) => ({ date, account_name, amount });
  const model = {
    invoices: [{ date: '2026-11-05', sales: 10000, cost: 6000 }, { date: '2026-10-05', sales: 999, cost: 1 }],
    allExpenses: [
      ex('2026-11-02', 'Shipping & postage', 500),
      ex('2026-11-13', 'Cost of labor - COGS', 1200),
      ex('2026-11-01', 'Rent', 1700),
      ex('2026-11-24', 'Vehicle expenses', 300),
      ex('2026-11-04', 'Cost of Goods Sold', 35),
      ex('2026-11-16', 'Furniture and Equipment', 2500),
    ],
  };
  const nov = buildPnl(model, '2026-12-13', 2).months[0];
  assert.strictEqual(nov.month, '2026-11-01');
  assert.strictEqual(nov.revenue, 10000);
  assert.strictEqual(nov.grossProfit, 10000 - 6000 - 500 - 1200);
  assert.strictEqual(nov.opex, 4535); // everything counts: $35 COGS entry on "Other", $2,500 forklift on "Equipment & assets"
  assert.strictEqual(nov.netProfit, 2300 - 4535);
  assert.strictEqual(nov.opexGroups.find((g) => g.group === 'Other').amount, 35);
  assert.strictEqual(nov.opexGroups.find((g) => g.group === 'Equipment & assets').amount, 2500);
  assert.deepStrictEqual(nov.excluded, []);
  assert.strictEqual(nov.partial, false);
});

test('an expense split across accounts in Zoho counts on each account', () => {
  const metrics = require('../server/metrics');
  const store = { version: Math.random(), data: { invoices: {}, salesorders: {}, purchaseorders: {}, expenses: {
    e1: { id: 'e1', date: '2026-12-06', account_name: 'Itemized', amount: 522.99, split: [{ account_name: 'Heating & cooling', amount: 515 }, { account_name: 'Bank fees & service charges', amount: 7.99 }] },
  } } };
  const m = metrics.buildModel(store);
  const dec = buildPnl(m, '2026-12-13', 1).months[0];
  assert.deepStrictEqual(dec.opexGroups.map((g) => [g.group, g.amount]), [['Rent & facilities', 515], ['Bank & payment fees', 7.99]]);
});
