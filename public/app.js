'use strict';
/* global Chart */

// ------------------------------------------------------------------ helpers
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (v) => usd0.format(v || 0);
const money2 = (v) => usd2.format(v || 0);
const compact = (v) => {
  const a = Math.abs(v || 0);
  if (a >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `$${(v / 1e3).toFixed(1)}K`;
  return money(v);
};
const pct = (v, d = 1) => (v === null || v === undefined || !isFinite(v) ? '—' : `${v.toFixed(d)}%`);
const fmtDate = (iso) => (iso ? new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—');
const daysAgo = (iso) => Math.round((Date.now() - Date.parse(`${iso}T12:00:00`)) / 864e5);

const ICONS = {
  cash: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 10v4M18 10v4"/>',
  pnl: '<path d="M4 3h16v18H4z"/><path d="M8 7h8M8 11h8M8 15h5"/>',
  overview: '<path d="M3 13h8V3H3zM13 21h8V11h-8zM3 21h8v-6H3zM13 3v6h8V3z"/>',
  accounts: '<path d="M16 11a4 4 0 1 0-8 0M3 21a9 9 0 0 1 18 0"/><circle cx="12" cy="7" r="4"/>',
  profit: '<path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/>',
  shipping: '<path d="M1 7h13v10H1zM14 11h4l3 3v3h-7z"/><circle cx="5.5" cy="18.5" r="1.8"/><circle cx="17.5" cy="18.5" r="1.8"/>',
  orders: '<path d="M6 2h9l5 5v15H6z"/><path d="M14 2v6h6M9 13h8M9 17h8"/>',
  reps: '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3"/>',
  dollar: '<path d="M12 2v20M17 6H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>',
  pie: '<path d="M21 15.5A9 9 0 1 1 8.5 3"/><path d="M21 12A9 9 0 0 0 12 3v9z"/>',
  receipt: '<path d="M5 2h14v20l-3-2-3 2-3-2-3 2-2-2z"/><path d="M9 7h6M9 11h6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  alert: '<path d="M12 3l10 18H2z"/><path d="M12 10v4M12 17.5v.5"/>',
  draft: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ''}</svg>`;

const SECTIONS = [
  { key: 'overview', label: 'Overview', dot: '--series-1' },
  { key: 'accounts', label: 'Accounts', dot: '--series-3' },
  { key: 'profit', label: 'Profitability', dot: '--series-6' },
  { key: 'shipping', label: 'Shipping', dot: '--series-2' },
  { key: 'orders', label: 'Orders & A/R', dot: '--series-4' },
  { key: 'reps', label: 'Sales Reps', dot: '--series-7', admin: true },
  { key: 'pnl', label: 'P&L', dot: '--series-3', admin: true },
  { key: 'cash', label: 'Cash', dot: '--series-7', admin: true },
];

const state = {
  me: null,
  period: localStorage.getItem('period') || 'this_month',
  rep: 'all',
  customStart: '', customEnd: '',
  section: (location.hash || '#overview').slice(1),
  data: null,
  charts: {},
  sorts: {},
  lastSync: null,
};

async function api(path, opts) {
  const res = await fetch(path, { credentials: 'same-origin', ...opts });
  if (res.status === 401) { location.href = '/login'; throw new Error('signed out'); }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
}

// ------------------------------------------------------------------ KPI tiles
function delta(cur, prev, { invert = false, isPct = false } = {}) {
  if (prev === null || prev === undefined || cur === null || cur === undefined) return '';
  let change; let txt;
  if (isPct) { change = cur - prev; txt = `${Math.abs(change).toFixed(1)} pts`; } else {
    if (!prev) return '<span class="delta flat">new</span>';
    change = ((cur - prev) / Math.abs(prev)) * 100; txt = `${Math.abs(change).toFixed(1)}%`;
  }
  if (Math.abs(change) < 0.05) return '<span class="delta flat">– flat</span>';
  const good = invert ? change < 0 : change > 0;
  return `<span class="delta ${good ? 'up' : 'down'}" aria-label="${change > 0 ? 'up' : 'down'} ${txt}">${change > 0 ? '▲' : '▼'} ${txt}</span>`;
}

function tile({ label, value, meta = '', accent = '--series-1', iconName = 'dollar', hero = false, title = '', action = '' }) {
  const act = action ? ` data-action="${action}" role="button" tabindex="0"` : '';
  return `<div class="kpi${hero ? ' hero' : ''}${action ? ' clickable' : ''}" style="--accent:var(${accent})" title="${esc(title || (action ? 'Click for details' : ''))}"${act}>
    <div class="label"><span class="icon">${icon(iconName)}</span>${esc(label)}</div>
    <div class="value tabnum">${value}</div>
    <div class="meta">${meta}</div>
  </div>`;
}

function marginPill(m) {
  if (m === null || m === undefined) return '<span class="muted">—</span>';
  const cls = m < 0 ? 'bad' : m < 15 ? 'warn' : m >= 30 ? 'good' : 'info';
  return `<span class="margin-pill chip ${cls}">${pct(m)}</span>`;
}

// ------------------------------------------------------------------ tables
/**
 * cols: [{ key, label, num, render(row), sort(row) }]
 */
function table(el, id, cols, rows, { onRow, limit, empty = 'Nothing to show for this period.' } = {}) {
  const s = state.sorts[id];
  let list = rows.slice();
  if (s) {
    const col = cols.find((c) => c.key === s.key);
    const val = col.sort || ((r) => r[col.key]);
    list.sort((a, b) => {
      const x = val(a); const y = val(b);
      const cmp = typeof x === 'string' ? x.localeCompare(y) : (x ?? -Infinity) - (y ?? -Infinity);
      return s.dir * cmp;
    });
  }
  const total = list.length;
  if (limit) list = list.slice(0, limit);
  if (!list.length) { el.innerHTML = `<div class="empty">${esc(empty)}</div>`; return; }
  el.innerHTML = `<table><thead><tr>${cols.map((c) => `<th class="${c.num ? 'num' : ''}" data-key="${c.key}">${esc(c.label)} ${s && s.key === c.key ? `<span class="arrow">${s.dir > 0 ? '▲' : '▼'}</span>` : ''}</th>`).join('')}</tr></thead>
    <tbody>${list.map((r, i) => `<tr class="${onRow ? 'clickable' : ''}" data-i="${i}">${cols.map((c) => `<td class="${c.num ? 'num' : ''} ${c.cls || ''}">${c.render ? c.render(r) : esc(r[c.key])}</td>`).join('')}</tr>`).join('')}</tbody></table>
    ${!limit && total > 25 ? `<div class="table-foot">${total} rows</div>` : ''}`;
  el.querySelectorAll('th').forEach((th) => th.addEventListener('click', () => {
    const key = th.dataset.key;
    const cur = state.sorts[id];
    const col = cols.find((c) => c.key === key);
    state.sorts[id] = { key, dir: cur && cur.key === key ? -cur.dir : (col.num ? -1 : 1) };
    table(el, id, cols, rows, { onRow, limit, empty });
  }));
  if (onRow) el.querySelectorAll('tbody tr').forEach((tr) => tr.addEventListener('click', () => onRow(list[Number(tr.dataset.i)])));
}

// ------------------------------------------------------------------ charts
function chartDefaults() {
  Chart.defaults.color = css('--text-secondary');
  Chart.defaults.font.family = css('--font');
  Chart.defaults.font.size = 12;
  Chart.defaults.borderColor = css('--grid');
  Chart.defaults.plugins.legend.display = false; // legends are rendered in HTML beside the title
  Object.assign(Chart.defaults.plugins.tooltip, {
    backgroundColor: '#0b0f17', borderColor: 'rgba(255,255,255,0.12)', borderWidth: 1, padding: 10,
    titleColor: css('--text-primary'), bodyColor: css('--text-primary'), boxPadding: 4, cornerRadius: 8, usePointStyle: true,
  });
}

function makeChart(id, config) {
  if (state.charts[id]) state.charts[id].destroy();
  const el = document.getElementById(id);
  if (!el) return;
  state.charts[id] = new Chart(el, config);
}

const moneyAxis = (extra = {}) => ({
  grid: { color: css('--grid'), drawTicks: false }, border: { display: false },
  ticks: { callback: (v) => compact(v), padding: 8 }, beginAtZero: true, ...extra,
});
const catAxis = { grid: { display: false }, border: { color: css('--axis') }, ticks: { padding: 6 } };
const barStyle = (color) => ({
  backgroundColor: color, hoverBackgroundColor: color, borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: 'bottom',
  borderWidth: 0, maxBarThickness: 22, categoryPercentage: 0.7, barPercentage: 0.85,
});

// ------------------------------------------------------------------ rendering
function renderNav() {
  const isAdmin = state.me.user.role === 'admin';
  $('#nav').innerHTML = SECTIONS.filter((s) => !s.admin || isAdmin).map((s) => `
    <button class="nav-item${state.section === s.key ? ' active' : ''}" data-section="${s.key}">
      ${icon(s.key)}<span>${s.label}</span><span class="dot" style="background:var(${s.dot})"></span>
    </button>`).join('');
  $('#nav').querySelectorAll('.nav-item').forEach((b) => b.addEventListener('click', () => go(b.dataset.section)));
}

function go(section) {
  const allowed = SECTIONS.filter((s) => !s.admin || state.me.user.role === 'admin').map((s) => s.key);
  state.section = allowed.includes(section) ? section : 'overview';
  history.replaceState(null, '', `#${state.section}`);
  document.querySelectorAll('.section').forEach((s) => s.classList.toggle('active', s.dataset.section === state.section));
  $('#period-filters').style.display = ['pnl', 'cash'].includes(state.section) ? 'none' : '';
  renderNav();
  $('#sidebar').classList.remove('open');
  const label = SECTIONS.find((s) => s.key === state.section).label;
  $('#page-title').textContent = label;
  if (state.data) { headerSub(); renderSection(); }
}

function renderPeriodPicker() {
  const p = state.me.periods;
  $('#period-picker').innerHTML = Object.entries(p).map(([k, label]) => `<button role="tab" data-period="${k}" class="${state.period === k ? 'active' : ''}">${label}</button>`).join('');
  $('#period-picker').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    state.period = b.dataset.period;
    renderPeriodPicker();
    if (state.period === 'custom') { $('#custom-range').classList.add('show'); return; }
    localStorage.setItem('period', state.period);
    $('#custom-range').classList.remove('show');
    load();
  }));
  $('#custom-range').classList.toggle('show', state.period === 'custom');
}

function renderRepPicker() {
  const sel = $('#rep-picker');
  if (state.me.user.role !== 'admin') { sel.hidden = true; return; }
  sel.hidden = false;
  sel.innerHTML = `<option value="all">Entire business</option>${state.me.reps.map((r) => `<option value="${esc(r.key)}">${esc(r.name)}</option>`).join('')}`;
  sel.value = state.rep;
}

function renderSync(sync) {
  const pill = $('#sync-pill');
  const when = (iso) => {
    const d = new Date(iso);
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? `today ${time}` : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
  };
  // Daily data is "stale" if it's more than ~30 hours old.
  const stale = sync.lastSync && Date.now() - Date.parse(sync.lastSync) > 30 * 3600 * 1000;
  let cls = sync.state; let text;
  if (sync.state === 'demo') text = 'Demo data';
  else if (sync.state === 'syncing') text = sync.progress ? `Syncing Zoho… ${sync.progress.done}/${sync.progress.total}` : 'Updating from Zoho…';
  else if (sync.state === 'error') text = 'Zoho sync error';
  else if (!sync.lastSync) text = 'Waiting for first Zoho sync';
  else if (sync.partial) text = sync.partial.remaining ? `Loading Zoho history… ${sync.partial.remaining} invoices to go` : 'Looking up product costs…';
  else { text = `Zoho data as of ${when(sync.lastSync)}`; if (stale) cls = 'error'; }
  pill.className = `sync-pill ${cls}`;
  $('#sync-text').textContent = text;
  pill.title = sync.lastError || (stale ? 'The morning update hasn\'t run. Check the zoho-sync-background function log in Netlify.' : 'Updates from Zoho every morning at 6 AM');
  const canClick = state.me.user.role === 'admin' && sync.canTrigger && sync.state !== 'syncing';
  pill.style.cursor = canClick ? 'pointer' : '';
  pill.onclick = null;
  if (canClick) {
    pill.title += ' · click to update from Zoho now';
    pill.onclick = async () => {
      $('#sync-text').textContent = 'Starting update…';
      try { renderSync(await api('/api/sync', { method: 'POST' })); } catch (e) { $('#sync-text').textContent = 'Couldn\'t start the update'; pill.title = e.message; }
    };
  }
}

function renderBanners() {
  const d = state.data; const b = [];
  if (state.me.demo) b.push('<div class="banner">You are viewing <b>generated demo data</b>. Add your Zoho Books credentials to <code>.env</code> to see live numbers.</div>');
  const sync = d.sync || {};
  const isAdmin = state.me.user.role === 'admin';
  const tokenProblem = sync.state === 'error' && /grant code|token|not connected/i.test(sync.lastError || '');
  const needsCredits = !state.me.demo && isAdmin && (d.creditNotesAccess === false || d.bankAccess === false) && sync.state !== 'syncing';
  if (!state.me.demo && isAdmin && (sync.connected === false || tokenProblem || needsCredits)) {
    b.push(sync.keysSet === false
      ? '<div class="banner warn">Zoho Books isn\'t connected yet. Add <code>ZOHO_CLIENT_ID</code> and <code>ZOHO_CLIENT_SECRET</code> in Netlify (Site configuration → Environment variables), then redeploy.</div>'
      : `<div class="banner warn connect"><b>${needsCredits && !tokenProblem && sync.connected !== false ? (d.bankAccess === false ? 'Reconnect Zoho Books to turn on the cash report (bank feeds).' : 'Reconnect Zoho Books to include credit notes &amp; refunds.') : 'Connect Zoho Books.'}</b> In the Zoho API console, open your Self Client → <b>Generate Code</b>, paste this scope, pick 10 minutes, and paste the code here:
          <div class="scope"><code>ZohoBooks.invoices.READ,ZohoBooks.salesorders.READ,ZohoBooks.purchaseorders.READ,ZohoBooks.expenses.READ,ZohoBooks.creditnotes.READ,ZohoBooks.banking.READ</code></div>
          <form id="zoho-connect"><input name="code" placeholder="1000.xxxx…" autocomplete="off" required><button type="submit">Connect</button><span class="msg"></span></form></div>`);
  } else if (!state.me.demo && !d.lastSync && sync.state !== 'error') {
    b.push(sync.connected === false
      ? '<div class="banner warn">Zoho Books isn\'t connected yet. An admin can connect it from this page.</div>'
      : '<div class="banner warn">The first load from Zoho Books is running. It takes a few minutes; this page refreshes by itself when the data arrives.</div>');
  }
  if (!state.me.demo && d.lastSync && sync.partial) {
    b.push(sync.partial.remaining
      ? `<div class="banner">Still loading older history from Zoho (${sync.partial.remaining} invoices to go). Recent months are complete; the rest fills in over the next hour or two.</div>`
      : `<div class="banner">Looking up last paid costs for invoices with no PO (${sync.partial.costs} lookups to go). Margins on those invoices update as it finishes.</div>`);
  }
  if (sync.state === 'error') b.push(`<div class="banner warn">The last Zoho update failed: ${esc(d.sync.lastError)}. Showing the most recent data we have.</div>`);
  $('#banners').innerHTML = b.join('');
  const form = $('#zoho-connect');
  if (form) {
    form.onsubmit = async (e) => {
      e.preventDefault();
      const msg = form.querySelector('.msg');
      msg.textContent = 'Connecting…';
      try {
        renderSync(await api('/api/zoho/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: form.code.value }) }));
        msg.textContent = 'Connected. Loading your Zoho data now; this page fills in by itself.';
        form.querySelector('button').disabled = true;
      } catch (err) { msg.textContent = err.message; }
    };
  }
}

function renderSection() {
  const fn = { overview: renderOverview, accounts: renderAccounts, profit: renderProfit, shipping: renderShipping, orders: renderOrders, reps: renderReps, pnl: renderPnl, cash: renderCash }[state.section];
  fn && fn();
}

function headerSub() {
  const d = state.data;
  if (state.section === 'pnl') { $('#page-sub').textContent = 'Entire business · monthly profit & loss'; return; }
  if (state.section === 'cash') { $('#page-sub').textContent = 'Entire business · cash basis, from the bank feeds in Zoho'; return; }
  $('#page-sub').textContent = `${d.scope.label} · ${d.period.label} (${fmtDate(d.period.start)} – ${fmtDate(d.period.end)})`;
}

// ---- Overview
function renderOverview() {
  const { kpi, prev, period, scope } = state.data;
  const cmp = `vs ${period.compareLabel}`;
  $('#overview-kpis').innerHTML = [
    tile({ hero: true, label: 'Total sales (excl. tax)', value: money(kpi.sales), meta: `${delta(kpi.sales, prev.sales)} <span>${cmp} (${money(prev.sales)})</span>`, accent: '--series-1', iconName: 'dollar' }),
    tile({ label: 'Gross profit & margin', value: `${money(kpi.gp)} <span class="sub">${pct(kpi.margin)}</span>`, meta: `${delta(kpi.gp, prev.gp)} <span>GP</span> ${delta(kpi.margin, prev.margin, { isPct: true })} <span>margin</span>`, accent: '--series-3', iconName: 'profit', title: 'Sales minus cost (linked POs, or each product\'s last paid cost)' }),
    tile({ label: scope.isCompany ? 'Shipping & postage' : 'Your shipping', value: money(kpi.shipping), meta: `${pct(kpi.sales ? (kpi.shipping / kpi.sales) * 100 : null)} of sales`, accent: '--series-2', iconName: 'shipping' }),
    tile({ label: 'Profit after shipping', value: money(kpi.netAfterShipping), meta: `${delta(kpi.netAfterShipping, prev.netAfterShipping)} <span>GP − shipping</span>`, accent: '--series-7', iconName: 'profit' }),
    tile({ label: 'Invoices', value: kpi.invoices.toLocaleString(), meta: `${delta(kpi.invoices, prev.invoices)} <span>avg ${money(kpi.avgInvoice)}</span>`, accent: '--series-5', iconName: 'receipt' }),
    tile({ label: 'Active accounts', value: kpi.customers.toLocaleString(), meta: `of ${kpi.accounts} total · ${kpi.atRiskCount} at risk`, accent: '--series-3', iconName: 'accounts' }),
    tile({ label: 'Open order backlog', value: money(kpi.backlog), meta: `${kpi.backlogCount} confirmed sales orders`, accent: '--series-4', iconName: 'orders', action: 'backlog' }),
    tile({ label: 'Held invoices', value: money(kpi.draftValue), meta: `${kpi.draftCount} draft invoice${kpi.draftCount === 1 ? '' : 's'} · not billed yet`, accent: '--series-6', iconName: 'draft', action: 'held' }),
    tile({ label: 'A/R outstanding', value: money(kpi.arOutstanding), meta: kpi.arOverdue > 0 ? `<span class="chip bad">${icon('alert').replace('<svg', '<svg width="11" height="11"')} ${money(kpi.arOverdue)} overdue</span>` : '<span class="chip good">nothing overdue</span>', accent: '--series-8', iconName: 'clock' }),
  ].join('');

  // Trend
  const quarterly = state.trendView === 'quarter';
  const t = quarterly ? state.data.trendQuarterly : state.data.trend;
  $('#trend-hint').textContent = quarterly ? 'last 8 quarters, excl. tax' : 'last 12 months, excl. tax';
  document.querySelectorAll('#trend-view button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === (quarterly ? 'quarter' : 'month'));
    btn.onclick = () => { state.trendView = btn.dataset.view; renderOverview(); };
  });
  makeChart('chart-trend', {
    type: 'bar',
    data: {
      labels: t.map((x) => x.label),
      datasets: [
        { label: 'Sales', data: t.map((x) => x.sales), ...barStyle(css('--series-1')) },
        { label: 'Gross profit', data: t.map((x) => x.gp), ...barStyle(css('--series-3')) },
      ],
    },
    options: {
      maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      scales: { x: catAxis, y: moneyAxis() },
      plugins: { tooltip: { callbacks: { label: (c) => ` ${c.dataset.label}: ${money(c.raw)}`, afterBody: (items) => { const m = t[items[0].dataIndex].margin; return m === null ? '' : `Margin: ${pct(m)}`; } } } },
    },
  });

  // Top accounts (single series -> one hue)
  const top = state.data.customers.filter((c) => c.sales > 0).slice(0, 8);
  $('#top-hint').textContent = top.length ? `by sales, ${state.data.period.label.toLowerCase()}` : '';
  makeChart('chart-top', {
    type: 'bar',
    data: { labels: top.map((c) => (c.name.length > 26 ? `${c.name.slice(0, 25)}…` : c.name)), datasets: [{ label: 'Sales', data: top.map((c) => c.sales), ...barStyle(css('--series-1')), borderRadius: { topRight: 4, bottomRight: 4 }, borderSkipped: 'left', maxBarThickness: 18 }] },
    options: {
      indexAxis: 'y', maintainAspectRatio: false,
      scales: { x: moneyAxis({ ticks: { callback: (v) => compact(v), maxTicksLimit: 5, maxRotation: 0, padding: 8 } }), y: { grid: { display: false }, border: { color: css('--axis') }, ticks: { color: css('--text-primary') } } },
      plugins: { tooltip: { callbacks: { label: (c) => ` Sales: ${money(c.raw)} · margin ${pct(top[c.dataIndex].margin)}` } } },
      onClick: (_e, els) => { if (els[0]) openCustomer(top[els[0].index].id); },
    },
  });

  // Leaderboard / rep summary
  if (scope.isCompany && state.data.reps) {
    $('#leaderboard-card').hidden = false;
    $('#leader-title').textContent = 'Sales rep leaderboard';
    leaderboard($('#leaderboard'), state.data.reps);
  } else {
    $('#leader-title').textContent = 'Your best accounts this period';
    const best = state.data.customers.filter((c) => c.sales > 0).slice(0, 5).map((c) => ({ name: c.name, sales: c.sales, margin: c.margin }));
    leaderboard($('#leaderboard'), best);
  }

  // At risk
  const risk = state.data.customers.filter((c) => c.atRisk).sort((a, b) => b.avgMonthly - a.avgMonthly);
  $('#risk-hint').textContent = `regular buyers with no order in ${state.data.kpi.atRiskDays}+ days`;
  table($('#risk-table'), 'risk', [
    { key: 'name', label: 'Account', cls: 'name' },
    { key: 'avgMonthly', label: 'Avg / month', num: true, render: (r) => money(r.avgMonthly) },
    { key: 'lastOrder', label: 'Last order', render: (r) => `${fmtDate(r.lastOrder)} <span class="chip warn">${daysAgo(r.lastOrder)}d</span>` },
  ], risk, { limit: 6, onRow: (r) => openCustomer(r.id), empty: 'No regular accounts have gone quiet. 🎉' });

  accountsTable($('#overview-accounts'), 'ov-accts', state.data.customers.filter((c) => c.sales > 0), 10);
}

function leaderboard(el, rows) {
  if (!rows.length) { el.innerHTML = '<div class="empty">No sales in this period yet.</div>'; return; }
  const max = Math.max(...rows.map((r) => r.sales), 1);
  el.innerHTML = rows.slice(0, 6).map((r, i) => `
    <div class="leader-row">
      <div class="leader-rank">${i + 1}</div>
      <div><div class="leader-name">${esc(r.name)}</div><div class="leader-track"><div class="leader-fill" style="width:${(r.sales / max) * 100}%"></div></div></div>
      <div class="leader-val tabnum">${money(r.sales)}<small>${pct(r.margin)} margin</small></div>
    </div>`).join('');
}

function accountsTable(el, id, rows, limit) {
  const isCompany = state.data.scope.isCompany;
  const maxSales = Math.max(...rows.map((r) => r.sales), 1);
  const cols = [
    { key: 'name', label: 'Account', cls: 'name', render: (r) => `${esc(r.name)}${r.atRisk ? ' <span class="chip warn" title="No recent orders">at risk</span>' : ''}` },
    ...(isCompany ? [{ key: 'rep', label: 'Rep', render: (r) => `<span class="muted">${esc(r.rep || '—')}</span>` }] : []),
    { key: 'sales', label: 'Sales', num: true, render: (r) => `<div class="bar-cell"><span>${money(r.sales)}</span><span class="bar" style="width:${Math.max(2, (r.sales / maxSales) * 60)}px"></span></div>` },
    { key: 'gp', label: 'Gross profit', num: true, render: (r) => money(r.gp) },
    { key: 'margin', label: 'Margin', num: true, render: (r) => marginPill(r.margin) },
    { key: 'invoices', label: 'Invoices', num: true },
    { key: 'avgMonthly', label: 'Avg monthly', num: true, render: (r) => money(r.avgMonthly) },
    { key: 'lastOrder', label: 'Last order', render: (r) => `<span class="muted">${fmtDate(r.lastOrder)}</span>` },
    { key: 'ar', label: 'Open A/R', num: true, render: (r) => (r.ar > 0 ? money(r.ar) : '<span class="muted">—</span>') },
  ];
  table(el, id, cols, rows, { limit, onRow: (r) => openCustomer(r.id), empty: 'No accounts match.' });
}

// ---- Accounts
function renderAccounts() {
  const c = state.data.customers;
  const active = c.filter((x) => x.sales > 0);
  const totalAvg = c.reduce((a, x) => a + x.avgMonthly, 0);
  $('#accounts-kpis').innerHTML = [
    tile({ label: 'Total accounts', value: c.length.toLocaleString(), meta: 'every account with an invoice on record', accent: '--series-1', iconName: 'accounts' }),
    tile({ label: 'Bought this period', value: active.length.toLocaleString(), meta: `${pct(c.length ? (active.length / c.length) * 100 : null, 0)} of accounts`, accent: '--series-3', iconName: 'receipt' }),
    tile({ label: 'Avg monthly sales (all accounts)', value: money(totalAvg), meta: 'trailing 12 months', accent: '--series-7', iconName: 'dollar' }),
    tile({ label: 'At-risk accounts', value: c.filter((x) => x.atRisk).length.toLocaleString(), meta: `no order in ${state.data.kpi.atRiskDays}+ days`, accent: '--series-8', iconName: 'alert' }),
  ].join('');
  const q = $('#acct-search').value.trim().toLowerCase();
  const f = $('#acct-filter').value;
  const rows = c.filter((x) => (!q || x.name.toLowerCase().includes(q) || (x.rep || '').toLowerCase().includes(q))
    && (f === 'all' || (f === 'active' && x.sales > 0) || (f === 'inactive' && x.sales <= 0) || (f === 'risk' && x.atRisk)));
  accountsTable($('#accounts-table'), 'accts', rows);
}

// ---- Profitability
function renderProfit() {
  const { kpi, prev, trend, costCoverage: cov, scope } = state.data;
  $('#profit-kpis').innerHTML = [
    tile({ label: 'Sales (excl. tax)', value: money(kpi.sales), meta: `${delta(kpi.sales, prev.sales)}${kpi.credits ? ` <span>after ${money(kpi.credits)} credits</span>` : ''}`, accent: '--series-1' }),
    tile({ label: 'Cost of goods', value: money(kpi.cost), meta: 'linked POs, else last paid cost', accent: '--series-2', iconName: 'orders' }),
    tile({ label: 'Gross profit', value: money(kpi.gp), meta: delta(kpi.gp, prev.gp), accent: '--series-3', iconName: 'profit' }),
    tile({ label: 'Gross margin', value: pct(kpi.margin), meta: delta(kpi.margin, prev.margin, { isPct: true }), accent: '--series-6', iconName: 'pie' }),
  ].join('');

  makeChart('chart-margin', {
    type: 'line',
    data: { labels: trend.map((x) => x.label), datasets: [{ label: 'Gross margin', data: trend.map((x) => (x.margin === null ? null : Number(x.margin.toFixed(1)))), borderColor: css('--series-3'), backgroundColor: 'rgba(0,168,136,0.12)', fill: true, borderWidth: 2, tension: 0.3, pointRadius: 4, pointHoverRadius: 6, pointBackgroundColor: css('--series-3'), pointBorderColor: css('--surface-1'), pointBorderWidth: 2, spanGaps: true }] },
    options: {
      maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      scales: { x: catAxis, y: { grid: { color: css('--grid') }, border: { display: false }, ticks: { callback: (v) => `${v}%` }, beginAtZero: true } },
      plugins: { tooltip: { callbacks: { label: (c) => ` Margin: ${c.raw}% · GP ${money(trend[c.dataIndex].gp)}` } } },
    },
  });

  const lastPaid = cov.last_paid || { count: 0, sales: 0 };
  const inCogs = cov.in_cogs || { count: 0, sales: 0 };
  const totalSales = cov.po.sales + lastPaid.sales + inCogs.sales + cov.inventory.sales + cov.none.sales || 1;
  const row = (label, o, color, note) => `
    <div style="margin-bottom:14px">
      <div style="display:flex;justify-content:space-between;font-size:13px"><span><i class="sw" style="display:inline-block;width:10px;height:10px;border-radius:3px;background:var(${color});margin-right:6px"></i><b>${label}</b></span><span class="tabnum">${o.count} inv · ${money(o.sales)}</span></div>
      <div class="leader-track"><div class="leader-fill" style="background:var(${color});width:${(o.sales / totalSales) * 100}%"></div></div>
      <div class="muted" style="font-size:12px;margin-top:4px">${note}</div>
    </div>`;
  $('#coverage').innerHTML = row('Linked purchase orders', cov.po, '--series-1', 'POs whose reference # names the invoice\'s sales order')
    + row('Last paid cost (no PO)', lastPaid, '--series-3', 'each product\'s most recent PO price on or before the invoice date')
    + row('Already in COGS (stock left over from a PO)', inCogs, '--series-6', 'last bought on a PO for another sales order, which already carries its full cost')
    + row('Zoho item cost (no PO)', cov.inventory, '--series-4', 'no past purchase found; uses the cost on the Zoho item')
    + row('No cost found', cov.none, '--series-8', 'counted as 100% margin, so check these');

  const q = ($('#inv-search').value || '').trim().toLowerCase();
  const invs = state.data.invoices.filter((i) => !q || [i.number, i.customer, i.rep, ...(i.po_numbers || []), ...(i.so_numbers || [])].join(' ').toLowerCase().includes(q));
  const src = { po: '<span class="chip info">PO</span>', last_paid: '<span class="chip good" title="Last paid cost from the POs listed">Last paid</span>', in_cogs: '<span class="chip" title="Leftover stock from the PO listed, already counted as COGS on its sales order">In COGS</span>', inventory: '<span class="chip warn">Item cost</span>', none: '<span class="chip bad">None</span>' };
  table($('#invoice-table'), 'invs', [
    { key: 'number', label: 'Invoice', cls: 'name' },
    { key: 'date', label: 'Date', render: (r) => `<span class="muted">${fmtDate(r.date)}</span>` },
    { key: 'customer', label: 'Account', render: (r) => esc(r.customer) },
    ...(scope.isCompany ? [{ key: 'rep', label: 'Rep', render: (r) => `<span class="muted">${esc(r.rep || '—')}</span>` }] : []),
    { key: 'sales', label: 'Sales', num: true, render: (r) => money2(r.sales) },
    { key: 'cost', label: 'Cost', num: true, render: (r) => money2(r.cost) },
    { key: 'gp', label: 'Gross profit', num: true, render: (r) => money2(r.gp) },
    { key: 'margin', label: 'Margin', num: true, render: (r) => marginPill(r.margin) },
    { key: 'cost_source', label: 'Cost from', render: (r) => src[r.cost_source] },
    { key: 'po_numbers', label: 'POs', render: (r) => `<span class="muted">${esc((r.po_numbers || []).join(', ') || '—')}</span>`, sort: (r) => (r.po_numbers || []).join() },
  ], invs, { onRow: (r) => openCustomer(r.customer_id) });

  const unlinked = state.data.unlinkedPOs;
  $('#unlinked-card').hidden = !scope.isCompany;
  if (scope.isCompany) {
    $('#unlinked-hint').textContent = `${money(state.data.unlinkedPOTotal)} this period · stock buys or POs missing an SO # in the reference field`;
    table($('#unlinked-table'), 'unlinked', [
      { key: 'number', label: 'PO', cls: 'name' },
      { key: 'date', label: 'Date', render: (r) => fmtDate(r.date) },
      { key: 'vendor_name', label: 'Vendor' },
      { key: 'reference_number', label: 'Reference', render: (r) => `<span class="muted">${esc(r.reference_number || '—')}</span>` },
      { key: 'status', label: 'Status', render: (r) => `<span class="chip">${esc(r.status)}</span>` },
      { key: 'total', label: 'Total', num: true, render: (r) => money2(r.total) },
    ], unlinked || [], { limit: 25, empty: 'Every PO this period is tied to a sales order.' });
  }
}

// ---- Shipping
function renderShipping() {
  const { kpi, prev, trend, scope, shippingExpenses } = state.data;
  $('#shipping-kpis').innerHTML = [
    scope.isCompany
      ? tile({ label: 'Total shipping & postage', value: money(kpi.shippingCompany), meta: `${delta(kpi.shipping, prev.shipping, { invert: true })} <span>vs ${state.data.period.compareLabel}</span>`, accent: '--series-2', iconName: 'shipping' })
      : tile({ label: 'Your shipping', value: money(kpi.shipping), meta: `${delta(kpi.shipping, prev.shipping, { invert: true })} <span>vs ${state.data.period.compareLabel}</span>`, accent: '--series-2', iconName: 'shipping' }),
    tile({ label: 'Shipping as % of sales', value: pct(kpi.sales ? (kpi.shipping / kpi.sales) * 100 : null), meta: '', accent: '--series-4', iconName: 'pie' }),
    tile({ label: 'Shipping billed to customers', value: money(kpi.shippingBilled), meta: 'shipping charges on invoices', accent: '--series-3', iconName: 'receipt' }),
    tile({ label: 'Profit after shipping', value: money(kpi.netAfterShipping), meta: delta(kpi.netAfterShipping, prev.netAfterShipping), accent: '--series-7', iconName: 'profit' }),
  ].join('');

  $('#ship-chart-title').textContent = scope.isCompany ? 'Shipping & postage by month' : 'Your shipping by month';
  makeChart('chart-shipping', {
    type: 'bar',
    data: { labels: trend.map((x) => x.label), datasets: [{ label: scope.isCompany ? 'Shipping & postage' : 'Allocated shipping', data: trend.map((x) => x.shipping), ...barStyle(css('--series-2')) }] },
    options: {
      maintainAspectRatio: false, scales: { x: catAxis, y: moneyAxis() },
      plugins: { tooltip: { callbacks: { label: (c) => ` ${c.dataset.label}: ${money(c.raw)} (${pct(trend[c.dataIndex].sales ? (c.raw / trend[c.dataIndex].sales) * 100 : null)} of sales)` } } },
    },
  });

  $('#ship-expenses-card').hidden = !scope.isCompany;
  if (scope.isCompany) {
    table($('#ship-table'), 'ship', [
      { key: 'date', label: 'Date', render: (r) => fmtDate(r.date) },
      { key: 'account_name', label: 'Account' },
      { key: 'vendor_name', label: 'Vendor', render: (r) => `<span class="muted">${esc(r.vendor_name || '—')}</span>` },
      { key: 'description', label: 'Description', render: (r) => `<span class="muted">${esc(r.description || '—')}</span>` },
      { key: 'amount', label: 'Amount', num: true, render: (r) => money2(r.amount) },
    ], shippingExpenses, { empty: 'No shipping expenses booked in this period.' });
  }
}

// ---- Orders & A/R
function renderOrders() {
  const { kpi, openOrders, receivables, scope } = state.data;
  $('#orders-kpis').innerHTML = [
    tile({ label: 'Open order backlog', value: money(kpi.backlog), meta: `${kpi.backlogCount} confirmed sales orders to invoice`, accent: '--series-4', iconName: 'orders', action: 'backlog' }),
    tile({ label: 'Held invoices', value: money(kpi.draftValue), meta: `${kpi.draftCount} drafts not yet billed · not counted in sales`, accent: '--series-7', iconName: 'draft', action: 'held' }),
    tile({ label: 'A/R outstanding', value: money(kpi.arOutstanding), meta: 'all open invoices', accent: '--series-1', iconName: 'clock' }),
    tile({ label: 'Overdue', value: money(kpi.arOverdue), meta: `${kpi.overdueCount} invoices past due`, accent: '--series-8', iconName: 'alert' }),
  ].join('');
  table($('#orders-table'), 'orders', [
    { key: 'number', label: 'SO', cls: 'name' },
    { key: 'date', label: 'Date', render: (r) => `<span class="muted">${fmtDate(r.date)}</span>` },
    { key: 'customer_name', label: 'Account' },
    ...(scope.isCompany ? [{ key: 'salesperson_name', label: 'Rep', render: (r) => `<span class="muted">${esc(r.salesperson_name || '—')}</span>` }] : []),
    { key: 'invoiced_status', label: 'Status', render: (r) => `<span class="chip ${r.invoiced_status === 'partially_invoiced' ? 'info' : ''}">${esc((r.invoiced_status || r.status).replace(/_/g, ' '))}</span>` },
    { key: 'backlog', label: 'To invoice', num: true, render: (r) => money2(r.backlog) },
  ], openOrders, { empty: 'No open sales orders.' });
  table($('#overdue-table'), 'overdue', [
    { key: 'number', label: 'Invoice', cls: 'name' },
    { key: 'customer', label: 'Account' },
    { key: 'due_date', label: 'Due', render: (r) => `${fmtDate(r.due_date)} <span class="chip bad">${daysAgo(r.due_date)}d late</span>` },
    { key: 'balance', label: 'Balance', num: true, render: (r) => money2(r.balance) },
  ], receivables, { onRow: (r) => openCustomer(r.customer_id), empty: 'Nothing overdue. 🎉' });
}

// ---- Reps (admin)
function renderReps() {
  const reps = state.data.reps || [];
  makeChart('chart-reps', {
    type: 'bar',
    data: { labels: reps.map((r) => r.name), datasets: [
      { label: 'Sales', data: reps.map((r) => r.sales), ...barStyle(css('--series-1')), maxBarThickness: 34 },
      { label: 'Gross profit', data: reps.map((r) => r.gp), ...barStyle(css('--series-3')), maxBarThickness: 34 },
    ] },
    options: { maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, scales: { x: catAxis, y: moneyAxis() }, plugins: { tooltip: { callbacks: { label: (c) => ` ${c.dataset.label}: ${money(c.raw)}` } } } },
  });
  leaderboard($('#reps-leader'), reps);
  table($('#reps-table'), 'reps', [
    { key: 'name', label: 'Rep', cls: 'name' },
    { key: 'sales', label: 'Sales', num: true, render: (r) => money(r.sales) },
    { key: 'share', label: 'Share', num: true, render: (r) => pct(r.share) },
    { key: 'gp', label: 'Gross profit', num: true, render: (r) => money(r.gp) },
    { key: 'margin', label: 'Margin', num: true, render: (r) => marginPill(r.margin) },
    { key: 'shipping', label: 'Shipping alloc.', num: true, render: (r) => money(r.shipping) },
    { key: 'netAfterShipping', label: 'Profit after ship.', num: true, render: (r) => money(r.netAfterShipping) },
    { key: 'invoices', label: 'Invoices', num: true },
    { key: 'customers', label: 'Accounts', num: true },
    { key: 'avgInvoice', label: 'Avg invoice', num: true, render: (r) => money(r.avgInvoice) },
  ], reps, {
    onRow: (r) => {
      const rep = state.me.reps.find((x) => x.name.trim().toLowerCase() === r.name.trim().toLowerCase());
      if (rep) { state.rep = rep.key; $('#rep-picker').value = rep.key; go('overview'); load(); }
    },
  });
}

// ------------------------------------------------------------------ customer drawer
async function openCustomer(id) {
  $('#drawer-body').innerHTML = '<div class="spinner" style="margin-top:80px"></div>';
  $('#drawer').classList.add('open'); $('#drawer-backdrop').classList.add('open');
  $('#drawer').setAttribute('aria-hidden', 'false');
  const qs = state.rep !== 'all' ? `?rep=${encodeURIComponent(state.rep)}` : '';
  let d;
  try { d = await api(`/api/customers/${encodeURIComponent(id)}${qs}`); } catch (e) { $('#drawer-body').innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  const c = state.data.customers.find((x) => x.id === id) || {};
  $('#drawer-body').innerHTML = `
    <h2>${esc(d.name)}</h2>
    <div class="muted" style="margin-bottom:16px">${c.rep ? `Rep: ${esc(c.rep)} · ` : ''}Customer since ${fmtDate(d.invoices[d.invoices.length - 1].date)}</div>
    <div class="kpis">
      ${tile({ label: 'Sales this period', value: money(c.sales || 0), meta: marginPill(c.margin), accent: '--series-1' })}
      ${tile({ label: 'Avg monthly (12 mo)', value: money(c.avgMonthly || 0), meta: `${money(c.t12 || 0)} trailing 12 months`, accent: '--series-7', iconName: 'pie' })}
      ${tile({ label: 'Lifetime gross profit', value: money(d.lifetime.gp), meta: `${money(d.lifetime.sales)} sales · ${pct(d.lifetime.margin)}`, accent: '--series-3', iconName: 'profit' })}
      ${tile({ label: 'Open A/R', value: money(c.ar || 0), meta: `last order ${fmtDate(c.lastOrder)}`, accent: '--series-8', iconName: 'clock' })}
    </div>
    <div class="card" style="margin-bottom:14px">
      <div class="card-head"><h2>Last 12 months</h2><div class="right legend"><span><i class="sw" style="background:var(--series-1)"></i>Sales</span><span><i class="sw" style="background:var(--series-3)"></i>Gross profit</span></div></div>
      <div class="chart-box short"><canvas id="chart-customer"></canvas></div>
    </div>
    <div class="card"><div class="card-head"><h2>Invoices</h2></div><div class="table-wrap" id="cust-invoices"></div></div>`;
  makeChart('chart-customer', {
    type: 'bar',
    data: { labels: d.trend.map((x) => x.label), datasets: [
      { label: 'Sales', data: d.trend.map((x) => x.sales), ...barStyle(css('--series-1')) },
      { label: 'Gross profit', data: d.trend.map((x) => x.gp), ...barStyle(css('--series-3')) },
    ] },
    options: { maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, scales: { x: catAxis, y: moneyAxis() }, plugins: { tooltip: { callbacks: { label: (x) => ` ${x.dataset.label}: ${money(x.raw)}` } } } },
  });
  table($('#cust-invoices'), 'cust-inv', [
    { key: 'number', label: 'Invoice', cls: 'name' },
    { key: 'date', label: 'Date', render: (r) => fmtDate(r.date) },
    { key: 'sales', label: 'Sales', num: true, render: (r) => money2(r.sales) },
    { key: 'gp', label: 'GP', num: true, render: (r) => money2(r.gp) },
    { key: 'margin', label: 'Margin', num: true, render: (r) => marginPill(r.margin) },
    { key: 'status', label: 'Status', render: (r) => `<span class="chip ${r.status === 'paid' ? 'good' : r.status === 'overdue' ? 'bad' : ''}">${esc(r.status)}</span>` },
  ], d.invoices, { limit: 60 });
}

// ------------------------------------------------------------------ P&L (sales login only)
async function renderPnl() {
  if (!state.pnl || state.pnlFor !== state.lastSync) {
    $('#pnl-table').innerHTML = '<div class="spinner"></div>';
    try { state.pnl = await api('/api/pnl'); state.pnlFor = state.lastSync; } catch (e) { $('#pnl-table').innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  }
  const months = state.pnl.months;
  if (!state.pnlMonth || !months.some((m) => m.month === state.pnlMonth)) {
    // Default: the last full month (this month is still in progress).
    const full = months.filter((m) => !m.partial);
    state.pnlMonth = (full[full.length - 1] || months[months.length - 1]).month;
  }
  const sel = $('#pnl-month');
  sel.innerHTML = months.slice().reverse().map((m) => `<option value="${m.month}"${m.month === state.pnlMonth ? ' selected' : ''}>${m.label}${m.partial ? ' (to date)' : ''}</option>`).join('');
  sel.onchange = () => { state.pnlMonth = sel.value; renderPnl(); };

  const i = months.findIndex((m) => m.month === state.pnlMonth);
  const cur = months[i]; const prev = months[i - 1] || null;
  const full = months.filter((m) => !m.partial && m.revenue > 0);
  const avg = (f) => (full.length ? full.reduce((a, m) => a + f(m), 0) / full.length : 0);
  const share = (v, m) => (m.revenue ? pct((v / m.revenue) * 100) : '—');

  $('#pnl-kpis').innerHTML = [
    tile({ label: 'Revenue', value: money(cur.revenue), meta: prev ? `${delta(cur.revenue, prev.revenue)} <span>vs ${prev.label}</span>` : '', accent: '--series-1', iconName: 'dollar' }),
    tile({ label: 'Gross profit', value: `${money(cur.grossProfit)} <span class="sub">${share(cur.grossProfit, cur)}</span>`, meta: prev ? `${delta(cur.grossProfit, prev.grossProfit)} <span>after product, shipping &amp; labor</span>` : '', accent: '--series-3', iconName: 'profit' }),
    tile({ label: 'Operating expenses', value: money(cur.opex), meta: prev ? `${delta(cur.opex, prev.opex, { invert: true })} <span>${share(cur.opex, cur)} of revenue</span>` : '', accent: '--series-2', iconName: 'receipt' }),
    tile({ label: 'Net profit', value: `${money(cur.netProfit)} <span class="sub">${share(cur.netProfit, cur)}</span>`, meta: prev ? `${delta(cur.netProfit, prev.netProfit)} <span>vs ${prev.label}</span>` : '', accent: cur.netProfit >= 0 ? '--series-7' : '--series-8', iconName: 'pie' }),
  ].join('');

  $('#pnl-title').textContent = `Profit & loss · ${cur.label}`;
  $('#pnl-hint').textContent = cur.partial ? 'month to date' : `${cur.invoices} invoices`;
  const neg = (v) => (v ? -v : 0);
  const line = (label, f, { cls = '', indent = false, group = null } = {}) => {
    const v = f(cur);
    return `<tr class="${cls}${group ? ' pnl-click' : ''}"${group ? ` data-group="${esc(group)}"` : ''}>
      <td class="name"${indent ? ' style="padding-left:24px;font-weight:500"' : ''}>${label}</td>
      <td class="num tabnum${v < 0 ? ' neg' : ''}">${money(v)}</td>
      <td class="num tabnum muted">${share(Math.abs(v), cur)}</td>
      <td class="num tabnum muted">${prev ? money(f(prev)) : '—'}</td>
      <td class="num tabnum muted">${money(avg(f))}</td>
    </tr>`;
  };
  const grp = (g) => (m) => neg((m.opexGroups.find((x) => x.group === g) || {}).amount || 0);
  const groupsHere = state.pnl.groups.filter((g) => [cur, prev].some((m) => m && m.opexGroups.some((x) => x.group === g)));
  $('#pnl-table').innerHTML = `<table class="pnl"><thead><tr><th>Line</th><th class="num">${esc(cur.label)}</th><th class="num">% rev</th><th class="num">${prev ? esc(prev.label) : 'Prior'}</th><th class="num">12-mo avg</th></tr></thead><tbody>
    ${[cur, prev].some((m) => m && m.credits) ? `${line('Invoiced <span class="muted">(sales excl. tax)</span>', (m) => m.grossSales ?? m.revenue, { indent: true })}
    ${line('Credit notes &amp; refunds', (m) => neg(m.credits || 0), { indent: true, group: '__credits' })}
    ${line('Net revenue', (m) => m.revenue, { cls: 'strong' })}` : line('Revenue <span class="muted">(sales excl. tax)</span>', (m) => m.revenue, { cls: 'strong' })}
    ${line('Product cost <span class="muted">(POs / last paid)</span>', (m) => neg(m.productCost), { indent: true })}
    ${line('Shipping &amp; postage', (m) => neg(m.shipping), { indent: true })}
    ${line('Cost of labor', (m) => neg(m.labor), { indent: true, group: '__labor' })}
    ${line('Gross profit', (m) => m.grossProfit, { cls: 'total' })}
    ${groupsHere.map((g) => line(esc(g), grp(g), { indent: true, group: g })).join('')}
    ${line('Total operating expenses', (m) => neg(m.opex), { cls: 'sub-total' })}
    ${line('Net profit', (m) => m.netProfit, { cls: 'total grand' })}
  </tbody></table>`;
  $('#pnl-table').querySelectorAll('tr[data-group]').forEach((tr) => tr.addEventListener('click', () => openPnlGroup(cur, tr.dataset.group)));

  // Where each dollar of revenue went.
  const parts = [
    ['Product cost', cur.productCost, '--series-2'], ['Shipping & postage', cur.shipping, '--series-4'], ['Cost of labor', cur.labor, '--series-6'],
    ['Operating expenses', cur.opex, '--series-8'], [cur.netProfit >= 0 ? 'Net profit' : 'Net loss', Math.abs(cur.netProfit), cur.netProfit >= 0 ? '--series-7' : '--critical'],
  ];
  makeChart('chart-pnl-split', {
    type: 'bar',
    data: { labels: parts.map((p) => p[0]), datasets: [{ data: parts.map((p) => p[1]), backgroundColor: parts.map((p) => css(p[2]) || css('--series-8')), borderRadius: 4, borderSkipped: false, maxBarThickness: 28 }] },
    options: {
      indexAxis: 'y', maintainAspectRatio: false,
      scales: { x: moneyAxis(), y: { grid: { display: false }, border: { color: css('--axis') } } },
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => ` ${money(c.raw)} · ${share(c.raw, cur)} of revenue` } } },
    },
  });

  makeChart('chart-pnl-trend', {
    type: 'bar',
    data: {
      labels: months.map((m) => m.label + (m.partial ? '*' : '')),
      datasets: [
        { label: 'Revenue', data: months.map((m) => m.revenue), ...barStyle(css('--series-1')) },
        { label: 'Gross profit', data: months.map((m) => m.grossProfit), ...barStyle(css('--series-3')) },
        { label: 'Net profit', data: months.map((m) => m.netProfit), ...barStyle(css('--series-7')) },
      ],
    },
    options: {
      maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      scales: { x: catAxis, y: moneyAxis({ beginAtZero: true }) },
      onClick: (_e, els) => { if (els.length) { state.pnlMonth = months[els[0].index].month; renderPnl(); } },
      plugins: { tooltip: { callbacks: {
        label: (c) => ` ${c.dataset.label}: ${money(c.raw)}`,
        afterBody: (items) => { const m = months[items[0].dataIndex]; return [`Net margin: ${share(m.netProfit, m)}`, ...(m.partial ? ['Month to date'] : [])]; },
      } } },
    },
  });

  $('#pnl-excluded-card').hidden = !cur.excluded.length;
  table($('#pnl-excluded'), 'pnl-ex', [
    { key: 'account', label: 'Zoho account', cls: 'name' },
    { key: 'reason', label: 'Why it\'s left out', render: (r) => `<span class="muted">${esc(r.reason)}</span>` },
    { key: 'count', label: 'Entries', num: true },
    { key: 'amount', label: 'Amount', num: true, render: (r) => money2(r.amount) },
  ], cur.excluded, { empty: 'Nothing left out this month.', onRow: (r) => {
    openDrawer(`<h2>Not counted · ${esc(r.account)}</h2><div class="muted" style="margin-bottom:16px">${esc(cur.label)} · ${money2(r.amount)} · ${esc(r.reason)}</div><div class="card"><div class="table-wrap" id="pnl-ex-entries"></div></div>`);
    table($('#pnl-ex-entries'), 'pnl-ex-entries', [
      { key: 'date', label: 'Date', render: (x) => `<span class="muted">${fmtDate(x.date)}</span>` },
      { key: 'description', label: 'Description', render: (x) => `<span class="muted">${esc([x.vendor, x.description].filter(Boolean).join(' · ') || '—')}</span>` },
      { key: 'amount', label: 'Amount', num: true, render: (x) => money2(x.amount) },
    ], r.entries || []);
  } });
}

/** The Zoho accounts behind one P&L line. */
function openPnlGroup(m, group) {
  if (group === '__credits') {
    openDrawer(`
      <h2>Credit notes &amp; refunds</h2>
      <div class="muted" style="margin-bottom:16px">${esc(m.label)} · ${money2(m.credits)} from ${m.creditNotes.length} credit note${m.creditNotes.length === 1 ? '' : 's'}</div>
      <div class="card"><div class="table-wrap" id="pnl-credits"></div></div>`);
    table($('#pnl-credits'), 'pnl-credits', [
      { key: 'date', label: 'Date', render: (r) => `<span class="muted">${fmtDate(r.date)}</span>` },
      { key: 'number', label: 'Credit note' },
      { key: 'customer', label: 'Customer', cls: 'name' },
      { key: 'invoice_numbers', label: 'Against', render: (r) => `<span class="muted">${esc(r.invoice_numbers.join(', ') || '—')}</span>` },
      { key: 'amount', label: 'Amount', num: true, render: (r) => money2(r.amount) },
    ], m.creditNotes, { empty: 'No credit notes this month.' });
    return;
  }
  const labor = group === '__labor';
  const rows = m.accounts.filter((a) => (labor ? a.line === 'labor' : a.group === group));
  openDrawer(`
    <h2>${esc(labor ? 'Cost of labor' : group)}</h2>
    <div class="muted" style="margin-bottom:16px">${esc(m.label)} · ${money2(rows.reduce((a, r) => a + r.amount, 0))} from ${rows.reduce((a, r) => a + r.count, 0)} Zoho expenses</div>
    <div class="card" style="margin-bottom:14px"><div class="card-head"><h2>By Zoho account</h2></div><div class="table-wrap" id="pnl-accts"></div></div>
    <div class="card"><div class="card-head"><h2>Expenses</h2></div><div class="table-wrap" id="pnl-entries"></div></div>`);
  table($('#pnl-accts'), 'pnl-accts', [
    { key: 'account', label: 'Zoho account', cls: 'name' },
    { key: 'count', label: 'Entries', num: true },
    { key: 'amount', label: 'Amount', num: true, render: (r) => money2(r.amount) },
  ], rows, { empty: 'No expenses on this line.' });
  const entries = rows.flatMap((r) => (r.entries || []).map((e) => ({ ...e, account: r.account })));
  table($('#pnl-entries'), 'pnl-entries', [
    { key: 'date', label: 'Date', render: (r) => `<span class="muted">${fmtDate(r.date)}</span>` },
    { key: 'account', label: 'Account' },
    { key: 'description', label: 'Description', render: (r) => `<span class="muted">${esc([r.vendor, r.description].filter(Boolean).join(' · ') || '—')}</span>` },
    { key: 'amount', label: 'Amount', num: true, render: (r) => money2(r.amount) },
  ], entries, { empty: 'No expenses on this line.' });
}

// ------------------------------------------------------------------ Cash basis (sales login only)
async function renderCash() {
  if (!state.cash || state.cashFor !== state.lastSync) {
    $('#cash-table').innerHTML = '<div class="spinner"></div>';
    try { state.cash = await api('/api/cash'); state.cashFor = state.lastSync; } catch (e) { $('#cash-table').innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  }
  const c = state.cash;
  const months = c.months;
  const noData = !c.accounts.length;
  $('#cash-banner').innerHTML = noData
    ? `<div class="banner warn">${c.access === false
      ? '<b>Zoho Books needs the banking permission.</b> Reconnect Zoho (banner above) with the scope that ends in <code>ZohoBooks.banking.READ</code>; the bank feeds load on the next sync.'
      : '<b>No bank feed loaded yet.</b> Bank transactions load with the next sync.'}</div>`
    : '';
  if (!state.cashMonth || !months.some((m) => m.month === state.cashMonth)) state.cashMonth = months[months.length - 1].month;
  const sel = $('#cash-month');
  sel.innerHTML = months.slice().reverse().map((m) => `<option value="${m.month}"${m.month === state.cashMonth ? ' selected' : ''}>${m.label}${m.partial ? ' (to date)' : ''}</option>`).join('');
  sel.onchange = () => { state.cashMonth = sel.value; renderCash(); };
  $('#cash-accts').textContent = c.accounts.map((a) => `${a.name}${a.refreshed ? ` · feed ${fmtDate(a.refreshed)}` : ''}`).join(' · ');

  const i = months.findIndex((m) => m.month === state.cashMonth);
  const cur = months[i]; const prev = months[i - 1] || null;
  const full = months.filter((m) => !m.partial && (m.cashIn || m.cashOut));
  const avg = (f) => (full.length ? full.reduce((a, m) => a + f(m), 0) / full.length : 0);

  $('#cash-kpis').className = 'kpis five';
  $('#cash-kpis').innerHTML = [
    tile({ label: 'Money in', value: money(cur.cashIn), meta: prev ? `${delta(cur.cashIn, prev.cashIn)} <span>vs ${prev.label}</span>` : '', accent: '--series-3', iconName: 'dollar' }),
    tile({ label: 'Money out', value: money(cur.cashOut), meta: prev ? `${delta(cur.cashOut, prev.cashOut, { invert: true })} <span>vs ${prev.label}</span>` : '', accent: '--series-2', iconName: 'receipt' }),
    tile({ label: 'Net cash flow', value: money(cur.net), meta: `<span>${cur.net >= 0 ? 'more came in than went out' : 'more went out than came in'}</span>`, accent: cur.net >= 0 ? '--series-7' : '--series-8', iconName: 'profit' }),
    tile({ label: 'Free cash flow', value: money(cur.freeCash), meta: `<span>after equipment, before loans &amp; line of credit</span>`, accent: cur.freeCash >= 0 ? '--series-7' : '--series-8', iconName: 'cash' }),
    tile({ label: cur.partial ? 'Bank balance now' : 'Bank balance, month end', value: cur.endBalance === null ? '—' : money(cur.endBalance), meta: prev && prev.endBalance !== null && cur.endBalance !== null ? `${delta(cur.endBalance, prev.endBalance)} <span>vs end of ${prev.label}</span>` : '<span>checking</span>', accent: '--series-1', iconName: 'cash' }),
  ].join('');

  $('#cash-title').textContent = `Cash flow · ${cur.label}`;
  $('#cash-hint').textContent = `${cur.lines.length} bank lines${cur.uncategorized ? ` · ${cur.uncategorized} not yet categorized in Zoho` : ''}`;
  const val = (list, g) => (m) => ((m[list].find((x) => x.group === g) || {}).amount || 0);
  const line = (label, f, { cls = '', indent = false, group = null, sign = 1 } = {}) => {
    const v = f(cur) * sign;
    return `<tr class="${cls}${group ? ' pnl-click' : ''}"${group ? ` data-group="${esc(group)}"` : ''}>
      <td class="name"${indent ? ' style="padding-left:24px;font-weight:500"' : ''}>${label}</td>
      <td class="num tabnum${v < 0 ? ' neg' : ''}">${money(v)}</td>
      <td class="num tabnum muted">${prev ? money(f(prev) * sign) : '—'}</td>
      <td class="num tabnum muted">${money(avg(f) * sign)}</td>
    </tr>`;
  };
  const here = (list, names) => names.filter((g) => [cur, prev].some((m) => m && m[list].some((x) => x.group === g)));
  $('#cash-table').innerHTML = `<table class="pnl"><thead><tr><th>Line</th><th class="num">${esc(cur.label)}</th><th class="num">${prev ? esc(prev.label) : 'Prior'}</th><th class="num">12-mo avg</th></tr></thead><tbody>
    ${here('inGroups', c.inGroups).map((g) => line(esc(g), val('inGroups', g), { indent: true, group: g })).join('')}
    ${line('Total money in', (m) => m.cashIn, { cls: 'sub-total' })}
    ${here('outGroups', c.outGroups).map((g) => line(esc(g), val('outGroups', g), { indent: true, group: g, sign: -1 })).join('')}
    ${line('Total money out', (m) => m.cashOut, { cls: 'sub-total', sign: -1 })}
    ${line('Net cash flow', (m) => m.net, { cls: 'total grand' })}
    <tr><td colspan="4" class="muted" style="padding-top:18px;font-size:12px;text-transform:uppercase;letter-spacing:.04em">Free cash flow</td></tr>
    ${line('Cash from operations', (m) => m.operatingCash || 0, { indent: true })}
    ${line('Equipment &amp; assets', (m) => -(m.capex || 0), { indent: true })}
    ${line('Free cash flow', (m) => m.freeCash || 0, { cls: 'sub-total' })}
    ${line('Loans, line of credit &amp; transfers', (m) => m.financing || 0, { indent: true })}
    ${line('Net cash flow', (m) => m.net, { cls: 'sub-total' })}
  </tbody></table>
  ${c.unconfirmed.count ? `<p class="muted" style="font-size:12px;margin:10px 4px 0">${c.unconfirmed.count} line${c.unconfirmed.count === 1 ? '' : 's'} (${money(c.unconfirmed.amount)}) entered by hand in Zoho never matched the bank feed, so they aren't counted.</p>` : ''}`;
  $('#cash-table').querySelectorAll('tr[data-group]').forEach((tr) => tr.addEventListener('click', () => openCashGroup(cur, tr.dataset.group)));

  // Cash vs the accrual P&L for the same month.
  const collected = val('inGroups', 'Customer payments')(cur);
  const row = (label, v, cls = '') => `<tr class="${cls}"><td class="name">${label}</td><td class="num tabnum${v < 0 ? ' neg' : ''}">${v === null ? '—' : money(v)}</td></tr>`;
  $('#cash-vs').innerHTML = `<table class="pnl"><tbody>
    ${row('Invoiced <span class="muted">(P&amp;L revenue)</span>', cur.revenue)}
    ${row('Collected from customers', collected)}
    ${row('Collected minus invoiced', cur.revenue === null ? null : collected - cur.revenue, 'sub-total')}
    ${row('Net profit <span class="muted">(P&amp;L)</span>', cur.netProfit)}
    ${row('Net cash flow <span class="muted">(bank)</span>', cur.net)}
    ${row('Cash minus profit', cur.netProfit === null ? null : cur.net - cur.netProfit, 'sub-total')}
  </tbody></table>
  <p class="muted" style="font-size:12px;margin:10px 4px 0">The P&amp;L counts a sale when it's invoiced and a cost when it's ordered. Cash counts them when the money moves, so customers paying late or bills paid early show up here first.</p>`;

  $('#card-hint').textContent = c.cards.length ? `${c.cards.map((a) => a.name).join(', ')} · paid off through "Credit card payments"` : 'no card feed';
  const cards = $('#cash-cards');
  if (!cur.cardGroups.length) cards.innerHTML = '<div class="empty">No card purchases this month.</div>';
  else {
    cards.innerHTML = `<table class="pnl"><tbody>${cur.cardGroups.map((g) => `<tr class="pnl-click" data-card="${esc(g.group)}"><td class="name" style="font-weight:500">${esc(g.group)} <span class="muted">· ${g.count}</span></td><td class="num tabnum">${money(g.amount)}</td></tr>`).join('')}
      <tr class="sub-total"><td class="name">Charged on cards</td><td class="num tabnum">${money(cur.cardSpend)}</td></tr></tbody></table>`;
    cards.querySelectorAll('tr[data-card]').forEach((tr) => tr.addEventListener('click', () => openCardGroup(cur, tr.dataset.card)));
  }

  makeChart('chart-cash-trend', {
    type: 'bar',
    data: {
      labels: months.map((m) => m.label + (m.partial ? '*' : '')),
      datasets: [
        { label: 'Money in', data: months.map((m) => m.cashIn), ...barStyle(css('--series-3')) },
        { label: 'Money out', data: months.map((m) => m.cashOut), ...barStyle(css('--series-2')) },
      ],
    },
    options: {
      maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      scales: { x: catAxis, y: moneyAxis({ beginAtZero: true }) },
      onClick: (_e, els) => { if (els.length) { state.cashMonth = months[els[0].index].month; renderCash(); } },
      plugins: { legend: { display: false }, tooltip: { callbacks: {
        label: (x) => ` ${x.dataset.label}: ${money(x.raw)}`,
        afterBody: (items) => { const m = months[items[0].dataIndex]; return [`Net: ${money(m.net)}`, ...(m.partial ? ['Month to date'] : [])]; },
      } } },
    },
  });
  const bal = months.filter((m) => m.endBalance !== null);
  makeChart('chart-cash-balance', {
    type: 'line',
    data: { labels: bal.map((m) => m.label + (m.partial ? '*' : '')), datasets: [{ label: 'Balance', data: bal.map((m) => m.endBalance), borderColor: css('--series-1'), backgroundColor: css('--series-1'), borderWidth: 2, pointRadius: 4, tension: 0.25 }] },
    options: {
      maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      scales: { x: catAxis, y: moneyAxis() },
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: (x) => ` Balance: ${money(x.raw)}` } } },
    },
  });
}

function cashLinesDrawer(title, sub, rows, cols) {
  openDrawer(`<h2>${esc(title)}</h2><div class="muted" style="margin-bottom:16px">${sub}</div><div class="card"><div class="table-wrap" id="cash-lines"></div></div>`);
  table($('#cash-lines'), 'cash-lines', cols, rows, { empty: 'No bank lines.' });
}

function openCashGroup(m, group) {
  const rows = m.lines.filter((l) => l.group === group);
  cashLinesDrawer(group, `${esc(m.label)} · ${money2(Math.abs(rows.reduce((a, r) => a + r.amount, 0)))} from ${rows.length} bank line${rows.length === 1 ? '' : 's'}`, rows, [
    { key: 'date', label: 'Date', render: (r) => `<span class="muted">${fmtDate(r.date)}</span>` },
    { key: 'payee', label: 'Payee / description', cls: 'name', render: (r) => `${esc(r.payee || r.description || '—')}${r.payee && r.description ? `<div class="muted" style="font-size:12px">${esc(r.description)}</div>` : ''}` },
    { key: 'zoho', label: 'In Zoho', render: (r) => (r.status === 'uncategorized' ? '<span class="chip">not categorized</span>' : `<span class="muted">${esc(r.zoho.replace(/_/g, ' '))}</span>`) },
    { key: 'amount', label: 'Amount', num: true, render: (r) => money2(r.amount) },
  ]);
}

function openCardGroup(m, group) {
  const rows = m.cardLines.filter((l) => l.group === group);
  cashLinesDrawer(`Card · ${group}`, `${esc(m.label)} · ${money2(rows.reduce((a, r) => a + r.amount, 0))} from ${rows.length} charge${rows.length === 1 ? '' : 's'}`, rows, [
    { key: 'date', label: 'Date', render: (r) => `<span class="muted">${fmtDate(r.date)}</span>` },
    { key: 'payee', label: 'Merchant', cls: 'name', render: (r) => esc(r.payee || r.description || '—') },
    { key: 'account', label: 'Card', render: (r) => `<span class="muted">${esc(r.account)}</span>` },
    { key: 'amount', label: 'Amount', num: true, render: (r) => money2(r.amount) },
  ]);
}

// ------------------------------------------------------------------ backlog / held breakdown
function openDrawer(html) {
  $('#drawer-body').innerHTML = html;
  $('#drawer').classList.add('open'); $('#drawer-backdrop').classList.add('open');
  $('#drawer').setAttribute('aria-hidden', 'false');
}

function openBreakdown(kind) {
  const { kpi, scope } = state.data;
  const backlog = kind === 'backlog';
  const rows = backlog ? state.data.openOrders : (state.data.heldInvoices || []);
  const amt = (r) => (backlog ? r.backlog : r.sales);
  const cust = (r) => (backlog ? r.customer_name : r.customer);
  const rep = (r) => (backlog ? r.salesperson_name : r.rep);

  // Totals per customer, biggest first.
  const byCust = new Map();
  for (const r of rows) {
    const k = r.customer_id;
    const c = byCust.get(k) || { customer_id: k, customer: cust(r), count: 0, amount: 0 };
    c.count++; c.amount += amt(r); byCust.set(k, c);
  }
  const custRows = [...byCust.values()].sort((a, b) => b.amount - a.amount);

  openDrawer(`
    <h2>${backlog ? 'Open order backlog' : 'Held invoices'}</h2>
    <div class="muted" style="margin-bottom:16px">${backlog
    ? `${money2(kpi.backlog)} across ${kpi.backlogCount} confirmed sales orders still to invoice`
    : `${money2(kpi.draftValue)} across ${kpi.draftCount} draft invoices not billed yet`} · ${custRows.length} customer${custRows.length === 1 ? '' : 's'}</div>
    <div class="card" style="margin-bottom:14px"><div class="card-head"><h2>By customer</h2></div><div class="table-wrap" id="bd-cust"></div></div>
    <div class="card"><div class="card-head"><h2>${backlog ? 'Sales orders' : 'Draft invoices'}</h2></div><div class="table-wrap" id="bd-rows"></div></div>`);

  table($('#bd-cust'), `bd-cust-${kind}`, [
    { key: 'customer', label: 'Customer', cls: 'name', render: (r) => esc(r.customer) },
    { key: 'count', label: backlog ? 'Orders' : 'Invoices', num: true },
    { key: 'amount', label: backlog ? 'To invoice' : 'Amount', num: true, render: (r) => money2(r.amount) },
  ], custRows, { onRow: (r) => openCustomer(r.customer_id), empty: 'Nothing here right now.' });

  table($('#bd-rows'), `bd-rows-${kind}`, backlog ? [
    { key: 'number', label: 'SO', cls: 'name' },
    { key: 'date', label: 'Date', render: (r) => `<span class="muted">${fmtDate(r.date)}</span>` },
    { key: 'customer_name', label: 'Customer', render: (r) => esc(r.customer_name) },
    ...(scope.isCompany ? [{ key: 'salesperson_name', label: 'Rep', render: (r) => `<span class="muted">${esc(rep(r) || '—')}</span>` }] : []),
    { key: 'backlog', label: 'To invoice', num: true, render: (r) => `${money2(r.backlog)}${r.invoiced_amount > 0 ? `<div class="muted" style="font-size:11px">of ${money2(r.total)}</div>` : ''}` },
  ] : [
    { key: 'number', label: 'Invoice', cls: 'name' },
    { key: 'date', label: 'Date', render: (r) => `<span class="muted">${fmtDate(r.date)}</span>` },
    { key: 'customer', label: 'Customer', render: (r) => esc(r.customer) },
    ...(scope.isCompany ? [{ key: 'rep', label: 'Rep', render: (r) => `<span class="muted">${esc(r.rep || '—')}</span>` }] : []),
    { key: 'so_numbers', label: 'SO', render: (r) => `<span class="muted">${esc((r.so_numbers || []).join(', ') || '—')}</span>`, sort: (r) => (r.so_numbers || []).join() },
    { key: 'sales', label: 'Amount', num: true, render: (r) => money2(r.sales) },
  ], rows, { onRow: (r) => openCustomer(r.customer_id), empty: 'Nothing here right now.' });
}

function closeDrawer() {
  $('#drawer').classList.remove('open'); $('#drawer-backdrop').classList.remove('open');
  $('#drawer').setAttribute('aria-hidden', 'true');
}

// ------------------------------------------------------------------ data loading
async function load() {
  const qs = new URLSearchParams({ period: state.period, rep: state.rep });
  if (state.period === 'custom') { qs.set('start', state.customStart); qs.set('end', state.customEnd); }
  document.body.style.cursor = 'progress';
  try {
    state.data = await api(`/api/dashboard?${qs}`);
    state.lastSync = state.data.lastSync;
    headerSub(); renderBanners(); renderSync(state.data.sync); renderSection();
  } finally {
    document.body.style.cursor = '';
    $('#loading').style.display = 'none';
  }
}

async function pollSync() {
  try {
    const s = await api('/api/sync');
    renderSync(s);
    // Reload automatically when fresh Zoho data lands (or periodically during the first sync).
    if ((s.lastSync && s.lastSync !== state.lastSync) || (s.state === 'syncing' && !state.lastSync)) load();
  } catch (_) { /* ignore */ }
}

async function init() {
  chartDefaults();
  state.me = await api('/api/me');
  const u = state.me.user;
  $('#user-name').textContent = u.name;
  $('#user-role').textContent = u.role === 'admin' ? 'Sales · full business' : `Sales rep · ${u.salesperson_name || ''}`;
  $('#avatar').textContent = u.name.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase();
  renderPeriodPicker(); renderRepPicker(); go(state.section);

  $('#rep-picker').addEventListener('change', (e) => { state.rep = e.target.value; load(); });
  $('#custom-apply').addEventListener('click', () => {
    state.customStart = $('#custom-start').value; state.customEnd = $('#custom-end').value;
    if (state.customStart && state.customEnd) load();
  });
  $('#logout').addEventListener('click', async () => { await fetch('/api/logout', { method: 'POST' }); location.href = '/login'; });
  $('#menu-btn').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
  $('#acct-search').addEventListener('input', renderAccounts);
  $('#acct-filter').addEventListener('change', renderAccounts);
  $('#inv-search').addEventListener('input', renderProfit);
  $('#drawer-close').addEventListener('click', closeDrawer);
  document.addEventListener('click', (e) => { const t = e.target.closest('.kpi[data-action]'); if (t) openBreakdown(t.dataset.action); });
  document.addEventListener('keydown', (e) => { const t = e.target.closest && e.target.closest('.kpi[data-action]'); if (t && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openBreakdown(t.dataset.action); } });
  $('#drawer-backdrop').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });
  document.querySelectorAll('[data-goto]').forEach((b) => b.addEventListener('click', () => go(b.dataset.goto)));

  if (state.period === 'custom') state.period = 'this_month';
  renderPeriodPicker();
  await load();
  setInterval(pollSync, 30000);
}

init().catch((e) => { if (e.message !== 'signed out') { $('#loading').innerHTML = `<div class="empty">Couldn't load the dashboard: ${esc(e.message)}</div>`; } });
