'use strict';
// Reddit Cleaner — self-hosted web app to back up, mass-edit and mass-delete
// your own Reddit posts and comments through the official Reddit OAuth API.
// Zero dependencies: needs Node.js 18+ (built-in fetch).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

loadEnvFile(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';
const CLIENT_ID = process.env.REDDIT_CLIENT_ID || '';
const CLIENT_SECRET = process.env.REDDIT_CLIENT_SECRET || '';
const REDIRECT_URI = process.env.REDDIT_REDIRECT_URI || `http://localhost:${PORT}/auth/callback`;
const USER_AGENT = process.env.REDDIT_USER_AGENT || 'web:reddit-cleaner:1.0.0 (self-hosted personal tool)';
const WWW = process.env.REDDIT_WWW_BASE || 'https://www.reddit.com';
const OAUTH = process.env.REDDIT_OAUTH_BASE || 'https://oauth.reddit.com';
const SCOPES = 'identity history read edit';
const BACKUP_DIR = path.join(__dirname, 'backups');
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------------------------------------------------------------- utilities

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randomId = (n = 16) => crypto.randomBytes(n).toString('hex');

function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body) || typeof body === 'string';
  res.writeHead(status, {
    'Content-Type': isBuf ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isBuf ? body : JSON.stringify(body));
}

function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Request body too large')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// ---------------------------------------------------------------- sessions
// In-memory, single-process. Tokens never leave the server.

const sessions = new Map();

function getSession(req, res) {
  const sid = parseCookies(req).rc_sid;
  if (sid && sessions.has(sid)) return sessions.get(sid);
  const s = { id: randomId(), auth: null, user: null, items: new Map(), job: null, oauthState: null };
  sessions.set(s.id, s);
  res.setHeader('Set-Cookie', `rc_sid=${s.id}; HttpOnly; SameSite=Lax; Path=/`);
  return s;
}

// ---------------------------------------------------------------- Reddit API

const rate = { remaining: 100, resetAt: 0 };

function basicAuth() {
  return 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
}

async function tokenRequest(params) {
  const res = await fetch(`${WWW}/api/v1/access_token`, {
    method: 'POST',
    headers: {
      Authorization: basicAuth(),
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`Token endpoint returned HTTP ${res.status}: ${text.slice(0, 200)}`); }
  if (!res.ok || data.error) throw new Error(`Reddit login failed: ${data.error || res.status}${data.error_description ? ' – ' + data.error_description : ''}`);
  return data;
}

function applyToken(s, data) {
  s.auth.access = data.access_token;
  if (data.refresh_token) s.auth.refresh = data.refresh_token;
  s.auth.expiresAt = Date.now() + (Number(data.expires_in) || 3600) * 1000 - 60_000;
}

async function ensureToken(s) {
  if (!s.auth) throw Object.assign(new Error('Not logged in'), { status: 401 });
  if (s.auth.access && Date.now() < s.auth.expiresAt) return;
  if (s.auth.mode === 'oauth' && s.auth.refresh) {
    applyToken(s, await tokenRequest({ grant_type: 'refresh_token', refresh_token: s.auth.refresh }));
  } else if (s.auth.mode === 'password') {
    // A 2FA code can't be reused, so a 2FA password session needs a fresh login after ~1 hour.
    applyToken(s, await tokenRequest({ grant_type: 'password', username: s.auth.username, password: s.auth.password }));
  } else {
    throw Object.assign(new Error('Session expired, please log in again'), { status: 401 });
  }
}

async function reddit(s, method, pathname, params = {}, attempt = 0) {
  await ensureToken(s);

  // Respect Reddit's rate limit headers (~100 requests/minute per OAuth client).
  if (rate.remaining < 2 && Date.now() < rate.resetAt) await sleep(rate.resetAt - Date.now() + 500);

  const url = new URL(OAUTH + pathname);
  let body;
  if (method === 'GET') {
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  } else {
    body = new URLSearchParams(params);
  }
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `bearer ${s.auth.access}`,
      'User-Agent': USER_AGENT,
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    body,
  });

  const rem = parseFloat(res.headers.get('x-ratelimit-remaining'));
  const reset = parseFloat(res.headers.get('x-ratelimit-reset'));
  if (!Number.isNaN(rem)) rate.remaining = rem;
  if (!Number.isNaN(reset)) rate.resetAt = Date.now() + reset * 1000;

  if (res.status === 401 && attempt < 1) { s.auth.expiresAt = 0; return reddit(s, method, pathname, params, attempt + 1); }
  if ((res.status === 429 || res.status >= 500) && attempt < 5) {
    const wait = res.status === 429 ? Math.max((reset || 10) * 1000, 2000) : 2000 * 2 ** attempt;
    await sleep(wait);
    return reddit(s, method, pathname, params, attempt + 1);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`Reddit API ${method} ${pathname} → HTTP ${res.status}: ${text.slice(0, 200)}`);
  try { return text ? JSON.parse(text) : {}; } catch { return {}; }
}

function normalize(child) {
  const d = child.data;
  const isComment = child.kind === 't1';
  return {
    id: d.name,
    kind: isComment ? 'comment' : 'post',
    subreddit: d.subreddit,
    title: isComment ? d.link_title || '' : d.title || '',
    body: isComment ? d.body || '' : d.selftext || '',
    url: isComment ? '' : d.url || '',
    permalink: d.permalink ? 'https://www.reddit.com' + d.permalink : '',
    score: d.score,
    created: d.created_utc,
    edited: d.edited || false,
    isSelf: isComment ? true : !!d.is_self,
    archived: !!d.archived,
    nsfw: !!d.over_18,
    numComments: d.num_comments,
    raw: d,
  };
}

const publicItem = ({ raw, ...rest }) => rest;

// ---------------------------------------------------------------- backups

function csvEscape(v) {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCSV(items) {
  const cols = ['id', 'kind', 'subreddit', 'created_iso', 'score', 'title', 'body', 'url', 'permalink', 'edited', 'archived'];
  const lines = [cols.join(',')];
  for (const it of items) {
    lines.push([
      it.id, it.kind, it.subreddit, new Date(it.created * 1000).toISOString(), it.score,
      it.title, it.body, it.url, it.permalink, it.edited ? 'yes' : '', it.archived ? 'yes' : '',
    ].map(csvEscape).join(','));
  }
  return '﻿' + lines.join('\r\n');
}

function toJSON(s, items) {
  return JSON.stringify({
    exportedAt: new Date().toISOString(),
    user: s.user && s.user.name,
    count: items.length,
    items: items.map((it) => ({ ...publicItem(it), raw: it.raw })),
  }, null, 2);
}

function saveBackupToDisk(s, items, label) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = `${(s.user && s.user.name) || 'user'}-${label}-${stamp}`.replace(/[^\w.-]/g, '_');
  fs.writeFileSync(path.join(BACKUP_DIR, base + '.json'), toJSON(s, items));
  fs.writeFileSync(path.join(BACKUP_DIR, base + '.csv'), toCSV(items));
  return base;
}

// ---------------------------------------------------------------- jobs

function newJob(s, type, total) {
  s.job = { id: randomId(6), type, status: 'running', total, done: 0, ok: 0, failed: 0, skipped: 0, log: [], cancel: false, startedAt: Date.now() };
  return s.job;
}

function logJob(job, msg) {
  job.log.push(`[${new Date().toLocaleTimeString()}] ${msg}`);
  if (job.log.length > 500) job.log.splice(0, job.log.length - 500);
}

function finishJob(job, err) {
  job.status = err ? 'error' : job.cancel ? 'cancelled' : 'done';
  if (err) logJob(job, 'ERROR: ' + err.message);
  logJob(job, `Finished: ${job.ok} ok, ${job.failed} failed, ${job.skipped} skipped.`);
  job.finishedAt = Date.now();
}

async function runScan(s, job, { posts, comments, deep }) {
  const sources = [];
  if (posts) sources.push('submitted');
  if (comments) sources.push('comments');
  // Each Reddit listing stops at ~1000 items. Deep scan walks several sort orders
  // and merges them, which usually finds many more of your old items.
  const sorts = deep
    ? [['new'], ['top', 'all'], ['controversial', 'all'], ['hot'],
       ...['year', 'month', 'week'].flatMap((t) => [['top', t], ['controversial', t]])]
    : [['new']];
  job.total = sources.length * sorts.length;
  const found = new Map();
  const capped = new Set();

  for (const src of sources) {
    for (const [sort, t] of sorts) {
      if (job.cancel) return;
      let after = null, pages = 0, before = found.size, listed = 0;
      do {
        const data = await reddit(s, 'GET', `/user/${encodeURIComponent(s.user.name)}/${src}`, {
          limit: 100, sort, t, after, raw_json: 1,
        });
        const children = (data.data && data.data.children) || [];
        for (const c of children) if (!found.has(c.data.name)) found.set(c.data.name, normalize(c));
        listed += children.length;
        after = data.data && data.data.after;
        pages++;
        job.found = found.size;
      } while (after && pages < 12 && !job.cancel);
      // Reddit stops every listing at ~1000 items; hitting that means older items may be hidden.
      if (listed >= 990) capped.add(src === 'submitted' ? 'posts' : 'comments');
      job.done++;
      job.ok++;
      logJob(job, `${src} sorted by ${sort}${t ? '/' + t : ''}: ${listed} listed, +${found.size - before} new (total ${found.size})`);
    }
  }
  if (job.cancel) return;
  s.items = found;
  s.scanInfo = { at: Date.now(), capped: [...capped], deep: !!deep };
  if (capped.size) logJob(job, `Reddit's 1000-item listing limit was reached for ${[...capped].join(' and ')} — some older items may not be listed.`);
}

function randomText(len = 24) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  return Array.from(crypto.randomBytes(len), (b) => chars[b % chars.length]).join('');
}

async function editItem(s, it, text) {
  const out = await reddit(s, 'POST', '/api/editusertext', { api_type: 'json', thing_id: it.id, text: text.replace(/\{random\}/g, () => randomText()) });
  const errs = out && out.json && out.json.errors;
  if (errs && errs.length) throw new Error(errs.map((e) => e.join(' ')).join('; '));
  const thing = out && out.json && out.json.data && out.json.data.things && out.json.data.things[0];
  if (thing) {
    const fresh = normalize(thing);
    it.body = fresh.body;
    it.edited = fresh.edited || true;
  }
}

async function deleteItem(s, it) {
  await reddit(s, 'POST', '/api/del', { id: it.id });
  s.items.delete(it.id);
}

async function runAction(s, job, { action, ids, text, delayMs }) {
  for (const id of ids) {
    if (job.cancel) break;
    const it = s.items.get(id);
    const label = it ? `${it.kind} ${id} in r/${it.subreddit}` : id;
    try {
      if (!it) { job.skipped++; logJob(job, `Skipped ${id}: not in scanned list`); continue; }
      if (action === 'edit' || action === 'edit_delete') {
        if (!it.isSelf) {
          if (action === 'edit') { job.skipped++; logJob(job, `Skipped ${label}: link posts can't be edited`); continue; }
        } else {
          try {
            await editItem(s, it, text);
            if (action === 'edit') logJob(job, `Edited ${label}`);
          } catch (e) {
            if (action === 'edit') throw e;
            logJob(job, `Edit failed for ${label} (${e.message}) — deleting anyway`);
          }
          if (action === 'edit_delete') await sleep(delayMs);
        }
      }
      if (action === 'delete' || action === 'edit_delete') {
        await deleteItem(s, it);
        logJob(job, `Deleted ${label}`);
      }
      job.ok++;
    } catch (e) {
      job.failed++;
      logJob(job, `FAILED ${label}: ${e.message}`);
    } finally {
      job.done++;
    }
    if (delayMs) await sleep(delayMs);
  }
}

function startJob(s, type, total, fn) {
  if (s.job && s.job.status === 'running') throw Object.assign(new Error('A job is already running'), { status: 409 });
  const job = newJob(s, type, total);
  fn(job).then(() => finishJob(job), (e) => finishJob(job, e));
  return job;
}

const jobView = (j) => j && (({ cancel, ...rest }) => rest)(j);

// ---------------------------------------------------------------- routes

async function handleApi(req, res, s, url) {
  const route = `${req.method} ${url.pathname}`;
  const needUser = () => { if (!s.user) throw Object.assign(new Error('Not logged in'), { status: 401 }); };

  switch (route) {
    case 'GET /api/status':
      return send(res, 200, {
        configured: !!(CLIENT_ID && CLIENT_SECRET),
        redirectUri: REDIRECT_URI,
        user: s.user ? { name: s.user.name, karma: (s.user.link_karma || 0) + (s.user.comment_karma || 0), created: s.user.created_utc } : null,
        authMode: s.auth && s.auth.mode,
        itemCount: s.items.size,
        job: jobView(s.job),
      });

    case 'POST /api/login/password': {
      const { username, password, otp } = await readBody(req);
      if (!CLIENT_ID || !CLIENT_SECRET) throw new Error('Set REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET in .env first');
      if (!username || !password) throw new Error('Username and password are required');
      s.auth = { mode: 'password', username, password: otp ? `${password}:${otp}` : password };
      try {
        await ensureToken(s);
        s.user = await reddit(s, 'GET', '/api/v1/me');
      } catch (e) {
        s.auth = null;
        throw e;
      }
      return send(res, 200, { ok: true, user: s.user.name });
    }

    case 'POST /api/logout':
      if (s.job) s.job.cancel = true;
      sessions.delete(s.id);
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'rc_sid=; Max-Age=0; Path=/' });

    case 'GET /api/items':
      needUser();
      return send(res, 200, { items: [...s.items.values()].map(publicItem), scan: s.scanInfo || null });

    case 'POST /api/scan': {
      needUser();
      const opts = await readBody(req);
      const job = startJob(s, 'scan', 0, (j) => runScan(s, j, { posts: opts.posts !== false, comments: opts.comments !== false, deep: !!opts.deep }));
      return send(res, 200, { job: jobView(job) });
    }

    case 'POST /api/backup': {
      needUser();
      const { ids, format } = await readBody(req);
      const list = (Array.isArray(ids) ? ids.map((id) => s.items.get(id)).filter(Boolean) : [...s.items.values()]);
      const stamp = new Date().toISOString().slice(0, 10);
      const name = `reddit-${s.user.name}-backup-${stamp}`;
      if (format === 'csv') {
        return send(res, 200, toCSV(list), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.csv"` });
      }
      return send(res, 200, toJSON(s, list), { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.json"` });
    }

    case 'POST /api/action': {
      needUser();
      const { action, ids, text, delayMs } = await readBody(req);
      if (!['edit', 'delete', 'edit_delete'].includes(action)) throw new Error('Unknown action');
      if (!Array.isArray(ids) || !ids.length) throw new Error('No items selected');
      if (action !== 'delete' && !text) throw new Error('Replacement text is required for editing');
      const delay = Math.min(Math.max(Number(delayMs) || 0, 0), 60_000);
      const targets = ids.map((id) => s.items.get(id)).filter(Boolean);
      // Safety net: always write a backup of everything about to be changed.
      const backupName = saveBackupToDisk(s, targets, action);
      const job = startJob(s, action, ids.length, async (j) => {
        logJob(j, `Saved safety backup to backups/${backupName}.json and .csv`);
        await runAction(s, j, { action, ids, text, delayMs: delay });
      });
      return send(res, 200, { job: jobView(job), backup: backupName });
    }

    case 'GET /api/job':
      return send(res, 200, { job: jobView(s.job) });

    case 'POST /api/job/cancel':
      if (s.job && s.job.status === 'running') { s.job.cancel = true; logJob(s.job, 'Cancelling…'); }
      return send(res, 200, { job: jobView(s.job) });

    default:
      return send(res, 404, { error: 'Not found' });
  }
}

async function handleAuth(req, res, s, url) {
  if (url.pathname === '/auth/login') {
    if (!CLIENT_ID || !CLIENT_SECRET) return send(res, 500, 'REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET are not set. See README.md.');
    s.oauthState = randomId();
    const q = new URLSearchParams({
      client_id: CLIENT_ID, response_type: 'code', state: s.oauthState,
      redirect_uri: REDIRECT_URI, duration: 'permanent', scope: SCOPES,
    });
    res.writeHead(302, { Location: `${WWW}/api/v1/authorize?${q}` });
    return res.end();
  }
  if (url.pathname === '/auth/callback') {
    const err = url.searchParams.get('error');
    const back = (msg) => { res.writeHead(302, { Location: '/?error=' + encodeURIComponent(msg) }); res.end(); };
    if (err) return back(`Reddit returned: ${err}`);
    if (!s.oauthState || url.searchParams.get('state') !== s.oauthState) return back('Login state mismatch — please try again');
    s.oauthState = null;
    try {
      s.auth = { mode: 'oauth' };
      applyToken(s, await tokenRequest({ grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: REDIRECT_URI }));
      s.user = await reddit(s, 'GET', '/api/v1/me');
    } catch (e) {
      s.auth = null;
      return back(e.message);
    }
    res.writeHead(302, { Location: '/' });
    return res.end();
  }
  return send(res, 404, 'Not found');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function serveStatic(req, res, url) {
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, 'Not found');
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const s = getSession(req, res);
  try {
    // Basic CSRF guard: state-changing API calls must come from this app's own pages.
    if (req.method === 'POST' && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
      return send(res, 403, { error: 'Cross-origin request blocked' });
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, s, url);
    if (url.pathname.startsWith('/auth/')) return await handleAuth(req, res, s, url);
    return serveStatic(req, res, url);
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 400, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Reddit Cleaner running at http://localhost:${PORT}`);
  if (!CLIENT_ID || !CLIENT_SECRET) console.log('⚠  REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET not set — copy .env.example to .env and fill them in.');
});
