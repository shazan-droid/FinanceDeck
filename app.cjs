'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const appRoot = __dirname;
const builtClient = path.join(appRoot, 'dist', 'index.html');

if (!process.env.NODE_ENV && fs.existsSync(builtClient)) {
  process.env.NODE_ENV = 'production';
}

import(pathToFileURL(path.join(appRoot, 'server.js')).href).catch((err) => {
  console.error('Failed to start FinanceDesk via app.cjs:', err);
  process.exit(1);
});
