import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

export async function startServer() {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'links-test-'));
  const proc = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(base + '/api/public/tenants');
      if (r.ok) {
        return {
          base, port, dataDir, proc,
          log: () => log,
          stop() {
            killTree(proc.pid);
            try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); } catch {}
          },
        };
      }
    } catch {}
    await sleep(100);
  }
  try { proc.kill(); } catch {}
  throw new Error('server failed to start:\n' + log);
}

export function makeClient(base) {
  const jar = new Map();
  const header = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const client = async (pathname, opts = {}) => {
    const headers = { ...(opts.headers || {}) };
    if (jar.size && !headers.cookie) headers.cookie = header();
    let body = opts.body;
    if (body && typeof body === 'object' && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const r = await fetch(base + pathname, { ...opts, body, headers, redirect: 'manual' });
    // 浏览器语义：同名覆盖、空值/Max-Age<=0 视为删除，其余保留。
    // 这样一份客户端可以同时持有 ld_admin 与 ld_agent，和真实后台→工作台的路径一致。
    for (const sc of r.headers.getSetCookie()) {
      const pair = sc.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const name = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      const maxAge = /max-age=(-?\d+)/i.exec(sc);
      if (!val || (maxAge && Number(maxAge[1]) <= 0)) jar.delete(name);
      else jar.set(name, val);
    }
    const ct = r.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await r.json().catch(() => null) : await r.text();
    return { status: r.status, data, headers: r.headers };
  };
  client.cookie = () => header();
  client.setCookie = (name, value) => { if (value === null || value === undefined) jar.delete(name); else jar.set(name, value); };
  client.clearCookies = () => jar.clear();
  return client;
}

// 演示种子账号的 PIN。服务端改为只存 scrypt 哈希后接口不再回显 PIN，测试用这份固定映射登录。
export const SEED_PINS = {
  a1: '1001', a2: '1002', a3: '1003', a4: '1004', a5: '1005',
  g1: '2001', g2: '2002', g3: '2003',
  n1: '3001', n2: '3002', n3: '3003', n4: '3004',
};
export const ADMIN_PIN = '9000';
export const pinFor = (agentId) => SEED_PINS[agentId] || '';

export async function loginAgent(base, { tenantId = 'acme', agentId = 'a1', pin } = {}) {
  const c = makeClient(base);
  const r = await c('/api/login', { method: 'POST', body: { role: 'agent', tenantId, agentId, pin: pin ?? pinFor(agentId) } });
  if (r.status !== 200) throw new Error('agent login failed: ' + JSON.stringify(r.data));
  return c;
}

export async function loginAdmin(base, pin = ADMIN_PIN) {
  const c = makeClient(base);
  const r = await c('/api/login', { method: 'POST', body: { role: 'admin', pin } });
  if (r.status !== 200) throw new Error('admin login failed: ' + JSON.stringify(r.data));
  return c;
}

export async function loginTenantAdmin(base, { tenantId = 'acme', agentId = 'a1', pin } = {}) {
  const c = makeClient(base);
  const r = await c('/api/login', { method: 'POST', body: { role: 'tenantAdmin', tenantId, agentId, pin: pin ?? pinFor(agentId) } });
  if (r.status !== 200) throw new Error('tenant admin login failed: ' + JSON.stringify(r.data));
  return c;
}

export async function createConversation(base, { tenantId = 'acme', name = '测试访客' } = {}) {
  const r = await fetch(base + '/api/conversations', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenantId, name }),
  });
  if (!r.ok) throw new Error('create conversation failed: ' + r.status);
  const data = await r.json();
  const client = makeClient(base);
  return {
    id: data.conversation.id,
    token: data.token,
    conversation: () => client(`/api/conversations/${data.conversation.id}?token=${encodeURIComponent(data.token)}`),
    post: (text, extra = {}) => client(`/api/conversations/${data.conversation.id}/messages`, {
      method: 'POST', body: { token: data.token, text, ...extra },
    }),
    handoff: (extra = {}) => client(`/api/conversations/${data.conversation.id}/handoff`, { method: 'POST', body: { token: data.token, ...extra } }),
    read: () => client(`/api/conversations/${data.conversation.id}/read`, { method: 'POST', body: { token: data.token } }),
  };
}

export function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(pid);
  } catch {}
}

export async function waitFor(fn, { timeout = 8000, interval = 150 } = {}) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    last = await fn();
    if (last) return last;
    await sleep(interval);
  }
  return last;
}

export function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return '';
}

export async function startChrome({ chromePath } = {}) {
  const exe = chromePath || findChrome();
  if (!exe) throw new Error('chrome not found');
  const port = await freePort();
  const profile = path.join(os.tmpdir(), 'links-chrome-' + port);
  fs.rmSync(profile, { recursive: true, force: true });
  const proc = spawn(exe, [
    '--headless=new', '--disable-gpu', '--no-sandbox',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
    '--window-size=1440,920', 'about:blank',
  ], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) break;
    } catch {}
    await sleep(200);
  }
  const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params && m.params.exceptionDetails;
      const text = (d && (d.exception?.description || d.text)) || 'page exception';
      pageErrors.push(String(text).split('\n')[0]);
    }
  };
  const call = (method, params = {}) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  };
  const ev = async (expression) => {
    const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate failed');
    }
    return r.result?.value;
  };
  await call('Page.enable');
  await call('Runtime.enable');
  return {
    call, ev,
    errors: () => pageErrors.slice(),
    async navigate(url, { wait = 1200 } = {}) {
      await call('Page.navigate', { url });
      await sleep(wait);
    },
    async close() {
      const closed = new Promise((resolve) => {
        ws.addEventListener('close', () => resolve());
        setTimeout(resolve, 2000);
        try { ws.close(); } catch { resolve(); }
      });
      await closed;
      killTree(proc.pid);
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
    },
  };
}
