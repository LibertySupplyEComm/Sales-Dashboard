'use strict';
/** Defaults for code running inside Netlify Functions. Import before anything else. */
process.env.SERVERLESS = 'true';
process.env.STORAGE = process.env.STORAGE || 'netlify';
process.env.DATA_DIR = process.env.DATA_DIR || '/tmp/sales-dashboard';
