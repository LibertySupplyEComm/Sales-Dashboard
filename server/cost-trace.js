'use strict';
/**
 * "Last paid cost" for invoices with no purchase order tied to them (stock sales, web orders,
 * free-typed lines). For each product on the invoice we look up the purchase orders that
 * bought it (Zoho's purchase order search by item, or by description for lines typed in
 * without an item) and use that PO line's rate: the most recent purchase on or before the
 * invoice date, or failing that the first one after it.
 *
 * The sync stores what it found in data.costTrace:
 *   items: { [lineKey]: { checked: 'YYYY-MM-DD', pos: [{ id, number, date }] } }   newest first
 *   pos:   { [poId]:   { number, date, lines: [{ item_id, desc, rate }] } }
 */

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const num = (v) => (v === '' || v === null || v === undefined ? 0 : Number(v) || 0);
const r2 = (v) => Math.round(v * 100) / 100;

/** Key used to look up a product's purchase history; null if the line can't be traced. */
function lineKey(line) {
  if (line.item_id) return `id:${line.item_id}`;
  const text = norm(line.desc || line.name);
  return text.length >= 6 ? `d:${text.slice(0, 100)}` : null;
}

/** Search query for the purchase-order list endpoint. */
function poQuery(line) {
  if (line.item_id) return { item_id: line.item_id };
  return { item_description_contains: norm(line.desc || line.name).slice(0, 100) };
}

/** POs in the order we'd use them: newest on/before the invoice date, then the earliest after. */
function candidates(pos, date) {
  const before = pos.filter((p) => p.date <= date).sort((a, b) => (a.date < b.date ? 1 : -1));
  const after = pos.filter((p) => p.date > date).sort((a, b) => (a.date < b.date ? -1 : 1));
  return [...before, ...after];
}

/** The rate a PO paid for this invoice line, or null if the PO has no matching line. */
function rateOn(po, line) {
  if (!po) return null;
  const text = norm(line.desc || line.name);
  const hit = po.lines.find((l) => (line.item_id ? l.item_id === line.item_id : text && norm(l.desc).includes(text)));
  return hit && hit.rate > 0 ? hit.rate : null;
}

/**
 * Cost for one invoice from its products' last paid prices.
 * Lines with no purchase found fall back to Zoho's item cost (purchase_price) when allowed.
 * countedPOs: ids of POs already counted as COGS on an invoiced sales order (countedLines: single
 * PO lines, `${poId}|id:${item_id}`, spread whole over their order); lines priced from one
 * dated on or before the sale cost $0 (leftover stock).
 * @returns { cost, pos, inCogs } or null when no line could be traced (inCogs: nothing new was charged)
 */
// Labor and services are bought for one job; there's no leftover stock to sell later.
const LABOR_RE = /\b(labor|labour|wages?|service|services|install|installation|cycle ?counts?)\b/i;
const isLabor = (line, vendor = '') => LABOR_RE.test(`${line.name} ${line.desc}`) || LABOR_RE.test(vendor);

function tracedCost(inv, trace, { inventoryFallback = true, countedPOs = new Set(), countedLines = new Set(), poVendor = {} } = {}) {
  if (!trace || !inv.lines || !inv.lines.length) return null;
  let cost = 0; let traced = false; let charged = false; const pos = new Set();
  for (const line of inv.lines) {
    const key = lineKey(line);
    const hist = key && trace.items[key];
    let rate = null; let usedId = null;
    if (hist) {
      for (const c of candidates(hist.pos, inv.date)) {
        rate = rateOn(trace.pos[c.id], line);
        if (rate !== null) { pos.add(trace.pos[c.id].number); usedId = c.id; break; }
      }
    }
    if (rate !== null) {
      traced = true;
      // That PO was bought for a sales order and its whole cost is already COGS there
      // (extra units went into stock): selling the leftovers adds no cost.
      // Only stock bought on or before this sale can be a leftover from that PO.
      const inCogs = countedPOs.has(usedId) || (line.item_id && countedLines.has(`${usedId}|id:${line.item_id}`));
      const leftover = inCogs && trace.pos[usedId].date <= inv.date
        && !isLabor(line, poVendor[usedId] || trace.pos[usedId].vendor);
      if (!leftover) { cost += line.qty * rate; charged = true; }
    } else if (inventoryFallback) { cost += line.qty * (line.pp || 0); if (line.pp) charged = true; }
  }
  return traced ? { cost: r2(cost), pos: [...pos], inCogs: !charged } : null;
}

/** Compact a PO detail (GET /purchaseorders/:id) for the trace cache. */
function compactPO(p) {
  return {
    number: p.purchaseorder_number,
    date: p.date,
    vendor: (p.vendor_name || '').trim(),
    lines: (p.line_items || []).map((l) => ({ item_id: l.item_id ? String(l.item_id) : '', desc: [l.name, l.description].filter(Boolean).join(' '), rate: num(l.bcy_rate ?? l.rate) })),
  };
}

module.exports = { isLabor, lineKey, poQuery, candidates, rateOn, tracedCost, compactPO, norm };
