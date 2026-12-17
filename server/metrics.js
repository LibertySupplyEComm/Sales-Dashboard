'use strict';
/**
 * Turns the cached Zoho data into dashboard numbers.
 *
 * Definitions
 *  - Sales (excl. tax): invoice total minus sales tax. Void invoices never count; drafts count
 *    only when INCLUDE_DRAFT_INVOICES=true.
 *  - Cost: the purchase orders tied to the invoice. A PO is tied to sales orders through the
 *    SO numbers in its reference # (e.g. "SO-00683 / SO-00710"). A PO that covers several SOs
 *    is split across them by SO value, and each SO's PO cost is spread over its invoices by
 *    invoiced value (so partial invoicing gets a proportional share). If no PO is tied to an
 *    invoice (e.g. shipped from stock) Zoho's inventory cost for the items is used instead,
 *    unless INVENTORY_COST_FALLBACK=false.
 *  - Gross profit = Sales (excl. tax) - Cost.
 *  - Shipping & postage: company total of the shipping expense accounts. A rep's allocation is
 *    that total multiplied by the rep's share of company sales in the same period.
 */
const config = require('./config');
const { addMonths } = require('./sync');
const { tracedCost } = require('./cost-trace');
const { matchPOLines, uncostedLines } = require('./po-lines');

// Zoho sales order states that count as confirmed (order_status "open" in the API).
const CONFIRMED = new Set(['open', 'confirmed', 'partially_invoiced', 'overdue']);

const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const pct = (a, b) => (b ? (a / b) * 100 : null);

function todayIn(tz = config.timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function monthStart(iso) { return `${iso.slice(0, 7)}-01`; }
function monthEnd(iso) { return addDays(addMonths(monthStart(iso), 1), -1); }
function quarterStart(iso) {
  const m = Number(iso.slice(5, 7));
  const qm = String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0');
  return `${iso.slice(0, 4)}-${qm}-01`;
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (iso) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(2, 4)}`;

const PERIODS = {
  this_month: 'This Month',
  last_month: 'Last Month',
  this_quarter: 'This Quarter',
  last_quarter: 'Last Quarter',
  ytd: 'Year to Date',
  last_year: 'Last Year',
  custom: 'Custom',
};

/** Resolve a period key into a date range plus the comparison range. */
function resolvePeriod(key, today = todayIn(), customStart, customEnd) {
  let start; let end; let shift;
  switch (key) {
    case 'last_month': start = addMonths(monthStart(today), -1); end = monthEnd(start); shift = -1; break;
    case 'this_quarter': start = quarterStart(today); end = today; shift = -3; break;
    case 'last_quarter': start = addMonths(quarterStart(today), -3); end = addDays(quarterStart(today), -1); shift = -3; break;
    case 'ytd': start = `${today.slice(0, 4)}-01-01`; end = today; shift = -12; break;
    case 'last_year': start = `${Number(today.slice(0, 4)) - 1}-01-01`; end = `${Number(today.slice(0, 4)) - 1}-12-31`; shift = -12; break;
    case 'custom': {
      const valid = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
      if (valid(customStart) && valid(customEnd) && customStart <= customEnd) {
        start = customStart; end = customEnd;
        const days = Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1;
        return { key, label: `${start} → ${end}`, start, end, prevStart: addDays(start, -days), prevEnd: addDays(start, -1), compareLabel: 'prior period' };
      }
      key = 'this_month';
    }
    // falls through
    default: key = 'this_month'; start = monthStart(today); end = today; shift = -1;
  }
  // Full periods compare to the full prior period; to-date periods compare to the same span.
  const fullPrior = ['last_month', 'last_quarter'].includes(key);
  const prevStart = addMonths(start, shift);
  const prevEnd = fullPrior ? addDays(start, -1) : addMonths(end, shift);
  const compareLabel = { this_month: 'same days last month', last_month: 'month before', this_quarter: 'same span last quarter', last_quarter: 'quarter before', ytd: 'same span last year', last_year: 'year before' }[key];
  return { key, label: PERIODS[key], start, end, prevStart, prevEnd, compareLabel };
}

const inRange = (d, s, e) => d >= s && d <= e;
const SHIP_ACCOUNTS = new Set(config.sync.shippingExpenseAccounts.map((a) => a.trim().toLowerCase()));
const isShipping = (name) => SHIP_ACCOUNTS.has(String(name || '').trim().toLowerCase());
/** A customer PO # / reference token, comparable across documents ('' if too short to trust). */
const poToken = (v) => { const t = String(v || '').trim().toUpperCase(); return t.length >= 4 && /\d/.test(t) ? t : ''; };

// ---------------------------------------------------------------- model

let cached = { version: -1, model: null };

function buildModel(store, cfg = config.metrics) {
  if (cached.version === store.version && cached.model) return cached.model;
  const data = store.data;
  const all = Object.values(data.invoices);
  const included = all
    .map((i) => ({ ...i }))
    .filter((i) => i.status !== 'void' && (cfg.includeDraftInvoices || i.status !== 'draft'))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const drafts = all.filter((i) => i.status === 'draft');
  const salesorders = Object.values(data.salesorders);
  // Only real orders count as cost: drafts, unapproved and rejected POs were never placed.
  const purchaseorders = Object.values(data.purchaseorders)
    .filter((p) => !['cancelled', 'draft', 'pending_approval', 'rejected', 'void'].includes(p.status));
  const soByNum = Object.fromEntries(salesorders.map((s) => [s.number, s]));

  // 2. Work out how much of each SO each invoice represents.
  const soInvoiced = {}; const soSubTotal = {};
  for (const inv of included) {
    const base = inv.sub_total || inv.sales;
    const sos = inv.salesorders || [];
    const sumSub = sos.reduce((a, s) => a + (s.sub_total || 0), 0);
    inv._portions = sos.map((s) => ({ number: s.number, amount: sos.length === 1 ? base : (sumSub > 0 ? base * (s.sub_total / sumSub) : base / sos.length) }));
    for (const p of inv._portions) soInvoiced[p.number] = (soInvoiced[p.number] || 0) + p.amount;
    for (const s of sos) soSubTotal[s.number] = Math.max(soSubTotal[s.number] || 0, s.sub_total || 0);
  }

  const invsBySO = {};
  for (const inv of included) for (const p of inv._portions) (invsBySO[p.number] = invsBySO[p.number] || []).push(inv);
  const fullyBilled = (n) => {
    const so = soByNum[n];
    if (so && (['invoiced', 'closed'].includes(so.status) || so.order_status === 'closed' || so.invoiced_status === 'invoiced')) return true;
    return soSubTotal[n] > 0 && (soInvoiced[n] || 0) >= soSubTotal[n] - 0.01;
  };

  // 1. Match PO lines to what each invoice shipped (see po-lines.js); whatever can't be matched
  // line by line (or a whole PO without line detail) is spread across the SOs it references.
  const lines = matchPOLines(purchaseorders, data.poDetails || {}, invsBySO, fullyBilled);
  const soCost = {}; const soPOs = {}; const unlinkedPOs = []; const wholeSOs = new Set();
  for (const po of purchaseorders) {
    if (!po.so_numbers.length) { unlinkedPOs.push(po); continue; }
    if (!lines.lineLevel.has(po.id)) po.so_numbers.forEach((n) => wholeSOs.add(n));
    const spread = lines.lineLevel.has(po.id) ? lines.pools[po.id] : po.total;
    const weights = po.so_numbers.map((n) => (soByNum[n] ? soByNum[n].total : 0));
    const sumW = weights.reduce((a, b) => a + b, 0);
    po.so_numbers.forEach((n, i) => {
      const share = sumW > 0 ? weights[i] / sumW : 1 / po.so_numbers.length;
      soCost[n] = (soCost[n] || 0) + spread * share;
      if (!lines.lineLevel.has(po.id) || Math.abs(spread) > 0.005) (soPOs[n] = soPOs[n] || []).push(po.number);
    });
  }

  // 1b. POs with no SO # whose reference is the customer's PO # on an invoice: cost of those invoices.
  const custPOCost = {}; const custPONums = {}; const custLinkedPOs = [];
  const byCustPO = {};
  for (const inv of included) {
    for (const ref of [inv.customer_po, inv.reference_number]) {
      const key = poToken(ref);
      if (key && !/^SO-\d+$/i.test(key)) (byCustPO[key] = byCustPO[key] || new Set()).add(inv);
    }
  }
  for (let k = unlinkedPOs.length - 1; k >= 0; k--) {
    const po = unlinkedPOs[k];
    const hits = new Set();
    for (const t of String(po.reference_number || '').split(/[\s,/;#]+/)) for (const inv of byCustPO[poToken(t)] || []) hits.add(inv);
    if (!hits.size) continue;
    const invs = [...hits]; const sum = invs.reduce((a, i) => a + i.sales, 0);
    for (const inv of invs) {
      custPOCost[inv.id] = (custPOCost[inv.id] || 0) + po.total * (sum > 0 ? inv.sales / sum : 1 / invs.length);
      (custPONums[inv.id] = custPONums[inv.id] || []).push(po.number);
    }
    custLinkedPOs.push(po.id);
    unlinkedPOs.splice(k, 1);
  }

  // POs tied to a sales order that has been invoiced: their full cost is already COGS on that
  // order, even when part of what they bought went into stock.
  const poVendor = Object.fromEntries(purchaseorders.map((p) => [p.id, p.vendor_name]));
  // (POs costed line by line aren't: their unsold units are stock, costed when they sell.)
  const countedPOs = new Set(purchaseorders.filter((p) => !lines.lineLevel.has(p.id) && p.so_numbers.some((n) => soInvoiced[n] > 0)).map((p) => p.id));
  // POs tied to an invoice by the customer's PO # are COGS on that invoice too.
  custLinkedPOs.forEach((id) => countedPOs.add(id));

  // 3. Cost + profit per invoice.
  for (const inv of included) {
    let poCost = 0; const poNumbers = new Set();
    for (const p of inv._portions) {
      if (!soCost[p.number]) continue;
      const denom = Math.max(soInvoiced[p.number] || 0, soSubTotal[p.number] || 0);
      poCost += denom > 0 ? soCost[p.number] * (p.amount / denom) : 0;
      (soPOs[p.number] || []).forEach((n) => poNumbers.add(n));
    }
    if (custPOCost[inv.id]) { poCost += custPOCost[inv.id]; custPONums[inv.id].forEach((n) => poNumbers.add(n)); }
    if (lines.lineCost[inv.id]) { poCost += lines.lineCost[inv.id]; lines.linePOs[inv.id].forEach((n) => poNumbers.add(n)); }
    const traceOpts = { inventoryFallback: cfg.inventoryCostFallback, countedPOs, countedLines: lines.pooledLines, poVendor };
    // On an order costed line by line, products no PO on the order bought came from stock:
    // cost those at their last paid price (unless a product line on the order couldn't be matched,
    // whose spread may already cover them).
    const sos = inv._portions.map((p) => p.number);
    const lineLevelOrder = sos.some((n) => purchaseorders.some((po) => lines.lineLevel.has(po.id) && po.so_numbers.includes(n)));
    if (poCost !== 0 && lineLevelOrder && !sos.some((n) => lines.itemPool.has(n) || wholeSOs.has(n))) {
      const extra = uncostedLines(inv, lines);
      const t = extra.length ? tracedCost({ ...inv, lines: extra }, data.costTrace, traceOpts) : null;
      if (t) { poCost += t.cost; t.pos.forEach((n) => poNumbers.add(n)); }
      else if (cfg.inventoryCostFallback) poCost += extra.reduce((a, l) => a + l.qty * (l.pp || 0), 0);
    }
    const traced = poCost !== 0 ? null : tracedCost(inv, data.costTrace, traceOpts);
    if (poCost !== 0) { inv.cost = r2(poCost); inv.cost_source = 'po'; }
    else if (traced) { inv.cost = traced.cost; inv.cost_source = traced.inCogs ? 'in_cogs' : 'last_paid'; traced.pos.forEach((n) => poNumbers.add(n)); }
    else if (cfg.inventoryCostFallback && inv.inventory_cost > 0) { inv.cost = inv.inventory_cost; inv.cost_source = 'inventory'; }
    else { inv.cost = 0; inv.cost_source = 'none'; }
    inv.gp = r2(inv.sales - inv.cost);
    inv.po_numbers = [...poNumbers];
  }

  // Sales reps seen on invoices.
  const reps = {};
  for (const inv of all) {
    if (!inv.salesperson_name && !inv.salesperson_id) continue;
    const key = inv.salesperson_id || `name:${norm(inv.salesperson_name)}`;
    reps[key] = reps[key] || { key, id: inv.salesperson_id, name: inv.salesperson_name };
  }

  // Expenses split across accounts count once per account; the split is scaled to the
  // expense's pre-tax amount.
  const allExpenses = Object.values(data.expenses).flatMap((e) => {
    if (!e.split || !e.split.length) return [e];
    const sum = e.split.reduce((a, l) => a + l.amount, 0);
    return e.split.map((l, i) => ({ ...e, id: `${e.id}:${i}`, account_name: l.account_name, amount: sum ? r2(e.amount * (l.amount / sum)) : 0 }));
  });

  // Credit notes (returns, credits, refunds): they take sales and gross profit back in the month
  // they're issued. The rep is the credit note's own, else the rep on the invoice it credits.
  const invByNum = Object.fromEntries(all.map((i) => [i.number, i]));
  const credits = Object.values(data.creditnotes || {})
    .filter((c) => !['void', 'draft'].includes(c.status) && c.amount > 0)
    .map((c) => {
      const src = (c.invoice_numbers || []).map((n) => invByNum[n]).find(Boolean);
      return {
        ...c,
        salesperson_id: c.salesperson_id || (src ? src.salesperson_id : ''),
        salesperson_name: c.salesperson_name || (src ? src.salesperson_name : ''),
      };
    })
    .sort((a, b) => (a.date < b.date ? -1 : 1));

  const model = {
    invoices: included, drafts, credits, creditNotesAccess: data.creditNotesAccess ?? null, bankAccess: data.bankAccess ?? null, salesorders, purchaseorders, unlinkedPOs,
    // Shipping & postage only (the dashboard); allExpenses feeds the admin P&L.
    expenses: allExpenses.filter((e) => isShipping(e.account_name)),
    allExpenses,
    reps: Object.values(reps).sort((a, b) => a.name.localeCompare(b.name)),
    lastSync: data.lastSync,
  };
  cached = { version: store.version, model };
  return model;
}

// ---------------------------------------------------------------- scope

/** Build a filter for a single rep (by Zoho salesperson id and/or name). */
function repMatcher(rep) {
  const id = rep.id || rep.salesperson_id || '';
  const name = norm(rep.name || rep.salesperson_name);
  return {
    invoice: (i) => (id && i.salesperson_id === id) || (!!name && norm(i.salesperson_name) === name),
    salesorder: (s) => !!name && norm(s.salesperson_name) === name,
  };
}
const companyMatcher = { invoice: () => true, salesorder: () => true };

// ---------------------------------------------------------------- calculations

/** Sales are net of credit notes; credits come off gross profit dollar for dollar. */
function summarize(invs, credits = []) {
  const gross = invs.reduce((a, i) => a + i.sales, 0);
  const credited = credits.reduce((a, c) => a + c.amount, 0);
  const sales = gross - credited;
  const cost = invs.reduce((a, i) => a + i.cost, 0);
  const gp = sales - cost;
  const customers = new Set(invs.map((i) => i.customer_id)).size;
  return {
    sales: r2(sales), grossSales: r2(gross), credits: r2(credited), creditCount: credits.length,
    cost: r2(cost), gp: r2(gp), margin: pct(gp, sales),
    invoices: invs.length, avgInvoice: invs.length ? r2(gross / invs.length) : 0, customers,
    shippingBilled: r2(invs.reduce((a, i) => a + (i.shipping_charge || 0), 0)),
  };
}

function shippingFor(model, start, end, scopeSales, isCompany) {
  const company = model.expenses.filter((e) => inRange(e.date, start, end)).reduce((a, e) => a + e.amount, 0);
  if (isCompany) return { company: r2(company), allocated: r2(company), share: 1 };
  const companySales = model.invoices.filter((i) => inRange(i.date, start, end)).reduce((a, i) => a + i.sales, 0)
    - (model.credits || []).filter((c) => inRange(c.date, start, end)).reduce((a, c) => a + c.amount, 0);
  const share = companySales > 0 ? scopeSales / companySales : 0;
  return { company: r2(company), allocated: r2(company * share), share };
}

function monthsBetween(a, b) {
  return (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));
}

function customerTable(scopeInvs, period, today, atRiskDays, scopeCredits = []) {
  const t12Start = addMonths(today, -12);
  const map = new Map();
  for (const inv of scopeInvs) {
    let c = map.get(inv.customer_id);
    if (!c) {
      c = { id: inv.customer_id, name: inv.customer_name, sales: 0, cost: 0, gp: 0, invoices: 0, t12: 0, first: inv.date, last: inv.date, ar: 0, reps: {} };
      map.set(inv.customer_id, c);
    }
    if (inv.date < c.first) c.first = inv.date;
    if (inv.date > c.last) c.last = inv.date;
    if (inRange(inv.date, period.start, period.end)) {
      c.sales += inv.sales; c.cost += inv.cost; c.gp += inv.gp; c.invoices++;
    }
    // The account's rep = whoever has sold them the most (all history).
    c.reps[inv.salesperson_name || 'Unassigned'] = (c.reps[inv.salesperson_name || 'Unassigned'] || 0) + inv.sales;
    if (inv.date > t12Start && inv.date <= today) c.t12 += inv.sales;
    if (inv.status !== 'draft' && inv.balance > 0) c.ar += inv.balance;
  }
  for (const cr of scopeCredits) {
    const c = map.get(cr.customer_id);
    if (!c) continue;
    if (inRange(cr.date, period.start, period.end)) { c.sales -= cr.amount; c.gp -= cr.amount; c.credits = (c.credits || 0) + cr.amount; }
    if (cr.date > t12Start && cr.date <= today) c.t12 -= cr.amount;
  }
  const out = [];
  for (const c of map.values()) {
    // Average over the trailing 12 months, or over the months since their first order if newer.
    const months = c.first > t12Start ? Math.min(12, monthsBetween(c.first, today) + 1) : 12;
    const topRep = Object.entries(c.reps).sort((a, b) => b[1] - a[1])[0];
    out.push({
      id: c.id, name: c.name,
      sales: r2(c.sales), cost: r2(c.cost), gp: r2(c.gp), margin: pct(c.gp, c.sales), invoices: c.invoices, credits: r2(c.credits || 0),
      avgMonthly: r2(c.t12 / months), t12: r2(c.t12), lastOrder: c.last, firstOrder: c.first, ar: r2(c.ar),
      rep: topRep ? topRep[0] : '',
      atRisk: c.t12 > 0 && c.last < addDays(today, -atRiskDays),
    });
  }
  return out.sort((a, b) => b.sales - a.sales || b.t12 - a.t12);
}

function monthlyTrend(model, scopeInvs, endIso, isCompany, months = 12, scopeCredits = []) {
  const out = [];
  let m = addMonths(monthStart(endIso), -(months - 1));
  for (let i = 0; i < months; i++, m = addMonths(m, 1)) {
    const e = monthEnd(m);
    const invs = scopeInvs.filter((x) => inRange(x.date, m, e));
    const s = summarize(invs, scopeCredits.filter((x) => inRange(x.date, m, e)));
    const ship = shippingFor(model, m, e, s.sales, isCompany);
    out.push({ month: m, label: monthLabel(m), sales: s.sales, gp: s.gp, cost: s.cost, margin: s.margin, shipping: ship.allocated });
  }
  return out;
}

/** Last `quarters` calendar quarters up to the one containing endIso (for growth by quarter). */
function quarterlyTrend(model, scopeInvs, endIso, isCompany, quarters = 8, scopeCredits = []) {
  const out = [];
  const qStart = (iso) => `${iso.slice(0, 4)}-${String(Math.floor((Number(iso.slice(5, 7)) - 1) / 3) * 3 + 1).padStart(2, '0')}-01`;
  let q = addMonths(qStart(endIso), -3 * (quarters - 1));
  for (let i = 0; i < quarters; i++, q = addMonths(q, 3)) {
    const e = monthEnd(addMonths(q, 2));
    const s = summarize(scopeInvs.filter((x) => inRange(x.date, q, e)), scopeCredits.filter((x) => inRange(x.date, q, e)));
    const ship = shippingFor(model, q, e, s.sales, isCompany);
    out.push({ month: q, label: `Q${Math.floor((Number(q.slice(5, 7)) - 1) / 3) + 1} ${q.slice(2, 4)}`, sales: s.sales, gp: s.gp, cost: s.cost, margin: s.margin, shipping: ship.allocated });
  }
  return out;
}

function invoiceRow(i) {
  return {
    id: i.id, number: i.number, date: i.date, status: i.status, customer_id: i.customer_id, customer: i.customer_name,
    rep: i.salesperson_name, sales: i.sales, cost: i.cost, gp: i.gp, margin: pct(i.gp, i.sales),
    cost_source: i.cost_source, po_numbers: i.po_numbers, so_numbers: (i.salesorders || []).map((s) => s.number),
    balance: i.balance, due_date: i.due_date, shipping_charge: i.shipping_charge,
  };
}

/**
 * Everything the dashboard needs for one scope + period.
 * @param scope { matcher, isCompany, label }
 */
function dashboard(model, scope, period, today = todayIn()) {
  const { matcher, isCompany } = scope;
  const scopeInvs = model.invoices.filter(matcher.invoice);
  const cur = scopeInvs.filter((i) => inRange(i.date, period.start, period.end));
  const prev = scopeInvs.filter((i) => inRange(i.date, period.prevStart, period.prevEnd));
  const scopeCredits = (model.credits || []).filter(matcher.invoice);
  const curCredits = scopeCredits.filter((c) => inRange(c.date, period.start, period.end));
  const kpi = summarize(cur, curCredits);
  const kpiPrev = summarize(prev, scopeCredits.filter((c) => inRange(c.date, period.prevStart, period.prevEnd)));
  const ship = shippingFor(model, period.start, period.end, kpi.sales, isCompany);
  const shipPrev = shippingFor(model, period.prevStart, period.prevEnd, kpiPrev.sales, isCompany);

  // Receivables are "right now", not period-bound.
  const open = scopeInvs.filter((i) => i.status !== 'draft' && i.balance > 0);
  const overdue = open.filter((i) => i.due_date && i.due_date < today);

  const drafts = model.drafts.filter(matcher.invoice);
  // Backlog = confirmed sales orders (Zoho "Confirmed": not draft / pending approval) still to invoice.
  const openSOs = model.salesorders
    .filter(matcher.salesorder)
    .filter((s) => CONFIRMED.has(s.order_status) && !['draft', 'void', 'closed', 'cancelled'].includes(s.status) && s.invoiced_status !== 'invoiced')
    .map((s) => ({ ...s, backlog: r2(Math.max(0, s.total - s.invoiced_amount)) }))
    .filter((s) => s.backlog > 0)
    .sort((a, b) => (a.date < b.date ? 1 : -1));

  const customers = customerTable(scopeInvs, period, today, config.metrics.atRiskDays, scopeCredits);

  const coverage = { po: { count: 0, sales: 0 }, last_paid: { count: 0, sales: 0 }, in_cogs: { count: 0, sales: 0 }, inventory: { count: 0, sales: 0 }, none: { count: 0, sales: 0 } };
  for (const i of cur) { coverage[i.cost_source].count++; coverage[i.cost_source].sales = r2(coverage[i.cost_source].sales + i.sales); }

  const result = {
    period,
    kpi: {
      ...kpi,
      shipping: ship.allocated,
      shippingCompany: ship.company,
      shippingShare: ship.share,
      netAfterShipping: r2(kpi.gp - ship.allocated),
      arOutstanding: r2(open.reduce((a, i) => a + i.balance, 0)),
      arOverdue: r2(overdue.reduce((a, i) => a + i.balance, 0)),
      overdueCount: overdue.length,
      draftCount: drafts.length,
      draftValue: r2(drafts.reduce((a, i) => a + i.sales, 0)),
      backlog: r2(openSOs.reduce((a, s) => a + s.backlog, 0)),
      backlogCount: openSOs.length,
      accounts: customers.length,
      atRiskCount: customers.filter((c) => c.atRisk).length,
      atRiskDays: config.metrics.atRiskDays,
    },
    prev: { ...kpiPrev, shipping: shipPrev.allocated, netAfterShipping: r2(kpiPrev.gp - shipPrev.allocated) },
    trend: monthlyTrend(model, scopeInvs, period.end, isCompany, 12, scopeCredits),
    trendQuarterly: quarterlyTrend(model, scopeInvs, period.end, isCompany, 8, scopeCredits),
    credits: curCredits.slice().sort((a, b) => (a.date < b.date ? 1 : -1)).map((c) => ({
      id: c.id, number: c.number, date: c.date, customer_id: c.customer_id, customer: c.customer_name, rep: c.salesperson_name,
      amount: c.amount, invoice_numbers: c.invoice_numbers || [], status: c.status,
    })),
    creditNotesAccess: model.creditNotesAccess,
    bankAccess: model.bankAccess,
    customers,
    invoices: cur.slice().sort((a, b) => (a.date < b.date ? 1 : -1)).map(invoiceRow),
    openOrders: openSOs.slice(0, 200),
    heldInvoices: drafts.slice().sort((a, b) => (a.date < b.date ? 1 : -1)).map((i) => ({
      id: i.id, number: i.number, date: i.date, customer_id: i.customer_id, customer: i.customer_name, rep: i.salesperson_name,
      sales: i.sales, so_numbers: (i.salesorders || []).map((x) => x.number),
    })),
    receivables: overdue.sort((a, b) => b.balance - a.balance).slice(0, 100).map(invoiceRow),
    costCoverage: coverage,
    shippingExpenses: isCompany ? model.expenses.filter((e) => inRange(e.date, period.start, period.end)).sort((a, b) => (a.date < b.date ? 1 : -1)) : [],
    lastSync: model.lastSync,
  };

  if (isCompany) {
    const byRep = new Map(); const credRep = new Map();
    for (const i of cur) {
      const key = i.salesperson_name || 'Unassigned';
      if (!byRep.has(key)) byRep.set(key, []);
      byRep.get(key).push(i);
    }
    for (const c of curCredits) {
      const key = c.salesperson_name || 'Unassigned';
      if (!byRep.has(key)) byRep.set(key, []);
      if (!credRep.has(key)) credRep.set(key, []);
      credRep.get(key).push(c);
    }
    result.reps = [...byRep.entries()].map(([name, invs]) => {
      const s = summarize(invs, credRep.get(name) || []);
      const allocated = kpi.sales > 0 ? ship.company * (s.sales / kpi.sales) : 0;
      return { name, ...s, shipping: r2(allocated), netAfterShipping: r2(s.gp - allocated), share: pct(s.sales, kpi.sales) };
    }).sort((a, b) => b.sales - a.sales);
    result.unlinkedPOs = model.unlinkedPOs.filter((p) => inRange(p.date, period.start, period.end))
      .sort((a, b) => b.total - a.total).slice(0, 100);
    result.unlinkedPOTotal = r2(model.unlinkedPOs.filter((p) => inRange(p.date, period.start, period.end)).reduce((a, p) => a + p.total, 0));
  }
  return result;
}

function customerDetail(model, scope, customerId, today = todayIn()) {
  const invs = model.invoices.filter((i) => i.customer_id === customerId && scope.matcher.invoice(i));
  if (!invs.length) return null;
  const creds = (model.credits || []).filter((c) => c.customer_id === customerId && scope.matcher.invoice(c));
  const trend = [];
  let m = addMonths(monthStart(today), -11);
  for (let k = 0; k < 12; k++, m = addMonths(m, 1)) {
    const e = monthEnd(m);
    const s = summarize(invs.filter((x) => inRange(x.date, m, e)), creds.filter((x) => inRange(x.date, m, e)));
    trend.push({ month: m, label: monthLabel(m), sales: s.sales, gp: s.gp });
  }
  const life = summarize(invs, creds);
  return {
    id: customerId, name: invs[0].customer_name, lifetime: life, trend,
    invoices: invs.slice().sort((a, b) => (a.date < b.date ? 1 : -1)).map(invoiceRow),
    credits: creds.slice().sort((a, b) => (a.date < b.date ? 1 : -1)).map((c) => ({ id: c.id, number: c.number, date: c.date, amount: c.amount, invoice_numbers: c.invoice_numbers || [] })),
  };
}

module.exports = {
  PERIODS, resolvePeriod, buildModel, dashboard, customerDetail, repMatcher, companyMatcher, todayIn, norm,
};
