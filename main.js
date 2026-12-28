// Host Hub desktop shell: runs the hub server in-process and shows the dashboard in a native window.
import { app, BrowserWindow, Tray, Menu, nativeImage, shell, dialog, Notification, safeStorage } from 'electron';
import path from 'path';
import fs from 'fs';
import net from 'net';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { startUpdater } from './updater.js';

const __dir = path.dirname(fileURLToPath(import.meta.url));
let win = null, tray = null, quitting = false, dashPort = 3001;
const dashKey = crypto.randomBytes(18).toString('hex');

app.on('second-instance', () => showWindow());

function freePort(preferred) {
  return new Promise(resolve => {
    const s = net.createServer();
    s.once('error', () => { const t = net.createServer(); t.listen(0, '127.0.0.1', () => { const p = t.address().port; t.close(() => resolve(p)); }); });
    s.listen(preferred, '127.0.0.1', () => s.close(() => resolve(preferred)));
  });
}
function showWindow() { if (!win) createWindow(); if (win.isMinimized()) win.restore(); win.show(); win.focus(); }

function createWindow() {
  win = new BrowserWindow({
    width: 1320, height: 840, minWidth: 980, minHeight: 640,
    title: 'Host Hub', backgroundColor: '#f3f4f8', autoHideMenuBar: true,
    icon: path.join(__dir, 'ui', 'tray.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false }
  });
  win.loadURL(`http://127.0.0.1:${dashPort}/?k=${dashKey}`);
  // Only the local dashboard may load inside the window; everything else opens in the system browser.
  const isLocal = u => { try { return new URL(u).host === `127.0.0.1:${dashPort}`; } catch { return false; } };
  win.webContents.on('will-navigate', (e, u) => { if (!isLocal(u)) { e.preventDefault(); if (/^https?:/.test(u)) shell.openExternal(u); } });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  // Closing the window keeps the hub running in the tray, because agents depend on it.
  win.on('close', e => { if (!quitting) { e.preventDefault(); win.hide(); } });
  win.on('closed', () => { win = null; });
}

app.whenReady().then(async () => {
  process.env.DATA_DIR = path.join(app.getPath('userData'), 'data');
  process.env.WORKSPACE = path.join(app.getPath('documents'), 'HostHub');
  process.env.PORT = String(await freePort(Number(process.env.PORT || 3000)));
  dashPort = await freePort(Number(process.env.DASH_PORT || 3001));
  process.env.DASH_PORT = String(dashPort);
  process.env.DASH_KEY = dashKey;
  globalThis.hubNotify = (title, body) => { if (!Notification.isSupported()) return; const n = new Notification({ title, body: String(body).slice(0, 200) }); n.on('click', () => createWindow()); n.show(); };
  if (safeStorage.isEncryptionAvailable()) globalThis.hubCrypto = { enc: s => safeStorage.encryptString(s).toString('base64'), dec: s => safeStorage.decryptString(Buffer.from(s, 'base64')) };
  globalThis.hubOpen = (p, reveal) => (reveal ? (shell.showItemInFolder(p), '') : shell.openPath(p));
  try { await import('./server.js'); }
  catch (e) { dialog.showErrorBox('Host Hub', 'سرور اجرا نشد:\n' + e.message); app.exit(1); return; }
  // wait until the dashboard answers
  for (let i = 0; i < 40; i++) { try { const r = await fetch(`http://127.0.0.1:${dashPort}/api/state`, { headers: { Cookie: 'hub=' + dashKey } }); if (r.ok) break; } catch {} await new Promise(r => setTimeout(r, 150)); }
  if (!process.argv.includes('--hidden')) createWindow();
  globalThis.hubUpdater = startUpdater(() => { quitting = true; globalThis.hubShutdown?.(); app.relaunch(); app.quit(); });
  tray = new Tray(nativeImage.createFromPath(path.join(__dir, 'ui', 'tray.png')).resize({ width: 20, height: 20 }));
  tray.setToolTip('Host Hub');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'باز کردن Host Hub', click: showWindow },
    { label: 'باز کردن پوشه‌ی کاری', click: () => shell.openPath(process.env.WORKSPACE) },
    { label: 'اجرا همراه ویندوز (گوشه‌ی صفحه)', type: 'checkbox', visible: process.platform !== 'linux', checked: app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin,
      click: i => app.setLoginItemSettings({ openAtLogin: i.checked, args: ['--hidden'] }) },
    { label: 'بررسی آپدیت', click: () => globalThis.hubUpdater.check() },
    { type: 'separator' },
    { label: 'خروج کامل (ایجنت‌ها قطع می‌شوند)', click: () => { quitting = true; app.quit(); } }
  ]));
  tray.on('click', showWindow);

  // Test hook: HUB_SHOT=<dir> captures screenshots of each view, then quits.
  if (process.env.HUB_SHOT) {
    const dir = process.env.HUB_SHOT; fs.mkdirSync(dir, { recursive: true });
    const wait = ms => new Promise(r => setTimeout(r, ms));
    await wait(Number(process.env.HUB_SHOT_DELAY || 9000));
    for (const v of ['overview', 'live', 'engine', 'tasks', 'msgs', 'conn']) {
      await win.webContents.executeJavaScript(`document.querySelector('.nav[data-v="${v}"]').click()`);
      await wait(700);
      fs.writeFileSync(path.join(dir, v + '.png'), (await win.webContents.capturePage()).toPNG());
    }
    await win.webContents.executeJavaScript(`document.querySelector('.nav[data-v="overview"]').click();document.querySelector('#add').click()`);
    await wait(500);
    fs.writeFileSync(path.join(dir, 'dialog.png'), (await win.webContents.capturePage()).toPNG());
    quitting = true; app.quit();
  }
});
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { /* stay alive in tray */ });
