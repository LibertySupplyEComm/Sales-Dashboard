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
      const c = classify(e.account_name);
      if (c.line === 'shipping') shipping += e.amount;
      else if (c.line === 'labor') labor += e.amount;
      else if (c.line === 'excluded') {
        const x = (excluded[e.account_name] = excluded[e.account_name] || { account: e.account_name, reason: c.reason, amount: 0 });
        x.amount += e.amount;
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

module.exports = { buildPnl, classify, GROUPS };
