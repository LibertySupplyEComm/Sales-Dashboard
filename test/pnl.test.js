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
  assert.strictEqual(classify('Cost of Goods Sold').line, 'excluded');
  assert.strictEqual(classify('Furniture and Equipment').line, 'excluded');
  assert.strictEqual(classify('Rent').group, 'Rent & facilities');
  assert.strictEqual(classify('Fuel/Mileage Expenses').group, 'Vehicles & travel');
  assert.strictEqual(classify('Vehicle expenses').group, 'Vehicles & travel');
  assert.strictEqual(classify('Software & apps').group, 'Phone, internet & software');
  assert.strictEqual(classify('Some New Account').group, 'Taxes & other');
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
  assert.strictEqual(nov.opex, 2000);
  assert.strictEqual(nov.netProfit, 2300 - 2000);
  assert.deepStrictEqual(nov.excluded.map((x) => x.account), ['Furniture and Equipment', 'Cost of Goods Sold']);
  assert.strictEqual(nov.partial, false);
});
