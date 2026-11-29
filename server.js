import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const builtServer = path.resolve(process.cwd(), 'dist-server', 'server.js');

if (fs.existsSync(builtServer)) {
  await import(pathToFileURL(builtServer).href);
} else {
  try {
    const { register } = await import('tsx/esm/api');
    register();
  } catch {
    // Fall back to Node native TypeScript execution (Node >= 22.6)
  }
  await import('./server.ts');
}
