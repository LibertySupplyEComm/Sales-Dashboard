#!/usr/bin/env node
'use strict';
/**
 * Create or update a dashboard login.
 *
 *   npm run add-user -- --username sales --role admin --name "Sales Team"
 *   npm run add-user -- --username dom --role rep --name "Dom Pedota" --salesperson "Dom Pedota"
 *
 * The password is prompted for (not echoed), or can be passed with --password.
 * --salesperson must match the salesperson name in Zoho Books (see `npm run list-salespeople`).
 */
const readline = require('readline');
const { upsertUser } = require('../server/auth');

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) args[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}

function promptHidden(q) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(q)) rl.output.write(s); };
    rl.question(q, (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}

(async () => {
  try {
    const password = args.password || await promptHidden('Password: ');
    if (String(password).length < 8) throw new Error('Password must be at least 8 characters');
    upsertUser({
      username: args.username, password, name: args.name, role: args.role || 'rep',
      salesperson_name: args.salesperson || '', salesperson_id: args['salesperson-id'] || '',
    });
    console.log(`Saved user "${args.username}" (${args.role || 'rep'}).`);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
})();
