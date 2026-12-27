// Self-update from the owner's public GitHub repository. Whoever can push there controls this app: keep that account safe.
import { app, net } from 'electron';
import { createRequire } from 'module';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';

const require = createRequire(import.meta.url);
const fs = require('original-fs');
const VERSION = JSON.parse(require('fs').readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const BASE = (!app.isPackaged && process.env.HUB_UPDATE_URL) || 'https://raw.githubusercontent.com/mhmdhsawyan-gif/host-hub/main/';
const newer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };

export function startUpdater(restart) {
  const dir = path.join(app.getPath('userData'), 'updates'), file = path.join(dir, 'current.json');
  const current = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
  const state = { version: VERSION, latest: null, status: 'هنوز بررسی نشده' };
  let running = null, restarting = false;
  // The running version started properly: clear its failure counter.
  const c = current(); if (c?.version === VERSION) fs.writeFileSync(file, JSON.stringify({ ...c, tries: 0 }));

  const get = async p => { const r = await net.fetch(BASE + p, { cache: 'no-store', signal: AbortSignal.timeout(180000) }); if (!r.ok) throw new Error('HTTP ' + r.status); return Buffer.from(await r.arrayBuffer()); };
  const restartWhenIdle = () => {
    if (globalThis.hubBusy?.()) return setTimeout(restartWhenIdle, 5000);
    restart();
  };
  async function doCheck() {
    try {
      const m = JSON.parse(await get('update.json?t=' + Date.now()));
      if (!/^\d+\.\d+\.\d+$/.test(m.version) || !/^dist\/[\w.-]+$/.test(m.file)) throw new Error('bad update.json');
      state.latest = m.version;
      if (!newer(m.version, VERSION)) { state.status = 'برنامه به‌روزه'; return state; }
      if (current()?.version === m.version && current().tries >= 1) { state.status = `نسخه‌ی ${m.version} اجرا نشد؛ روی نسخه‌ی قبلی موندیم`; return state; }
      state.status = `در حال دانلود ${m.version}`;
      const gz = await get(m.file);
      if (crypto.createHash('sha256').update(gz).digest('hex') !== m.sha256) throw new Error('فایل ناقص دانلود شد');
      const target = path.join(dir, 'v' + m.version);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'app.asar'), zlib.gunzipSync(gz));
      fs.writeFileSync(file, JSON.stringify({ version: m.version, tries: 0 }));
      for (const d of fs.readdirSync(dir)) if (/^v\d/.test(d) && d !== 'v' + m.version && d !== 'v' + VERSION) { try { fs.rmSync(path.join(dir, d), { recursive: true, force: true }); } catch {} }
      state.status = `نسخه‌ی ${m.version} دانلود شد؛ برنامه خودش دوباره باز می‌شه`;
      if (!restarting) { restarting = true; setTimeout(restartWhenIdle, 8000); }
    } catch (e) { state.status = 'بررسی آپدیت ناموفق بود: ' + e.message; }
    return state;
  }
  const check = () => (running ||= doCheck().finally(() => { running = null; }));
  setTimeout(check, Number(process.env.HUB_UPDATE_DELAY || 10000));
  setInterval(check, 30 * 60000);
  return { check, state: () => state };
}
