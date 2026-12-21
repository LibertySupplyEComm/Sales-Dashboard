'use strict';
/**
 * Monthly profit & loss for the whole business (admin only).
 *
 *   Revenue            sales excl. tax (same as the dashboard)
 * − Product cost       PO / last-paid cost (same as the dashboard)
 * − Shipping & postage the shipping expense accounts
 * − Cost of labor      the "Cost of labor - COGS" and contract labor accounts
 * = Gross profit
 * − Operating expenses Zoho expenses, grouped by account
 * = Net profit
 *
 * Expenses booked to Zoho's "Cost of Goods Sold" accounts (purchases made outside a PO) are
 * counted on an "Other" line. Asset purchases (equipment, vehicles) count on "Equipment &
 * assets", and loan / owner / transfer accounts on "Other": every Zoho expense is counted.
 * Expenses split across several accounts in Zoho ("Itemized") are counted per account.
 */
const config = require('./config');
const { addMonths } = require('./sync');

const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
const key = (s) => String(s || '').trim().toLowerCase();
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Operating expense groups, in statement order, with the Zoho accounts that belong to each.
const GROUPS = [
  ['Payroll & benefits', ['payroll expenses', 'salaries & wages', 'salaries and employee wages', 'payments to partners', 'employee benefits', 'employee retirement plans']],
  ['Rent & facilities', ['rent', 'rent expense', 'equipment rental', 'utilities', 'disposal & waste fees', 'water & sewer', 'heating & cooling', 'electricity', 'repairs & maintenance', 'repairs and maintenance', 'janitorial expense']],
  ['Vehicles & travel', ['vehicle expenses', 'automobile expense', 'fuel/mileage expenses', 'parking', 'travel', 'travel expense', 'vehicle rental', 'taxis or shared rides', 'hotels', 'airfare', 'lodging']],
  ['Phone, internet & software', ['software & apps', 'phone service', 'internet & tv services', 'telephone expense', 'it and internet expenses']],
  ['Office & supplies', ['office expenses', 'office supplies', 'supplies', 'supplies & materials', 'small tools & equipment', 'printing & photocopying', 'printing and stationery', 'uniforms']],
  ['Sales & marketing', ['advertising & marketing', 'advertising and marketing', 'meals', 'meals and entertainment', 'samples', 'contributions to charities']],
  ['Insurance', ['insurance', 'liability insurance', 'property insurance', 'business insurance']],
  ['Professional services', ['legal & accounting services', 'consultant expense']],
  ['Bank & payment fees', ['merchant account fees', 'zoho payments fees', 'quickbooks payments fees', 'bank fees & service charges', 'bank fees and charges', 'credit card charges', 'commissions & fees', 'interest paid']],
  ['Taxes & general', ['taxes paid', 'property taxes', 'tax paid expense', 'memberships & subscriptions', 'continuing education', 'general business expenses', 'depreciation expense', 'depreciation expenses', 'amortization expenses', 'bad debt', 'penalties & settlements', 'exchange gain or loss', 'other expenses', 'uncategorized', 'uncategorized expense']],
  ['Equipment & assets', []],
  // Purchases booked straight to Zoho's Cost of Goods Sold accounts (not on a PO), loans, transfers.
  ['Other', []],
];
const GROUP_OF = Object.fromEntries(GROUPS.flatMap(([g, accts]) => accts.map((a) => [a, g])));
const LABOR = new Set(['cost of labor - cogs', 'cost of labor', 'contract labor']);
// Zoho Cost of Goods Sold accounts. Product cost comes from POs, so entries here are
// purchases made outside a PO: counted on their own line, "Other".
const ZOHO_COGS = new Set(['cost of goods sold', 'equipment rental - cogs', 'freight in - cogs', 'other', 'inventory shrinkage', 'fifo', 'purchases', 'purchase discounts']);
// Asset purchases (equipment, vehicles) and money moves (loans, owner draws, transfers):
// counted too, on their own lines, so the P&L shows every dollar that went out.
const ASSET_RE = /\b(furniture|equipment$|machinery|vehicle$|vehicles$|computer|fixed asset)\b/i;

/** Where an expense account goes in the P&L. */
function classify(accountName, shippingAccounts = config.sync.shippingExpenseAccounts) {
  const k = key(accountName);
  if (shippingAccounts.some((a) => key(a) === k)) return { line: 'shipping' };
  if (LABOR.has(k)) return { line: 'labor' };
  if (ZOHO_COGS.has(k)) return { line: 'opex', group: 'Other' };
  if (GROUP_OF[k]) return { line: 'opex', group: GROUP_OF[k] };
  if (ASSET_RE.test(k)) return { line: 'opex', group: 'Equipment & assets' };
  if (/\b(loan|owner|draw|equity|transfer|credit card payment|security deposit|prepaid)\b/i.test(k)) return { line: 'opex', group: 'Other' };
  return { line: 'opex', group: 'Taxes & general' };
}

// Text Zoho copies from the bank / card feed when a feed line is categorized.
const FEED_RE = /\b(authorized on|ach|zelle|recurring payment|business to business|online transfer|money transfer|withdrawal|purchase authorized|eepay|pos purchase|debit card)\b/i;
const isFeed = (e) => FEED_RE.test(`${e.description || ''}`);
const days = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
const words = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
const GENERIC = new Set(['AMERICAN', 'NATIONAL', 'GLOBAL', 'ONLINE', 'INDUSTRIAL', 'GENERAL', 'UNITED', 'THE', 'NEW', 'NORTH', 'SOUTH', 'EAST', 'WEST', 'CENTRAL', 'SUPPLY', 'SUPPLIES', 'PRODUCTS', 'SALES']);

/** What to look for in a card / bank line to recognize a PO vendor ("ZORO", "BOX PARTNERS"). */
function vendorKey(name) {
  const w = words(name).split(' ').filter((x) => !['INC', 'LLC', 'CO', 'CORP', 'LTD'].includes(x));
  if (!w.length || w[0] === 'ONLINE') return '';
  return w[0].length >= 5 && !GENERIC.has(w[0]) ? w[0] : w.slice(0, 2).join(' ');
}

/**
 * Expenses that would count a cost twice:
 *  - a card / bank payment booked to a Zoho Cost of Goods Sold account that matches a PO (same
 *    vendor, about the same amount, within 45 days): that purchase is already product cost;
 *  - a hand-entered payroll total within 3 days of an ADP payroll run that's also in Zoho from
 *    the bank feed;
 *  - the same payment entered twice: once by hand, once from the bank feed (same amount to the
 *    cent, within 3 days, same P&L line).
 * Returns Map(expense id -> reason).
 */
function duplicates(expenses, pos = []) {
  const out = new Map();
  // POs by vendor key; a card payment matches a PO from that vendor for about the same amount
  // (±3%, freight/tax rounding) within 45 days.
  const poList = pos.map((p) => (typeof p === 'string' ? { vendor_name: p } : p))
    .map((p) => ({ k: vendorKey(p.vendor_name), date: p.date, total: Number(p.total) || 0 }))
    .filter((p) => p.k.length >= 4 && p.date && p.total > 0);
  const usedPO = new Set();
  const poFor = (e) => {
    const t = ` ${words(`${e.vendor_name} ${e.description}`)} `;
    return poList.findIndex((p, i) => !usedPO.has(i) && t.includes(` ${p.k}`) && days(p.date, e.date) <= 45
      && Math.abs(p.total - e.amount) <= Math.max(2, e.amount * 0.03));
  };
  for (const e of expenses) {
    if (!ZOHO_COGS.has(key(e.account_name))) continue;
    const i = poFor(e);
    if (i >= 0) { usedPO.add(i); out.set(e.id, 'Paid for a PO: already counted as product cost'); }
  }
  // Payroll: ADP runs from the bank feed, grouped by date.
  const labor = expenses.filter((e) => classify(e.account_name).line === 'labor' || /payroll|salar/i.test(e.account_name));
  const runs = {};
  for (const e of labor) if (/\bADP\b/i.test(e.description || '')) runs[e.date] = (runs[e.date] || 0) + e.amount;
  for (const e of labor) {
    if (isFeed(e) || out.has(e.id)) continue;
    const run = Object.entries(runs).find(([d, amt]) => days(d, e.date) <= 3 && e.amount >= amt * 0.5);
    if (run) out.set(e.id, `Payroll entered by hand; the ADP run of ${run[0]} is already in from the bank`);
  }
  // Same payment twice.
  const line = (e) => { const c = classify(e.account_name); return c.group || c.line; };
  const manual = expenses.filter((e) => !isFeed(e) && !out.has(e.id));
  const used = new Set();
  for (const f of expenses) {
    if (!isFeed(f) || out.has(f.id) || f.amount < 20) continue;
    const m = manual.find((x) => !used.has(x.id) && x.id !== f.id && Math.abs(x.amount - f.amount) < 0.005 && days(x.date, f.date) <= 3 && line(x) === line(f));
    if (m) { used.add(m.id); out.set(f.id, 'Same payment also entered by hand'); }
  }
  return out;
}

const monthEnd = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return `${m.slice(0, 8)}${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`;
};

/**
 * @param model   metrics.buildModel() output
 * @param today   'YYYY-MM-DD'
 * @param months  how many months, ending with the current one
 */
function buildPnl(model, today, months = 12) {
  const out = [];
  const dupes = duplicates(model.allExpenses, model.purchaseorders || []);
  let m = addMonths(`${today.slice(0, 7)}-01`, -(months - 1));
  for (let i = 0; i < months; i++, m = addMonths(m, 1)) {
    const end = monthEnd(m);
    const invs = model.invoices.filter((x) => x.date >= m && x.date <= end);
    const creds = (model.credits || []).filter((x) => x.date >= m && x.date <= end);
    const grossSales = invs.reduce((a, x) => a + x.sales, 0);
    const credits = creds.reduce((a, x) => a + x.amount, 0);
    const revenue = grossSales - credits; // net of credit notes / refunds
    const productCost = invs.reduce((a, x) => a + x.cost, 0);

    let shipping = 0; let labor = 0;
    const groups = {}; const accounts = {}; const excluded = {};
    for (const e of model.allExpenses) {
      if (e.date < m || e.date > end) continue;
      const dup = dupes.get(String(e.id).split(':')[0]) || dupes.get(e.id);
      const c = dup ? { line: 'excluded', reason: dup } : classify(e.account_name);
      if (c.line === 'shipping') shipping += e.amount;
      else if (c.line === 'labor') labor += e.amount;
      else if (c.line === 'excluded') {
        const k = `${e.account_name}|${c.reason}`;
        const x = (excluded[k] = excluded[k] || { account: e.account_name, reason: c.reason, amount: 0, count: 0, entries: [] });
        x.amount += e.amount; x.count++;
        x.entries.push({ date: e.date, amount: r2(e.amount), description: e.description || '', vendor: e.vendor_name || '' });
        continue;
      } else groups[c.group] = (groups[c.group] || 0) + e.amount;
      const a = (accounts[e.account_name] = accounts[e.account_name] || { account: e.account_name, line: c.line, group: c.group || null, amount: 0, count: 0, entries: [] });
      a.amount += e.amount; a.count++;
      a.entries.push({ date: e.date, amount: r2(e.amount), description: e.description || '', vendor: e.vendor_name || '' });
    }
    const opex = Object.values(groups).reduce((a, v) => a + v, 0);
    const grossProfit = revenue - productCost - shipping - labor;
    const [y, mo] = m.split('-').map(Number);
    out.push({
      month: m,
      label: `${MONTHS[mo - 1]} ${String(y).slice(2)}`,
      partial: today < end,
      invoices: invs.length,
      grossSales: r2(grossSales),
      credits: r2(credits),
      creditNotes: creds.map((c) => ({ number: c.number, date: c.date, customer: c.customer_name, amount: r2(c.amount), invoice_numbers: c.invoice_numbers || [] })),
      revenue: r2(revenue),
      productCost: r2(productCost),
      shipping: r2(shipping),
      labor: r2(labor),
      grossProfit: r2(grossProfit),
      opexGroups: GROUPS.map(([g]) => ({ group: g, amount: r2(groups[g] || 0) })).filter((g) => g.amount !== 0),
      opex: r2(opex),
      netProfit: r2(grossProfit - opex),
      accounts: Object.values(accounts).map((a) => ({ ...a, amount: r2(a.amount), entries: a.entries.sort((x, y) => (x.date < y.date ? -1 : 1)) })).sort((a, b) => b.amount - a.amount),
      excluded: Object.values(excluded).map((x) => ({ ...x, amount: r2(x.amount) })).sort((a, b) => b.amount - a.amount),
    });
  }
  return { months: out, groups: GROUPS.map(([g]) => g) };
}

module.exports = { buildPnl, classify, duplicates, vendorKey, GROUPS };
