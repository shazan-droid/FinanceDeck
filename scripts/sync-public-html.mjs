import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicHtmlDir = path.join(rootDir, 'public_html');

const srcDist = path.join(rootDir, 'dist');
const dstDist = path.join(publicHtmlDir, 'dist');
const srcServerBundle = path.join(rootDir, 'dist-server', 'server.js');
const dstServerDir = path.join(publicHtmlDir, 'dist-server');
const dstServerBundle = path.join(dstServerDir, 'server.js');
const srcFirebaseCfg = path.join(rootDir, 'firebase-applet-config.json');
const dstFirebaseCfg = path.join(publicHtmlDir, 'firebase-applet-config.json');

fs.mkdirSync(publicHtmlDir, { recursive: true });
fs.mkdirSync(dstServerDir, { recursive: true });

if (fs.existsSync(srcDist)) {
  fs.rmSync(dstDist, { recursive: true, force: true });
  fs.cpSync(srcDist, dstDist, { recursive: true, force: true });
}

if (fs.existsSync(srcServerBundle)) {
  fs.copyFileSync(srcServerBundle, dstServerBundle);
}

if (fs.existsSync(srcFirebaseCfg)) {
  fs.copyFileSync(srcFirebaseCfg, dstFirebaseCfg);
}

console.log('Synced executable build artifacts into public_html/');
