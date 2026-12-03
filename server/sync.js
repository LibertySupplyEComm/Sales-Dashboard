'use strict';
/**
 * Pulls invoices, sales orders, purchase orders and shipping expenses from Zoho Books
 * into a local JSON cache. Syncs are incremental: list endpoints are cheap (200 rows
 * per call), and invoice details (needed for the pre-tax totals, linked sales orders
 * and item costs) are only re-fetched when an invoice has changed.
 */
const config = require('./config');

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

  // Zoho's inventory cost for the lines (used only when no PO is linked).
  let inventoryCost = 0;
  for (const li of d.line_items || []) {
    const qty = num(li.quantity);
    const unitCost = num(li.purchase_price);
    inventoryCost += qty * unitCost;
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
  };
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
    return { invoices: {}, salesorders: {}, purchaseorders: {}, expenses: {}, lastSync: null, syncStartDate: null, partial: null };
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

    this.set('Loading shipping & postage expenses');
    const expenses = {};
    for (const account of config.sync.shippingExpenseAccounts) {
      const rows = await zoho.listAll('/expenses', 'expenses', { account_name: account, date_start: start });
      for (const e of rows) {
        // account_name search may be a "contains" match; keep exact account matches only.
        if (String(e.account_name).toLowerCase() !== account.toLowerCase()) continue;
        expenses[String(e.expense_id)] = normalizeExpense(e);
      }
    }
    store.data.expenses = expenses;

    const remaining = toFetch.length - done;
    store.data.syncStartDate = start;
    store.data.lastSync = new Date().toISOString();
    store.data.partial = remaining > 0 ? { remaining, loaded: invList.length - remaining } : null;
    await store.save();

    const secs = Math.round((Date.now() - t0) / 1000);
    const calls = zoho.requestCount - req0;
    console.log(`[sync] done in ${secs}s, ${calls} API calls, ${done} invoice details refreshed${remaining ? `, ${remaining} left for the next run` : ''}`);
    this.status = {
      state: 'idle',
      message: remaining ? `Loaded ${invList.length - remaining} of ${invList.length} invoices` : `Synced ${invList.length} invoices`,
      progress: null, lastError: null, lastSync: store.data.lastSync, partial: store.data.partial,
    };
  }
}

module.exports = {
  Store, Syncer, normalizeInvoice, normalizeSalesOrder, normalizePurchaseOrder, normalizeExpense, soNumbersIn, addMonths,
};
