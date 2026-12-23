'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-sync-'));
process.env.DEMO_MODE = 'false';
process.env.SYNC_START_DATE = '2026-01-01';

const { Store, Syncer } = require('../server/sync');
const metrics = require('../server/metrics');

// Responses shaped like real Zoho Books API output.
function fakeZoho({ modified = 't1' } = {}) {
  const calls = [];
  return {
    calls,
    requestCount: 0,
    async listAll(p, key, query) {
      calls.push(p);
      if (p === '/invoices') return [{ invoice_id: '1', last_modified_time: modified }, { invoice_id: '2', last_modified_time: 't1' }];
      if (p === '/salesorders') return [{ salesorder_id: 's1', salesorder_number: 'SO-00755', date: '2026-12-02', status: 'closed', customer_id: 'c1', customer_name: 'American Tire', salesperson_name: 'Rob Peterson ', total: 126.46, total_invoiced_amount: 126.46 }];
      if (p === '/purchaseorders') return [
        { purchaseorder_id: 'p1', purchaseorder_number: 'PO-1', date: '2026-12-02', status: 'billed', reference_number: 'SO-00755 / Cust PO 1', total: 71.5 },
        { purchaseorder_id: 'p2', purchaseorder_number: 'PO-2', date: '2026-12-02', status: 'open', reference_number: 'Stock', total: 10 },
      ];
      if (p === '/expenses') return [
        { expense_id: 'e1', date: '2026-12-01', account_name: 'Shipping & postage', bcy_total_without_tax: 38.25 },
        { expense_id: 'e2', date: '2026-12-01', account_name: 'Rent', bcy_total_without_tax: 1689.2 },
      ];
      return [];
    },
    async get(p) {
      calls.push(p);
      const id = p.split('/').pop();
      return { invoice: {
        invoice_id: id, invoice_number: `INV-${id}`, date: '2026-12-02', due_date: '2027-01-01', status: id === '2' ? 'draft' : 'sent',
        customer_id: 'c1', customer_name: 'American Tire', salesperson_id: '136001', salesperson_name: 'Rob Peterson ',
        reference_number: 'SO-00755', bcy_total: 126.46, bcy_tax_total: 7.86, bcy_sub_total: 118.6, balance: 126.46,
        salesorders: [{ salesorder_number: 'SO-00755', sub_total: 118.6 }], line_items: [{ quantity: 1, purchase_price: 71.5 }], last_modified_time: id === '1' ? modified : 't1',
      } };
    },
  };
}

test('full sync then incremental sync only refetches changed invoices', async () => {
  const store = new Store();
  const z1 = fakeZoho();
  await new Syncer(z1, store).sync();
  assert.strictEqual(z1.calls.filter((c) => c.startsWith('/invoices/')).length, 2);
  assert.ok(store.data.lastSync);

  const m = metrics.buildModel(store);
  assert.strictEqual(m.invoices.length, 1); // draft excluded
  const inv = m.invoices[0];
  assert.strictEqual(inv.sales, 118.6);
  assert.strictEqual(inv.cost, 71.5);
  assert.strictEqual(inv.cost_source, 'po');
  assert.strictEqual(m.unlinkedPOs.length, 1);

  const z2 = fakeZoho({ modified: 't2' });
  await new Syncer(z2, store).sync();
  assert.deepStrictEqual(z2.calls.filter((c) => c.startsWith('/invoices/')), ['/invoices/1']);

  // A rep login configured by name matches despite Zoho's trailing space.
  const period = metrics.resolvePeriod('this_month', '2026-12-03');
  const rob = metrics.dashboard(metrics.buildModel(store), { isCompany: false, matcher: metrics.repMatcher({ name: 'Rob Peterson' }) }, period, '2026-12-03');
  assert.strictEqual(rob.kpi.sales, 118.6);
  assert.strictEqual(rob.kpi.shipping, 38.25);
  assert.strictEqual(rob.kpi.draftCount, 1);
});

test('invoices no PO covers get their products\' purchase history, only re-checked after a new sale', async () => {
  const calls = [];
  const zoho = {
    requestCount: 0,
    async get(p, q = {}) {
      calls.push([p, q]);
      if (p === '/purchaseorders') return { purchaseorders: [{ purchaseorder_id: 'p9', purchaseorder_number: 'PO-9', date: '2026-11-01', status: 'billed' }, { purchaseorder_id: 'p8', purchaseorder_number: 'PO-8', date: '2026-10-01', status: 'draft' }] };
      if (p === '/purchaseorders/p9') return { purchaseorder: { purchaseorder_number: 'PO-9', date: '2026-11-01', line_items: [{ item_id: 'i1', name: 'Widget', rate: 7 }] } };
      throw new Error(`unexpected ${p}`);
    },
  };
  const st = new Store();
  st.data.invoices = { x: { id: 'x', date: '2026-12-01', status: 'sent', salesorders: [], customer_po: '', lines: [{ item_id: 'i1', name: 'Widget', desc: '', qty: 3, pp: 0 }] } };
  const syncer = new Syncer(zoho, st);
  assert.strictEqual(await syncer.traceCosts(), 0);
  assert.deepStrictEqual(calls.map((c) => c[0]), ['/purchaseorders', '/purchaseorders/p9']);
  assert.strictEqual(calls[0][1].item_id, 'i1');
  assert.deepStrictEqual(st.data.costTrace.items['id:i1'].pos.map((p) => p.id), ['p9']); // draft PO ignored
  calls.length = 0;
  await syncer.traceCosts();
  assert.strictEqual(calls.length, 0); // nothing new sold, nothing to ask
  st.version++;
  const m = metrics.buildModel(st);
  assert.strictEqual(m.invoices[0].cost, 21);
  assert.strictEqual(m.invoices[0].cost_source, 'last_paid');
});

test('credit notes load when allowed; without the scope the sync still finishes and flags it', async () => {
  const withNotes = fakeZoho();
  const baseList = withNotes.listAll; const baseGet = withNotes.get;
  withNotes.listAll = async (p, k, q) => (p === '/creditnotes' ? [{ creditnote_id: 'cn1', last_modified_time: 'a' }] : baseList(p, k, q));
  withNotes.get = async (p) => (p.startsWith('/creditnotes/') ? { creditnote: {
    creditnote_id: 'cn1', creditnote_number: 'CN-00001', date: '2026-12-05', status: 'closed', customer_id: 'c1', customer_name: 'American Tire',
    bcy_total: 53.25, bcy_tax_total: 3.25, invoices_credited: [{ invoice_number: 'INV-1' }], last_modified_time: 'a',
  } } : baseGet(p));
  const s1 = new Store();
  await new Syncer(withNotes, s1).sync();
  assert.strictEqual(s1.data.creditNotesAccess, true);
  s1.version = Math.random(); // fresh model, not the earlier test's cached one
  const m = metrics.buildModel(s1);
  assert.strictEqual(m.credits.length, 1);
  assert.strictEqual(m.credits[0].amount, 50);
  assert.strictEqual(m.credits[0].salesperson_name, 'Rob Peterson'); // from the invoice it credits

  const noScope = fakeZoho();
  const list2 = noScope.listAll;
  noScope.listAll = async (p, k, q) => { if (p === '/creditnotes') throw new Error('Zoho GET /creditnotes failed (401): You are not authorized to perform this operation'); return list2(p, k, q); };
  const s2 = new Store();
  await new Syncer(noScope, s2).sync();
  assert.ok(s2.data.lastSync);
  assert.strictEqual(s2.data.creditNotesAccess, false);
});

test("reads line detail of POs tied to sales orders, re-reads only changed ones, and stops at the day's cap", async () => {
  const z = fakeZoho();
  const baseGet = z.get;
  z.get = async (p) => (p.startsWith('/purchaseorders/') ? { purchaseorder: {
    purchaseorder_id: 'p1', line_items: [{ item_id: 77, name: 'Widget', description: '', quantity: 10, quantity_cancelled: 2, bcy_rate: 7.15 }],
  } } : baseGet(p));
  const s = new Store();
  await new Syncer(z, s).sync();
  assert.deepStrictEqual(s.data.poDetails.p1.lines, [{ item_id: '77', desc: 'Widget', qty: 8, rate: 7.15, stock: false }]);
  assert.ok(!s.data.poDetails.p2); // stock PO, no sales order: not needed
  const calls = z.calls.filter((c) => c === '/purchaseorders/p1').length;
  await new Syncer(z, s).sync();
  assert.strictEqual(z.calls.filter((c) => c === '/purchaseorders/p1').length, calls); // unchanged: not re-read

  process.env.DETAIL_CALLS_PER_DAY = '0';
  const s2 = new Store();
  await new Syncer(z, s2).sync();
  delete process.env.DETAIL_CALLS_PER_DAY;
  assert.deepStrictEqual(s2.data.poDetails, {});
  assert.strictEqual(s2.data.detailsLeft, 1);
  assert.strictEqual(s2.data.partial, null); // capped for the day: no chained runs
});

test('bank feeds load for the cash report; without the banking scope the sync still finishes and flags it', async () => {
  const z = fakeZoho();
  const baseGet = z.get; const baseList = z.listAll;
  z.get = async (p, q) => (p === '/bankaccounts' ? { bankaccounts: [
    { account_id: 'b1', account_name: 'Checking', account_type: 'bank', bank_balance: 1000, feeds_last_refresh_date: '2026-12-16' },
    { account_id: 'x', account_name: 'Petty Cash', account_type: 'cash', bank_balance: 50 },
  ] } : baseGet(p, q));
  z.listAll = async (p, k, q) => {
    if (p !== '/banktransactions') return baseList(p, k, q);
    if (q.filter_by === 'Status.Uncategorized') return [{ transaction_id: 't2', date: '2026-12-10', amount: 80, debit_or_credit: 'debit', status: 'uncategorized', payee: 'Remote deposit' }];
    return [
      { transaction_id: 't1', date: '2026-12-03', amount: 300, debit_or_credit: 'credit', transaction_type: 'vendor_payment', status: 'categorized', payee: 'Stelfast' },
      { transaction_id: 'old', date: '2001-01-01', amount: 5, debit_or_credit: 'debit', transaction_type: 'deposit' },
    ];
  };
  const s = new Store();
  await new Syncer(z, s).sync();
  assert.strictEqual(s.data.bankAccess, true);
  assert.deepStrictEqual(s.data.bank.accounts.map((a) => a.id), ['b1']);
  assert.deepStrictEqual(Object.keys(s.data.bank.txns).sort(), ['t1', 't2']);
  assert.strictEqual(s.data.bank.txns.t2.status, 'uncategorized');

  const noScope = fakeZoho();
  const g2 = noScope.get;
  noScope.get = async (p, q) => { if (p === '/bankaccounts') throw new Error('Zoho GET /bankaccounts failed (401): You are not authorized to perform this operation'); return g2(p, q); };
  const s2 = new Store();
  await new Syncer(noScope, s2).sync();
  assert.ok(s2.data.lastSync);
  assert.strictEqual(s2.data.bankAccess, false);
});
