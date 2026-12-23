'use strict';
/**
 * Costs PO-linked invoices by what actually shipped: each line on a PO tied to a sales order is
 * matched to the same product on that order's invoices and charged at the PO's rate for the
 * quantity on each invoice, in invoice date order.
 *
 *  - Split billing (several invoices for one order): every invoice carries only the items and
 *    quantities it billed. A PO line is used up once its quantity has been invoiced, so the
 *    same PO dollars never land on two invoices.
 *  - Stock bought on a customer's order (PO for 60 rolls, invoice for 15): only the 15 count
 *    on the invoice. The other 45 are stock; they're costed at the PO's rate when they sell.
 *    While the order still has items to invoice, unbilled PO quantity simply waits.
 *  - PO lines for stocked products (Zoho inventory items, or any line on a PO marked "STOCK
 *    ORDER") that the order didn't invoice went on the shelf: they're costed when they sell.
 *  - Other PO lines that match nothing the order invoiced (renamed items, freight, fees) are spread
 *    over the order's invoices by invoiced value once the order is fully billed, as before.
 *    Freight, tax and adjustments on the PO (total minus its lines) are spread the same way.
 *  - Labor and services are never split by quantity: they're spread like freight.
 *
 * A PO falls back to the old whole-PO spread when its line detail hasn't been read from Zoho
 * yet, or one of the order's invoices has no line detail.
 */
const { isLabor } = require('./cost-trace');

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Quantity on each line of an invoice that no PO on its order paid for (sold from stock), or
 * null for a line a PO line covers but in another unit (its cost is in the order's spread).
 */
function uncostedLines(inv, m) {
  return (inv.lines || []).map((il, i) => {
    const k = `${inv.id}#${i}`;
    if (m.left.has(k)) return { ...il, qty: m.left.get(k) };
    return m.covered.has(k) ? null : il;
  }).filter((l) => l && l.qty > 0);
}

/** Does this PO line buy the product on this invoice line? */
function sameProduct(pl, il) {
  if (pl.item_id || il.item_id) return !!pl.item_id && pl.item_id === il.item_id;
  const a = norm(pl.desc);
  const b = norm(`${il.name || ''} ${il.desc || ''}`);
  return a.length >= 6 && b.length >= 6 && (b.includes(a) || a.includes(norm(il.desc || il.name)));
}

/**
 * Same product, and plausibly the same unit: a sale price far from the PO price (cases vs each,
 * dozens vs pairs) means quantities can't be compared, so that pair isn't matched by quantity.
 */
function comparable(pl, il) {
  if (!(pl.rate > 0) || !(il.rate > 0)) return true;
  const ratio = il.rate / pl.rate;
  return ratio >= 0.5 && ratio <= 8;
}

// Freight, fees and the like on a PO: no product to match, spread over the order's invoices.
const EXTRA_RE = /\b(freight|shipping|ship(ping)? charge|delivery|handling|fuel surcharge|surcharge|fee|tariff|duty|hazmat)\b/i;
const isExtra = (pl) => !pl.item_id && EXTRA_RE.test(pl.desc || '');

const lineId = (pl) => (pl.item_id ? `id:${pl.item_id}` : `d:${norm(pl.desc).slice(0, 100)}`);

/**
 * @param purchaseorders  normalized POs (placed ones only)
 * @param poDetails       { [poId]: { lines: [{ item_id, desc, qty, rate }] } }
 * @param invsBySO        { [SO #]: [invoice] } (invoices with ._portions)
 * @param fullyBilled     (SO #) => true once the order has nothing left to invoice
 * @returns {
 *   lineCost:  { [invId]: $ },            cost matched line by line
 *   linePOs:   { [invId]: Set(PO #) },
 *   pools:     { [poId]: $ },             amount to spread by invoiced value (line-level POs)
 *   lineLevel: Set(poId),                 POs costed line by line
 *   covered:   Set(`${invId}#${i}`),      invoice lines a PO line on their order bought
 *   itemPool:  Set(SO #),                 orders where a product line couldn't be matched
 *   pooledLines: Set(`${poId}|${lineId}`) PO lines whose whole cost is already COGS
 *   left:      Map(`${invId}#${i}` -> qty) invoice quantity beyond what the order's POs bought
 * }
 */
function matchPOLines(purchaseorders, poDetails, invsBySO, fullyBilled) {
  const lineCost = {}; const linePOs = {}; const pools = {};
  const lineLevel = new Set(); const covered = new Set(); const itemPool = new Set(); const pooledLines = new Set();
  const left = new Map(); // `${invId}#${i}` -> quantity not yet costed from a PO

  const sorted = purchaseorders.slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : String(a.number).localeCompare(String(b.number))));
  for (const po of sorted) {
    if (!po.so_numbers.length) continue;
    const det = poDetails[po.id];
    const seen = new Set();
    const invs = po.so_numbers.flatMap((n) => invsBySO[n] || []).filter((i) => !seen.has(i.id) && seen.add(i.id))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : String(a.number).localeCompare(String(b.number))));
    if (!det || !det.lines || !det.lines.length || !invs.length || invs.some((i) => !Array.isArray(i.lines))) continue;
    if (isLabor({ name: '', desc: '' }, po.vendor_name)) continue; // labor PO: spread whole, as before

    lineLevel.add(po.id);
    const allBilled = po.so_numbers.every(fullyBilled);
    const stockPO = /\bstock\b/i.test(po.reference_number || '');
    let lineSum = 0; let pool = 0;
    for (const pl of det.lines) {
      const amount = pl.qty * pl.rate;
      lineSum += amount;
      if (!(pl.qty > 0) || isExtra(pl) || isLabor({ name: pl.desc, desc: '' })) { pool += amount; pooledLines.add(`${po.id}|${lineId(pl)}`); continue; }
      let remaining = pl.qty; let matched = false;
      for (const inv of invs) {
        inv.lines.forEach((il, i) => {
          if (!sameProduct(pl, il)) return;
          const k = `${inv.id}#${i}`;
          covered.add(k);
          if (!comparable(pl, il)) return;
          matched = true;
          if (!left.has(k)) left.set(k, il.qty);
          const take = Math.min(remaining, left.get(k));
          if (!(take > 0)) return;
          left.set(k, left.get(k) - take);
          remaining -= take;
          lineCost[inv.id] = (lineCost[inv.id] || 0) + take * pl.rate;
          (linePOs[inv.id] = linePOs[inv.id] || new Set()).add(po.number);
        });
      }
      if (!matched) {
        // Nothing on the order's invoices is this product. A stocked product (or any line on a
        // PO marked as a stock order) went on the shelf: costed when it sells. Anything else,
        // once the order is fully billed, was bought for this order under another name: spread
        // it over the order's invoices. Until then it waits.
        if (allBilled && !(pl.stock || stockPO)) { pool += amount; pooledLines.add(`${po.id}|${lineId(pl)}`); po.so_numbers.forEach((n) => itemPool.add(n)); }
      }
      // remaining > 0: stock (order fully billed) or still to ship. Not this order's cost now.
    }
    pool += po.total - lineSum; // freight, tax, adjustments, discounts on the PO
    pools[po.id] = pool;
  }
  return { lineCost, linePOs, pools, lineLevel, covered, itemPool, pooledLines, left };
}

module.exports = { matchPOLines, uncostedLines, sameProduct, comparable, lineId };
