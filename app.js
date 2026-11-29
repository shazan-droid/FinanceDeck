import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));

import(pathToFileURL(path.join(APP_ROOT, 'server.js')).href).catch((err) => {
  console.error('Failed to start FinanceDesk via app.js:', err);
  process.exit(1);
});
