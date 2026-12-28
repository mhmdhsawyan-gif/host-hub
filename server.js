// Host Hub: bus + registry + dashboard for the boss / deputies / agents running on this computer.
import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { RULES, startEngine } from './engine.js';
import { toDisk, fromDisk } from './vault.js';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);            // MCP port: this is the one you tunnel
const DASH_PORT = Number(process.env.DASH_PORT || 3001);  // dashboard: localhost only, never tunnel it
const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
const WORKSPACE = path.resolve(process.env.WORKSPACE || './workspace');
const DASH_KEY = process.env.DASH_KEY || crypto.randomBytes(18).toString('hex');
let engine = null;
const MAX_OUT = 30000;
fs.mkdirSync(DATA_DIR, { recursive: true }); fs.mkdirSync(WORKSPACE, { recursive: true });

// ---------------- state ----------------
const DB_FILE = path.join(DATA_DIR, 'state.json');
const PALETTE = ['#e5484d', '#3e63dd', '#30a46c', '#8e4ec6', '#f5a623', '#12a594', '#d6409f', '#6b7280'];
const rnd = () => crypto.randomBytes(24).toString('hex');
let db;
try { db = fromDisk(fs.readFileSync(DB_FILE, 'utf8')); } catch { db = null; }
if (!db) db = {
  killed: false, public_url: process.env.PUBLIC_URL || '', last_boss_resume: 0,
  counters: { task: 0, msg: 0, agent: 0, cat: {} },
  categories: { video: '#e5484d', email: '#3e63dd', upload: '#30a46c', system: '#8e4ec6', image: '#f5a623' },
  agents: {}, tasks: {}, messages: []
};
if (!db.agents.boss) db.agents.boss = { id: 'boss', token: rnd(), name: 'boss', category: 'boss', role: 'boss', parent: null, platform: 'claude', capabilities: [], created: Date.now(), first_seen: null, last_seen: null, killed: false, restarting: false, handoff: '' };
let saveT = null;
function save() {
  clearTimeout(saveT);
  saveT = setTimeout(() => { const tmp = DB_FILE + '.tmp'; fs.writeFileSync(tmp, toDisk(db)); fs.renameSync(tmp, DB_FILE); }, 150);
}
const flush = () => { try { fs.writeFileSync(DB_FILE, toDisk(db)); } catch {} };
process.on('SIGINT', () => { flush(); process.exit(0); }); process.on('SIGTERM', () => { flush(); process.exit(0); }); process.on('exit', flush);
db.allowed_commands ??= 'ffmpeg,ffprobe';
const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
save();

const now = () => Date.now();
const agentsArr = () => Object.values(db.agents);
const byToken = t => agentsArr().find(a => a.token === t);
function status(a) {
  if (a.killed || (db.killed && a.role !== 'boss')) return 'killed';
  if (a.auto) {
    if (engine?.busy() === a.id) return 'online';
    const es = engine?.status();
    return !es?.ready ? 'pending' : es.waiting_until ? 'waiting' : 'standby';
  }
  if (!a.first_seen) return 'pending';
  const age = now() - (a.last_seen || 0);
  if (a.restarting && age < 600000) return 'restarting';
  return age < 90000 ? 'online' : age < 300000 ? 'stale' : 'offline';
}
function catColor(cat) {
  if (!db.categories[cat]) db.categories[cat] = PALETTE[Object.keys(db.categories).length % PALETTE.length];
  return db.categories[cat];
}
function openTasks(a) { return Object.values(db.tasks).filter(t => (t.assignee === a.id) && ['queued', 'in_progress', 'blocked'].includes(t.status)).length; }
function resolve(ref) {
  if (!ref) return null;
  const all = agentsArr();
  let a = all.find(x => x.id === ref || x.name === ref);
  if (a) return a;
  if (ref.startsWith('category:')) {
    const c = ref.slice(9);
    const cands = all.filter(x => x.category === c && x.role !== 'boss' && !x.killed);
    const rank = x => (x.role === 'worker' ? 0 : 1) * 100 + (['online', 'standby'].includes(status(x)) ? 0 : 10) + openTasks(x);
    cands.sort((p, q) => rank(p) - rank(q));
    return cands[0] || null;
  }
  return null;
}
const label = a => a ? (a.name || a.id) : '?';
// Full step-by-step trace of what each agent thinks and runs, shown in the app only.
const trace = []; let traceSeq = 0;
function step(a, kind, title, body = '', ok = true) {
  const b = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
  trace.push({ n: ++traceSeq, ts: Date.now(), agent: a.id, who: label(a), kind, title: String(title).slice(0, 300), body: b.length > 12000 ? b.slice(0, 12000) + '\n... (ادامه بریده شد)' : b, ok });
  if (trace.length > 400) trace.shift();
}
const feed = [];   // live activity shown in the app (newest last)
const QUIET = new Set(['wait_for_task', 'wait_for_messages', 'heartbeat', 'read_messages', 'boss_resume', 'list_agents', 'list_tasks', 'get_task']);
function note(who, tool, text, ok = true) { feed.push({ ts: Date.now(), who, tool, text: String(text).slice(0, 700), ok }); if (feed.length > 200) feed.shift(); }
function audit(who, tool, args) {
  const s = JSON.stringify(args || {});
  if (!QUIET.has(tool)) note(who, tool, args?.command || args?.path || args?.error || args?.title || args?.body || s, tool !== 'engine_error');
  try { fs.appendFileSync(path.join(DATA_DIR, 'audit.log'), `${new Date().toISOString()} ${who} ${tool} ${s.length > 1500 ? s.slice(0, 1500) + '...' : s}\n`); } catch {}
}
function pushMsg(m) {
  const msg = { id: 'm' + (++db.counters.msg), ts: now(), read: false, answered: false, type: 'report', ...m };
  db.messages.push(msg); if (db.messages.length > 2000) db.messages.splice(0, db.messages.length - 2000);
  save(); return msg;
}
function unblock(doneTask) {
  for (const t of Object.values(db.tasks)) {
    if (t.status === 'blocked' && t.blocked_on === 'deps' && t.depends_on.includes(doneTask.id)) {
      if (t.depends_on.every(d => db.tasks[d]?.status === 'done')) {
        t.status = 'queued'; t.blocked_on = null; t.updated = now();
        pushMsg({ from: 'system', to: t.assignee, type: 'report', task_id: t.id, body: `Task ${t.id} is unblocked: all dependencies are done.` });
      }
    }
  }
}

// A failed or cancelled dependency goes back to the owner of the waiting task instead of blocking it forever.
function depFailed(dead) {
  for (const t of Object.values(db.tasks)) {
    if (t.status !== 'blocked' || !t.depends_on.includes(dead.id)) continue;
    t.depends_on = t.depends_on.filter(d => d !== dead.id); t.status = 'queued'; t.blocked_on = null; t.updated = now();
    const body = `Dependency ${dead.id} "${dead.title}" of your task ${t.id} ${dead.status}. ${dead.result || ''} Retry it another way or mark ${t.id} failed.`;
    pushMsg({ from: 'system', to: t.assignee, type: 'alert', task_id: t.id, body });
  }
}
// Does `from` already wait (directly or indirectly) on `target`?
function waitsOn(from, target) { return from === target || (db.tasks[from]?.depends_on || []).some(d => waitsOn(d, target)); }

// ---------------- terminal helpers ----------------
function safePath(p = '.') {
  const full = path.resolve(WORKSPACE, p);
  if (full !== WORKSPACE && !full.startsWith(WORKSPACE + path.sep)) throw new Error('Path is outside the workspace');
  if (isPrivate(full)) throw new Error('This folder is private');
  return full;
}
// Refused even when every command is allowed (*). A safety net against mistakes, not a sandbox.
const DANGER = 'del|erase|rd|rmdir|rm|ri|remove-item|clear-content|format|format-volume|clear-disk|remove-partition|diskpart|bcdedit|vssadmin|cipher|takeown|icacls|reg|regedit|remove-itemproperty|set-itemproperty|schtasks|sc|netsh|net|shutdown|restart-computer|stop-computer|taskkill|stop-process|set-executionpolicy|set-mppreference|invoke-expression|iex|curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|start-bitstransfer|certutil|bitsadmin|ssh|scp|ftp|runas|msiexec|winget';
const DANGER_RE = new RegExp(`(^|[\\s;&|({"'\\\\/])(${DANGER})(\\.exe)?($|[\\s;&|)}"'])`, 'i');
function checkDanger(cmd) {
  const bare = cmd.replace(/[\^`]/g, '');
  const flat = s => s.toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
  if ((db.private_dirs || []).some(d => flat(bare).includes(flat(d)))) throw new Error('Blocked: this command names a private folder of the owner.');
  const hit = bare.match(DANGER_RE);
  if (hit) throw new Error(`Blocked: "${hit[2]}" can delete, change the system or send data out. Ask the owner to do it.`);
  if (/-e(nc|ncodedcommand)?\s|frombase64|downloadstring|\.delete\(|providers\.json|state\.json|audit\.log/i.test(bare)) throw new Error('Blocked: hidden command or access to hub secrets.');
}
function checkCommand(cmd) {
  checkDanger(cmd);
  const allowed = (process.env.ALLOWED_COMMANDS || db.allowed_commands).split(',').map(s => s.trim()).filter(Boolean);
  if (allowed.includes('*')) return;
  if (/[;&|`$<>\n\\^%]/.test(cmd)) throw new Error('Shell operators and backslashes are not allowed (use / in paths)');
  const first = cmd.trim().split(/\s+/)[0];
  if (!allowed.includes(first)) throw new Error(`Command "${first}" is not allowed. Allowed: ${allowed.join(', ') || 'none'}`);
  const bare = cmd.replace(/["']/g, '');
  if (bare.includes('..') || /(^|[\s=:,\[@|])(\/|~|[A-Za-z]:)/.test(bare) || /(file|https?|ftp|concat|subfile):/i.test(bare))
    throw new Error('Only relative paths inside the workspace are allowed');
}
function runCommand(cmd, cwd, ms) {
  return new Promise(resolveP => {
    const keep = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramData'];
    const env = Object.fromEntries(keep.filter(k => process.env[k]).map(k => [k, process.env[k]]));
    env.NoDefaultCurrentDirectoryInExePath = '1'; // Windows: do not run programs dropped into the workspace
    const child = spawn(cmd, { cwd, shell: true, env, windowsHide: true, detached: process.platform !== 'win32' });
    let out = '', timedOut = false;
    const add = d => { if (out.length < MAX_OUT * 2) out += d.toString(); };
    child.stdout.on('data', add); child.stderr.on('data', add);
    const timer = setTimeout(() => { timedOut = true; try { process.platform === 'win32' ? child.kill() : process.kill(-child.pid, 'SIGKILL'); } catch {} setTimeout(() => finish(null), 1500); }, ms);
    // A program the command opened (a browser, an editor) keeps the output pipes open: do not wait for it to be closed.
    let done = false;
    const finish = code => { if (done) return; done = true; clearTimeout(timer); child.stdout.destroy(); child.stderr.destroy(); child.unref(); resolveP(`exit code: ${timedOut ? 'TIMEOUT (killed)' : code}\n${out.length > MAX_OUT ? out.slice(0, MAX_OUT / 2) + '\n...[truncated]...\n' + out.slice(-MAX_OUT / 2) : out}`); };
    child.on('close', finish);
    child.on('exit', code => setTimeout(() => finish(code), 1500));
    child.on('error', e => { clearTimeout(timer); resolveP('spawn error: ' + e.message); });
  });
}

// ---------------- instant file search / open (no model involved) ----------------
const SKIP = new Set(['windows', '$recycle.bin', 'system volume information', 'node_modules', 'appdata', '.git', 'programdata', 'recovery']);
const RUNNABLE = /\.(exe|com|scr|pif|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|msi|msp|reg|lnk|url|cpl|jar)$/i;
const inside = (dir, p) => { const r = path.relative(dir, p); return !r || (!r.startsWith('..') && !path.isAbsolute(r)); };
// Folders the owner marked private, plus the hub's own data folder. The file tools never touch them.
const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const isPrivate = p => [DATA_DIR, ...(db.private_dirs || [])].some(d => inside(real(d), real(p)));
const drives = () => process.platform === 'win32' ? 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(l => l + ':\\').filter(d => fs.existsSync(d)) : [process.env.SEARCH_ROOT || os.homedir()];
async function findFiles(query, drive) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) throw new Error('اسم فایل رو بنویس');
  const letter = String(drive || '').trim().match(/^[a-z]/i)?.[0];
  const queue = letter && process.platform === 'win32' ? [letter.toUpperCase() + ':\\'] : drives();
  const hits = [], end = Date.now() + 25000;
  let i = 0;
  for (; i < queue.length && hits.length < 50 && Date.now() < end; i++) {
    let entries; try { entries = await fs.promises.readdir(queue[i], { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(queue[i], e.name), low = e.name.toLowerCase();
      if (isPrivate(full)) continue;
      if (words.every(w => low.includes(w)) && hits.length < 50) hits.push({ path: full, folder: e.isDirectory() });
      if (e.isDirectory() && !SKIP.has(low)) queue.push(full);
    }
  }
  return { results: hits, complete: i >= queue.length };
}
async function openPath(p, reveal = false) {
  const full = path.resolve(String(p || ''));
  if (isPrivate(full)) throw new Error('این پوشه خصوصیه');
  if (!fs.existsSync(full)) throw new Error('پیدا نشد: ' + full);
  if (!reveal && RUNNABLE.test(full.replace(/[. ]+$/, ''))) throw new Error('برنامه و اسکریپت رو اجرا نمی‌کنم؛ خودت از پوشه‌ش بازش کن');
  if (!globalThis.hubOpen) throw new Error('فقط داخل برنامه‌ی ویندوز');
  const err = await globalThis.hubOpen(full, reveal); if (err) throw new Error(err);
  return 'باز شد: ' + full;
}

// ---------------- software install: allowed by the owner for the boss only ----------------
// Only this exact form, only from Microsoft's winget repository, always in a window the owner can watch.
const INSTALL_RE = /^winget install (?:-e )?--id ([A-Za-z0-9][A-Za-z0-9.+_-]{1,100})$/;
async function installApp(id) {
  if (process.platform !== 'win32') throw new Error('Installing works only on Windows');
  const dir = path.join(os.tmpdir(), 'hosthub-install', id), script = path.join(dir, 'install.cmd'), result = path.join(dir, 'result.txt'), lock = path.join(dir, 'running');
  const fresh = f => fs.existsSync(f) && Date.now() - fs.statSync(f).mtimeMs < 3600000;
  if (!fresh(lock)) {
    fs.mkdirSync(dir, { recursive: true }); fs.rmSync(result, { force: true }); fs.writeFileSync(lock, '');
    fs.writeFileSync(script, ['@echo off', 'title Host Hub - ' + id, 'echo Host Hub is installing ' + id, 'echo.',
      `winget install -e --id ${id} --source winget --accept-package-agreements --accept-source-agreements`,
      '>"%~dp0result.txt" echo %errorlevel%', 'del "%~dp0running"', 'echo.', 'echo Finished. You can close this window.', 'pause', 'exit', ''].join('\r\n'));
    spawn(`start "Host Hub" "${script}"`, { shell: true, detached: true, stdio: 'ignore' }).unref();
  }
  for (let i = 0; i < 45 && !fs.existsSync(result); i++) await sleep(1000);
  if (!fs.existsSync(result)) return 'Install is still running in the window on the owner\'s screen (they may need to press Yes on a Windows prompt). Send the same command again to check.';
  const code = fs.readFileSync(result, 'utf8').trim(); fs.rmSync(lock, { force: true });
  return code === '0' ? `Installed ${id} successfully.` : `winget finished with exit code ${code} for ${id}. The window on the owner's screen shows why.`;
}

// ---------------- send a file to the owner when away: a random link that expires (boss only) ----------------
const SHARE_RE = /^share "([^"]+)"$/;
const shares = new Map();
function shareFile(p) {
  const full = fs.realpathSync(path.resolve(p));
  if (isPrivate(full)) throw new Error('این پوشه خصوصیه');
  if (!fs.statSync(full).isFile()) throw new Error('فقط فایل؛ پوشه رو اول zip کن');
  if (!db.public_url) throw new Error('تونل روشن نیست');
  const id = rnd(); shares.set(id, { full, until: Date.now() + 3600000 });
  return `${db.public_url}/dl/${id}\nFile: ${path.basename(full)} (${Math.round(fs.statSync(full).size / 1024)} KB). The link works for 1 hour. Give it only to the owner.`;
}

// ---------------- owner approval: agents other than the boss need a click before a command runs ----------------
db.confirm ??= true;
const approvals = new Map();   // id -> { id, agent, who, command, cwd, state, ts }
async function approve(me, command, cwd) {
  if (!db.confirm || me.role === 'boss') return;
  for (const [k, v] of approvals) if (Date.now() - v.ts > 1800000) approvals.delete(k);
  let a = [...approvals.values()].find(v => v.agent === me.id && v.command === command && v.cwd === cwd);
  if (!a) {
    a = { id: rnd().slice(0, 12), agent: me.id, who: label(me), command, cwd, state: 'wait', ts: Date.now() };
    approvals.set(a.id, a);
    globalThis.hubNotify?.(a.who + ' اجازه می‌خواد', command);
  }
  for (let i = 0; i < 50 && a.state === 'wait'; i++) await sleep(1000);
  if (a.state === 'wait') throw new Error('Waiting for the owner to approve this command in the app. Send the exact same command again later. Do not change it.');
  approvals.delete(a.id);                 // one approval, one run
  if (a.state !== 'yes') throw new Error('The owner refused this command. Do not retry it or work around it; report it.');
}

// ---------------- MCP tools ----------------
const text = t => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t, null, 1) }] });
const fail = e => ({ isError: true, content: [{ type: 'text', text: 'Error: ' + (e?.message || e) }] });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const taskView = t => ({ ...t, assignee_name: label(db.agents[t.assignee]) });

function buildServer(me) {
  const s = new McpServer({ name: 'host-hub', version: '0.1.0' });
  const SAFE_WHEN_KILLED = new Set(['get_my_identity', 'register_agent', 'list_agents']);
  const tool = (name, desc, schema, fn) => s.tool(name, desc, schema, async (args) => {
    audit(label(me), name, args);
    const shown = !QUIET.has(name) && name !== 'register_agent' && name !== 'get_my_identity';
    if (shown) step(me, 'call', name, args || {});
    me.last_seen = now(); me.restarting = false; if (!me.first_seen && me.role === 'boss') me.first_seen = now();
    if ((db.killed && me.role !== 'boss') || me.killed) {
      if (!SAFE_WHEN_KILLED.has(name)) return { isError: true, content: [{ type: 'text', text: 'KILL_SWITCH: stop all work now and end your session. Do not call more tools.' }] };
    }
    try {
      const r = await fn(args || {}); save();
      if (shown) step(me, 'result', name, r.content?.[0]?.text || '', !r.isError);
      if (['run_command', 'read_file', 'list_dir'].includes(name)) note(label(me), name + ' ← نتیجه', r.content?.[0]?.text || '');
      return r;
    } catch (e) { note(label(me), name + ' ← خطا', e.message, false); step(me, 'result', name, e.message, false); return fail(e); }
  });
  const identity = () => ({
    id: me.id, name: me.name, category: me.category, role: me.role, platform: me.platform,
    parent: label(db.agents[me.parent]) || null, capabilities: me.capabilities,
    first_connect: !me.first_seen_reported, handoff: me.handoff || '',
    kill_switch: db.killed || me.killed,
    ...(me.role !== 'boss' && !me.auto ? { rules: RULES } : {})
  });

  tool('register_agent', 'Call once at session start. On the very first connection the hub assigns this agent its permanent name and returns its identity.', {}, async () => {
    if (!me.first_seen) {
      me.first_seen = now();
      if (!me.name) {
        const n = (db.counters.cat[me.category] = (db.counters.cat[me.category] || 0) + 1);
        me.name = me.role === 'deputy' ? `deputy-${me.category}` : `${me.category}-${n}`;
        if (agentsArr().some(a => a !== me && a.name === me.name)) me.name += '-' + n;
      }
      pushMsg({ from: 'system', to: 'boss', type: 'report', body: `New agent online for the first time: ${me.name} (${me.category}, ${me.role}).` });
    }
    const id = identity(); me.first_seen_reported = true; return text({ welcome: `You are "${me.name}".`, ...id });
  });
  tool('get_my_identity', 'Return this agent\'s name, role, category, parent and last handoff note.', {}, async () => text(identity()));
  tool('heartbeat', 'Signal that this agent is alive.', {}, async () => text('ok'));
  tool('list_agents', 'List all agents with category, role, parent, status and open task count.', { category: z.string().optional() }, async ({ category }) =>
    text(agentsArr().filter(a => !category || a.category === category).map(a => ({ id: a.id, name: a.name, category: a.category, role: a.role, parent: label(db.agents[a.parent]), platform: a.platform, status: status(a), open_tasks: openTasks(a) }))));

  tool('create_task', 'Create a task. assign_to is an agent name/id, "boss", or "category:<name>" (picks the best available agent in that category). depends_on blocks the task until those tasks are done.',
    { title: z.string(), goal: z.string(), done_when: z.string(), assign_to: z.string(), priority: z.enum(['low', 'normal', 'high']).optional(), deadline: z.string().optional(), depends_on: z.array(z.string()).optional(), parent_task: z.string().optional(), retry_of: z.string().optional() },
    async (a) => {
      const to = resolve(a.assign_to); if (!to) throw new Error(`No agent matches "${a.assign_to}". Use list_agents.`);
      const deps = a.depends_on || []; for (const d of deps) if (!db.tasks[d]) throw new Error('Unknown dependency ' + d);
      const id = 't' + (++db.counters.task);
      const waiting = deps.some(d => db.tasks[d].status !== 'done');
      db.tasks[id] = { id, title: a.title, goal: a.goal, done_when: a.done_when, assignee: to.id, created_by: me.id, priority: a.priority || 'normal', deadline: a.deadline || null, depends_on: deps, parent_task: a.parent_task || null, retry_of: a.retry_of || null, status: waiting ? 'blocked' : 'queued', blocked_on: waiting ? 'deps' : null, checkpoint: '', result: '', created: now(), updated: now() };
      return text({ id, assignee: label(to), status: db.tasks[id].status });
    });
  tool('get_task', 'Read one task.', { id: z.string() }, async ({ id }) => { if (!db.tasks[id]) throw new Error('No such task'); return text(taskView(db.tasks[id])); });
  tool('list_tasks', 'List tasks, optionally filtered.', { status: z.string().optional(), assignee: z.string().optional(), mine: z.boolean().optional(), limit: z.number().int().min(1).max(100).optional() }, async ({ status: st, assignee, mine, limit }) => {
    const who = mine ? me : assignee ? resolve(assignee) : null;
    return text(Object.values(db.tasks).filter(t => (!st || t.status === st) && (!who || t.assignee === who.id)).sort((x, y) => y.updated - x.updated).slice(0, limit || 30).map(t => ({ id: t.id, title: t.title, assignee: label(db.agents[t.assignee]), status: t.status, depends_on: t.depends_on, updated: new Date(t.updated).toISOString() })));
  });
  tool('update_task', 'Update a task you own, created, or that belongs to your worker: status, checkpoint, result (evidence), add_depends_on (wait for other tasks; unblocks automatically), reassign_to.',
    { id: z.string(), status: z.enum(['queued', 'in_progress', 'blocked', 'done', 'failed', 'cancelled']).optional(), checkpoint: z.string().optional(), result: z.string().optional(), add_depends_on: z.array(z.string()).optional(), reassign_to: z.string().optional() },
    async ({ id, status: st, checkpoint, result, add_depends_on, reassign_to }) => {
      const t = db.tasks[id]; if (!t) throw new Error('No such task');
      if (t.assignee !== me.id && t.created_by !== me.id && me.role !== 'boss' && db.agents[t.assignee]?.parent !== me.id) throw new Error('Not your task');
      for (const d of add_depends_on || []) {
        if (!db.tasks[d]) throw new Error('Unknown dependency ' + d);
        if (waitsOn(d, id)) throw new Error('Circular dependency with ' + d);
        if (['failed', 'cancelled'].includes(db.tasks[d].status)) throw new Error(`${d} already ${db.tasks[d].status}`);
      }
      if (reassign_to) { const to = resolve(reassign_to); if (!to) throw new Error('No such agent'); t.assignee = to.id; t.status = 'queued'; t.blocked_on = null; t.attempts = 0; }
      if (add_depends_on?.length) {
        t.depends_on = [...new Set([...t.depends_on, ...add_depends_on])];
        if (!st) st = 'blocked';
      }
      if (checkpoint !== undefined) t.checkpoint = checkpoint;
      if (result !== undefined) t.result = result;
      if (st === 'blocked' && add_depends_on?.length && t.depends_on.every(d => db.tasks[d]?.status === 'done')) st = 'queued';
      if (st) {
        t.status = st; t.blocked_on = st === 'blocked' ? (t.depends_on.some(d => db.tasks[d]?.status !== 'done') ? 'deps' : 'question') : null;
        if (st === 'done') { unblock(t); if (t.created_by !== me.id) pushMsg({ from: me.id, to: t.created_by, type: 'report', task_id: id, body: `Task ${id} "${t.title}" is done. ${t.result || ''}` }); }
        if (st === 'failed' || st === 'cancelled') depFailed(t);
        if (st === 'failed') pushMsg({ from: me.id, to: t.created_by, type: 'alert', task_id: id, body: `Task ${id} "${t.title}" FAILED. ${t.result || ''}` });
      }
      t.updated = now(); return text(taskView(t));
    });
  tool('wait_for_task', 'Standby: wait up to timeout_sec (max 50) for the next task assigned to you. Resumes an in_progress task first. Returns NO_TASK on timeout; call again.',
    { timeout_sec: z.number().int().min(1).max(50).optional() }, async ({ timeout_sec }) => {
      const end = now() + (timeout_sec || 30) * 1000;
      do {
        if (db.killed || me.killed) return text('SHUTDOWN: kill switch is active. Stop work and end your session.');
        me.last_seen = now();
        const mine = Object.values(db.tasks).filter(t => t.assignee === me.id);
        const rank = { high: 0, normal: 1, low: 2 };
        const t = mine.find(x => x.status === 'in_progress') || mine.filter(x => x.status === 'queued').sort((p, q) => rank[p.priority] - rank[q.priority] || p.created - q.created)[0];
        if (t) {
          const resumed = t.status === 'in_progress'; t.status = 'in_progress'; t.updated = now(); save();
          return text({ task: taskView(t), resumed, unread_messages: db.messages.filter(m => m.to === me.id && !m.read).length });
        }
        await sleep(1000);
      } while (now() < end);
      return text({ result: 'NO_TASK', unread_messages: db.messages.filter(m => m.to === me.id && !m.read).length });
    });

  tool('send_message', 'Send a message. type: order | question | answer | report | alert. to: agent name/id, "boss", or "category:<name>". For an answer set reply_to.',
    { to: z.string(), type: z.enum(['order', 'question', 'answer', 'report', 'alert']), body: z.string(), task_id: z.string().optional(), reply_to: z.string().optional(), default_action: z.string().optional(), deadline: z.string().optional() },
    async (a) => {
      const to = resolve(a.to); if (!to) throw new Error(`No agent matches "${a.to}"`);
      if (a.type === 'answer' && a.reply_to) {
        const o = db.messages.find(m => m.id === a.reply_to);
        if (o) {
          o.answered = true;
          const t = db.tasks[o.task_id || a.task_id];
          if (t && t.status === 'blocked' && t.blocked_on === 'question' && t.assignee === to.id) { t.status = 'queued'; t.blocked_on = null; t.updated = now(); }
        }
      }
      const m = pushMsg({ from: me.id, to: to.id, type: a.type, body: a.body, task_id: a.task_id || null, reply_to: a.reply_to || null, default_action: a.default_action || null, deadline: a.deadline || null });
      return text({ id: m.id, to: label(to) });
    });
  const readMine = (limit, mark) => {
    const ms = db.messages.filter(m => m.to === me.id && !m.read).slice(0, limit || 20);
    if (mark !== false) ms.forEach(m => { m.read = true; });
    return ms.map(m => ({ id: m.id, from: label(db.agents[m.from]) === '?' ? m.from : label(db.agents[m.from]), type: m.type, task_id: m.task_id, reply_to: m.reply_to, body: m.body, default_action: m.default_action, deadline: m.deadline, at: new Date(m.ts).toISOString() }));
  };
  tool('read_messages', 'Read your unread messages (marks them read).', { limit: z.number().int().min(1).max(50).optional(), mark_read: z.boolean().optional() }, async ({ limit, mark_read }) => text(readMine(limit, mark_read)));
  tool('wait_for_messages', 'Wait up to timeout_sec (max 50) for new messages to you.', { timeout_sec: z.number().int().min(1).max(50).optional() }, async ({ timeout_sec }) => {
    const end = now() + (timeout_sec || 30) * 1000;
    do { me.last_seen = now(); if (db.messages.some(m => m.to === me.id && !m.read)) return text(readMine(20)); await sleep(1000); } while (now() < end);
    return text([]);
  });
  tool('save_handoff', 'Save a handoff note for your own next session (what is in progress, what you wait for, next step).', { note: z.string() }, async ({ note }) => { me.handoff = note.slice(0, 8000); return text('saved'); });
  tool('exit_for_restart', 'Call when your context is nearly full, after update_task checkpoint and save_handoff. The launcher will start a fresh session.', {}, async () => { me.restarting = true; return text('ok: end your session now'); });

  if (me.role === 'boss') {
    tool('boss_resume', 'FIRST call every time the boss wakes up: digest of handoff, pending questions, reports, blocked/failed/stale tasks, agents status, kill switch.', {}, async () => {
      const since = db.last_boss_resume; db.last_boss_resume = now();
      const pending = db.messages.filter(m => m.to === 'boss' && m.type === 'question' && !m.answered);
      const fresh = db.messages.filter(m => m.to === 'boss' && m.type !== 'question' && !m.read);
      fresh.forEach(m => { m.read = true; });
      const fmt = m => ({ id: m.id, from: label(db.agents[m.from]) === '?' ? m.from : label(db.agents[m.from]), type: m.type, task_id: m.task_id, body: m.body, default_action: m.default_action, deadline: m.deadline });
      const tasks = Object.values(db.tasks);
      const stale = agentsArr().filter(a => a.role !== 'boss' && ['stale', 'offline'].includes(status(a)));
      const counts = {}; agentsArr().filter(a => a.role !== 'boss').forEach(a => { const st = status(a); counts[st] = (counts[st] || 0) + 1; });
      return text({
        app: { version: VERSION, update: globalThis.hubUpdater?.state().status || null },
        kill_switch: db.killed, engine: (({ ready, waiting_until, last_error }) => ({ ready, waiting_until: waiting_until ? new Date(waiting_until).toISOString() : null, last_error }))(engine.status()), handoff: me.handoff || '(none)', last_resume: since ? new Date(since).toISOString() : null,
        agents: counts, stale_agents: stale.map(a => ({ name: label(a), status: status(a) })),
        pending_questions: pending.map(fmt), new_reports_and_alerts: fresh.map(fmt),
        blocked_tasks: tasks.filter(t => t.status === 'blocked').map(t => ({ id: t.id, title: t.title, assignee: label(db.agents[t.assignee]), blocked_on: t.blocked_on })),
        failed_tasks: tasks.filter(t => t.status === 'failed').map(t => ({ id: t.id, title: t.title, assignee: label(db.agents[t.assignee]), result: t.result })),
        done_since_last_resume: tasks.filter(t => t.status === 'done' && t.updated > since).map(t => ({ id: t.id, title: t.title, result: (t.result || '').slice(0, 300) })),
        stale_in_progress: tasks.filter(t => t.status === 'in_progress' && ['stale', 'offline'].includes(status(db.agents[t.assignee] || {}))).map(t => ({ id: t.id, title: t.title, assignee: label(db.agents[t.assignee]) }))
      });
    });
    tool('create_agent', 'Boss only: add an agent. The hub groups it from the job description. It returns no access code: the owner copies that inside the app.', { job: z.string().min(2), name: z.string().optional(), role: z.enum(['worker', 'deputy']).optional(), category: z.string().optional(), terminal: z.boolean().optional(), parent: z.string().optional() },
      async b => { const a = addAgent({ ...b, parent: resolve(b.parent)?.id, auto: true }); return text({ name: label(a), category: a.category, role: a.role }); });
    tool('app_update', 'Check the owner\'s repository for a new app version; the app downloads it and restarts by itself. Returns running and latest version.', {},
      async () => text(globalThis.hubUpdater ? await globalThis.hubUpdater.check() : { status: 'not running inside the desktop app' }));
    tool('kill_switch', 'Emergency stop. on=true stops everyone (or just `agent`). on=false resumes.', { on: z.boolean(), agent: z.string().optional() }, async ({ on, agent }) => {
      if (agent) { const a = resolve(agent); if (!a) throw new Error('No such agent'); a.killed = on; } else db.killed = on;
      return text(`kill switch ${on ? 'ON' : 'OFF'}${agent ? ' for ' + agent : ''}`);
    });
  }

  if (me.role === 'boss' || me.capabilities.includes('terminal')) {
    tool('find_files', 'Fast search of file and folder names on the owner\'s drives. All words must appear in the name. drive is a letter like "D" (optional).', { query: z.string().min(1), drive: z.string().optional() }, async ({ query, drive }) => text(await findFiles(query, drive)));
    tool('open_file', 'Open a file or folder on the owner\'s screen with its default app. Programs and scripts are refused. reveal=true only shows it in Explorer.', { path: z.string().min(1), reveal: z.boolean().optional() }, async ({ path: p, reveal }) => text(await openPath(p, reveal)));
  }
  if (me.capabilities.includes('terminal')) {
    tool('run_command', 'Run a shell command on the host (fresh shell each call; pass cwd relative to the workspace).' + (me.role === 'boss' ? ' Installing is allowed for you only as: winget install -e --id <PackageId> (only when the owner asked for it). To send the owner a file, use: share "<full path>" which returns a download link.' : ''), { command: z.string().min(1), cwd: z.string().optional(), timeout_sec: z.number().int().min(1).max(600).optional() },
      async ({ command, cwd, timeout_sec }) => { const install = me.role === 'boss' && command.trim().match(INSTALL_RE); if (install) return text(await installApp(install[1])); const share = me.role === 'boss' && command.trim().match(SHARE_RE); if (share) return text(shareFile(share[1])); checkCommand(command); await approve(me, command, safePath(cwd || '.')); return text(await runCommand(command, safePath(cwd || '.'), (timeout_sec || 60) * 1000)); });
    tool('list_dir', 'List a workspace directory.', { path: z.string().optional() }, async ({ path: p }) => text(fs.readdirSync(safePath(p || '.'), { withFileTypes: true }).map(d => d.isDirectory() ? d.name + '/' : d.name).join('\n') || '(empty)'));
    tool('read_file', 'Read a text file from the workspace.', { path: z.string(), max_chars: z.number().int().min(100).max(100000).optional() }, async ({ path: p, max_chars }) => { const d = fs.readFileSync(safePath(p), 'utf8'); const l = max_chars || 30000; return text(d.slice(0, l) + (d.length > l ? '\n...[truncated]' : '')); });
    tool('write_file', 'Write a text file in the workspace.', { path: z.string(), content: z.string(), append: z.boolean().optional() }, async ({ path: p, content, append }) => { const f = safePath(p); fs.mkdirSync(path.dirname(f), { recursive: true }); append ? fs.appendFileSync(f, content) : fs.writeFileSync(f, content); return text('written'); });
  }
  return s;
}


// ---------------- tunnel: ngrok (fixed free address) if set, else cloudflared (address changes) ----------------
const tunnel = { proc: null, running: false, error: '' };
function startTunnel() {
  if (tunnel.proc) return;
  tunnel.error = ''; tunnel.running = true;
  let p;
  const domain = db.ngrok_domain, bin = domain ? 'ngrok' : 'cloudflared';
  if (domain) { db.public_url = 'https://' + domain; save(); }
  try {
    p = domain
      ? spawn('ngrok', ['http', String(PORT), `--url=https://${domain}`, '--log=stdout'], { windowsHide: true, env: { ...process.env, ...(db.ngrok_token ? { NGROK_AUTHTOKEN: db.ngrok_token } : {}) } })
      : spawn('cloudflared', ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--no-autoupdate']);
  }
  catch (e) { tunnel.error = e.message; tunnel.running = false; return; }
  tunnel.proc = p;
  let last = '';
  const onData = d => {
    last = d.toString().trim().split('\n').pop().slice(0, 250);
    const err = domain && d.toString().match(/ERR_NGROK_\d+[^\n"]*/);
    if (err) tunnel.error = 'ngrok: ' + err[0];
    const m = !domain && d.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/); if (m) { db.public_url = m[0]; save(); } };
  p.stdout.on('data', onData); p.stderr.on('data', onData);
  p.on('error', e => { tunnel.error = e.code === 'ENOENT' ? bin + ' روی این سیستم نصب نیست' : e.message; tunnel.running = false; tunnel.proc = null; });
  p.on('close', code => { if (code && tunnel.proc === p && !tunnel.error) tunnel.error = bin + ': ' + last; tunnel.running = false; tunnel.proc = null; });
}
function stopTunnel() { try { tunnel.proc?.kill(); } catch {} tunnel.proc = null; tunnel.running = false; }
process.on('exit', stopTunnel);
// Used by the desktop app: restart after an update without leaving the tunnel process behind.
globalThis.hubShutdown = () => { stopTunnel(); flush(); };
globalThis.hubBusy = () => !!engine?.busy();

// ---------------- MCP http (tunnel this port) ----------------
const mcp = express();
mcp.use(express.json({ limit: '2mb' }));
mcp.get('/health', (_q, r) => r.json({ ok: true }));
mcp.get('/dl/:id', (q, r) => { const s = shares.get(q.params.id); if (!s || s.until < Date.now()) return r.status(404).end(); audit('من', 'دانلود فایل', { path: s.full }); r.download(s.full, path.basename(s.full), { dotfiles: 'allow' }); });
mcp.post('/mcp/:token', async (req, res) => {
  const me = byToken(req.params.token);
  if (!me) return res.status(404).end();
  const server = buildServer(me);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
  catch { if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }); }
});
const no = (_q, r) => r.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
mcp.get('/mcp/:token', no); mcp.delete('/mcp/:token', no);
mcp.listen(PORT, '127.0.0.1').on('error', e => { console.error('MCP port error:', e.message); process.exit(1); });

// ---------------- dashboard (localhost only) ----------------
const dash = express();
// Only this app's window may use the dashboard: it holds agent tokens and settings.
dash.use((q, r, next) => {
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(q.headers.host || '')) return r.status(403).end();
  if (q.query.k === DASH_KEY) { r.setHeader('Set-Cookie', `hub=${DASH_KEY}; HttpOnly; SameSite=Strict; Path=/`); return r.redirect('/'); }
  if (q.path.startsWith('/fonts') || (q.headers.cookie || '').split(/;\s*/).includes('hub=' + DASH_KEY)) return next();
  r.status(403).type('text').send('Open the dashboard from the Host Hub app (or the link printed by npm start).');
});
dash.use(express.json());
const HTML = fs.readFileSync(path.join(__dir, 'dashboard.html'), 'utf8');
dash.use('/fonts', express.static(path.join(__dir, 'ui', 'fonts'), { maxAge: '30d' }));
dash.get('/', (_q, r) => r.type('html').send(HTML));
dash.get('/api/state', (_q, r) => {
  const ags = agentsArr().map(a => ({ id: a.id, name: a.name, job: a.job || '', category: a.category, color: a.role === 'boss' ? '#111827' : catColor(a.category), role: a.role, parent: a.parent, parent_name: db.agents[a.parent] ? label(db.agents[a.parent]) : null, platform: a.platform, capabilities: a.capabilities, auto: !!a.auto, status: status(a), last_seen: a.last_seen, first_seen: a.first_seen, open_tasks: openTasks(a), current_task: (Object.values(db.tasks).find(t => t.assignee === a.id && t.status === 'in_progress') || {}).title || null, killed: a.killed }));
  const nm = id => (db.agents[id] ? label(db.agents[id]) : id);
  r.json({
    update: globalThis.hubUpdater?.state() || null, killed: db.killed, ngrok_domain: db.ngrok_domain || '', has_ngrok_token: !!db.ngrok_token, activity: feed, engine: engine.status(), allowed_commands: db.allowed_commands, confirm: db.confirm, private_dirs: db.private_dirs || [], encrypted: !!globalThis.hubCrypto, approvals: [...approvals.values()].filter(a => a.state === 'wait'), public_url: db.public_url, categories: db.categories, agents: ags, mcp_port: PORT, workspace: WORKSPACE, data_dir: DATA_DIR, tunnel: { running: tunnel.running, error: tunnel.error },
    tasks: Object.values(db.tasks).sort((a, b) => b.updated - a.updated).slice(0, 200).map(t => ({ id: t.id, title: t.title, assignee: nm(t.assignee), by: nm(t.created_by), status: t.status, depends_on: t.depends_on, updated: t.updated })),
    messages: db.messages.slice(-120).reverse().map(m => ({ id: m.id, from: nm(m.from), to: nm(m.to), type: m.type, body: m.body.slice(0, 400), answered: m.answered, ts: m.ts }))
  });
});
dash.get('/api/find', async (q, r) => { try { r.json(await findFiles(q.query.q, q.query.drive)); } catch (e) { r.json({ error: e.message }); } });
dash.post('/api/open', async (q, r) => { try { r.json({ ok: await openPath(q.body?.path, q.body?.reveal) }); } catch (e) { r.json({ error: e.message }); } });
dash.post('/api/run', async (q, r) => { try { const c = String(q.body?.command || '').trim(); if (!c) return r.json({ output: '' }); checkDanger(c); audit('من', 'run_command', { command: c }); r.json({ output: await runCommand(c, WORKSPACE, 120000) }); } catch (e) { r.json({ error: e.message }); } });
dash.post('/api/update', async (_q, r) => r.json(globalThis.hubUpdater ? await globalThis.hubUpdater.check() : { status: 'فقط داخل برنامه‌ی ویندوز' }));
dash.get('/api/trace', (q, r) => r.json({ items: trace.filter(x => x.n > (Number(q.query.after) || 0)), last: traceSeq }));
dash.post('/api/settings', (q, r) => {
  const b = q.body || {};
  if (typeof b.public_url === 'string') db.public_url = b.public_url.trim().replace(/\/$/, '');
  if (typeof b.ngrok_domain === 'string') {
    const d = b.ngrok_domain.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
    if (d && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) return r.status(400).json({ error: 'آدرس ngrok درست نیست' });
    db.ngrok_domain = d;
    if (typeof b.ngrok_token === 'string' && b.ngrok_token.trim()) db.ngrok_token = b.ngrok_token.trim();
  }
  save(); r.json({ ok: true });
});
dash.post('/api/engine', (q, r) => { engine.configure(q.body || {}); if (typeof q.body?.allowed_commands === 'string') { db.allowed_commands = q.body.allowed_commands; save(); } r.json({ ok: true }); });
dash.post('/api/engine/test', async (_q, r) => r.json({ results: await engine.test() }));
dash.post('/api/tunnel', (q, r) => { db.tunnel_auto = !!q.body?.on; save(); q.body?.on ? startTunnel() : stopTunnel(); setTimeout(() => r.json({ ok: true }), 300); });
dash.post('/api/kill', (q, r) => { const { on, agent } = q.body || {}; if (agent) { const a = db.agents[agent]; if (a) a.killed = !!on; } else db.killed = !!on; save(); r.json({ ok: true }); });
// Picks a group from the job description (Persian or English) when the owner does not choose one.
const GROUPS = [
  ['thumbnail', /تامنیل|تامبنیل|thumbnail|بندانگشتی|کاور/i],
  ['upload', /آپلود|اپلود|upload|انتشار|publish|منتشر/i],
  ['writing', /عنوان|توضیحات|تگ|متن|سناریو|کپشن|ترجمه|title|description|tags?\b|script|caption|writ|translat/i],
  ['image', /عکس|تصویر|طراحی|لوگو|image|photo|logo|design|prompt|پرامپت/i],
  ['video', /ویدیو|ویدئو|فیلم|تدوین|ادیت|مونتاژ|بلندر|رندر|video|edit|blender|render|ffmpeg/i],
  ['email', /ایمیل|email|mail/i],
  ['research', /تحقیق|جستجو|سرچ|research|search|ترند|trend|تحلیل/i],
  ['system', /سیستم|فایل|ویندوز|پوشه|هارد|system|file|folder|windows|disk/i]
];
const guessCategory = t => (GROUPS.find(([, re]) => re.test(t)) || ['other'])[0];
function addAgent(b) {
  const job = String(b.job || '').trim().slice(0, 500);
  const category = String(b.category || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || guessCategory(job + ' ' + (b.name || ''));
  if (b.color && /^#[0-9a-f]{6}$/i.test(b.color) && !db.categories[category]) db.categories[category] = b.color;
  catColor(category);
  const id = 'a' + (++db.counters.agent);
  const name = String(b.name || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') || null;
  if (name && agentsArr().some(a => a.name === name)) throw new Error('name already used');
  db.agents[id] = { id, token: rnd(), name, category, job, role: b.role === 'deputy' ? 'deputy' : 'worker', parent: db.agents[b.parent] ? b.parent : 'boss', platform: ['gemini', 'chatgpt'].includes(b.platform) ? b.platform : 'claude', provider: ['gemini', 'groq', 'ollama'].includes(b.provider) ? b.provider : '', capabilities: b.terminal ? ['terminal'] : [], auto: b.auto !== false && b.platform !== 'chatgpt', created: now(), first_seen: null, last_seen: null, killed: false, restarting: false, handoff: '' };
  if (db.agents[id].auto && !name) {
    const n = (db.counters.cat[category] = (db.counters.cat[category] || 0) + 1);
    db.agents[id].name = db.agents[id].role === 'deputy' ? `deputy-${category}` : `${category}-${n}`;
    if (agentsArr().some(a => a.id !== id && a.name === db.agents[id].name)) db.agents[id].name += '-' + n;
  }
  save(); return db.agents[id];
}
dash.post('/api/agents', (q, r) => {
  try { const a = addAgent(q.body || {}); r.json({ id: a.id, name: a.name, category: a.category }); }
  catch (e) { r.status(400).json({ error: e.message }); }
});
dash.post('/api/agents/:id/terminal', (q, r) => { const a = db.agents[q.params.id]; if (!a) return r.status(404).end(); a.capabilities = q.body?.on ? ['terminal'] : []; audit(label(a), 'دسترسی ترمینال', { body: q.body?.on ? 'روشن' : 'خاموش' }); save(); r.json({ ok: true }); });
dash.post('/api/approve', (q, r) => { const a = approvals.get(q.body?.id); if (a) { a.state = q.body.yes ? 'yes' : 'no'; audit('من', q.body.yes ? 'اجازه داد' : 'رد کرد', { command: a.command }); } r.json({ ok: !!a }); });
dash.post('/api/private', (q, r) => { db.private_dirs = String(q.body?.text || '').split('\n').map(s => s.trim().replace(/^"|"$/g, '')).filter(s => path.isAbsolute(s) && path.resolve(s) !== path.parse(path.resolve(s)).root); save(); r.json({ ok: true, count: db.private_dirs.length }); });
dash.post('/api/confirm', (q, r) => { db.confirm = !!q.body?.on; save(); r.json({ ok: true }); });
dash.post('/api/agents/:id/rotate', (q, r) => { const a = db.agents[q.params.id]; if (!a) return r.status(404).end(); a.token = rnd(); audit('من', 'عوض کردن کد دسترسی', { body: label(a) }); save(); r.json({ ok: true }); });
dash.delete('/api/agents/:id', (q, r) => { if (q.params.id === 'boss') return r.status(400).end(); delete db.agents[q.params.id]; save(); r.json({ ok: true }); });
dash.get('/api/agents/:id/config', (q, r) => {
  const a = db.agents[q.params.id]; if (!a) return r.status(404).end();
  const base = db.public_url || 'https://<TUNNEL-HOST>';
  const url = `${base}/mcp/${a.token}`;
  const cfg = a.platform === 'gemini' ? { mcpServers: { host: { httpUrl: url } } } : { mcpServers: { host: { type: 'http', url } } };
  if (a.platform === 'chatgpt') return r.json({ url, file: 'ChatGPT → Plugins → Add → Add custom MCP server (No authentication)', config: { url } });
  r.json({ url, file: a.platform === 'gemini' ? '~/.gemini/settings.json (mcpServers)' : '.mcp.json (in the plugin)', config: cfg });
});
engine = startEngine({ db, save, buildServer, step, audit, pushMsg, dataDir: DATA_DIR, workspace: WORKSPACE });
if (db.tunnel_auto) startTunnel();
dash.listen(DASH_PORT, '127.0.0.1', () => {
  console.log(`Host Hub\n  Dashboard (local only): http://127.0.0.1:${DASH_PORT}/?k=${DASH_KEY}\n  MCP port (tunnel this) : http://127.0.0.1:${PORT}\n  Data: ${DATA_DIR}   Workspace: ${WORKSPACE}`);
});
