'use strict';
/**
 * Generates realistic sample data (same shape as the Zoho cache) so the dashboard can be
 * previewed without Zoho credentials. Nothing here touches Zoho.
 */
const { addMonths } = require('./sync');
const { todayIn } = require('./metrics');

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

const REPS = [
  { id: 'demo-dom', name: 'Dom Pedota', weight: 0.4 },
  { id: 'demo-rob', name: 'Rob Peterson', weight: 0.35 },
  { id: 'demo-kyle', name: 'Kyle Shakespeare', weight: 0.25 },
];
const PREFIX = ['Atlas', 'Summit', 'Keystone', 'Harbor', 'Granite', 'Northgate', 'Pioneer', 'Riverside', 'Ironclad', 'Bayview', 'Liberty Bell', 'Crescent', 'Delaware Valley', 'Garden State', 'Hudson', 'Raritan', 'Sterling', 'Union', 'Meadowlands', 'Pinecrest'];
const SUFFIX = ['Fabricators', 'Manufacturing', 'Paper Mill', 'Machine Works', 'Construction', 'Auto Care', 'Packaging', 'Foods Inc.', 'Plastics', 'Metalworks'];
const VENDORS = ['Zoro', 'Arbill', 'Grainger', 'MSC Industrial', 'Fastenal', 'Global Industrial', 'Uline'];

function generateDemoData(startDate) {
  const rand = rng(42);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const today = todayIn();

  const customers = [];
  for (let i = 0; i < 46; i++) {
    const r = rand();
    let acc = 0; let rep = REPS[0];
    for (const x of REPS) { acc += x.weight; if (r <= acc) { rep = x; break; } }
    customers.push({
      id: `demo-cust-${i}`,
      name: `${PREFIX[i % PREFIX.length]} ${SUFFIX[(i + Math.floor(i / PREFIX.length) * 3) % SUFFIX.length]}`,
      rep, size: 0.3 + rand() * 2.5, margin: 0.18 + rand() * 0.22,
      taxRate: rand() < 0.6 ? 0.06625 : 0, churnAfter: rand() < 0.12 ? addMonths(today, -3) : null,
    });
  }

  const data = { invoices: {}, salesorders: {}, purchaseorders: {}, expenses: {}, creditnotes: {}, creditNotesAccess: true, costTrace: { items: {}, pos: {} }, lastSync: new Date().toISOString(), syncStartDate: startDate };
  let invN = 1; let soN = 1; let poN = 1; let expN = 1;
  const pad = (n) => String(n).padStart(5, '0');

  // Walk day by day from start to today.
  for (let d = new Date(`${startDate}T00:00:00Z`); d.toISOString().slice(0, 10) <= today; d.setUTCDate(d.getUTCDate() + 1)) {
    const iso = d.toISOString().slice(0, 10);
    const dow = d.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const month = Number(iso.slice(5, 7));
    const seasonal = 1 + 0.15 * Math.sin((month / 12) * Math.PI * 2);
    const growth = 1 + (Date.parse(iso) - Date.parse(startDate)) / (3.15e10 * 4);

    const orders = Math.floor(rand() * 6 * seasonal * growth) + 1;
    for (let k = 0; k < orders; k++) {
      const c = pick(customers);
      if (c.churnAfter && iso > c.churnAfter) continue;
      const sub = Math.round((150 + rand() * 2200 * c.size) * 100) / 100;
      const shipping = rand() < 0.15 ? Math.round(rand() * 60 * 100) / 100 : 0;
      const tax = Math.round(sub * c.taxRate * 100) / 100;
      const soNumber = `SO-${pad(soN++)}`;
      const cost = Math.round(sub * (1 - c.margin + (rand() - 0.5) * 0.08) * 100) / 100;
      const viaPO = rand() < 0.8;
      const status = iso > addMonths(today, 0).slice(0, 8) + '01' && rand() < 0.15 ? 'draft'
        : (Date.parse(today) - Date.parse(iso) > 45 * 864e5 ? (rand() < 0.93 ? 'paid' : 'overdue') : pick(['sent', 'sent', 'paid', 'overdue']));
      const total = Math.round((sub + shipping + tax) * 100) / 100;
      const due = new Date(Date.parse(iso) + 30 * 864e5).toISOString().slice(0, 10);

      data.salesorders[`so${soN}`] = {
        id: `so${soN}`, number: soNumber, date: iso, status: 'closed', order_status: 'closed', invoiced_status: 'invoiced',
        customer_id: c.id, customer_name: c.name, salesperson_name: c.rep.name, total, invoiced_amount: total, reference_number: '', shipment_date: '',
      };
      if (viaPO) {
        const pid = `po${poN}`;
        data.purchaseorders[pid] = {
          id: pid, number: `PO-${pad(poN++)}`, date: iso, status: 'billed', vendor_name: pick(VENDORS),
          reference_number: soNumber, so_numbers: [soNumber], total: cost,
        };
      }
      const id = `inv${invN}`;
      data.invoices[id] = {
        id, number: `INV-${pad(invN++)}`, date: iso, due_date: due, status: status === 'overdue' && due >= today ? 'sent' : status,
        customer_id: c.id, customer_name: c.name, salesperson_id: c.rep.id, salesperson_name: c.rep.name,
        reference_number: soNumber, sales: Math.round((sub + shipping) * 100) / 100, sub_total: sub, tax, total,
        shipping_charge: shipping, balance: status === 'paid' ? 0 : total,
        salesorders: [{ number: soNumber, sub_total: sub }], inventory_cost: viaPO ? 0 : cost, modified: iso,
      };
      // Most stock sales: a past purchase of the product gives the last paid cost.
      if (!viaPO && rand() < 0.7) {
        const itemId = `item${invN}`; const pid = `hist${invN}`;
        data.invoices[id].lines = [{ item_id: itemId, name: 'Stock item', desc: '', qty: 1, rate: sub, pp: cost }];
        data.costTrace.items[`id:${itemId}`] = { checked: iso, pos: [{ id: pid, number: `PO-H${invN}`, date: addMonths(iso, -2) }] };
        data.costTrace.pos[pid] = { number: `PO-H${invN}`, date: addMonths(iso, -2), lines: [{ item_id: itemId, desc: 'Stock item', rate: Math.round(cost * (0.9 + rand() * 0.15) * 100) / 100 }] };
      }
    }
    // Operating expenses: rent, payroll (cost of labor) every other Friday, fuel, software, insurance.
    const day = Number(iso.slice(8, 10));
    const addExp = (account_name, amount, description = '') => { const eid = `exp${expN++}`; data.expenses[eid] = { id: eid, date: iso, account_name, amount: Math.round(amount * 100) / 100, description, vendor_name: '' }; };
    if (day <= 3 && !data.expenses[`rent-${iso.slice(0, 7)}`]) { data.expenses[`rent-${iso.slice(0, 7)}`] = { id: `rent-${iso.slice(0, 7)}`, date: iso, account_name: 'Rent', amount: 1689.2, description: 'Warehouse rent', vendor_name: '' }; }
    if (day === 1 || (day <= 3 && dow === 1)) { addExp('Software & apps', 190 + rand() * 60); addExp('Insurance', 502.71, 'Vehicle insurance'); }
    if (day === 5) addExp('Legal & accounting services', 860);
    if (day === 24) addExp('Vehicle expenses', 554.66, 'Truck payment');
    if (dow === 5 && Math.floor(day / 7) % 2 === 0) addExp('Cost of labor - COGS', 4400 + rand() * 600, 'Payroll');
    if (dow === 2 || dow === 4) addExp('Fuel/Mileage Expenses', 50 + rand() * 40);
    if (rand() < 0.05) addExp('Advertising & marketing', 100 + rand() * 250);
    if (rand() < 0.04) addExp('Zoho Payments Fees', 5 + rand() * 20);
    if (rand() < 0.02) addExp('Cost of Goods Sold', 20 + rand() * 60, 'Store run');
    // Weekly shipping & postage expense every Monday.
    if (dow === 1) {
      const eid = `exp${expN++}`;
      data.expenses[eid] = { id: eid, date: iso, account_name: 'Shipping & postage', amount: Math.round((450 + rand() * 1200) * 100) / 100, description: 'Weekly UPS/USPS', vendor_name: '' };
    }
  }

  // Some open sales orders not yet invoiced, plus a stock PO with no SO.
  for (let k = 0; k < 14; k++) {
    const c = pick(customers);
    const sid = `open${k}`;
    const total = Math.round((300 + rand() * 4000) * 100) / 100;
    data.salesorders[sid] = {
      id: sid, number: `SO-${pad(soN++)}`, date: addMonths(today, 0).slice(0, 8) + String(1 + Math.floor(rand() * Number(today.slice(8, 10)))).padStart(2, '0'),
      status: 'open', order_status: 'open', invoiced_status: rand() < 0.3 ? 'partially_invoiced' : 'not_invoiced',
      customer_id: c.id, customer_name: c.name, salesperson_name: c.rep.name, total, invoiced_amount: 0, reference_number: '', shipment_date: '',
    };
  }
  // A draft sales order (not confirmed yet): not part of the backlog.
  data.salesorders.pending1 = {
    id: 'pending1', number: `SO-${pad(soN++)}`, date: today, status: 'draft', order_status: 'draft', invoiced_status: 'not_invoiced',
    customer_id: customers[0].id, customer_name: customers[0].name, salesperson_name: customers[0].rep.name, total: 999, invoiced_amount: 0, reference_number: '', shipment_date: '',
  };
  // A few credit notes (returns / credits) against earlier invoices.
  const invList = Object.values(data.invoices).filter((i) => i.status !== 'draft');
  for (let k = 0; k < 8 && invList.length; k++) {
    const src = invList[Math.floor(rand() * invList.length)];
    const amount = Math.round(src.sales * (0.1 + rand() * 0.4) * 100) / 100;
    const cid = `cn${k}`;
    data.creditnotes[cid] = {
      id: cid, number: `CN-${pad(k + 1)}`, date: addMonths(src.date, 0).slice(0, 8) + String(Math.min(28, Number(src.date.slice(8, 10)) + 3)).padStart(2, '0'),
      status: 'closed', customer_id: src.customer_id, customer_name: src.customer_name, salesperson_id: '', salesperson_name: '',
      reference_number: '', amount, total: amount, invoice_numbers: [src.number], lines: [], modified: 't',
    };
  }
  data.bankAccess = true;
  data.bank = demoBank(data, today, rand);
  data.purchaseorders.stock1 = { id: 'stock1', number: `PO-${pad(poN++)}`, date: today, status: 'open', vendor_name: 'Global Industrial', reference_number: 'Stock replenishment', so_numbers: [], total: 1840.55 };
  return data;
}

/** Bank-feed lines for the cash report: customer payments, supplier payments, payroll, card bills. */
function demoBank(data, today, rand) {
  const txns = {}; let n = 1;
  const add = (account_id, date, amount, dc, type, payee, description, status = 'categorized', offset = '') => {
    if (date > today) return;
    const id = `bt${n++}`;
    txns[id] = { id, account_id, date, amount: Math.round(amount * 100) / 100, dc, type, status, source: 'feed', payee, description, offset, customer: type === 'customer_payment' ? payee : '', reference: '' };
  };
  const plusDays = (iso, d) => new Date(Date.parse(`${iso}T00:00:00Z`) + d * 864e5).toISOString().slice(0, 10);
  const start = addMonths(`${today.slice(0, 7)}-01`, -12);
  for (const inv of Object.values(data.invoices)) {
    if (inv.status === 'draft' || inv.date < start) continue;
    const paid = plusDays(inv.date, 20 + Math.floor(rand() * 30));
    add('chk', paid, inv.total, 'debit', rand() < 0.85 ? 'customer_payment' : '', inv.customer_name, `DEPOSIT ${inv.number}`, rand() < 0.85 ? 'categorized' : 'uncategorized');
  }
  for (const po of Object.values(data.purchaseorders)) {
    if (po.date < start) continue;
    add('chk', plusDays(po.date, 10 + Math.floor(rand() * 20)), po.total, 'credit', 'vendor_payment', po.vendor_name, `ACH ${po.vendor_name}`);
  }
  for (let m = start; m <= today; m = addMonths(m, 1)) {
    for (const day of ['05', '19']) add('chk', `${m.slice(0, 8)}${day}`, 9200 + rand() * 900, 'credit', 'expense', 'Gusto', 'GUSTO PAYROLL NET PAY', 'categorized', 'Salaries and Employee Wages');
    add('chk', `${m.slice(0, 8)}01`, 4500, 'credit', 'expense', 'Landlord LLC', 'RENT', 'categorized', 'Rent Expense');
    add('chk', `${m.slice(0, 8)}15`, 2100 + rand() * 600, 'credit', 'expense', 'IRS', 'IRS USATAXPYMT', 'categorized', 'Payroll Tax');
    add('chk', `${m.slice(0, 8)}28`, 14, 'credit', 'expense', 'Bank', 'MONTHLY SERVICE CHARGE', 'uncategorized');
    let card = 0;
    for (let k = 0; k < 14; k++) {
      const amt = 40 + rand() * 600; card += amt;
      const [payee, offset] = [['Shell Oil', 'Fuel/Mileage Expenses'], ['UPS', 'Postage'], ['Amazon', ''], ['Google Workspace', 'IT and Internet Expenses'], ['Uline', '']][k % 5];
      add('amex', `${m.slice(0, 8)}${String(1 + Math.floor(rand() * 27)).padStart(2, '0')}`, amt, 'credit', offset ? 'expense' : '', payee, payee.toUpperCase(), offset ? 'categorized' : 'uncategorized', offset);
    }
    add('chk', `${m.slice(0, 8)}24`, card, 'credit', 'card_payment', 'American Express', 'AMEX EPAYMENT ACH PMT');
    add('amex', `${m.slice(0, 8)}24`, card, 'debit', 'card_payment', 'Payment', 'PAYMENT RECEIVED - THANK YOU');
  }
  return {
    accounts: [
      { id: 'chk', name: 'Business Checking ...0000', type: 'bank', bank_balance: 58250.4, refreshed: today },
      { id: 'amex', name: 'Business Card', type: 'credit_card', bank_balance: 6120.15, refreshed: today },
    ],
    txns,
  };
}

module.exports = { generateDemoData, DEMO_REPS: REPS };
