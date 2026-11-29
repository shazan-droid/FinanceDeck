import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));
const builtServer = path.join(APP_ROOT, 'dist-server', 'server.js');
const builtClient = path.join(APP_ROOT, 'dist', 'index.html');

if (!process.env.NODE_ENV && fs.existsSync(builtClient)) {
  process.env.NODE_ENV = 'production';
}

async function boot() {
  if (fs.existsSync(builtServer)) {
    await import(pathToFileURL(builtServer).href);
    return;
  }

  try {
    const { register } = await import('tsx/esm/api');
    register();
  } catch {
    // Fall back to Node native TypeScript execution (Node >= 22.6)
  }

  await import(pathToFileURL(path.join(APP_ROOT, 'server.ts')).href);
}

boot().catch((err) => {
  console.error('Failed to boot FinanceDesk server:', err);
  process.exit(1);
});
