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

test('duplicates: card payments to PO vendors, hand-entered payroll next to ADP runs, and the same payment twice are left out', () => {
  const { duplicates, vendorKey } = require('../server/pnl');
  assert.strictEqual(vendorKey('Zoro'), 'ZORO');
  assert.strictEqual(vendorKey('American Dawn'), 'AMERICAN DAWN');
  assert.strictEqual(vendorKey('Box Partners LLC'), 'BOX PARTNERS');
  assert.strictEqual(vendorKey('ONLINE PURCHASES'), '');
  const ex = (id, date, account_name, amount, description = '', vendor_name = '') => ({ id, date, account_name, amount, description, vendor_name });
  const list = [
    ex('z1', '2026-08-04', 'Cost of Goods Sold', 522.8, 'ZORO TOOLS INC ZORO BUFFALO GROVE IL'),
    ex('ad', '2026-08-10', 'Cost of Goods Sold', 4684.8, 'AMERICAN DAWN COMPTON CA'),
    ex('ge', '2026-07-07', 'Cost of Goods Sold', 2386.36, 'GORDON ELECTRIC SUPPKANKAKEE IL'), // no PO with them: a real purchase
    ex('zo', '2026-08-04', 'Office Supplies', 50, 'ZORO TOOLS INC'), // not a COGS account: kept
    ex('a1', '2026-11-12', 'Cost of labor - COGS', 3607.3, 'BUSINESS TO BUSINESS ACH ADP EEPAY/GARN'),
    ex('a2', '2026-11-12', 'Cost of labor - COGS', 996.91, 'BUSINESS TO BUSINESS ACH ADP Tax'),
    ex('m1', '2026-11-13', 'Cost of labor - COGS', 4625.33, 'Cost of labor - Payroll'),
    ex('c1', '2026-11-17', 'Cost of labor - COGS', 483.75, 'Commission Payments'), // not near a run: kept
    ex('c2', '2026-11-12', 'Cost of labor - COGS', 549.5, 'mary ann commission'), // small next to the run: kept
    ex('u1', '2026-07-27', 'Shipping & postage', 553.57, ''),
    ex('u2', '2026-07-28', 'Shipping & postage', 553.57, 'RECURRING PAYMENT AUTHORIZED ON 07/27 UPS'),
    ex('z2', '2026-09-29', 'Cost of labor - COGS', 50, 'ZELLE TO IAN ON 09/29'),
    ex('b2', '2026-09-24', 'Employee benefits', 50, 'Amazon'), // same amount, different line: both kept
  ];
  list.push(ex('zj', '2026-07-14', 'Cost of Goods Sold', 4009.16, 'Re-entered', 'Zoro')); // no Zoro PO near it: a real purchase
  const d = duplicates(list, [
    { vendor_name: 'Zoro', date: '2026-08-14', total: 527.2 },
    { vendor_name: 'American Dawn', date: '2026-08-06', total: 4683.8 },
    { vendor_name: 'ONLINE PURCHASES', date: '2026-08-06', total: 2386.36 },
  ]);
  assert.deepStrictEqual([...d.keys()].sort(), ['ad', 'm1', 'u2', 'z1']);
});

test('P&L leaves duplicates out and lists them under not counted', () => {
  const model = {
    invoices: [{ date: '2026-08-05', sales: 10000, cost: 6000 }],
    purchaseorders: [{ vendor_name: 'Zoro', date: '2026-08-02', total: 500 }],
    allExpenses: [
      { id: 'z', date: '2026-08-04', account_name: 'Cost of Goods Sold', amount: 500, description: 'ZORO TOOLS INC', vendor_name: '' },
      { id: 'k', date: '2026-08-04', account_name: 'Cost of Goods Sold', amount: 200, description: 'KL JACK AND CO', vendor_name: '' },
    ],
  };
  const aug = buildPnl(model, '2026-08-31', 1).months[0];
  assert.strictEqual(aug.opex, 200);
  assert.strictEqual(aug.netProfit, 3800);
  assert.strictEqual(aug.excluded[0].amount, 500);
  assert.match(aug.excluded[0].reason, /PO/);
});
