'use strict';
/**
 * Users come from two places:
 *   - DASHBOARD_USER_1, DASHBOARD_USER_2, ... environment variables (for hosts like Render whose
 *     disk is wiped on restart). Format:  username | role | password | Display Name | Zoho salesperson
 *   - data/users.json, managed with `npm run add-user` (bcrypt-hashed).
 * If the same username is in both, the environment variable wins.
 * Sessions are HMAC-signed, http-only cookies - no session store needed.
 *
 * Roles:
 *   admin - sees the whole business and can switch to any rep's view.
 *   rep   - sees only invoices/orders/accounts where they are the Zoho salesperson.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const config = require('./config');

// Demo mode keeps its own users so demo logins can never exist on the live dashboard.
const usersFile = path.join(config.dataDir, config.demoMode ? 'users.demo.json' : 'users.json');
const COOKIE = 'sd_session';

/** Parse DASHBOARD_USER_* env vars once at startup (passwords are hashed in memory). */
function parseEnvUsers(env = process.env) {
  const out = [];
  const keys = Object.keys(env).filter((k) => /^DASHBOARD_USER_\w+$/.test(k)).sort();
  for (const key of keys) {
    const [username, role, password, name, salesperson] = String(env[key]).split('|').map((s) => s.trim());
    const problem = !username ? 'missing username'
      : !['admin', 'rep'].includes((role || '').toLowerCase()) ? 'role must be admin or rep'
        : !password || password.length < 8 ? 'password must be at least 8 characters'
          : role.toLowerCase() === 'rep' && !salesperson ? 'a rep needs their Zoho salesperson name (5th field)' : '';
    if (problem) { console.warn(`[auth] Ignoring ${key}: ${problem}`); continue; }
    out.push({
      username, role: role.toLowerCase(), name: name || username,
      salesperson_name: salesperson || '', salesperson_id: '',
      hash: bcrypt.hashSync(password, 10),
    });
  }
  return out;
}
const envUsers = config.demoMode ? [] : parseEnvUsers();

function loadFileUsers() {
  try { return JSON.parse(fs.readFileSync(usersFile, 'utf8')); } catch (_) { return []; }
}

function loadUsers() {
  const names = new Set(envUsers.map((u) => u.username.toLowerCase()));
  return [...envUsers, ...loadFileUsers().filter((u) => !names.has(u.username.toLowerCase()))];
}

function saveUsers(users) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(usersFile, JSON.stringify(users, null, 2), { mode: 0o600 });
}

function upsertUser({ username, password, name, role, salesperson_name, salesperson_id }) {
  if (!username || !password) throw new Error('username and password are required');
  if (!['admin', 'rep'].includes(role)) throw new Error('role must be "admin" or "rep"');
  if (role === 'rep' && !salesperson_name && !salesperson_id) throw new Error('a rep needs --salesperson (their Zoho salesperson name)');
  const users = loadFileUsers().filter((u) => u.username.toLowerCase() !== username.toLowerCase());
  users.push({
    username, name: name || username, role,
    salesperson_name: salesperson_name || '', salesperson_id: salesperson_id || '',
    hash: bcrypt.hashSync(password, 12),
  });
  saveUsers(users);
}

function secret() {
  if (config.sessionSecret) return config.sessionSecret;
  if (config.serverless) {
    // No disk to keep a generated key on. Derive a stable key from the login settings
    // (which include the passwords), so changing any login also signs everyone out.
    const material = Object.keys(process.env).filter((k) => /^DASHBOARD_USER_/.test(k)).sort().map((k) => process.env[k]).join('\n');
    if (!material) console.warn('[auth] No SESSION_SECRET or DASHBOARD_USER_* set; sign-in will not work.');
    return crypto.createHash('sha256').update(`sales-dashboard-session:${material}`).digest('hex');
  }
  const f = path.join(config.dataDir, 'session.key');
  try { return fs.readFileSync(f, 'utf8'); } catch (_) {
    const s = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(f, s, { mode: 0o600 });
    return s;
  }
}
const SECRET = secret();
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verify(token) {
  if (!token || !token.includes('.')) return null;
  const [body, mac] = token.split('.');
  const expected = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    return p.exp > Date.now() ? p : null;
  } catch (_) { return null; }
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}

// Simple brute-force protection: 10 failed attempts per IP per 15 minutes.
const attempts = new Map();
function tooManyAttempts(ip) {
  const a = attempts.get(ip);
  if (!a || a.reset < Date.now()) return false;
  return a.count >= 10;
}
function recordFailure(ip) {
  const a = attempts.get(ip);
  if (!a || a.reset < Date.now()) attempts.set(ip, { count: 1, reset: Date.now() + 15 * 60 * 1000 });
  else a.count++;
}

function publicUser(u) {
  return { username: u.username, name: u.name, role: u.role, salesperson_name: u.salesperson_name, salesperson_id: u.salesperson_id };
}

function login(req, res) {
  const ip = req.ip;
  if (tooManyAttempts(ip)) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  const { username = '', password = '' } = req.body || {};
  const user = loadUsers().find((u) => u.username.toLowerCase() === String(username).toLowerCase());
  // Compare against a dummy hash when the user doesn't exist to keep timing uniform.
  const ok = bcrypt.compareSync(String(password), user ? user.hash : DUMMY_HASH);
  if (!user || !ok) {
    recordFailure(ip);
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  attempts.delete(ip);
  const token = sign({ u: user.username, exp: Date.now() + config.sessionHours * 3600 * 1000 });
  const parts = [`${COOKIE}=${token}`, 'HttpOnly', 'Path=/', 'SameSite=Lax', `Max-Age=${config.sessionHours * 3600}`];
  if (config.secureCookies) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
  res.json({ user: publicUser(user) });
}

function logout(_req, res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
}

/** Attaches req.user (fresh from users.json, so role changes apply immediately). */
function authenticate(req, _res, next) {
  const session = verify(parseCookies(req.headers.cookie)[COOKIE]);
  if (session) {
    const user = loadUsers().find((u) => u.username === session.u);
    if (user) req.user = publicUser(user);
  }
  next();
}

function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not signed in' });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  next();
}

module.exports = { parseEnvUsers, loadUsers, upsertUser, login, logout, authenticate, requireUser, requireAdmin };
