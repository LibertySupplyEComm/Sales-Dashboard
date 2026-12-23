'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
process.env.DATA_DIR = require('fs').mkdtempSync(path.join(os.tmpdir(), 'sd-test-'));
process.env.DEMO_MODE = 'false';

const { normalizeInvoice, normalizePurchaseOrder, soNumbersIn } = require('../server/sync');
const metrics = require('../server/metrics');

function store(data) {
  return { version: Math.random(), data: { invoices: {}, salesorders: {}, purchaseorders: {}, expenses: {}, ...data } };
}
const inv = (o) => ({ status: 'sent', balance: 0, due_date: '', salesorders: [], inventory_cost: 0, shipping_charge: 0, sub_total: o.sales, ...o });
const so = (number, total, rep = 'Dom Pedota') => ({ id: number, number, date: '2026-11-01', status: 'closed', customer_id: 'c1', customer_name: 'A', salesperson_name: rep, total, invoiced_amount: total });

test('parses SO numbers from PO references', () => {
  assert.deepStrictEqual(soNumbersIn('SO-00683 / SO-00710 / so-00711'), ['SO-00683', 'SO-00710', 'SO-00711']);
  assert.deepStrictEqual(soNumbersIn('SO-00758 / Cust PO 57537-Shop'), ['SO-00758']);
  assert.deepStrictEqual(normalizePurchaseOrder({ purchaseorder_id: 1, reference_number: 'Stock', total: 5 }).so_numbers, []);
});

test('invoice normaliser excludes tax and links sales orders', () => {
  const n = normalizeInvoice({
    invoice_id: 1, invoice_number: 'INV-1', date: '2026-12-02', status: 'sent', customer_id: 9, customer_name: 'X',
    salesperson_id: 5, salesperson_name: 'Rob Peterson ', reference_number: 'SO-00755', bcy_total: 126.46, bcy_tax_total: 7.86,
    bcy_sub_total: 118.6, salesorders: [{ salesorder_number: 'SO-00755', sub_total: 118.6 }],
    line_items: [{ quantity: 1, purchase_price: 71.5 }],
  });
  assert.strictEqual(n.sales, 118.6);
  assert.strictEqual(n.salesperson_name, 'Rob Peterson');
  assert.deepStrictEqual(n.salesorders, [{ number: 'SO-00755', sub_total: 118.6 }]);
  assert.strictEqual(n.inventory_cost, 71.5);
});

test('a PO covering several SOs is split by SO value; partial invoices get a proportional share', () => {
  const s = store({
    salesorders: { a: so('SO-1', 300), b: so('SO-2', 100) },
    purchaseorders: { p: { id: 'p', number: 'PO-1', date: '2026-11-02', status: 'billed', so_numbers: ['SO-1', 'SO-2'], total: 200 } },
    invoices: {
      // SO-1 (sub 300) invoiced in two halves; SO-2 fully invoiced.
      i1: inv({ id: 'i1', number: 'INV-1', date: '2026-11-05', customer_id: 'c1', customer_name: 'A', salesperson_id: 'd', salesperson_name: 'Dom Pedota', sales: 150, salesorders: [{ number: 'SO-1', sub_total: 300 }] }),
      i2: inv({ id: 'i2', number: 'INV-2', date: '2026-11-06', customer_id: 'c1', customer_name: 'A', salesperson_id: 'd', salesperson_name: 'Dom Pedota', sales: 150, salesorders: [{ number: 'SO-1', sub_total: 300 }] }),
      i3: inv({ id: 'i3', number: 'INV-3', date: '2026-11-07', customer_id: 'c2', customer_name: 'B', salesperson_id: 'r', salesperson_name: 'Rob Peterson', sales: 100, salesorders: [{ number: 'SO-2', sub_total: 100 }] }),
    },
  });
  const m = metrics.buildModel(s);
  const byId = Object.fromEntries(m.invoices.map((i) => [i.id, i]));
  // PO $200 -> SO-1 $150, SO-2 $50; SO-1 cost split over two half-invoices.
  assert.strictEqual(byId.i1.cost, 75);
  assert.strictEqual(byId.i2.cost, 75);
  assert.strictEqual(byId.i3.cost, 50);
  assert.strictEqual(byId.i3.gp, 50);
});

test('stock invoices fall back to inventory cost; void and draft invoices are excluded', () => {
  const s = store({
    invoices: {
      a: inv({ id: 'a', date: '2026-12-01', customer_id: 'c', customer_name: 'C', salesperson_name: 'Dom Pedota', sales: 100, inventory_cost: 60 }),
      v: inv({ id: 'v', date: '2026-12-01', status: 'void', customer_id: 'c', customer_name: 'C', salesperson_name: 'Dom Pedota', sales: 999 }),
      d: inv({ id: 'd', date: '2026-12-01', status: 'draft', customer_id: 'c', customer_name: 'C', salesperson_name: 'Dom Pedota', sales: 500 }),
    },
  });
  const m = metrics.buildModel(s);
  assert.strictEqual(m.invoices.length, 1);
  assert.strictEqual(m.invoices[0].cost_source, 'inventory');
  assert.strictEqual(m.invoices[0].gp, 40);
  assert.strictEqual(m.drafts.length, 1);
});

test('a rep only sees their own invoices and gets a sales-share of shipping', () => {
  const s = store({
    invoices: {
      d1: inv({ id: 'd1', date: '2026-12-01', customer_id: 'c1', customer_name: 'A', salesperson_id: 'dom', salesperson_name: 'Dom Pedota', sales: 300 }),
      r1: inv({ id: 'r1', date: '2026-12-01', customer_id: 'c2', customer_name: 'B', salesperson_id: 'rob', salesperson_name: 'Rob Peterson', sales: 700 }),
    },
    expenses: { e: { id: 'e', date: '2026-12-01', account_name: 'Shipping & postage', amount: 100 } },
  });
  const m = metrics.buildModel(s);
  const period = metrics.resolvePeriod('this_month', '2026-12-03');
  const dom = metrics.dashboard(m, { isCompany: false, matcher: metrics.repMatcher({ name: 'dom pedota' }) }, period, '2026-12-03');
  assert.strictEqual(dom.kpi.sales, 300);
  assert.deepStrictEqual(dom.customers.map((c) => c.name), ['A']);
  assert.strictEqual(dom.kpi.shipping, 30);
  assert.strictEqual(dom.kpi.shippingCompany, 100);
  assert.strictEqual(dom.reps, undefined);
  const all = metrics.dashboard(m, { isCompany: true, matcher: metrics.companyMatcher }, period, '2026-12-03');
  assert.strictEqual(all.kpi.sales, 1000);
  assert.strictEqual(all.kpi.shipping, 100);
  assert.strictEqual(all.reps.length, 2);
});

test('period presets', () => {
  const t = '2026-12-03';
  const r = (k) => { const p = metrics.resolvePeriod(k, t); return [p.start, p.end, p.prevStart, p.prevEnd]; };
  assert.deepStrictEqual(r('this_month'), ['2026-12-01', '2026-12-03', '2026-11-01', '2026-11-03']);
  assert.deepStrictEqual(r('last_month'), ['2026-11-01', '2026-11-30', '2026-10-01', '2026-10-31']);
  assert.deepStrictEqual(r('this_quarter'), ['2026-10-01', '2026-12-03', '2026-07-01', '2026-09-03']);
  assert.deepStrictEqual(r('last_quarter'), ['2026-07-01', '2026-09-30', '2026-04-01', '2026-06-30']);
  assert.deepStrictEqual(r('ytd'), ['2026-01-01', '2026-12-03', '2025-01-01', '2025-12-03']);
  assert.deepStrictEqual(r('last_year'), ['2025-01-01', '2025-12-31', '2024-01-01', '2024-12-31']);
});

test('invoices with no PO use the last paid cost: newest PO on/before the invoice date, else the next one after', () => {
  const trace = {
    items: {
      'id:i1': { checked: '2026-12-01', pos: [{ id: 'p3', number: 'PO-3', date: '2026-12-10' }, { id: 'p2', number: 'PO-2', date: '2026-11-15' }, { id: 'p1', number: 'PO-1', date: '2026-10-01' }] },
      'd:intertape duct tape 2in': { checked: '2026-12-01', pos: [{ id: 'p4', number: 'PO-4', date: '2026-12-20' }] },
    },
    pos: {
      p1: { number: 'PO-1', date: '2026-10-01', lines: [{ item_id: 'i1', desc: 'Widget', rate: 9 }] },
      p2: { number: 'PO-2', date: '2026-11-15', lines: [{ item_id: 'i1', desc: 'Widget', rate: 10 }] },
      p3: { number: 'PO-3', date: '2026-12-10', lines: [{ item_id: 'i1', desc: 'Widget', rate: 12 }] },
      p4: { number: 'PO-4', date: '2026-12-20', lines: [{ item_id: '', desc: 'Intertape Duct Tape 2in x 55yd', rate: 3 }] },
    },
  };
  const s = store({
    costTrace: trace,
    invoices: {
      a: inv({ id: 'a', date: '2026-12-01', customer_id: 'c', customer_name: 'C', sales: 100, inventory_cost: 70,
        lines: [{ item_id: 'i1', qty: 4, pp: 15 }, { item_id: 'i9', qty: 1, pp: 5 }] }),
      b: inv({ id: 'b', date: '2026-12-02', customer_id: 'c', customer_name: 'C', sales: 50,
        lines: [{ item_id: '', name: '', desc: 'Intertape  Duct Tape 2in', qty: 10, pp: 0 }] }),
      c: inv({ id: 'c', date: '2026-12-02', customer_id: 'c', customer_name: 'C', sales: 50, inventory_cost: 20, lines: [{ item_id: 'zz', qty: 1, pp: 20 }] }),
    },
  });
  const m = metrics.buildModel(s);
  const by = Object.fromEntries(m.invoices.map((i) => [i.id, i]));
  assert.strictEqual(by.a.cost_source, 'last_paid');
  assert.strictEqual(by.a.cost, 45); // 4 × $10 (PO-2) + 1 × $5 item cost for the untraced line
  assert.deepStrictEqual(by.a.po_numbers, ['PO-2']);
  assert.strictEqual(by.b.cost, 30); // only purchase is after the sale: 10 × $3
  assert.strictEqual(by.c.cost_source, 'inventory');
});

test('backlog counts confirmed sales orders only', () => {
  const base = { date: '2026-12-01', customer_id: 'c1', customer_name: 'A', salesperson_name: 'Dom Pedota', total: 100, invoiced_amount: 0 };
  const s = store({
    salesorders: {
      a: { ...base, id: 'a', number: 'SO-1', status: 'open', order_status: 'open', invoiced_status: 'not_invoiced' },
      b: { ...base, id: 'b', number: 'SO-2', status: 'partially_invoiced', order_status: 'open', invoiced_status: 'partially_invoiced', invoiced_amount: 40 },
      c: { ...base, id: 'c', number: 'SO-3', status: 'draft', order_status: 'draft', invoiced_status: 'not_invoiced' },
      d: { ...base, id: 'd', number: 'SO-4', status: 'pending_approval', order_status: 'pending_approval', invoiced_status: 'not_invoiced' },
      e: { ...base, id: 'e', number: 'SO-5', status: 'invoiced', order_status: 'closed', invoiced_status: 'invoiced', invoiced_amount: 100 },
    },
    invoices: { h: inv({ id: 'h', date: '2026-12-01', status: 'draft', customer_id: 'c1', customer_name: 'A', salesperson_name: 'Dom Pedota', sales: 75 }) },
  });
  const d = metrics.dashboard(metrics.buildModel(s), { matcher: metrics.companyMatcher, isCompany: true }, metrics.resolvePeriod('this_month', '2026-12-03'), '2026-12-03');
  assert.deepStrictEqual(d.openOrders.map((o) => o.number).sort(), ['SO-1', 'SO-2']);
  assert.strictEqual(d.kpi.backlog, 160);
  assert.strictEqual(d.kpi.draftCount, 1); // held invoices
  assert.strictEqual(d.kpi.draftValue, 75);
});

test('stock left over from a PO bought for a sales order is not costed twice', () => {
  const s = store({
    salesorders: { b: { ...so('SO-50', 1000), id: 'b' } },
    purchaseorders: { pS: { id: 'pS', number: 'PO-S', date: '2026-11-01', status: 'billed', vendor_name: 'Stelfast', reference_number: 'SO-50', so_numbers: ['SO-50'], total: 600 } },
    costTrace: {
      items: { 'id:bolt': { checked: '2026-12-01', pos: [{ id: 'pS', number: 'PO-S', date: '2026-11-01' }] }, 'id:nut': { checked: '2026-12-01', pos: [{ id: 'pN', number: 'PO-N', date: '2026-11-01' }] } },
      pos: { pS: { number: 'PO-S', date: '2026-11-01', lines: [{ item_id: 'bolt', rate: 2 }] }, pN: { number: 'PO-N', date: '2026-11-01', lines: [{ item_id: 'nut', rate: 1 }] } },
    },
    invoices: {
      braen: inv({ id: 'braen', date: '2026-11-05', customer_id: 'br', customer_name: 'Braen', sales: 1000, salesorders: [{ number: 'SO-50', sub_total: 1000 }] }),
      stock: inv({ id: 'stock', date: '2026-12-01', customer_id: 'x', customer_name: 'X', sales: 100, lines: [{ item_id: 'bolt', qty: 20, pp: 2 }] }),
      mixed: inv({ id: 'mixed', date: '2026-12-01', customer_id: 'x', customer_name: 'X', sales: 100, lines: [{ item_id: 'bolt', qty: 5, pp: 2 }, { item_id: 'nut', qty: 10, pp: 1 }] }),
    },
  });
  const by = Object.fromEntries(metrics.buildModel(s).invoices.map((i) => [i.id, i]));
  assert.strictEqual(by.braen.cost, 600); // full PO on the order it was bought for
  assert.strictEqual(by.stock.cost, 0);
  assert.strictEqual(by.stock.cost_source, 'in_cogs');
  assert.strictEqual(by.mixed.cost, 10); // only the nuts, bought on a stock PO
  assert.strictEqual(by.mixed.cost_source, 'last_paid');
});

test('a PO only counts as already in COGS once its sales order is invoiced, and only for later sales', () => {
  const s = store({
    salesorders: { k: { ...so('SO-60', 920), id: 'k' } },
    purchaseorders: { pK: { id: 'pK', number: 'PO-K', date: '2026-11-01', status: 'billed', reference_number: 'SO-60', so_numbers: ['SO-60'], total: 500 } },
    costTrace: { items: { 'id:w': { checked: '2026-12-01', pos: [{ id: 'pK', number: 'PO-K', date: '2026-11-01' }] } }, pos: { pK: { number: 'PO-K', date: '2026-11-01', lines: [{ item_id: 'w', rate: 50 }] } } },
    invoices: {
      early: inv({ id: 'early', date: '2026-10-15', customer_id: 'x', customer_name: 'X', sales: 100, lines: [{ item_id: 'w', qty: 1, pp: 0 }] }),
      late: inv({ id: 'late', date: '2026-12-01', customer_id: 'x', customer_name: 'X', sales: 920, lines: [{ item_id: 'w', qty: 10, pp: 0 }] }),
    },
  });
  const by = Object.fromEntries(metrics.buildModel(s).invoices.map((i) => [i.id, i]));
  assert.strictEqual(by.late.cost, 500); // SO-60 never invoiced: its PO isn't COGS anywhere yet
  assert.strictEqual(by.early.cost, 50);
});

test("a PO whose reference is the customer's PO # costs that invoice; labor never counts as leftover stock", () => {
  const s = store({
    salesorders: { a: { ...so('SO-347', 5000), id: 'a' }, b: { ...so('SO-623', 9000), id: 'b' } },
    purchaseorders: {
      pL: { id: 'pL', number: 'PO-472', date: '2026-08-25', status: 'billed', vendor_name: 'LABOR/WAGES', reference_number: 'SO-347', so_numbers: ['SO-347'], total: 3000 },
      pC: { id: 'pC', number: 'PO-792', date: '2026-11-03', status: 'billed', vendor_name: 'ONLINE PURCHASES', reference_number: '4602073512', so_numbers: [], total: 1500 },
    },
    costTrace: { items: { 'id:cc': { checked: '2026-12-01', pos: [{ id: 'pL', number: 'PO-472', date: '2026-08-25' }] } }, pos: { pL: { number: 'PO-472', date: '2026-08-25', lines: [{ item_id: 'cc', rate: 3000 }] } } },
    invoices: {
      first: inv({ id: 'first', date: '2026-08-30', customer_id: 'v', customer_name: 'V', sales: 5000, salesorders: [{ number: 'SO-347', sub_total: 5000 }] }),
      job: inv({ id: 'job', date: '2026-11-02', customer_id: 'v', customer_name: 'V', sales: 9000, customer_po: '4602073512', salesorders: [{ number: 'SO-623', sub_total: 9000 }],
        lines: [{ item_id: 'cc', name: 'Inventory Count Reconciliation', desc: 'Service - Inventory Count', qty: 1, pp: 4000 }] }),
      other: inv({ id: 'other', date: '2026-11-05', customer_id: 'v', customer_name: 'V', sales: 4000, lines: [{ item_id: 'cc', name: 'Count', desc: '', qty: 1, pp: 0 }] }),
    },
  });
  const m = metrics.buildModel(s);
  const by = Object.fromEntries(m.invoices.map((i) => [i.id, i]));
  assert.strictEqual(by.job.cost, 1500);
  assert.strictEqual(by.job.cost_source, 'po');
  assert.deepStrictEqual(by.job.po_numbers, ['PO-792']);
  assert.strictEqual(by.other.cost, 3000); // labor PO: charged at its rate, not treated as leftover stock
  assert.strictEqual(by.other.cost_source, 'last_paid');
  assert.strictEqual(m.unlinkedPOs.length, 0);
});

test('draft, unapproved and rejected POs are never cost', () => {
  const s = store({
    salesorders: { a: { ...so('SO-70', 1000), id: 'a' } },
    purchaseorders: {
      real: { id: 'real', number: 'PO-R', date: '2026-11-01', status: 'billed', so_numbers: ['SO-70'], total: 400 },
      d: { id: 'd', number: 'PO-D', date: '2026-11-02', status: 'draft', so_numbers: ['SO-70'], total: 47.25 },
      p: { id: 'p', number: 'PO-P', date: '2026-11-02', status: 'pending_approval', so_numbers: ['SO-70'], total: 99 },
      x: { id: 'x', number: 'PO-X', date: '2026-11-02', status: 'rejected', so_numbers: [], total: 15 },
    },
    invoices: { i: inv({ id: 'i', date: '2026-11-05', customer_id: 'c', customer_name: 'C', sales: 1000, salesorders: [{ number: 'SO-70', sub_total: 1000 }] }) },
  });
  const m = metrics.buildModel(s);
  assert.strictEqual(m.invoices[0].cost, 400);
  assert.deepStrictEqual(m.unlinkedPOs, []);
});

test("leftovers from a PO linked by the customer's PO # are not costed again", () => {
  const s = store({
    purchaseorders: { pC: { id: 'pC', number: 'PO-9', date: '2026-11-01', status: 'billed', reference_number: 'CUST-4455', so_numbers: [], total: 800 } },
    costTrace: { items: { 'id:g': { checked: '2026-12-01', pos: [{ id: 'pC', number: 'PO-9', date: '2026-11-01' }] } }, pos: { pC: { number: 'PO-9', date: '2026-11-01', lines: [{ item_id: 'g', rate: 8 }] } } },
    invoices: {
      job: inv({ id: 'job', date: '2026-11-03', customer_id: 'c', customer_name: 'C', sales: 1200, customer_po: 'CUST-4455' }),
      later: inv({ id: 'later', date: '2026-12-01', customer_id: 'd', customer_name: 'D', sales: 300, lines: [{ item_id: 'g', qty: 10, pp: 0 }] }),
    },
  });
  const by = Object.fromEntries(metrics.buildModel(s).invoices.map((i) => [i.id, i]));
  assert.strictEqual(by.job.cost, 800);
  assert.strictEqual(by.later.cost, 0);
  assert.strictEqual(by.later.cost_source, 'in_cogs');
});

test('reconciliation: every PO dollar on a fully invoiced SO lands on exactly one invoice; P&L ties to the dashboard', () => {
  const { buildPnl } = require('../server/pnl');
  const { generateDemoData } = require('../server/demo');
  const data = generateDemoData('2026-01-01');
  const m = metrics.buildModel({ version: Math.random(), data });
  // PO conservation, per fully invoiced SO.
  const poBySO = {};
  for (const po of m.purchaseorders) {
    if (po.so_numbers.length !== 1) continue;
    poBySO[po.so_numbers[0]] = (poBySO[po.so_numbers[0]] || 0) + po.total;
  }
  let checked = 0;
  for (const [n, poTotal] of Object.entries(poBySO)) {
    const invs = m.invoices.filter((i) => (i.salesorders || []).length === 1 && i.salesorders[0].number === n);
    const sub = invs.length ? invs[0].salesorders[0].sub_total : 0;
    const billed = invs.reduce((a, i) => a + (i.sub_total || i.sales), 0);
    if (!invs.length || Math.abs(billed - sub) > 0.01 || invs.some((i) => i.cost_source !== 'po')) continue;
    const cost = invs.reduce((a, i) => a + i.cost, 0);
    assert.ok(Math.abs(cost - poTotal) < 0.05 * invs.length, `${n}: invoices carry ${cost}, POs total ${poTotal}`);
    checked++;
  }
  assert.ok(checked > 5, `only ${checked} SOs checked`);
  // P&L month = the same invoices the dashboard uses.
  const today = metrics.todayIn();
  const pnl = buildPnl(m, today, 6);
  for (const mo of pnl.months) {
    const ym = mo.month.slice(0, 7);
    const invs = m.invoices.filter((i) => i.date.startsWith(ym));
    const r2 = (x) => Math.round(x * 100) / 100;
    const credited = m.credits.filter((c) => c.date.startsWith(ym)).reduce((a, c) => a + c.amount, 0);
    assert.strictEqual(r2(mo.revenue), r2(invs.reduce((a, i) => a + i.sales, 0) - credited));
    assert.strictEqual(r2(mo.productCost), r2(invs.reduce((a, i) => a + (i.cost || 0), 0)));
    assert.strictEqual(r2(mo.grossProfit), r2(mo.revenue - mo.productCost - mo.shipping - mo.labor));
    assert.strictEqual(r2(mo.netProfit), r2(mo.grossProfit - mo.opex));
    assert.strictEqual(r2(mo.opex), r2(mo.opexGroups.reduce((a, g) => a + g.amount, 0)));
  }
});

test('credit notes come off sales and gross profit in the month issued, for the right rep and customer', () => {
  const { buildPnl } = require('../server/pnl');
  const s = store({
    invoices: {
      a: inv({ id: 'a', number: 'INV-1', date: '2026-11-05', customer_id: 'c1', customer_name: 'A', salesperson_id: 'd', salesperson_name: 'Dom Pedota', sales: 1000, inventory_cost: 600 }),
      b: inv({ id: 'b', number: 'INV-2', date: '2026-11-06', customer_id: 'c2', customer_name: 'B', salesperson_id: 'r', salesperson_name: 'Rob Peterson', sales: 500, inventory_cost: 200 }),
    },
    creditnotes: {
      k: { id: 'k', number: 'CN-1', date: '2026-12-02', status: 'closed', customer_id: 'c1', customer_name: 'A', salesperson_id: '', salesperson_name: '', amount: 150, invoice_numbers: ['INV-1'] },
      v: { id: 'v', number: 'CN-2', date: '2026-12-02', status: 'void', customer_id: 'c2', customer_name: 'B', amount: 99, invoice_numbers: ['INV-2'] },
    },
  });
  const m = metrics.buildModel(s);
  const company = metrics.dashboard(m, { isCompany: true, matcher: metrics.companyMatcher }, metrics.resolvePeriod('this_month', '2026-12-10'), '2026-12-10');
  assert.strictEqual(company.kpi.sales, -150);
  assert.strictEqual(company.kpi.credits, 150);
  assert.strictEqual(company.kpi.gp, -150);
  assert.strictEqual(company.reps.find((r) => r.name === 'Dom Pedota').sales, -150);
  const rob = metrics.dashboard(m, { isCompany: false, matcher: metrics.repMatcher({ name: 'Rob Peterson' }) }, metrics.resolvePeriod('this_month', '2026-12-10'), '2026-12-10');
  assert.strictEqual(rob.kpi.credits, 0);
  const nov = metrics.dashboard(m, { isCompany: true, matcher: metrics.companyMatcher }, metrics.resolvePeriod('last_month', '2026-12-10'), '2026-12-10');
  assert.strictEqual(nov.kpi.sales, 1500);
  const pnl = buildPnl(m, '2026-12-10', 2);
  assert.strictEqual(pnl.months[1].grossSales, 0);
  assert.strictEqual(pnl.months[1].credits, 150);
  assert.strictEqual(pnl.months[1].revenue, -150);
  assert.strictEqual(pnl.months[0].revenue, 1500);
  const detail = metrics.customerDetail(m, { matcher: metrics.companyMatcher }, 'c1', '2026-12-10');
  assert.strictEqual(detail.lifetime.sales, 850);
});

// ---- costing PO-linked invoices by what shipped (po-lines.js)
const L = (item_id, qty, rate, name = '') => ({ item_id, name, desc: '', qty, rate, pp: 0 });

test('DMC split billing: each invoice carries only the PO lines it shipped, nothing counted twice', () => {
  // SO-00780: gloves on PO-00960 ($4,145), chemical gloves on PO-00961 ($521.20); billed as two invoices.
  const s = store({
    salesorders: { a: { ...so('SO-780', 5326.16), id: 'a', status: 'invoiced' } },
    purchaseorders: {
      g: { id: 'g', number: 'PO-960', date: '2026-12-07', status: 'billed', vendor_name: 'Arbill', so_numbers: ['SO-780'], total: 4145 },
      c: { id: 'c', number: 'PO-961', date: '2026-12-07', status: 'open', vendor_name: 'Liberty Safety', so_numbers: ['SO-780'], total: 521.2 },
    },
    poDetails: {
      g: { lines: [L('gl', 500, 2.9), L('ec', 500, 2.49), L('gm', 500, 2.9)] },
      c: { lines: [L('chem', 4, 130.3)] },
    },
    invoices: {
      i1: inv({ id: 'i1', number: 'INV-753', date: '2026-12-14', customer_id: 'dmc', customer_name: 'DMC', sales: 4610, salesorders: [{ number: 'SO-780', sub_total: 5326.16 }],
        lines: [L('gl', 500, 3.29), L('ec', 500, 2.64), L('gm', 500, 3.29)] }),
      i2: inv({ id: 'i2', number: 'INV-761', date: '2026-12-15', customer_id: 'dmc', customer_name: 'DMC', sales: 716.16, salesorders: [{ number: 'SO-780', sub_total: 5326.16 }],
        lines: [L('chem', 4, 179.04)] }),
    },
  });
  const by = Object.fromEntries(metrics.buildModel(s).invoices.map((i) => [i.id, i]));
  assert.strictEqual(by.i1.cost, 4145);
  assert.strictEqual(by.i1.gp, 465);
  assert.deepStrictEqual(by.i1.po_numbers, ['PO-960']);
  assert.strictEqual(by.i2.cost, 521.2);
  assert.deepStrictEqual(by.i2.po_numbers, ['PO-961']);
});

test("one PO billed over two invoices: the first takes what it shipped, the second isn't charged it again", () => {
  // $3,000 order, $2,000 PO for 100 units. Invoice 1 ships all 100; invoice 2 bills the rest of the order.
  const s = store({
    salesorders: { a: { ...so('SO-1', 3000), id: 'a', status: 'invoiced' } },
    purchaseorders: { p: { id: 'p', number: 'PO-1', date: '2026-11-01', status: 'billed', so_numbers: ['SO-1'], total: 2000 } },
    poDetails: { p: { lines: [L('w', 100, 20)] } },
    costTrace: { items: { 'id:w': { checked: '2026-12-01', pos: [{ id: 'p', number: 'PO-1', date: '2026-11-01' }] } }, pos: { p: { number: 'PO-1', date: '2026-11-01', lines: [{ item_id: 'w', rate: 20 }] } } },
    invoices: {
      a: inv({ id: 'a', number: 'INV-1', date: '2026-11-05', customer_id: 'c', customer_name: 'C', sales: 1500, salesorders: [{ number: 'SO-1', sub_total: 3000 }], lines: [L('w', 100, 15)] }),
      b: inv({ id: 'b', number: 'INV-2', date: '2026-11-20', customer_id: 'c', customer_name: 'C', sales: 1500, salesorders: [{ number: 'SO-1', sub_total: 3000 }], lines: [L('svc', 1, 1500, 'Setup')] }),
    },
  });
  const by = Object.fromEntries(metrics.buildModel(s).invoices.map((i) => [i.id, i]));
  assert.strictEqual(by.a.cost, 2000);
  assert.strictEqual(by.a.gp, -500);
  assert.strictEqual(by.b.cost, 0);
  assert.strictEqual(by.b.gp, 1500);
});

test('partial shipments of one product split the PO by quantity', () => {
  const s = store({
    salesorders: { a: { ...so('SO-2', 3000), id: 'a', status: 'invoiced' } },
    purchaseorders: { p: { id: 'p', number: 'PO-2', date: '2026-11-01', status: 'billed', so_numbers: ['SO-2'], total: 2000 } },
    poDetails: { p: { lines: [L('w', 100, 20)] } },
    invoices: {
      a: inv({ id: 'a', number: 'INV-1', date: '2026-11-05', customer_id: 'c', customer_name: 'C', sales: 1800, salesorders: [{ number: 'SO-2', sub_total: 3000 }], lines: [L('w', 60, 30)] }),
      b: inv({ id: 'b', number: 'INV-2', date: '2026-11-20', customer_id: 'c', customer_name: 'C', sales: 1200, salesorders: [{ number: 'SO-2', sub_total: 3000 }], lines: [L('w', 40, 30)] }),
    },
  });
  const by = Object.fromEntries(metrics.buildModel(s).invoices.map((i) => [i.id, i]));
  assert.strictEqual(by.a.cost, 1200);
  assert.strictEqual(by.b.cost, 800);
});

test('Econo-Pak: stock bought on the order costs only what shipped; the rest is costed when it sells', () => {
  // PO-00978: 60 rolls @ $70 + 100 rolls @ $42 = $8,400. INV-000769 ships 15 + 15.
  const s = store({
    salesorders: { a: { ...so('SO-794', 3405), id: 'a', status: 'invoiced' } },
    purchaseorders: { p: { id: 'p', number: 'PO-978', date: '2026-12-08', status: 'billed', vendor_name: 'Dana Poly', so_numbers: ['SO-794'], total: 8400 } },
    poDetails: { p: { lines: [L('big', 60, 70), L('small', 100, 42)] } },
    costTrace: {
      items: { 'id:big': { checked: '2026-12-31', pos: [{ id: 'p', number: 'PO-978', date: '2026-12-08' }] } },
      pos: { p: { number: 'PO-978', date: '2026-12-08', lines: [{ item_id: 'big', rate: 70 }, { item_id: 'small', rate: 42 }] } },
    },
    invoices: {
      e: inv({ id: 'e', number: 'INV-769', date: '2026-12-15', customer_id: 'ep', customer_name: 'Econo-Pak', sales: 3405, salesorders: [{ number: 'SO-794', sub_total: 3405 }],
        lines: [L('big', 15, 121), L('small', 15, 106)] }),
      later: inv({ id: 'later', number: 'INV-800', date: '2026-12-28', customer_id: 'x', customer_name: 'X', sales: 1300, lines: [L('big', 10, 130)] }),
    },
  });
  const by = Object.fromEntries(metrics.buildModel(s).invoices.map((i) => [i.id, i]));
  assert.strictEqual(by.e.cost, 1680); // 15 × $70 + 15 × $42
  assert.strictEqual(by.e.gp, 1725);
  assert.strictEqual(by.later.cost, 700); // 10 leftover rolls at $70, not $0
  assert.strictEqual(by.later.cost_source, 'last_paid');
});

test('an order not fully billed yet: unshipped PO lines wait instead of landing on the first invoice', () => {
  const s = store({
    salesorders: { a: { ...so('SO-3', 2000), id: 'a', status: 'partially_invoiced', order_status: 'open', invoiced_status: 'partially_invoiced' } },
    purchaseorders: { p: { id: 'p', number: 'PO-3', date: '2026-11-01', status: 'billed', so_numbers: ['SO-3'], total: 1300 } },
    poDetails: { p: { lines: [L('a', 10, 50), L('b', 10, 75), { item_id: '', desc: 'Freight', qty: 1, rate: 50 }] } },
    invoices: {
      i: inv({ id: 'i', number: 'INV-1', date: '2026-11-05', customer_id: 'c', customer_name: 'C', sales: 800, salesorders: [{ number: 'SO-3', sub_total: 2000 }], lines: [L('a', 10, 80)] }),
    },
  });
  const m = metrics.buildModel(s);
  // Item a: 10 × $50. Item b hasn't shipped. Freight ($50, no product) is spread by invoiced share: 50 × 800/2000.
  assert.strictEqual(m.invoices[0].cost, 520);
});

test('PO lines in a different unit than the invoice are spread by value, not matched by quantity', () => {
  const s = store({
    salesorders: { a: { ...so('SO-4', 1000), id: 'a', status: 'invoiced' } },
    purchaseorders: { p: { id: 'p', number: 'PO-4', date: '2026-11-01', status: 'billed', so_numbers: ['SO-4'], total: 600 } },
    poDetails: { p: { lines: [L('box', 10, 60)] } }, // 10 cases @ $60
    invoices: { i: inv({ id: 'i', number: 'INV-1', date: '2026-11-05', customer_id: 'c', customer_name: 'C', sales: 1000, salesorders: [{ number: 'SO-4', sub_total: 1000 }], lines: [L('box', 1000, 1)] }) }, // 1,000 each @ $1
  });
  assert.strictEqual(metrics.buildModel(s).invoices[0].cost, 600);
});

test("a stock item billed on an order with a PO gets its last paid cost; the order's PO isn't stretched over it", () => {
  const s = store({
    salesorders: { a: { ...so('SO-5', 1500), id: 'a', status: 'invoiced' } },
    purchaseorders: { p: { id: 'p', number: 'PO-5', date: '2026-11-01', status: 'billed', so_numbers: ['SO-5'], total: 800 } },
    poDetails: { p: { lines: [L('w', 100, 8)] } },
    costTrace: {
      items: { 'id:chem': { checked: '2026-12-01', pos: [{ id: 'old', number: 'PO-OLD', date: '2026-10-01' }] } },
      pos: { old: { number: 'PO-OLD', date: '2026-10-01', lines: [{ item_id: 'chem', rate: 130.3 }] } },
    },
    invoices: {
      i: inv({ id: 'i', number: 'INV-1', date: '2026-11-05', customer_id: 'c', customer_name: 'C', sales: 1500, salesorders: [{ number: 'SO-5', sub_total: 1500 }],
        lines: [L('w', 100, 10), L('chem', 2, 250)] }),
    },
  });
  const i = metrics.buildModel(s).invoices[0];
  assert.strictEqual(i.cost, 800 + 2 * 130.3);
  assert.deepStrictEqual(i.po_numbers.sort(), ['PO-5', 'PO-OLD']);
});

test("Miller's Launch: a stock order on the customer's PO only charges the product that invoice sold", () => {
  // PO-01020 (United Abrasives, STOCK ORDER / SO-00826): 11 products, $4,229.80. INV-000786 sold
  // only 50 × UA20172 @ $8.67 from it; the rest went on the shelf. Other POs on the order are its own.
  const S = (item_id, qty, rate) => ({ ...L(item_id, qty, rate), stock: true });
  const others = [S('22053', 150, 2.95), S('22047', 200, 2.7), S('22071', 150, 2.46), S('22072', 50, 2.63), S('20030', 50, 8.04),
    S('23106', 50, 2.36), S('20170', 150, 4.7), S('23318', 100, 3.28), S('78146', 40, 16.05), S('23455', 10, 11.83)];
  const s = store({
    salesorders: { a: { ...so('SO-826', 2146.82), id: 'a', status: 'invoiced' } },
    purchaseorders: {
      ua: { id: 'ua', number: 'PO-1020', date: '2026-12-16', status: 'open', vendor_name: 'United Abrasives', reference_number: 'STOCK ORDER / SO-00826', so_numbers: ['SO-826'], total: 4229.8 },
      ua2: { id: 'ua2', number: 'PO-1027', date: '2026-12-17', status: 'open', vendor_name: 'United Abrasives', so_numbers: ['SO-826'], total: 271.32 },
      z: { id: 'z', number: 'PO-1018', date: '2026-12-16', status: 'open', vendor_name: 'Zoro', so_numbers: ['SO-826'], total: 584.05 },
    },
    poDetails: {
      ua: { lines: [...others, S('20172', 50, 8.67)] },
      ua2: { lines: [L('20162', 30, 8.43), { item_id: '', desc: 'Freight', qty: 1, rate: 18.42 }] },
      z: { lines: [L('glL', 3, 89.88), L('glXL', 3, 89.88), L('kn', 3, 14.59), { item_id: '', desc: 'Shipping', qty: 1, rate: 1.0 }] },
    },
    invoices: {
      m: inv({ id: 'm', number: 'INV-786', date: '2026-12-22', customer_id: 'ml', customer_name: "Miller's Launch", sales: 2146.82, salesorders: [{ number: 'SO-826', sub_total: 2146.82 }],
        lines: [L('glL', 3, 126.72), L('glXL', 3, 126.72), L('kn', 3, 12.87), L('20172', 50, 17.34), L('20162', 30, 12.05)] }),
    },
  });
  const i = metrics.buildModel(s).invoices[0];
  // 50 × 8.67 + 30 × 8.43 + 18.42 freight + 6 × 89.88 + 3 × 14.59 + 1.00 shipping
  assert.strictEqual(i.cost, 433.5 + 252.9 + 18.42 + 539.28 + 43.77 + 1);
  assert.ok(i.gp > 0);
});
