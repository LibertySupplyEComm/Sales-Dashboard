'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-auth-'));
process.env.DEMO_MODE = 'false';
const bcrypt = require('bcryptjs');
const { parseEnvUsers } = require('../server/auth');

test('parses DASHBOARD_USER_* env vars and rejects bad ones', () => {
  const users = parseEnvUsers({
    DASHBOARD_USER_1: 'sales | admin | correct-horse-1 | Sales Team',
    DASHBOARD_USER_2: 'dom|REP|battery-staple-2|Dom Pedota|Dom Pedota',
    DASHBOARD_USER_3: 'kyle | rep | long-enough-pw | Kyle', // rep without salesperson -> ignored
    DASHBOARD_USER_4: 'bob | admin | short', // short password -> ignored
    OTHER: 'x',
  });
  assert.deepStrictEqual(users.map((u) => [u.username, u.role, u.name, u.salesperson_name]), [
    ['sales', 'admin', 'Sales Team', ''],
    ['dom', 'rep', 'Dom Pedota', 'Dom Pedota'],
  ]);
  assert.ok(bcrypt.compareSync('battery-staple-2', users[1].hash));
  assert.ok(!('password' in users[1]));
});
