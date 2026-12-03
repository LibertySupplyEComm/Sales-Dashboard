#!/usr/bin/env node
'use strict';
// Copies the charting library into public/ so the hosting CDN can serve it.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
fs.mkdirSync(path.join(root, 'public', 'vendor'), { recursive: true });
fs.copyFileSync(path.join(root, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js'), path.join(root, 'public', 'vendor', 'chart.js'));
console.log('build: copied chart.js to public/vendor');
