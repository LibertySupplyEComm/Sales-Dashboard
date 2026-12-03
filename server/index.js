'use strict';
const path = require('path');
const express = require('express');
const config = require('./config');
const auth = require('./auth');
const { Store, Syncer } = require('./sync');
const { ZohoClient } = require('./zoho');
const metrics = require('./metrics');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '20kb' }));
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
app.use(auth.authenticate);

// ---------------------------------------------------------------- data source

const store = new Store();
let syncer = null;

if (config.demoMode) {
  const { generateDemoData } = require('./demo');
  store.replaceAll(generateDemoData(config.sync.startDate));
  if (!auth.loadUsers().length) {
    auth.upsertUser({ username: 'sales', password: 'demo', name: 'Sales Team', role: 'admin' });
    auth.upsertUser({ username: 'dom', password: 'demo', name: 'Dom Pedota', role: 'rep', salesperson_name: 'Dom Pedota' });
    console.log('[demo] created demo logins: sales / demo (whole business) and dom / demo (Dom only)');
  }
  console.log('[demo] DEMO MODE - showing generated sample data, not Zoho.');
} else {
  syncer = new Syncer(new ZohoClient(), store);
  syncer.sync();
  setInterval(() => syncer.sync(), config.sync.intervalMinutes * 60 * 1000);
  if (!auth.loadUsers().length) console.warn('[auth] No users yet. Set DASHBOARD_USER_1 (see README) or run: npm run add-user -- --username sales --role admin');
}

function syncStatus() {
  if (config.demoMode) return { state: 'demo', message: 'Demo data', lastSync: store.data.lastSync };
  return syncer.status;
}

/** Which slice of the business the request may see. Reps are always locked to themselves. */
function scopeFor(req) {
  const u = req.user;
  if (u.role === 'rep') {
    return { isCompany: false, label: u.name, matcher: metrics.repMatcher({ id: u.salesperson_id, name: u.salesperson_name }) };
  }
  const repKey = req.query.rep;
  if (repKey && repKey !== 'all') {
    const model = metrics.buildModel(store);
    const rep = model.reps.find((r) => r.key === repKey);
    if (rep) return { isCompany: false, label: rep.name, repKey, matcher: metrics.repMatcher(rep) };
  }
  return { isCompany: true, label: 'Entire business', matcher: metrics.companyMatcher };
}

// ---------------------------------------------------------------- API

// Unauthenticated health check for the host and uptime monitors (reveals nothing).
app.get('/healthz', (_req, res) => res.json({ ok: true }));
app.get('/api/public', (_req, res) => res.json({ demo: config.demoMode }));
app.post('/api/login', auth.login);
app.post('/api/logout', auth.logout);

app.get('/api/me', auth.requireUser, (req, res) => {
  const model = metrics.buildModel(store);
  res.json({
    user: req.user,
    demo: config.demoMode,
    periods: metrics.PERIODS,
    reps: req.user.role === 'admin' ? model.reps.map((r) => ({ key: r.key, name: r.name })) : [],
    sync: syncStatus(),
  });
});

app.get('/api/dashboard', auth.requireUser, (req, res) => {
  const model = metrics.buildModel(store);
  const period = metrics.resolvePeriod(String(req.query.period || 'this_month'), metrics.todayIn(), req.query.start, req.query.end);
  const scope = scopeFor(req);
  const data = metrics.dashboard(model, scope, period);
  res.json({ scope: { label: scope.label, isCompany: scope.isCompany, repKey: scope.repKey || 'all' }, sync: syncStatus(), ...data });
});

app.get('/api/customers/:id', auth.requireUser, (req, res) => {
  const detail = metrics.customerDetail(metrics.buildModel(store), scopeFor(req), String(req.params.id));
  if (!detail) return res.status(404).json({ error: 'Account not found' });
  res.json(detail);
});

app.get('/api/sync', auth.requireUser, (_req, res) => res.json(syncStatus()));

app.post('/api/sync', auth.requireAdmin, (_req, res) => {
  if (syncer) syncer.sync();
  res.json(syncStatus());
});

// ---------------------------------------------------------------- static

app.get('/vendor/chart.js', (_req, res) => res.sendFile(path.join(__dirname, '..', 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js')));
app.use(express.static(path.join(__dirname, '..', 'public'), { index: false }));
app.get('/login', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'login.html')));
app.get('/', (req, res) => {
  if (!req.user) return res.redirect('/login');
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

app.listen(config.port, () => console.log(`Sales dashboard running at http://localhost:${config.port}`));
