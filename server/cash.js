'use strict';
/**
 * Cash basis report (sales login only): what actually came into and went out of the business's
 * bank accounts each month, read from the bank feeds Zoho Books already pulls from the bank.
 *
 *  - Cash = bank accounts with a live feed (checking). Credit cards aren't cash: buying on the card
 *    costs cash when the card is paid from checking, which shows as "Credit card payments". What
 *    was bought on the card is listed behind that line.
 *  - Every bank-feed line counts, categorized in Zoho or not. Lines categorized in Zoho use their
 *    Zoho type and account; the rest are grouped by their bank description.
 *  - Lines entered by hand in Zoho that never matched a bank-feed line aren't counted (the bank
 *    hasn't shown them), nor are lines excluded in Zoho.
 */
const { classify } = require('./pnl');
const { addMonths } = require('./sync');

const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthEnd = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return `${m.slice(0, 8)}${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`;
};

// Zoho transaction types by direction, for a bank account.
const IN_TYPES = new Set(['customer_payment', 'deposit', 'sales_without_invoices', 'owner_contribution', 'interest_income', 'other_income', 'vendor_credit_refund', 'vendor_payment_refund', 'retainer_payment']);
const OUT_TYPES = new Set(['vendor_payment', 'expense', 'owner_drawings', 'card_payment', 'creditnote_refund', 'customer_payment_refund', 'payroll', 'salary']);

const IN_GROUPS = ['Customer payments', 'Transfers in', 'Loans & owner money in', 'Refunds & other money in'];
const OUT_GROUPS = ['Suppliers & vendors', 'Credit card payments', 'Payroll', 'Cash withdrawals', 'Taxes', 'Rent & facilities', 'Vehicles & travel', 'Phone, internet & software', 'Insurance', 'Professional services', 'Bank & payment fees', 'Shipping & postage', 'Checks', 'Returned deposits', 'Equipment & assets', 'Loans & owner draws', 'Transfers out', 'Other spending'];
// Free cash flow: money from running the business, after equipment. Loans, owner money and
// moves between the business's own accounts are financing, not cash the business made.
const FINANCING_IN = new Set(['Transfers in', 'Loans & owner money in']);
const FINANCING_OUT = new Set(['Loans & owner draws', 'Transfers out']);

const has = (re, ...s) => re.test(s.filter(Boolean).join(' '));
const CARD_RE = /\b(amex|american express|capital one|card ?(pmt|payment|services)|epay(ment)?|discover|chase card|barclay|citi card)\b/i;
const PAYROLL_RE = /\b(payroll|gusto|adp|paychex|zoho payroll|wages?|salar(y|ies)|net ?pay|zelle to)\b/i;
const TAX_RE = /\b(irs|usataxpymt|eftps|txp|tax(es)?|treas(ury)?|state of n\.?j|state of new jersey|nj (div|dept)|division of taxation|comptroller)\b/i;
const XFER_RE = /\b(transfer|xfer|tfr|online banking transfer|zelle to self)\b/i;
const LOAN_RE = /\b(loan|sba|lending|capital advance|headway ?capital|ally paymt|line of credit|line of cred|loc pmt|owner|draw|distribution|contribution)\b/i;
const CUST_RE = /\b(zoho ?pay|stripe|square|paypal|shopify|amazon pay(ments)?|deposit|remote dep|mobile dep|lockbox|ach credit|wire (in|from)|incoming wire|zelle from|check dep|instant pmt|payments?|corp pay)\b/i;
const FEE_RE = /\b(fee|service charge|monthly maintenance|monthly base|overdraft|interest charge|direct pay (nonwf|wf business|individual)|nonwf bus)\b/i;
const CASH_RE = /\b(atm withdrawal|withdrawal made in a branch|cash e?withdrawal|non wf atm)\b/i;
const RETURN_RE = /\b(deposited item retn|returned item|mobile deposit adjustment|deposit adjustment|chargeback)\b/i;
const BILLPAY_RE = /\b(wf direct pay-payment|direct pay-payment|bill ?pay(ment)?s?)\b/i;
const SHIP_RE = /\b(ups|usps|fedex|stamps\.com|shipstation|pirate ?ship)\b/i;
const PHONE_RE = /\b(verizon|comcast|optimum|at&t|t-mobile|google|microsoft|adobe|zoho|intuit|godaddy|netlify)\b/i;
const FACILITY_RE = /\b(associa|rent|landlord|firstenergy|jcp&l|pseg|elizabethtown gas|water co)\b/i;
const INSURANCE_RE = /\b(insurance|drive nj|njm|geico|progressive|hartford)\b/i;
const PRO_RE = /\b(upwork|cpa|accounting|attorney|law office|legal)\b/i;
const CHECK_RE = /^\s*check\b/i;
const SUPPLY_RE = /\b(ebay|uline|welding|yarde|grainger|zoro|mcmaster|home depot|lowe'?s|amazon)\b/i;

/** Which debit_or_credit value means money in, for one account (learned from its typed lines). */
function inSide(txns, isCard = false) {
  const votes = { debit: 0, credit: 0 };
  for (const t of txns) {
    if (!votes.hasOwnProperty(t.dc)) continue;
    if (IN_TYPES.has(t.type) || (isCard && t.type === 'card_payment')) votes[t.dc]++;
    else if (OUT_TYPES.has(t.type)) votes[t.dc === 'debit' ? 'credit' : 'debit']++;
  }
  return votes.credit > votes.debit ? 'credit' : 'debit'; // Zoho books deposits to a bank as debits
}

/**
 * Money-in side for one account. Lines categorized in Zoho vote by their type. With none (a card
 * whose lines are all uncategorized), a card payment seen in checking marks the card's "payment
 * received" side, and failing that most card lines are purchases (money out).
 */
function sideFor(acct, byAcct, cashAccts) {
  const txns = (byAcct[acct.id] || []).filter((t) => t.dc === 'debit' || t.dc === 'credit');
  const isCard = acct.type === 'credit_card';
  const votes = { debit: 0, credit: 0 };
  for (const t of txns) {
    if (IN_TYPES.has(t.type) || (isCard && t.type === 'card_payment')) votes[t.dc]++;
    else if (OUT_TYPES.has(t.type)) votes[t.dc === 'debit' ? 'credit' : 'debit']++;
  }
  if (votes.debit !== votes.credit) return votes.credit > votes.debit ? 'credit' : 'debit';
  if (isCard) {
    const pays = cashAccts.flatMap((a) => byAcct[a.id] || []).filter((t) => t.type === 'card_payment' || has(CARD_RE, `${t.payee} ${t.description}`));
    const m = { debit: 0, credit: 0 };
    for (const t of txns) if (pays.some((p) => Math.abs(p.amount - t.amount) < 0.005 && Math.abs(Date.parse(p.date) - Date.parse(t.date)) <= 6 * 864e5)) m[t.dc]++;
    if (m.debit !== m.credit) return m.debit > m.credit ? 'debit' : 'credit';
    const n = { debit: 0, credit: 0 };
    for (const t of txns) n[t.dc]++;
    return n.debit > n.credit ? 'credit' : 'debit'; // the busier side is purchases
  }
  return inSide(txns, false);
}

/** Signed amount: + money into the account, − money out. */
function signed(t, inDC, isCard) {
  if (t.dc === 'debit' || t.dc === 'credit') return t.dc === inDC ? t.amount : -t.amount;
  if (IN_TYPES.has(t.type) || (isCard && t.type === 'card_payment')) return t.amount;
  return -t.amount;
}

/** Group for a line, given its direction. vendors: lower-case names of PO vendors (suppliers). */
function groupOf(t, dir, vendors) {
  const text = `${t.payee || ''} ${t.description || ''} ${t.offset || ''}`;
  if (dir > 0) {
    if (['customer_payment', 'sales_without_invoices', 'retainer_payment'].includes(t.type) || t.customer) return 'Customer payments';
    if (t.type === 'owner_contribution' || has(LOAN_RE, text)) return 'Loans & owner money in';
    if (t.type === 'transfer_fund' || has(XFER_RE, text)) return 'Transfers in';
    if (t.type === 'deposit' && !t.offset) return 'Customer payments';
    if (has(CUST_RE, text)) return 'Customer payments';
    if (t.status === 'uncategorized') return 'Customer payments'; // unmatched deposits: almost always customers
    return 'Refunds & other money in';
  }
  if (t.type === 'card_payment' || has(CARD_RE, text)) return 'Credit card payments';
  if (t.type === 'vendor_payment') return 'Suppliers & vendors';
  if (has(RETURN_RE, text)) return 'Returned deposits';
  if (has(FEE_RE, text)) return 'Bank & payment fees';
  if (has(LOAN_RE, text)) return 'Loans & owner draws';
  if (t.type === 'owner_drawings') return 'Loans & owner draws';
  if (has(PAYROLL_RE, text)) return 'Payroll';
  if (has(TAX_RE, text)) return 'Taxes';
  if (has(CASH_RE, text)) return 'Cash withdrawals';
  if (t.type === 'transfer_fund' || has(XFER_RE, text)) return 'Transfers out';
  if (t.offset) {
    const c = classify(t.offset);
    if (c.line === 'shipping') return 'Shipping & postage';
    if (c.line === 'labor') return 'Payroll';
    if (c.group === 'Payroll & benefits') return 'Payroll';
    if (OUT_GROUPS.includes(c.group)) return c.group;
    if (c.group === 'Other' && /cost of goods|purchases|inventory/i.test(t.offset)) return 'Suppliers & vendors';
  }
  if (has(SHIP_RE, text)) return 'Shipping & postage';
  if (has(BILLPAY_RE, text)) return 'Suppliers & vendors'; // Wells Fargo bill pay: vendor bills
  if (has(SUPPLY_RE, text)) return 'Suppliers & vendors';
  if (has(INSURANCE_RE, text)) return 'Insurance';
  if (has(FACILITY_RE, text)) return 'Rent & facilities';
  if (has(PHONE_RE, text)) return 'Phone, internet & software';
  if (has(PRO_RE, text)) return 'Professional services';
  const low = text.toLowerCase();
  if (vendors.some((v) => v.length >= 4 && low.includes(v))) return 'Suppliers & vendors';
  if (CHECK_RE.test(t.description || '') || CHECK_RE.test(t.payee || '')) return 'Checks';
  return 'Other spending';
}

/** Category for a card purchase (what the card was used for). */
function cardGroupOf(t, vendors) {
  const text = `${t.payee || ''} ${t.description || ''}`;
  if (t.offset) {
    const c = classify(t.offset);
    if (c.line === 'shipping') return 'Shipping & postage';
    if (c.line === 'labor') return 'Payroll';
    if (c.group === 'Other' && /cost of goods|purchases|inventory/i.test(t.offset)) return 'Suppliers & vendors';
    if (c.group) return c.group;
  }
  const low = text.toLowerCase();
  if (vendors.some((v) => v.length >= 4 && low.includes(v))) return 'Suppliers & vendors';
  if (/\b(ups|usps|fedex|stamps\.com|shipstation|pirate ?ship)\b/i.test(text)) return 'Shipping & postage';
  if (/\b(shell|exxon|mobil|sunoco|wawa|quickchek|bp|speedway|gas|fuel|ez ?pass|toll|parking|uber|lyft|airline|hotel)\b/i.test(text)) return 'Vehicles & travel';
  if (/\b(google|microsoft|adobe|zoho|verizon|at&t|comcast|optimum|intuit|apple\.com|godaddy|netlify|aws)\b/i.test(text)) return 'Phone, internet & software';
  if (/\b(amazon|amzn|zoro|grainger|mcmaster|home depot|lowe'?s|uline|staples)\b/i.test(text)) return 'Suppliers & vendors';
  return 'Not categorized in Zoho';
}

/** Operating cash flow, equipment, free cash flow and financing for one month. */
function freeCash(ins, outs, cards) {
  const tot = (rows) => rows.reduce((a, t) => a + Math.abs(t.signed), 0);
  const finIn = tot(ins.filter((t) => FINANCING_IN.has(t.group)));
  const finOut = tot(outs.filter((t) => FINANCING_OUT.has(t.group)));
  const capex = tot(outs.filter((t) => t.group === 'Equipment & assets')) + tot(cards.filter((t) => t.group === 'Equipment & assets'));
  const free = tot(ins) - finIn - (tot(outs) - finOut);
  return { operatingCash: r2(free + capex), capex: r2(capex), freeCash: r2(free), financing: r2(finIn - finOut) };
}

/**
 * @param bank   data.bank: { accounts: [{ id, name, type, bank_balance }], txns: { [id]: txn } }
 * @param pnl    buildPnl() output for the same months (to compare cash with profit)
 * @param vendorNames PO vendor names
 */
function buildCash(bank, pnl, today, months = 12, vendorNames = []) {
  const vendors = [...new Set(vendorNames.map((v) => String(v || '').toLowerCase().trim()).filter(Boolean))];
  const accounts = (bank && bank.accounts) || [];
  const all = Object.values((bank && bank.txns) || {});
  const counted = (t) => !['excluded', 'manually_added'].includes(t.status) && !t.deleted;

  const cashAccts = accounts.filter((a) => a.type === 'bank');
  const cardAccts = accounts.filter((a) => a.type === 'credit_card');
  const byAcct = {};
  for (const t of all) (byAcct[t.account_id] = byAcct[t.account_id] || []).push(t);
  const side = Object.fromEntries(accounts.map((a) => [a.id, sideFor(a, byAcct, cashAccts)]));

  const cashTx = cashAccts.flatMap((a) => (byAcct[a.id] || []).filter(counted).map((t) => {
    const amt = signed(t, side[a.id], false);
    return { ...t, account: a.name, signed: amt, group: groupOf(t, amt, vendors) };
  }));
  const cardTx = cardAccts.flatMap((a) => (byAcct[a.id] || []).filter(counted).map((t) => {
    const amt = signed(t, side[a.id], true);
    return { ...t, account: a.name, signed: amt, group: amt < 0 ? cardGroupOf(t, vendors) : 'Payments & credits' };
  }));
  const unconfirmed = all.filter((t) => t.status === 'manually_added' && cashAccts.some((a) => a.id === t.account_id));

  // Bank balance now (from the feed), walked back month by month.
  const balanceNow = cashAccts.reduce((s, a) => s + (Number(a.bank_balance) || 0), 0);
  const hasBalance = cashAccts.some((a) => a.bank_balance !== undefined && a.bank_balance !== null);

  const out = [];
  let m = addMonths(`${today.slice(0, 7)}-01`, -(months - 1));
  const pnlBy = Object.fromEntries(((pnl && pnl.months) || []).map((x) => [x.month, x]));
  for (let i = 0; i < months; i++, m = addMonths(m, 1)) {
    const end = monthEnd(m);
    const tx = cashTx.filter((t) => t.date >= m && t.date <= end);
    const cards = cardTx.filter((t) => t.date >= m && t.date <= end && t.signed < 0);
    const sum = (arr) => arr.reduce((a, t) => a + t.signed, 0);
    const groups = (names, rows, sign) => names.map((g) => {
      const r = rows.filter((t) => t.group === g);
      return { group: g, amount: r2(Math.abs(sum(r))), count: r.length };
    }).filter((g) => g.count && sign);
    const ins = tx.filter((t) => t.signed > 0); const outs = tx.filter((t) => t.signed < 0);
    const later = cashTx.filter((t) => t.date > end).reduce((a, t) => a + t.signed, 0);
    const p = pnlBy[m];
    const [y, mo] = m.split('-').map(Number);
    out.push({
      month: m,
      label: `${MONTHS[mo - 1]} ${String(y).slice(2)}`,
      partial: today < end,
      cashIn: r2(sum(ins)),
      cashOut: r2(-sum(outs)),
      net: r2(sum(tx)),
      ...freeCash(ins, outs, cards),
      endBalance: hasBalance ? r2(balanceNow - later) : null,
      inGroups: groups(IN_GROUPS, ins, true),
      outGroups: groups(OUT_GROUPS, outs, true),
      uncategorized: tx.filter((t) => t.status === 'uncategorized').length,
      lines: tx.map((t) => ({ id: t.id, date: t.date, account: t.account, group: t.group, amount: r2(t.signed), payee: t.payee || '', description: t.description || '', zoho: t.offset || t.type || '', status: t.status })),
      cardSpend: r2(-sum(cards)),
      cardGroups: [...new Set(cards.map((t) => t.group))].map((g) => {
        const r = cards.filter((t) => t.group === g);
        return { group: g, amount: r2(-sum(r)), count: r.length };
      }).sort((a, b) => b.amount - a.amount),
      cardCredits: r2(sum(cardTx.filter((t) => t.date >= m && t.date <= end && t.signed > 0))),
      cardLines: cards.map((t) => ({ date: t.date, account: t.account, group: t.group, amount: r2(-t.signed), payee: t.payee || '', description: t.description || '' })),
      // The accrual P&L for the same month, to compare.
      revenue: p ? p.revenue : null,
      netProfit: p ? p.netProfit : null,
    });
  }
  return {
    months: out,
    inGroups: IN_GROUPS,
    outGroups: OUT_GROUPS,
    accounts: cashAccts.map((a) => ({ name: a.name, balance: a.bank_balance, refreshed: a.refreshed || '' })),
    cards: cardAccts.map((a) => ({ name: a.name, balance: a.bank_balance, refreshed: a.refreshed || '' })),
    unconfirmed: { count: unconfirmed.length, amount: r2(unconfirmed.reduce((a, t) => a + t.amount, 0)) },
  };
}

module.exports = { buildCash, groupOf, cardGroupOf, inSide, sideFor, signed, IN_GROUPS, OUT_GROUPS };
