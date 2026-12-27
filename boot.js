// Fixed entry point of the installed app: runs the newest downloaded version, or the built-in one.
// A downloaded version that fails to start twice is skipped, so a bad update cannot brick the app.
import { app } from 'electron';
import { createRequire } from 'module';
import path from 'path';
import { pathToFileURL } from 'url';

const require = createRequire(import.meta.url);
const fs = require('original-fs');
const newer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };

if (!app.requestSingleInstanceLock()) app.exit(0);
else {
  let target = './main.js';
  const own = JSON.parse(require('fs').readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
  const dir = path.join(app.getPath('userData'), 'updates'), file = path.join(dir, 'current.json');
  try {
    const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
    const asar = path.join(dir, 'v' + cur.version, 'app.asar');
    if (newer(cur.version, own) && cur.tries < 2 && fs.existsSync(asar)) {
      fs.writeFileSync(file, JSON.stringify({ ...cur, tries: cur.tries + 1 }));
      target = pathToFileURL(path.join(asar, 'main.js')).href;
    }
  } catch {}
  try { await import(target); }
  catch (e) { console.error('update failed to load:', e); if (target !== './main.js') await import('./main.js'); }
}
