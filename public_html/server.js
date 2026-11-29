import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.on('uncaughtException', (err) => {
  console.error('[FinanceDesk] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[FinanceDesk] Unhandled Rejection:', reason);
});

const require = createRequire(import.meta.url);

try {
  require('node:sqlite');
} catch (err) {
  console.error(
    '[FinanceDesk] node:sqlite failed to load. Ensure Node.js >= 22.13 (or 24.x) is selected, or pass --experimental-sqlite.',
    err
  );
  throw err;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const candidates = [
  path.resolve(__dirname, 'dist-server', 'server.js'),
  path.resolve(__dirname, '..', 'dist-server', 'server.js'),
  path.resolve(process.cwd(), 'public_html', 'dist-server', 'server.js'),
  path.resolve(process.cwd(), 'dist-server', 'server.js'),
];

const builtServer = candidates.find((p) => fs.existsSync(p));

if (builtServer) {
  require(builtServer);
} else {
  const parentTs = path.resolve(__dirname, '..', 'server.ts');
  if (!fs.existsSync(parentTs)) {
    throw new Error(
      `Compiled server bundle missing at ${candidates[0]}. Run "npm run build" before starting.`
    );
  }
  (async () => {
    try {
      const { register } = await import('tsx/esm/api');
      register();
    } catch {
      // Fall back to Node native TypeScript execution (Node >= 22.6)
    }
    await import(pathToFileURL(parentTs).href);
  })().catch((err) => {
    console.error('[FinanceDesk] Failed to start server:', err);
    process.exit(1);
  });
}
