'use strict';
/**
 * The Express app (routes + per-user scoping), shared by the long-running server
 * (server/index.js) and the Netlify Function (netlify/functions/api.js).
 */
const path = require('path');
const express = require('express');
const config = require('./config');
const auth = require('./auth');
const metrics = require('./metrics');

/**
 * @param store        Store with the synced Zoho data
 * @param syncStatus   () => status object for the UI
 * @param triggerSync  optional () => void | { hosted: Promise }, lets admins start a sync
 * @param beforeData   optional async () => void, run before reading data (serverless refresh)
 * @param connectZoho  optional async (grantCode) => void, lets admins connect Zoho from the dashboard
 * @param scheduledCheck optional async (key) => {status, body}, the hosted site's hourly sync check
 */
function createApp({ store, syncStatus, triggerSync, beforeData, connectZoho, scheduledCheck }) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Netlify routes /api/* to /.netlify/functions/api/*; map it back to our paths.
  app.use((req, _res, next) => {
    const prefix = '/.netlify/functions/api';
    if (req.url.startsWith(prefix)) {
      const rest = req.url.slice(prefix.length) || '/';
      req.url = rest.startsWith('/api/') || rest.startsWith('/healthz') ? rest : `/api${rest}`;
    }
    next();
  });

  app.use(express.json({ limit: '20kb' }));
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });
  app.use(auth.authenticate);

  const withData = (handler) => async (req, res, next) => {
    try {
      if (beforeData) await beforeData();
      await handler(req, res);
    } catch (err) { next(err); }
  };

  /** Which slice of the business the request may see. Reps are always locked to themselves. */
  function scopeFor(req) {
    const u = req.user;
    if (u.role === 'rep') {
      return { isCompany: false, label: u.name, matcher: metrics.repMatcher({ id: u.salesperson_id, name: u.salesperson_name }) };
    }
    const repKey = req.query.rep;
    if (repKey && repKey !== 'all') {
      const rep = metrics.buildModel(store).reps.find((r) => r.key === repKey);
      if (rep) return { isCompany: false, label: rep.name, repKey, matcher: metrics.repMatcher(rep) };
    }
    return { isCompany: true, label: 'Entire business', matcher: metrics.companyMatcher };
  }

  // Unauthenticated health check for the host and uptime monitors (reveals nothing).
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.get('/api/public', (_req, res) => res.json({ demo: config.demoMode }));
  app.post('/api/login', auth.login);
  app.post('/api/logout', auth.logout);

  app.get('/api/me', auth.requireUser, withData((req, res) => {
    const model = metrics.buildModel(store);
    res.json({
      user: req.user,
      demo: config.demoMode,
      periods: metrics.PERIODS,
      reps: req.user.role === 'admin' ? model.reps.map((r) => ({ key: r.key, name: r.name })) : [],
      sync: syncStatus(),
    });
  }));

  app.get('/api/dashboard', auth.requireUser, withData((req, res) => {
    const model = metrics.buildModel(store);
    const period = metrics.resolvePeriod(String(req.query.period || 'this_month'), metrics.todayIn(), req.query.start, req.query.end);
    const scope = scopeFor(req);
    const data = metrics.dashboard(model, scope, period);
    res.json({ scope: { label: scope.label, isCompany: scope.isCompany, repKey: scope.repKey || 'all' }, sync: syncStatus(), ...data });
  }));

  app.get('/api/customers/:id', auth.requireUser, withData((req, res) => {
    const detail = metrics.customerDetail(metrics.buildModel(store), scopeFor(req), String(req.params.id));
    if (!detail) return res.status(404).json({ error: 'Account not found' });
    res.json(detail);
  }));

  // Whole-business monthly P&L: the sales (admin) login only.
  app.get('/api/pnl', auth.requireAdmin, withData((_req, res) => {
    res.json(require('./pnl').buildPnl(metrics.buildModel(store), metrics.todayIn(), 12));
  }));

  app.get('/api/cash', auth.requireAdmin, withData((_req, res) => {
    const model = metrics.buildModel(store);
    const today = metrics.todayIn();
    const pnl = require('./pnl').buildPnl(model, today, 12);
    const cash = require('./cash').buildCash(store.data.bank, pnl, today, 12, model.purchaseorders.map((p) => p.vendor_name));
    res.json({ ...cash, access: store.data.bankAccess ?? null });
  }));

  app.get('/api/sync', auth.requireUser, withData((_req, res) => res.json(syncStatus())));

  app.post('/api/internal/scheduled-sync', async (req, res, next) => {
    try {
      if (!scheduledCheck) return res.status(404).json({ error: 'Not found' });
      const out = await scheduledCheck(req.get('x-sync-key'));
      res.status(out.status).json(out.body);
    } catch (err) { next(err); }
  });

  app.post('/api/zoho/connect', auth.requireAdmin, async (req, res, next) => {
    try {
      if (!connectZoho) return res.status(400).json({ error: 'Not available here' });
      const code = String((req.body && req.body.code) || '').trim();
      if (!/^[\w.-]{20,200}$/.test(code)) return res.status(400).json({ error: 'That doesn\'t look like a Zoho code. Copy the whole code from the Generate Code screen.' });
      await connectZoho(code);
      res.json(syncStatus());
    } catch (err) {
      if (/grant code|Zoho/i.test(err.message)) return res.status(400).json({ error: err.message });
      next(err);
    }
  });

  app.post('/api/sync', auth.requireAdmin, async (_req, res, next) => {
    try {
      if (!triggerSync) return res.status(400).json({ error: 'Syncing on demand is not available here' });
      const started = triggerSync();
      // Hosted: the trigger is a quick web call, so wait for it and report errors.
      // Local: the sync itself runs in the background.
      if (started && started.hosted) await started.hosted;
      res.json(syncStatus());
    } catch (err) { next(err); }
  });

  // Static files (the Netlify CDN serves these directly when hosted).
  app.get('/vendor/chart.js', (_req, res) => res.sendFile(path.join(__dirname, '..', 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js')));
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: false }));
  app.get('/login', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'login.html')));
  app.get('/', (req, res) => {
    if (!req.user) return res.redirect('/login');
    res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    console.error('[app]', err);
    const detail = req.user && req.user.role === 'admin' ? ` (${String(err.message || err).slice(0, 300)})` : '';
    res.status(500).json({ error: `Something went wrong loading the data. Try again in a minute.${detail}` });
  });

  return app;
}

module.exports = { createApp };
