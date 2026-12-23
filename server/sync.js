'use strict';
/**
 * Pulls invoices, sales orders, purchase orders and shipping expenses from Zoho Books
 * into a local JSON cache. Syncs are incremental: list endpoints are cheap (200 rows
 * per call), and invoice details (needed for the pre-tax totals, linked sales orders
 * and item costs) are only re-fetched when an invoice has changed.
 */
const config = require('./config');
const { lineKey, poQuery, candidates, compactPO } = require('./cost-trace');

const SO_NUMBER_RE = /SO-\d+/gi;
const num = (v) => (v === '' || v === null || v === undefined ? 0 : Number(v) || 0);
const r2 = (v) => Math.round(v * 100) / 100;

function soNumbersIn(text) {
  return [...new Set((String(text || '').match(SO_NUMBER_RE) || []).map((s) => s.toUpperCase()))];
}

function addMonths(isoDate, months) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(d, last));
  return dt.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- normalisers

/** The customer's PO # on an invoice (the "Purchase Order" custom field). */
function customerPO(d) {
  const hash = d.custom_field_hash || {};
  if (hash.cf_purchase_order) return String(hash.cf_purchase_order).trim();
  const f = (d.custom_fields || []).find((c) => /purchase order/i.test(c.label || ''));
  return f && f.value ? String(f.value).trim() : '';
}

/** Invoice detail (GET /invoices/:id) -> compact record. */
function normalizeInvoice(d) {
  const total = num(d.bcy_total ?? d.total);
  const tax = num(d.bcy_tax_total ?? d.tax_total);
  const shipping = num(d.bcy_shipping_charge ?? d.shipping_charge);

  // Linked sales orders: Zoho's own link first, then any SO-##### in the reference number.
  const salesorders = (d.salesorders || []).map((s) => ({
    number: String(s.salesorder_number || '').toUpperCase(),
    sub_total: num(s.sub_total),
  }));
  for (const n of soNumbersIn(d.reference_number)) {
    if (!salesorders.some((s) => s.number === n)) salesorders.push({ number: n, sub_total: 0 });
  }

  // Zoho's inventory cost for the lines (used only when no PO is linked), and the lines
  // themselves so unlinked invoices can be costed from each product's last purchase.
  let inventoryCost = 0;
  const lines = [];
  for (const li of d.line_items || []) {
    const qty = num(li.quantity);
    const unitCost = num(li.purchase_price);
    inventoryCost += qty * unitCost;
    lines.push({
      item_id: li.item_id ? String(li.item_id) : '', name: li.name || '', desc: li.description || '', type: li.item_type || '',
      qty, rate: num(li.bcy_rate ?? li.rate), pp: unitCost,
    });
  }

  return {
    id: String(d.invoice_id),
    number: d.invoice_number,
    date: d.date,
    due_date: d.due_date || '',
    status: d.status,
    customer_id: String(d.customer_id),
    customer_name: (d.customer_name || '').trim(),
    salesperson_id: d.salesperson_id ? String(d.salesperson_id) : '',
    salesperson_name: (d.salesperson_name || '').trim(),
    reference_number: d.reference_number || '',
    sales: r2(total - tax), // total excluding tax (includes shipping charged + adjustments)
    sub_total: num(d.bcy_sub_total ?? d.sub_total),
    tax: r2(tax),
    total: r2(total),
    shipping_charge: r2(shipping),
    balance: num(d.balance),
    salesorders,
    inventory_cost: r2(inventoryCost),
    lines,
    customer_po: customerPO(d),
    modified: d.last_modified_time || '',
  };
}

function normalizeSalesOrder(s) {
  return {
    id: String(s.salesorder_id),
    number: String(s.salesorder_number || '').toUpperCase(),
    date: s.date,
    status: s.status,
    order_status: s.order_status || s.status,
    invoiced_status: s.invoiced_status || '',
    customer_id: String(s.customer_id),
    customer_name: (s.customer_name || '').trim(),
    salesperson_name: (s.salesperson_name || '').trim(),
    total: num(s.bcy_total ?? s.total),
    invoiced_amount: num(s.total_invoiced_amount),
    reference_number: s.reference_number || '',
    shipment_date: s.shipment_date || '',
  };
}

function normalizePurchaseOrder(p) {
  return {
    id: String(p.purchaseorder_id),
    number: p.purchaseorder_number,
    date: p.date,
    status: p.status,
    vendor_name: (p.vendor_name || '').trim(),
    reference_number: p.reference_number || '',
    so_numbers: soNumbersIn(p.reference_number),
    total: num(p.total),
    modified: p.last_modified_time || '',
  };
}

function normalizeExpense(e) {
  return {
    id: String(e.expense_id),
    date: e.date,
    account_name: e.account_name,
    amount: num(e.bcy_total_without_tax ?? e.bcy_total ?? e.total),
    description: e.description || '',
    vendor_name: e.vendor_name || '',
    modified: e.last_modified_time || '',
  };
}

/** PO detail (GET /purchaseorders/:id) -> its lines, for costing by quantity shipped. */
function poLines(p) {
  return (p.line_items || []).map((l) => ({
    item_id: l.item_id ? String(l.item_id) : '',
    desc: [l.name, l.description].filter(Boolean).join(' '),
    qty: num(l.quantity) - num(l.quantity_cancelled),
    rate: num(l.bcy_rate ?? l.rate),
    // A stocked product (Zoho inventory item / Inventory Asset account): whatever this order
    // doesn't take goes on the shelf.
    stock: l.item_type === 'inventory' || /inventory asset/i.test(l.account_name || ''),
  }));
}

/** Bank feed transaction (GET /banktransactions list row) -> compact record. */
function normalizeBankTxn(t) {
  return {
    id: String(t.transaction_id || t.imported_transaction_id),
    account_id: String(t.account_id || ''),
    date: t.date,
    amount: Math.abs(num(t.amount ?? t.bcy_amount)),
    dc: String(t.debit_or_credit || '').toLowerCase(),
    type: String(t.transaction_type || '').toLowerCase(),
    status: String(t.status || '').toLowerCase(),
    source: t.source || '',
    payee: (t.payee || '').trim(),
    description: (t.description || '').trim(),
    offset: (t.offset_account_name || '').trim(),
    customer: (t.customer_name || '').trim(),
    reference: t.reference_number || '',
  };
}

/** Credit note detail (GET /creditnotes/:id) -> compact record. amount = credit before tax. */
function normalizeCreditNote(d) {
  const total = num(d.bcy_total ?? d.total);
  const tax = num(d.bcy_tax_total ?? d.tax_total);
  const invoices = new Set();
  if (d.invoice_number) invoices.add(d.invoice_number);
  for (const x of d.invoices_credited || d.invoices || []) if (x.invoice_number) invoices.add(x.invoice_number);
  return {
    id: String(d.creditnote_id),
    number: d.creditnote_number,
    date: d.date,
    status: d.status,
    customer_id: String(d.customer_id),
    customer_name: (d.customer_name || '').trim(),
    salesperson_id: d.salesperson_id ? String(d.salesperson_id) : '',
    salesperson_name: (d.salesperson_name || '').trim(),
    reference_number: d.reference_number || '',
    amount: r2(total - tax),
    total: r2(total),
    invoice_numbers: [...invoices],
    lines: (d.line_items || []).map((li) => ({ name: li.name || '', desc: li.description || '', qty: num(li.quantity), rate: num(li.bcy_rate ?? li.rate) })),
    modified: d.last_modified_time || '',
  };
}

/** Accounts of an expense split across several accounts (GET /expenses/:id line items). */
function expenseSplit(d) {
  return (d.line_items || []).map((l) => ({ account_name: l.account_name, amount: num(l.amount ?? l.item_total) }))
    .filter((l) => l.account_name && l.amount);
}

/**
 * Invoices that no purchase order covers: billed (not draft/void) and not on a sales order
 * that a PO references. These get costed from each product's last purchase.
 */
function needsCostTrace(data) {
  const poSOs = new Set(Object.values(data.purchaseorders).filter((p) => !['cancelled', 'draft', 'pending_approval', 'rejected', 'void'].includes(p.status)).flatMap((p) => p.so_numbers || []));
  return Object.values(data.invoices)
    .filter((i) => i.status !== 'void' && i.status !== 'draft' && !(i.salesorders || []).some((s) => poSOs.has(s.number)))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)); // newest first
}

/**
 * Lines on invoices whose order has POs, for products none of those POs bought (sold from
 * stock alongside the order): they're costed at last paid price too. Only where the order's
 * PO line detail is known.
 */
function stockLinesOnPOOrders(data) {
  const placed = Object.values(data.purchaseorders).filter((p) => !['cancelled', 'draft', 'pending_approval', 'rejected', 'void'].includes(p.status));
  const bought = {}; // SO # -> Set(item key) or null when some PO on it has no line detail yet
  for (const p of placed) {
    for (const n of p.so_numbers || []) {
      const det = (data.poDetails || {})[p.id];
      if (!det) { bought[n] = null; continue; }
      if (bought[n] === null) continue;
      bought[n] = bought[n] || new Set();
      for (const l of det.lines) bought[n].add(l.item_id ? `id:${l.item_id}` : `d:${String(l.desc).toLowerCase()}`);
    }
  }
  const out = [];
  for (const inv of Object.values(data.invoices)) {
    if (inv.status === 'void' || inv.status === 'draft' || !Array.isArray(inv.lines)) continue;
    const sos = (inv.salesorders || []).map((x) => x.number).filter((n) => n in bought);
    if (!sos.length || sos.some((n) => bought[n] === null)) continue;
    const lines = inv.lines.filter((l) => l.item_id && !sos.some((n) => bought[n].has(`id:${l.item_id}`)));
    if (lines.length) out.push({ id: inv.id, date: inv.date, lines });
  }
  return out;
}

// ---------------------------------------------------------------- store

class Store {
  constructor(backend = require('./storage').backendFromConfig()) {
    this.backend = backend;
    this.data = this.empty();
    this.version = 1;
    this.etag = null;
  }

  empty() {
    return {
      invoices: {}, salesorders: {}, purchaseorders: {}, expenses: {}, creditnotes: {}, poDetails: {}, bank: null, bankAccess: null, detailCalls: null, creditNotesAccess: null, costTrace: { items: {}, pos: {} },
      lastSync: null, syncStartDate: null, partial: null,
    };
  }

  async load() {
    const d = await this.backend.read();
    this.data = { ...this.empty(), ...(d || {}) };
    this.etag = await this.backend.etag();
    this.version++;
    return this;
  }

  /** Reload only if the stored copy changed (cheap metadata check). */
  async refreshIfChanged() {
    const etag = await this.backend.etag();
    if (etag && etag !== this.etag) await this.load();
  }

  async save() {
    await this.backend.write(this.data);
    this.etag = await this.backend.etag();
    this.version++;
  }

  replaceAll(data) {
    this.data = { ...this.empty(), ...data };
    this.version++;
  }
}

// ---------------------------------------------------------------- syncer

class Syncer {
  /** opts.deadline: epoch ms after which invoice details stop loading (resumed next run). */
  constructor(zoho, store, opts = {}) {
    this.zoho = zoho;
    this.store = store;
    this.deadline = opts.deadline || Infinity;
    this.status = { state: 'idle', message: '', progress: null, lastError: null, lastSync: store.data.lastSync };
    this.running = null;
  }

  sync() {
    if (!this.running) {
      this.running = this._sync()
        .catch((err) => {
          console.error('[sync] failed:', err.message);
          this.status = { ...this.status, state: 'error', lastError: err.message, message: '' };
        })
        .finally(() => { this.running = null; });
    }
    return this.running;
  }

  /**
   * Look up the last purchase of each product on invoices no PO covers (see cost-trace.js).
   * Only asks Zoho about a product again once it has sold since the last check.
   * @returns lookups left for the next run (out of time)
   */
  async traceCosts() {
    const { zoho, store } = this;
    const d = store.data;
    d.costTrace = d.costTrace || { items: {}, pos: {} };
    const ct = d.costTrace;
    const invs = needsCostTrace(d);
    const out = () => Date.now() > this.deadline;
    let left = 0;

    // 1. Line items and customer PO # for invoices cached before those were stored.
    const missing = invs.filter((i) => !i.lines || i.customer_po === undefined);
    for (const [k, inv] of missing.entries()) {
      if (out()) { left += missing.length - k; break; }
      this.set('Reading invoice lines for cost lookup', { done: k, total: missing.length });
      const body = await zoho.get(`/invoices/${inv.id}`);
      d.invoices[inv.id] = normalizeInvoice(body.invoice);
    }

    // 2. Purchase history for each product (newest sale date decides if we must re-check).
    const want = new Map();
    const extra = stockLinesOnPOOrders(d);
    const lineSets = [...invs.map((inv) => ({ date: inv.date, lines: d.invoices[inv.id].lines || [] })), ...extra];
    for (const inv of lineSets) {
      for (const line of inv.lines) {
        const key = lineKey(line);
        if (!key) continue;
        const w = want.get(key);
        if (!w || inv.date > w.lastSold) want.set(key, { line, lastSold: inv.date });
      }
    }
    const today = new Date().toISOString().slice(0, 10);
    const toCheck = [...want.entries()].filter(([key, w]) => !ct.items[key] || ct.items[key].checked <= w.lastSold);
    for (const [k, [key, w]] of toCheck.entries()) {
      if (out()) { left += toCheck.length - k; break; }
      this.set('Looking up last purchase costs', { done: k, total: toCheck.length });
      let rows = [];
      try {
        const body = await zoho.get('/purchaseorders', { ...poQuery(w.line), sort_column: 'date', sort_order: 'D', per_page: 200 });
        rows = body.purchaseorders || [];
      } catch (err) {
        console.warn(`[sync] purchase lookup failed for ${key}: ${err.message}`);
        continue; // try again next run
      }
      ct.items[key] = {
        checked: today,
        pos: rows.filter((p) => !['draft', 'cancelled', 'rejected'].includes(p.status))
          .map((p) => ({ id: String(p.purchaseorder_id), number: p.purchaseorder_number, date: p.date })),
      };
    }

    // 3. Details of the PO each line would use (its line rates).
    const needPOs = new Set();
    for (const inv of lineSets) {
      for (const line of inv.lines) {
        const hist = ct.items[lineKey(line)];
        const first = hist && candidates(hist.pos, inv.date)[0];
        if (first && !ct.pos[first.id]) needPOs.add(first.id);
      }
    }
    const poIds = [...needPOs];
    for (const [k, id] of poIds.entries()) {
      if (out()) { left += poIds.length - k; break; }
      this.set('Reading purchase order prices', { done: k, total: poIds.length });
      try {
        const body = await zoho.get(`/purchaseorders/${id}`);
        ct.pos[id] = compactPO(body.purchase_order || body.purchaseorder);
      } catch (err) {
        console.warn(`[sync] PO ${id} lookup failed: ${err.message}`);
      }
    }
    return left;
  }

  /**
   * Line detail for costing PO-linked invoices by quantity: each PO tied to a sales order (re-read
   * when it changes) and any of those orders' invoices cached without lines. The first load is a
   * lot of Zoho calls, so it's capped per day (DETAIL_CALLS_PER_DAY) and finishes over a few
   * days; until then those orders are costed the old way.
   * @returns details still to read because this run ran out of time (not the daily cap)
   */
  async loadOrderLines() {
    const { zoho, store } = this;
    const d = store.data;
    d.poDetails = d.poDetails || {};
    const today = new Date().toISOString().slice(0, 10);
    if (!d.detailCalls || d.detailCalls.day !== today) d.detailCalls = { day: today, used: 0 };
    const cap = Number(process.env.DETAIL_CALLS_PER_DAY || 900);
    const placed = Object.values(d.purchaseorders).filter((p) => !['cancelled', 'draft', 'pending_approval', 'rejected', 'void'].includes(p.status));
    const linked = placed.filter((p) => p.so_numbers && p.so_numbers.length && p.total !== 0);
    for (const id of Object.keys(d.poDetails)) if (!d.purchaseorders[id]) delete d.poDetails[id];
    const sos = new Set(linked.flatMap((p) => p.so_numbers));
    const newest = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
    // Re-read when the PO changed, or it was read before lines carried the stock flag (v2).
    const pos = linked.filter((p) => !d.poDetails[p.id] || d.poDetails[p.id].modified !== p.modified || d.poDetails[p.id].v !== 2).sort(newest);
    const invs = Object.values(d.invoices)
      .filter((i) => i.status !== 'void' && !Array.isArray(i.lines) && (i.salesorders || []).some((x) => sos.has(x.number)))
      .sort(newest);
    const jobs = [...pos.map((p) => ({ po: p })), ...invs.map((i) => ({ inv: i }))];
    let k = 0;
    for (; k < jobs.length; k++) {
      if (Date.now() > this.deadline || d.detailCalls.used >= cap) break;
      this.set('Reading order lines for costing', { done: k, total: jobs.length });
      const j = jobs[k];
      d.detailCalls.used++;
      try {
        if (j.po) {
          const body = await zoho.get(`/purchaseorders/${j.po.id}`);
          d.poDetails[j.po.id] = { v: 2, modified: j.po.modified, lines: poLines(body.purchaseorder || body.purchase_order || {}) };
        } else {
          const body = await zoho.get(`/invoices/${j.inv.id}`);
          d.invoices[j.inv.id] = normalizeInvoice(body.invoice);
        }
      } catch (err) {
        console.warn(`[sync] order lines ${j.po ? `PO ${j.po.number}` : `invoice ${j.inv.number}`}: ${err.message}`);
      }
      if (k % 50 === 49) await store.save();
    }
    d.detailsLeft = jobs.length - k;
    return d.detailCalls.used >= cap ? 0 : jobs.length - k; // over the daily cap: wait for tomorrow, don't chain
  }

  /**
   * Bank accounts and their bank-feed transactions, for the cash report. Needs
   * ZohoBooks.banking.READ: without it the rest of the sync carries on and admins are asked to
   * reconnect. Accounts: active bank and credit card accounts Zoho has a feed or balance for.
   */
  async loadBank(start) {
    const { zoho, store } = this;
    const d = store.data;
    this.set('Loading bank transactions');
    try {
      const list = (await zoho.get('/bankaccounts', { filter_by: 'Status.Active', per_page: 200 })).bankaccounts || [];
      const accts = list.filter((a) => ['bank', 'credit_card'].includes(a.account_type) && a.is_active !== false
        && (a.feeds_last_refresh_date || Number(a.bank_balance)));
      const txns = {};
      for (const a of accts) {
        // All transactions, plus the uncategorized bank-feed lines (listed separately by Zoho).
        for (const filter of ['Status.All', 'Status.Uncategorized']) {
          const rows = await zoho.listAll('/banktransactions', 'banktransactions', { account_id: a.account_id, filter_by: filter });
          for (const r of rows) {
            const t = normalizeBankTxn({ account_id: a.account_id, ...r });
            if (!t.date || t.date < start) continue;
            if (!txns[t.id] || filter === 'Status.All') txns[t.id] = t;
          }
        }
      }
      d.bank = {
        accounts: accts.map((a) => ({
          id: String(a.account_id), name: a.account_name, type: a.account_type,
          bank_balance: a.bank_balance === '' || a.bank_balance === undefined ? null : num(a.bank_balance),
          refreshed: a.feeds_last_refresh_date || '',
        })),
        txns,
      };
      d.bankAccess = true;
    } catch (err) {
      if (/\((401|403)\)|not authori[sz]ed|scope/i.test(err.message)) {
        console.warn(`[sync] bank transactions not readable: ${err.message}`);
        d.bankAccess = false;
      } else {
        // Anything else (Zoho hiccup): keep the last bank data; the rest of the sync goes on.
        console.warn(`[sync] bank transactions skipped this run: ${err.message}`);
      }
    }
  }

  set(message, progress = null) {
    this.status = { ...this.status, state: 'syncing', message, progress };
  }

  async _sync() {
    const { zoho, store } = this;
    const d = store.data;
    const start = config.sync.startDate;
    const orderStart = addMonths(start, -config.sync.lookbackMonths);
    const t0 = Date.now();
    const req0 = zoho.requestCount;

    if (d.syncStartDate && d.syncStartDate !== start) {
      // Window changed - start clean so nothing stale lingers.
      store.replaceAll({});
    }

    // Invoices: list, then fetch details for new/changed ones.
    this.set('Listing invoices');
    const invList = await zoho.listAll('/invoices', 'invoices', { date_start: start }, (n) => this.set(`Listing invoices (${n})`));
    const keep = {};
    const toFetch = [];
    for (const row of invList) {
      const id = String(row.invoice_id);
      const cached = store.data.invoices[id];
      if (cached && cached.modified === row.last_modified_time) keep[id] = cached;
      else {
        if (cached) keep[id] = cached; // keep the old copy until the new one arrives
        toFetch.push({ id, date: row.date || '' });
      }
    }
    store.data.invoices = keep; // drops deleted invoices
    toFetch.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)); // newest first
    let done = 0;
    for (const { id } of toFetch) {
      if (Date.now() > this.deadline) break; // out of time: the rest load on the next run
      this.set('Loading invoice details', { done, total: toFetch.length });
      const body = await zoho.get(`/invoices/${id}`);
      store.data.invoices[id] = normalizeInvoice(body.invoice);
      done++;
      if (done % 50 === 0) await store.save(); // keep progress if interrupted
    }

    this.set('Loading sales orders');
    const soList = await zoho.listAll('/salesorders', 'salesorders', { date_start: orderStart });
    store.data.salesorders = Object.fromEntries(soList.map((s) => [String(s.salesorder_id), normalizeSalesOrder(s)]));

    this.set('Loading purchase orders');
    const poList = await zoho.listAll('/purchaseorders', 'purchaseorders', { date_start: orderStart });
    store.data.purchaseorders = Object.fromEntries(poList.map((p) => [String(p.purchaseorder_id), normalizePurchaseOrder(p)]));

    // All expenses: shipping & postage for the dashboard, everything for the P&L.
    this.set('Loading expenses');
    const expenses = {};
    for (const e of await zoho.listAll('/expenses', 'expenses', { date_start: start })) {
      const x = normalizeExpense(e);
      // "Itemized" = split across accounts: read the split (once per change).
      if (/^itemi[sz]ed$/i.test(String(x.account_name).trim())) {
        const old = store.data.expenses[x.id];
        if (old && old.modified === x.modified && old.split) x.split = old.split;
        else {
          try { x.split = expenseSplit((await zoho.get(`/expenses/${x.id}`)).expense || {}); } catch (err) { console.warn(`[sync] expense ${x.id}: ${err.message}`); }
        }
      }
      expenses[x.id] = x;
    }
    store.data.expenses = expenses;

    // Credit notes (returns, credits, refunds to customers). Needs ZohoBooks.creditnotes.READ:
    // without it the rest of the sync carries on and admins are asked to reconnect.
    this.set('Loading credit notes');
    try {
      const cnList = await zoho.listAll('/creditnotes', 'creditnotes', { date_start: start });
      const notes = {};
      for (const row of cnList) {
        const id = String(row.creditnote_id);
        const old = store.data.creditnotes[id];
        if (old && old.modified === row.last_modified_time) { notes[id] = old; continue; }
        try { notes[id] = normalizeCreditNote((await zoho.get(`/creditnotes/${id}`)).creditnote || row); } catch (err) {
          console.warn(`[sync] credit note ${id}: ${err.message}`);
          notes[id] = old || normalizeCreditNote({ ...row, tax_total: 0, bcy_tax_total: 0 });
        }
      }
      store.data.creditnotes = notes;
      store.data.creditNotesAccess = true;
    } catch (err) {
      if (!/\((401|403)\)|not authori[sz]ed|scope/i.test(err.message)) throw err;
      console.warn(`[sync] credit notes not readable: ${err.message}`);
      store.data.creditNotesAccess = false;
    }

    await this.loadBank(start);

    const linesLeft = await this.loadOrderLines();
    const costsLeft = linesLeft + (await this.traceCosts());

    const remaining = toFetch.length - done;
    store.data.syncStartDate = start;
    store.data.lastSync = new Date().toISOString();
    store.data.partial = remaining > 0 || costsLeft > 0 ? { remaining, loaded: invList.length - remaining, costs: costsLeft } : null;
    await store.save();

    const secs = Math.round((Date.now() - t0) / 1000);
    const calls = zoho.requestCount - req0;
    console.log(`[sync] done in ${secs}s, ${calls} API calls, ${done} invoice details refreshed${remaining ? `, ${remaining} left for the next run` : ''}${costsLeft ? `, ${costsLeft} cost lookups left` : ''}`);
    this.status = {
      state: 'idle',
      message: remaining || costsLeft ? `Loaded ${invList.length - remaining} of ${invList.length} invoices` : `Synced ${invList.length} invoices`,
      progress: null, lastError: null, lastSync: store.data.lastSync, partial: store.data.partial,
    };
  }
}

module.exports = {
  normalizeBankTxn, stockLinesOnPOOrders, poLines, normalizeCreditNote, expenseSplit, Store, Syncer, needsCostTrace, normalizeInvoice, normalizeSalesOrder, normalizePurchaseOrder, normalizeExpense, soNumbersIn, addMonths,
};
