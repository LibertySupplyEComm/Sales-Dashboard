'use strict';
const path = require('path');
// __dirname is missing when bundled into an ES module (Netlify's newer functions), where
// there's no .env file anyway.
const ROOT = typeof __dirname === 'string' ? path.join(__dirname, '..') : process.cwd();
require('dotenv').config({ path: path.join(ROOT, '.env'), quiet: true });

const bool = (v, d = false) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const list = (v, d) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : d);

const serverless = bool(process.env.SERVERLESS, false);
const hasZohoCreds = !!(process.env.ZOHO_CLIENT_ID && process.env.ZOHO_CLIENT_SECRET && process.env.ZOHO_REFRESH_TOKEN);

// Same default the GitHub workflow uses, so both sides agree on "today".
const config = {
  port: Number(process.env.PORT || 3000),
  dataDir: process.env.DATA_DIR || path.join(ROOT, 'data'),
  sessionSecret: process.env.SESSION_SECRET || '',
  sessionHours: Number(process.env.SESSION_HOURS || 12),
  secureCookies: bool(process.env.SECURE_COOKIES, serverless), // hosted site is always HTTPS
  timeZone: process.env.TIME_ZONE || 'America/New_York',

  // 'file' (local disk) or 'netlify' (Netlify Blobs).
  storage: process.env.STORAGE || 'file',
  // True inside the Netlify Function: no background sync; the data is refreshed by the site build.
  serverless,

  // Run on generated sample data when no Zoho credentials are configured (or when forced).
  // (The hosted site may hold only a grant code, not a refresh token, so it isn't demo by default.)
  demoMode: bool(process.env.DEMO_MODE, !hasZohoCreds && !serverless),

  zoho: {
    clientId: process.env.ZOHO_CLIENT_ID,
    clientSecret: process.env.ZOHO_CLIENT_SECRET,
    refreshToken: process.env.ZOHO_REFRESH_TOKEN,
    orgId: process.env.ZOHO_ORG_ID || '897227496',
    accountsUrl: process.env.ZOHO_ACCOUNTS_URL || 'https://accounts.zoho.com',
    apiUrl: process.env.ZOHO_API_URL || 'https://www.zohoapis.com/books/v3',
    // Zoho Books allows 100 requests/minute per org; stay under it.
    minRequestIntervalMs: Number(process.env.ZOHO_MIN_REQUEST_MS || 700),
  },

  sync: {
    // Earliest invoice date to pull. Default: Jan 1 of last year (needed for "Last Year" + comparisons).
    startDate: process.env.SYNC_START_DATE || `${new Date().getFullYear() - 1}-01-01`,
    // Sales orders / POs are pulled from further back so older orders invoiced later still match.
    lookbackMonths: Number(process.env.SYNC_ORDER_LOOKBACK_MONTHS || 6),
    // Local server: sync once a day at this local time (HH:MM). Set SYNC_DAILY_AT= (empty) to
    // use SYNC_INTERVAL_MINUTES instead.
    dailyAt: process.env.SYNC_DAILY_AT === undefined ? '06:00' : process.env.SYNC_DAILY_AT,
    intervalMinutes: Number(process.env.SYNC_INTERVAL_MINUTES || 10),
    shippingExpenseAccounts: list(process.env.SHIPPING_EXPENSE_ACCOUNTS, ['Shipping & postage', 'Postage']),
  },

  metrics: {
    includeDraftInvoices: bool(process.env.INCLUDE_DRAFT_INVOICES, false),
    // When an invoice has no PO linked (e.g. shipped from stock), use Zoho's inventory cost for the items.
    inventoryCostFallback: bool(process.env.INVENTORY_COST_FALLBACK, true),
    atRiskDays: Number(process.env.AT_RISK_DAYS || 60),
  },
};

module.exports = config;
