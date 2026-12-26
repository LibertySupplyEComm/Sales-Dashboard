'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
process.env.DATA_DIR = require('fs').mkdtempSync(path.join(os.tmpdir(), 'sd-cash-'));
process.env.DEMO_MODE = 'false';

const { buildCash, inSide } = require('../server/cash');

const tx = (id, account_id, date, amount, dc, type = '', extra = {}) => ({ id, account_id, date, amount, dc, type, status: 'categorized', payee: '', description: '', offset: '', ...extra });

test('learns which side means money in, per account', () => {
  assert.strictEqual(inSide([tx(1, 'a', '', 1, 'debit', 'customer_payment'), tx(2, 'a', '', 1, 'credit', 'expense')]), 'debit');
  assert.strictEqual(inSide([tx(1, 'a', '', 1, 'credit', 'customer_payment'), tx(2, 'a', '', 1, 'debit', 'vendor_payment')]), 'credit');
  // On a card, a card payment is money onto the card.
  assert.strictEqual(inSide([tx(1, 'c', '', 1, 'debit', 'card_payment'), tx(2, 'c', '', 1, 'credit', 'expense')], true), 'debit');
});

test('monthly cash in/out, groups, card spending and the balance walked back from today', () => {
  const bank = {
    accounts: [
      { id: 'chk', name: 'Checking', type: 'bank', bank_balance: 10000 },
      { id: 'amex', name: 'Amex', type: 'credit_card', bank_balance: 500 },
    ],
    txns: Object.fromEntries([
      tx('a', 'chk', '2026-11-05', 5000, 'debit', 'customer_payment', { customer: 'American Tire' }),
      tx('b', 'chk', '2026-11-10', 2000, 'credit', 'vendor_payment', { payee: 'Stelfast' }),
      tx('c', 'chk', '2026-11-15', 1500, 'credit', 'expense', { payee: 'Gusto', description: 'GUSTO PAYROLL' }),
      tx('d', 'chk', '2026-11-24', 400, 'credit', 'card_payment', { payee: 'AMEX EPAYMENT' }),
      tx('e', 'chk', '2026-11-28', 700, 'debit', '', { status: 'uncategorized', description: 'REMOTE DEPOSIT' }),
      tx('f', 'chk', '2026-11-29', 999, 'debit', 'deposit', { status: 'manually_added' }), // never hit the bank
      tx('g', 'chk', '2026-12-02', 300, 'credit', 'expense', { offset: 'Rent Expense' }),
      tx('h', 'amex', '2026-11-03', 120, 'credit', 'expense', { payee: 'UPS', offset: 'Postage' }),
      tx('i', 'amex', '2026-11-04', 80, 'credit', '', { payee: 'SHELL OIL', status: 'uncategorized' }),
      tx('j', 'amex', '2026-11-24', 400, 'debit', 'card_payment'),
    ].map((t) => [t.id, t])),
  };
  const pnl = { months: [{ month: '2026-11-01', revenue: 6500, netProfit: 1200 }] };
  const c = buildCash(bank, pnl, '2026-12-17', 2, ['Stelfast']);
  const [nov, dec] = c.months;
  assert.strictEqual(nov.month, '2026-11-01');
  assert.strictEqual(nov.cashIn, 5700);
  assert.strictEqual(nov.cashOut, 3900);
  assert.strictEqual(nov.net, 1800);
  const g = (list) => Object.fromEntries(list.map((x) => [x.group, x.amount]));
  assert.deepStrictEqual(g(nov.inGroups), { 'Customer payments': 5700 });
  assert.deepStrictEqual(g(nov.outGroups), { 'Suppliers & vendors': 2000, 'Credit card payments': 400, Payroll: 1500 });
  assert.strictEqual(nov.uncategorized, 1);
  assert.strictEqual(nov.cardSpend, 200);
  assert.deepStrictEqual(g(nov.cardGroups), { 'Shipping & postage': 120, 'Vehicles & travel': 80 });
  // Balance today 10,000; December so far −300 → end of November 10,300.
  assert.strictEqual(dec.endBalance, 10000);
  assert.strictEqual(nov.endBalance, 10300);
  assert.deepStrictEqual(g(dec.outGroups), { 'Rent & facilities': 300 });
  assert.strictEqual(nov.revenue, 6500);
  assert.deepStrictEqual(c.unconfirmed, { count: 1, amount: 999 });
});

test('no bank data yet: empty months, no crash', () => {
  const c = buildCash(null, null, '2026-12-17', 3);
  assert.strictEqual(c.months.length, 3);
  assert.strictEqual(c.months[2].cashIn, 0);
  assert.strictEqual(c.months[2].endBalance, null);
});

test('a card with only uncategorized feed lines: purchases still count as money out', () => {
  const bank = {
    accounts: [
      { id: 'chk', name: 'Checking', type: 'bank', bank_balance: 1000 },
      { id: 'amex', name: 'Amex', type: 'credit_card', bank_balance: 300 },
    ],
    txns: Object.fromEntries([
      tx('p', 'chk', '2026-11-20', 250, 'credit', '', { status: 'uncategorized', description: 'AMEX EPAYMENT ACH PMT' }),
      tx('q', 'amex', '2026-11-03', 120, 'debit', '', { status: 'uncategorized', payee: 'UPS' }),
      tx('r', 'amex', '2026-11-05', 80, 'debit', '', { status: 'uncategorized', payee: 'SHELL OIL' }),
      tx('s', 'amex', '2026-11-21', 250, 'credit', '', { status: 'uncategorized', description: 'PAYMENT RECEIVED - THANK YOU' }),
    ].map((t) => [t.id, t])),
  };
  const nov = buildCash(bank, null, '2026-11-30', 1).months[0];
  assert.strictEqual(nov.cardSpend, 200);
  assert.strictEqual(nov.cardCredits, 250);
});

test('free cash flow: operations minus equipment; loans and line of credit are financing', () => {
  const bank = {
    accounts: [{ id: 'chk', name: 'Checking', type: 'bank', bank_balance: 50000 }],
    txns: Object.fromEntries([
      tx('a', 'chk', '2026-11-03', 20000, 'debit', '', { status: 'uncategorized', description: 'ACME CORP PAYMENTS' }),
      tx('b', 'chk', '2026-11-04', 10000, 'debit', '', { status: 'uncategorized', description: 'ONLINE TRANSFER FROM BUSINESSLINE LINE OF CREDIT' }),
      tx('c', 'chk', '2026-11-05', 8000, 'credit', '', { status: 'uncategorized', description: 'WF Direct Pay-Payment- bill payments' }),
      tx('d', 'chk', '2026-11-06', 3000, 'credit', 'expense', { offset: 'Payroll Expenses' }),
      tx('e', 'chk', '2026-11-07', 2500, 'credit', 'expense', { offset: 'Equipment' }),
      tx('f', 'chk', '2026-11-20', 4000, 'credit', '', { status: 'uncategorized', description: 'ONLINE TRANSFER TO BUSINESSLINE LINE OF CREDIT' }),
    ].map((t) => [t.id, t])),
  };
  const m = buildCash(bank, null, '2026-11-30', 1).months[0];
  assert.strictEqual(m.net, 12500);
  assert.strictEqual(m.operatingCash, 9000); // 20,000 in − 8,000 bills − 3,000 payroll
  assert.strictEqual(m.capex, 2500);
  assert.strictEqual(m.freeCash, 6500);
  assert.strictEqual(m.financing, 6000); // drew 10,000, paid back 4,000
  assert.strictEqual(m.freeCash + m.financing, m.net);
});
