'use strict';
// Reddit History Manager — self-hosted web app to back up, mass-edit and mass-delete
// your own Reddit posts and comments through the official Reddit OAuth API.
// Zero dependencies: needs Node.js 18+ (built-in fetch). Backups are built by the same
// engine as the Chrome extension (extension/backup.js) and saved in the backups/ folder.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const BackupKit = require('./extension/backup.js');

loadEnvFile(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';
const CLIENT_ID = process.env.REDDIT_CLIENT_ID || '';
const CLIENT_SECRET = process.env.REDDIT_CLIENT_SECRET || '';
const REDIRECT_URI = process.env.REDDIT_REDIRECT_URI || `http://localhost:${PORT}/auth/callback`;
const VERSION = '1.3.0';
const USER_AGENT = process.env.REDDIT_USER_AGENT || `web:reddit-history-manager:${VERSION} (self-hosted personal tool)`;
// Reddit asks API clients to name the account they act for: "(by /u/name)".
const userAgent = (s) => process.env.REDDIT_USER_AGENT || (s && s.user && s.user.name
  ? `web:reddit-history-manager:${VERSION} (by /u/${s.user.name})` : USER_AGENT);
const WWW = process.env.REDDIT_WWW_BASE || 'https://www.reddit.com';
const OAUTH = process.env.REDDIT_OAUTH_BASE || 'https://oauth.reddit.com';
const SCOPES = 'identity history read edit';
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_MEDIA_FILE = 200 * 1024 * 1024;
const FORMAT_NAMES = { html: 'web page', zip: 'ZIP archive', csv: 'spreadsheet', json: 'data file' };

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
const cancelError = () => Object.assign(new Error('Stopped'), { cancelled: true });

function send(res, status, body, headers = {}) {
  const isText = Buffer.isBuffer(body) || typeof body === 'string';
  res.writeHead(status, {
    'Content-Type': isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(isText ? body : JSON.stringify(body));
}

function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Request body too large')); req.destroy(); } else chunks.push(c);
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
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch {}
    }
  }
  return out;
}

// ---------------------------------------------------------------- sessions
// In memory, single process. Tokens never leave the server.

const sessions = new Map();

const SESSION_DAYS = 7;

function getSession(req, res) {
  const sid = parseCookies(req).rc_sid;
  let s = sid && sessions.get(sid);
  if (!s) {
    s = { id: randomId(), auth: null, user: null, items: new Map(), scanInfo: null, job: null, oauthState: null };
    sessions.set(s.id, s);
  }
  // The cookie lasts as long as the server keeps the session (renewed on every use), so after
  // reopening the browser you're still logged in and can see, or stop, a job that's running.
  res.setHeader('Set-Cookie', `rc_sid=${s.id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`);
  s.lastSeen = Date.now();
  return s;
}

// Forget sessions nobody has used for a while (logged-out ones after an hour, others after a week).
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    const idle = now - s.lastSeen;
    if (s.job && s.job.status === 'running') continue;
    if (idle > (s.user ? SESSION_DAYS * 86400e3 : 3600e3)) sessions.delete(id);
  }
}, 600e3).unref();

// ---------------------------------------------------------------- jobs (one at a time per session)

function newJob(s, type, total) {
  s.job = {
    id: randomId(6), type, status: 'running', total, done: 0, ok: 0, failed: 0, skipped: 0, found: 0,
    log: [], logSeq: 0, logHidden: 0, cancel: false, note: '', phase: null, files: [], removed: [], startedAt: Date.now(),
    aborts: new Set(), // AbortControllers of the downloads in progress (Stop breaks them off)
  };
  return s.job;
}

// Lines that only report one routine step; when the log gets long, these go first, so the
// backup's file name, its notes, failures and errors stay visible however long the job runs.
const ROUTINE_LINE = /^\[[^\]]*\] (Deleted |Edited |Skipped |Posts, |Comments, )/;
const LOG_MAX = 1000;

function trimLog(log, max) {
  if (log.length <= max * 1.1) return 0;
  let drop = log.length - max;
  const before = log.length;
  const kept = [];
  for (let i = 0; i < log.length; i++) {
    if (drop > 0 && i < log.length - 50 && ROUTINE_LINE.test(log[i])) { drop--; continue; }
    kept.push(log[i]);
  }
  if (drop > 0) kept.splice(1, drop); // still too long: drop the oldest lines (after the first one)
  log.length = 0;
  log.push(...kept);
  return before - log.length;
}

function logJob(job, msg) {
  job.logSeq++;
  job.log.push(`[${new Date().toLocaleTimeString()}] ${msg}`);
  job.logHidden += trimLog(job.log, LOG_MAX);
}

function stopJob(job) {
  if (!job || job.status !== 'running' || job.cancel) return;
  job.cancel = true;
  for (const ctrl of job.aborts) { try { ctrl.abort(); } catch {} } // break off downloads right away
  logJob(job, 'Stopping after the current step…');
}

const note = (job, msg) => { if (job) job.note = msg; };

// Has the user pressed Stop? (Checking with Reddit what was changed still goes ahead after Stop.)
const stopRequested = (job) => !!(job && job.cancel && !job.verifying);

// A wait that ends early when the user presses Stop.
async function pause(job, ms) {
  const end = Date.now() + ms;
  while (!stopRequested(job)) {
    const left = end - Date.now();
    if (left <= 0) return;
    await sleep(Math.min(left, 400));
  }
}

// ---------------------------------------------------------------- Reddit API

const rate = {
  nextAt: 0,        // earliest time the next request may start
  lastAt: 0,        // when the last request started
  slow: 1,          // multiplies the pause between changes after rate limiting; eases back to 1
  remaining: null,  // x-ratelimit-remaining: requests left in Reddit's current window
  limit: 0,         // requests allowed per window (remaining + used)
  resetAt: 0,       // when Reddit's rate-limit window resets
};
const MIN_GAP = 120;          // ms between any two requests to Reddit
const MIN_WRITE_GAP = 500;    // ms between two edits/deletes, whatever the pause setting says
const MAX_TEXT = 10000;       // Reddit's limit for a comment

// Reddit's answer to traffic it doesn't trust (VPNs, proxies, cloud servers): an HTML 403 page.
const BLOCK_PAGE = /blocked by network security|use your developer token/i;
const blockedError = () => Object.assign(new Error(
  'Reddit blocked this request as suspicious ("blocked by network security"). This happens when this app runs behind a VPN or proxy, or on a cloud server. Run it on your own computer with any VPN or proxy turned off, or use the Chrome extension instead.'), { auth: true, blocked: true });
// Wrong app keys, or Reddit has switched off API access for this app (its public Data API is
// being closed down: no new access from November 2026, unregistered apps removed from January 2027).
const APP_REFUSED = 'Reddit refused this app\'s keys. Check REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET in .env (see README.md). If they are right, Reddit has probably turned off API access for this app — Reddit is closing its public Data API in 2027. The Chrome extension doesn\'t need API access: use it instead.';

function basicAuth() {
  return 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
}

// One request to Reddit's login service. Problems that may go away by themselves (no connection,
// Reddit's servers having a hiccup, "slow down") are marked `transient`; real refusals `auth`.
async function tokenRequest(params) {
  let res;
  let text;
  try {
    res = await fetch(`${WWW}/api/v1/access_token`, {
      method: 'POST',
      headers: { Authorization: basicAuth(), 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(30000),
    });
    text = await res.text();
  } catch (e) {
    const why = e.name === 'TimeoutError' ? 'it took too long' : (e.cause && e.cause.code) || e.message;
    throw Object.assign(new Error(`Could not reach Reddit to log in (${why}). Check your internet connection, then try again.`), { transient: true });
  }
  if (res.status >= 500 || res.status === 429) {
    throw Object.assign(new Error(`Reddit's login service had a hiccup (HTTP ${res.status}). Try again in a few minutes.`), { transient: true });
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    if (BLOCK_PAGE.test(text)) throw blockedError();
    if (res.status === 401 || res.status === 403) throw Object.assign(new Error(APP_REFUSED), { auth: true });
    throw Object.assign(new Error(`Reddit's login service sent an unexpected answer (HTTP ${res.status}). Try again in a few minutes.`), { transient: true });
  }
  if (!res.ok || data.error) {
    const grant = params.grant_type;
    let err = `Reddit login failed: ${data.error || 'HTTP ' + res.status}${data.error_description ? ' – ' + data.error_description : ''}`;
    if (grant === 'password' && data.error === 'unauthorized_client') {
      err = 'These keys belong to a "web app". Username and password login only works with a "script" app; use the "Log in with Reddit" button instead.';
    } else if (data.error === 'invalid_client' || data.error === 'unauthorized_client' || res.status === 401 || res.status === 403) {
      err = APP_REFUSED;
    } else if (data.error === 'invalid_grant' || res.status === 400) {
      if (grant === 'password') err = 'Reddit didn\'t accept the login: wrong username or password, or the 2FA code has expired (log in again with a fresh code).';
      else if (grant === 'refresh_token') err = 'Reddit no longer accepts this login (access was removed or has run out). Log out, then log in again.';
      else err = 'Reddit didn\'t accept the login. Please try logging in again.';
    }
    throw Object.assign(new Error(err), { auth: true });
  }
  return data;
}

function applyToken(s, data) {
  s.auth.access = data.access_token;
  if (data.refresh_token) s.auth.refresh = data.refresh_token;
  s.auth.expiresAt = Date.now() + (Number(data.expires_in) || 3600) * 1000 - 60_000;
}

// Renews the login when it's about to run out. During a job, problems that may go away by
// themselves are retried a few times (Stop still works meanwhile).
async function ensureToken(s, job = null) {
  for (let attempt = 0; ; attempt++) {
    if (!s.auth) throw Object.assign(new Error('Not logged in'), { status: 401, auth: true });
    if (s.auth.access && Date.now() < s.auth.expiresAt) return;
    let params;
    if (s.auth.mode === 'oauth' && s.auth.refresh) {
      params = { grant_type: 'refresh_token', refresh_token: s.auth.refresh };
    } else if (s.auth.mode === 'password') {
      // A 2FA code can't be reused, so a 2FA password session needs a fresh login after about an hour.
      params = { grant_type: 'password', username: s.auth.username, password: s.auth.password };
    } else {
      throw Object.assign(new Error('Your Reddit login has expired. Log in again.'), { status: 401, auth: true });
    }
    try {
      applyToken(s, await tokenRequest(params));
      return;
    } catch (e) {
      const stopping = !!(job && job.cancel);
      if (!e.transient || !job || attempt >= (stopping ? 1 : 5)) throw e;
      const secs = Math.min(2 ** (attempt + 1), 60);
      note(job, `Renewing the Reddit login didn't work (${e.message.replace(/\.$/, '')}) — trying again in ${secs}s…`);
      await pause(job, secs * 1000);
      note(job, '');
      if (stopRequested(job)) throw cancelError();
    }
  }
}

function readRate(h) {
  const rem = parseFloat(h.get('x-ratelimit-remaining'));
  const used = parseFloat(h.get('x-ratelimit-used'));
  const reset = parseFloat(h.get('x-ratelimit-reset'));
  if (!Number.isNaN(rem)) {
    rate.remaining = rem;
    rate.limit = Math.max(rate.limit, rem + (Number.isNaN(used) ? 0 : used));
  }
  if (!Number.isNaN(reset)) rate.resetAt = Date.now() + reset * 1000;
}

async function waitForTurn(job) {
  const now = Date.now();
  let wait = rate.nextAt - now;
  if (rate.remaining !== null && rate.resetAt > now) {
    const left = rate.resetAt - now;
    if (rate.remaining < 1) wait = Math.max(wait, left + 500);
    // Once most of Reddit's allowance for this window is used up, spread the rest evenly over
    // the time that's left, so progress slows down a little instead of stopping for minutes.
    else if (rate.remaining < rate.limit * 0.25) wait = Math.max(wait, left / rate.remaining - (now - rate.lastAt));
  }
  if (wait > 0) {
    if (wait > 2500) note(job, `Waiting ${Math.ceil(wait / 1000)}s for Reddit's rate limit…`);
    await pause(job, wait);
    note(job, '');
  }
  rate.lastAt = Date.now();
  rate.nextAt = rate.lastAt + MIN_GAP;
}

// The pause after each edit/delete: at least half a second, with a little randomness so the
// rhythm doesn't look automated, and longer while Reddit is asking us to slow down.
const writeGap = (delayMs) => (Math.max(delayMs, MIN_WRITE_GAP) + Math.random() * 400) * rate.slow;

// One Reddit API call with retries for network problems, "slow down" answers and server errors.
// Paths may end in .json (as the shared backup code writes them); the OAuth API doesn't need it.
// A short, plain description of an answer Reddit wasn't expected to give (never the raw page).
function httpProblem(status, text) {
  if (status >= 500) return `Reddit is having problems right now (HTTP ${status}). Try again in a few minutes.`;
  let detail = '';
  try { const d = JSON.parse(text); detail = String(d.message || d.reason || d.explanation || '').slice(0, 100); } catch {}
  return `Reddit answered HTTP ${status}${detail ? ` (${detail})` : ''}.`;
}

async function reddit(s, method, pathname, params = {}, job = null) {
  pathname = pathname.replace(/\.json$/, '');
  for (let attempt = 0; ; attempt++) {
    if (stopRequested(job)) throw cancelError();
    await ensureToken(s, job);
    await waitForTurn(job);
    if (stopRequested(job)) throw cancelError();
    // After Stop, the final check with Reddit gets one more try, but doesn't wait for long.
    const stopping = !!(job && job.cancel);

    const url = new URL(OAUTH + pathname);
    let body;
    if (method === 'GET') {
      for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
    } else {
      body = new URLSearchParams(params);
    }
    let res;
    let text;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `bearer ${s.auth.access}`,
          'User-Agent': userAgent(s),
          ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        },
        body,
        signal: AbortSignal.timeout(60000),
      });
      text = await res.text();
    } catch (e) {
      if (stopRequested(job)) throw cancelError();
      const msg = e.name === 'TimeoutError' ? 'the request timed out' : (e.cause && e.cause.code) || e.message;
      if (attempt < (stopping ? 1 : job ? 6 : 1)) {
        const secs = Math.min(2 ** (attempt + 1), 60);
        note(job, `Connection problem (${msg}) — trying again in ${secs}s…`);
        await pause(job, secs * 1000);
        note(job, '');
        continue;
      }
      throw new Error(`Could not reach Reddit (${msg}). Check your internet connection, then try again.`);
    }

    readRate(res.headers);
    if (res.status === 401 && attempt < 1) { s.auth.expiresAt = 0; continue; } // token expired: refresh it
    if (res.status === 429) {
      if (attempt >= (stopping ? 2 : 8)) throw new Error('Reddit keeps asking us to slow down. Wait a few minutes, then try again with a longer pause between requests.');
      const ra = parseFloat(res.headers.get('retry-after'));
      const reset = parseFloat(res.headers.get('x-ratelimit-reset'));
      const wait = !Number.isNaN(ra) ? Math.max(ra * 1000, 2000) : !Number.isNaN(reset) && reset > 0 ? Math.max(reset * 1000 + 500, 2000) : Math.min(5000 * 2 ** attempt, 120000);
      rate.slow = Math.min(rate.slow * 2, 8);
      rate.nextAt = Date.now() + wait;
      note(job, `Reddit asked us to slow down — waiting ${Math.ceil(wait / 1000)}s…`);
      continue;
    }
    if (res.status >= 500 && attempt < (stopping ? 1 : 5)) {
      const secs = 2 ** (attempt + 1);
      note(job, `Reddit had a hiccup (HTTP ${res.status}) — trying again in ${secs}s…`);
      await pause(job, secs * 1000);
      note(job, '');
      continue;
    }
    if ((!res.ok || /^\s*</.test(text || '')) && BLOCK_PAGE.test(text || '')) throw blockedError();
    if (res.status === 401) throw Object.assign(new Error('Reddit no longer accepts this login. Log out, then log in again.'), { auth: true });
    if (res.status === 403) {
      throw Object.assign(new Error(method === 'POST'
        ? 'Reddit refused this change (HTTP 403).'
        : 'Reddit refused access (HTTP 403). It may be private, quarantined or removed.'), { refused: true });
    }
    if (!res.ok) throw new Error(httpProblem(res.status, text));
    if (rate.slow > 1) rate.slow = Math.max(1, rate.slow * 0.9);
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(/<html|<!doctype/i.test(text)
        ? `Reddit sent a web page instead of data for ${pathname}. Try again in a few minutes.`
        : `Reddit sent an unexpected answer for ${pathname}`);
    }
  }
}

// Downloads one image/video for a backup. Gives up on files over 200 MB, and on links that lead
// to web pages or are gone (marked gone: the file doesn't exist any more). Network problems and
// server errors get two more tries. Times out only if the download stalls; Stop breaks it off.
async function fetchMedia(url, job) {
  const giveUp = (msg, gone = true) => Object.assign(new Error(msg), { keep: true, gone });
  for (let attempt = 0; ; attempt++) {
    if (job && job.cancel) throw cancelError();
    const ctrl = new AbortController();
    let timer = null;
    let stalled = false;
    const stillAlive = () => { clearTimeout(timer); timer = setTimeout(() => { stalled = true; ctrl.abort(); }, 60000); };
    stillAlive();
    if (job) job.aborts.add(ctrl);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'follow', signal: ctrl.signal });
      if (!res.ok) throw (res.status >= 500 || res.status === 429 ? new Error(`HTTP ${res.status}`) : giveUp(`HTTP ${res.status}`));
      const len = Number(res.headers.get('content-length'));
      if (len > MAX_MEDIA_FILE) throw giveUp(`too large (${BackupKit.fmtBytes(len)})`, false);
      const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (/^text\/html/.test(type)) throw giveUp('the link points to a web page, not a file');
      if (/^https:\/\/i\.imgur\.com\/removed\.png/.test(res.url)) throw giveUp('it was removed from Imgur');
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        if (job && job.cancel) { ctrl.abort(); throw cancelError(); }
        size += chunk.length;
        if (size > MAX_MEDIA_FILE) { ctrl.abort(); throw giveUp(`too large (over ${BackupKit.fmtBytes(MAX_MEDIA_FILE)})`, false); }
        chunks.push(chunk);
        stillAlive();
      }
      const all = Buffer.concat(chunks, size);
      return { buf: new Uint8Array(all.buffer, all.byteOffset, all.byteLength), type };
    } catch (e) {
      if (e.cancelled || (job && job.cancel)) throw cancelError();
      const err = e.keep ? e : stalled ? new Error('the download stalled') : new Error((e.cause && e.cause.code) || e.message || 'download failed');
      if (err.keep || attempt >= 2) throw err;
      await pause(job, attempt === 0 ? 2000 : 6000);
    } finally {
      clearTimeout(timer);
      if (job) job.aborts.delete(ctrl);
    }
  }
}

function normalize(child) {
  const d = child && child.data;
  if (!d || !d.name) return null;
  const isComment = child.kind === 't1';
  return {
    id: d.name,
    kind: isComment ? 'comment' : 'post',
    subreddit: d.subreddit || '',
    title: isComment ? d.link_title || '' : d.title || '',
    body: isComment ? d.body || '' : d.selftext || '',
    url: isComment ? '' : d.url_overridden_by_dest || d.url || '',
    permalink: d.permalink ? 'https://www.reddit.com' + d.permalink : '',
    score: Number(d.score) || 0,
    created: Number(d.created_utc) || 0,
    edited: d.edited || false,
    isSelf: isComment ? true : !!d.is_self,
    archived: !!d.archived,
    raw: d,
  };
}

const publicItem = ({ raw, ...rest }) => rest;

// ---------------------------------------------------------------- backups

// Saves a backup next to the others without overwriting any, and returns its file name.
// It's written to a .part file first, so a half-written backup never looks finished.
async function saveBlob(filename, blob) {
  let tmp = null;
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const ext = path.extname(filename);
    const stem = filename.slice(0, filename.length - ext.length);
    let name = filename;
    for (let i = 2; fs.existsSync(path.join(BACKUP_DIR, name)); i++) name = `${stem}-${i}${ext}`;
    tmp = path.join(BACKUP_DIR, name + '.part');
    await pipeline(Readable.fromWeb(blob.stream()), fs.createWriteStream(tmp));
    fs.renameSync(tmp, path.join(BACKUP_DIR, name));
    return name;
  } catch (e) {
    if (tmp) try { fs.unlinkSync(tmp); } catch {}
    const why = { ENOSPC: 'the disk is full', EACCES: 'no permission', EPERM: 'no permission', EROFS: 'the disk is read-only' }[e.code] || e.code || e.message;
    throw new Error(`Could not save the backup file in ${BACKUP_DIR} (${why})`);
  }
}

function cleanOpts(o = {}) {
  return {
    format: BackupKit.FORMATS.includes(o.format) ? o.format : 'html',
    media: o.media !== false,
    contextMedia: !!o.contextMedia,
    context: o.context !== false,
    threads: !!o.threads,
  };
}

async function backupInJob(s, job, arr, label, opts, extraThreads = []) {
  const res = await BackupKit.buildBackup({
    items: arr, label, opts, extraThreads,
    deps: {
      reddit: (method, p, params) => reddit(s, method, p, params, job),
      fetchMedia: (url) => fetchMedia(url, job),
      user: s.user.name,
      isCancelled: () => !!job.cancel,
    },
    progress: (text, done, total) => { job.phase = { text, done, total }; },
  });
  job.phase = { text: 'Saving the file', done: 0, total: 1 };
  const name = await saveBlob(res.filename, res.blob);
  job.phase = null;
  job.files.push(name);
  const extras = [
    res.mediaCount ? `${res.mediaCount} images/videos (${BackupKit.fmtBytes(res.mediaBytes)})` : '',
    res.threadCount ? `${res.threadCount} threads` : '',
  ].filter(Boolean).join(', ');
  logJob(job, `Saved ${FORMAT_NAMES[res.format]} backup: backups/${name} — ${res.itemCount} items${extras ? ', ' + extras : ''}.`);
  for (const w of res.warnings) logJob(job, 'Note: ' + w);
  res.savedAs = name;
  return res;
}

// The automatic backup before edits/deletes. If the full backup can't be made, a basic one
// (from the scanned data, no network needed) is saved instead. If even that fails, nothing is changed.
// The result's lostMedia lists the items whose own images/videos were wanted but aren't in it.
async function safetyBackup(s, job, arr, action, opts) {
  try {
    return await backupInJob(s, job, arr, action, opts);
  } catch (e) {
    if (e.cancelled || job.cancel) throw cancelError();
    if (e.auth || (!opts.media && !opts.context && !opts.threads)) throw e;
    logJob(job, `The full backup didn't work (${e.message}). Saving a basic backup from the scanned data instead…`);
    const res = await backupInJob(s, job, arr, action, { format: opts.format, media: false, contextMedia: false, context: false, threads: false });
    res.lostMedia = opts.media && (opts.format === 'html' || opts.format === 'zip')
      ? arr.filter((it) => BackupKit.downloadable(it.raw).length).map((it) => ({ id: it.id, reason: 'the full backup didn\'t work' }))
      : [];
    return res;
  }
}

// Backups are named <user>-<what>-<date>_<time>[-n].<ext>; each account only sees its own.
function listBackups(user) {
  let names = [];
  try { names = fs.readdirSync(BACKUP_DIR); } catch { return []; }
  const escaped = user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mine = new RegExp(`^${escaped}-(all|selected|edit|delete|edit_delete|thread-[a-z0-9]+)-\\d{4}-\\d\\d-\\d\\d_\\d\\d-\\d\\d-\\d\\d(-\\d+)?\\.(html|zip|csv|json)$`, 'i');
  return names
    .filter((n) => mine.test(n))
    .map((n) => { const st = fs.statSync(path.join(BACKUP_DIR, n)); return { name: n, size: st.size, time: st.mtimeMs }; })
    .sort((a, b) => b.time - a.time);
}

async function threadIdFrom(input, job) {
  const link = BackupKit.parseThreadLink(input);
  if (!link) return null;
  if (link.id) return link.id;
  const mediaLink = () => new Error('That\'s the address of a picture or video, not of a post. Open the post itself and copy the address from the address bar instead.');
  if (!link.resolve) throw mediaLink();
  // A share link (reddit.com/r/<sub>/s/<code>) or video link (v.redd.it/<id>) redirects to its
  // post. If it doesn't, the page it leads to may name the post in its canonical address.
  await waitForTurn(job);
  let res;
  let body = '';
  try {
    res = await fetch(link.resolve.replace(/^https:\/\/www\.reddit\.com/, WWW), { redirect: 'follow', headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(30000) });
    if (/\/comments\/[a-z0-9]{2,12}/i.test(res.url)) { if (res.body) res.body.cancel().catch(() => {}); }
    else body = (await res.text()).slice(0, 2000000);
  } catch (e) {
    if (job && job.cancel) throw cancelError();
    const why = e.name === 'TimeoutError' ? 'it took too long' : (e.cause && e.cause.code) || e.message;
    throw new Error(`Could not open that link (${why}). Open it in your browser, then paste the address it leads to instead.`);
  }
  const real = res.url.match(/\/comments\/([a-z0-9]{2,12})/i)
    || body.match(/<link[^>]+rel="canonical"[^>]+href="[^"]*\/comments\/([a-z0-9]{2,12})/i)
    || body.match(/<meta[^>]+property="og:url"[^>]+content="[^"]*\/comments\/([a-z0-9]{2,12})/i);
  if (real) return real[1].toLowerCase();
  if (BLOCK_PAGE.test(body)) throw blockedError();
  if (link.media) throw mediaLink();
  throw new Error('That share link didn\'t lead to a Reddit post. Open it in your browser, then paste the address it leads to instead.');
}

// ---------------------------------------------------------------- scan / edit / delete

async function runScan(s, job, { posts, comments, deep }) {
  const sources = [];
  if (posts) sources.push(['submitted', 'posts']);
  if (comments) sources.push(['comments', 'comments']);
  // Every Reddit listing stops at about 1000 items, and items you delete leave gaps that are
  // not filled with older ones (so even a short newest-first listing can be missing items).
  // Deep scan therefore also walks other sort orders, which often surfaces older items; for a
  // small account that's about a dozen quick requests.
  const extraSorts = [['top', 'all'], ['controversial', 'all'], ['hot'],
    ...['year', 'month', 'week', 'day'].flatMap((t) => [['top', t], ['controversial', t]])];
  const WINDOW_DAYS = { day: 1, week: 7, month: 31, year: 366 };
  job.total = sources.length;
  const found = new Map();
  const capped = new Set();
  const gaps = new Set(); // lists where other sort orders found items the newest-first one didn't have
  let gapItems = 0;
  s.items = found; // the list fills in while scanning, and keeps what was found if the scan stops
  s.scanInfo = { capped: [], deep, partial: true };

  const listing = async (src, sort, t) => {
    let after = null;
    let pages = 0;
    let listed = 0;
    let oldest = Infinity;
    const before = found.size;
    do {
      if (job.cancel) break;
      const data = await reddit(s, 'GET', `/user/${encodeURIComponent(s.user.name)}/${src}`, { limit: 100, sort, t, after, raw_json: 1 }, job);
      const children = (data && data.data && data.data.children) || [];
      for (const c of children) {
        const it = normalize(c);
        if (!it) continue;
        if (!found.has(it.id)) found.set(it.id, it);
        if (it.created) oldest = Math.min(oldest, it.created);
      }
      listed += children.length;
      after = data && data.data && data.data.after;
      pages++;
      job.found = found.size;
    } while (after && pages < 12);
    job.done++;
    job.ok++;
    logJob(job, `${src === 'submitted' ? 'Posts' : 'Comments'}, ${sort}${t ? ' (' + t + ')' : ''}: ${listed} listed, ${found.size - before} new — ${found.size} total`);
    return { listed, oldest };
  };

  // While a list's other sort orders are walked: which list, and how many items were found before.
  let extraFor = null;
  let extraFrom = 0;
  const noteGaps = () => {
    if (extraFor && found.size > extraFrom && !capped.has(extraFor)) { gaps.add(extraFor); gapItems += found.size - extraFrom; }
    extraFor = null;
  };

  let complete = false;
  try {
    for (const [src, label] of sources) {
      if (job.cancel) break;
      const { listed, oldest } = await listing(src, 'new');
      if (listed >= 900) capped.add(label);
      if (!deep) continue;
      // "Top of the past week" etc. can only add something if that period reaches further back
      // than the newest-first listing did.
      const reachedDays = oldest === Infinity ? 0 : (Date.now() / 1000 - oldest) / 86400;
      const sorts = extraSorts.filter(([, t]) => !WINDOW_DAYS[t] || WINDOW_DAYS[t] > reachedDays);
      job.total += sorts.length;
      extraFor = label;
      extraFrom = found.size;
      for (const [sort, t] of sorts) {
        if (job.cancel) break;
        await listing(src, sort, t);
      }
      noteGaps();
    }
    complete = !job.cancel;
  } finally {
    noteGaps(); // a list whose other sort orders were cut short by a problem
    // Once Reddit has been seen leaving items out of a list, that's remembered for this login:
    // after you delete what the list showed, it looks short or empty, though older items remain.
    s.limitSeen = [...new Set([...(s.limitSeen || []), ...capped, ...gaps])];
    s.scanInfo = { capped: [...capped], gaps: [...gaps], limitSeen: s.limitSeen, deep, partial: !complete };
  }
  if (capped.size) logJob(job, `Reddit's 1000-item listing limit was reached for your ${[...capped].join(' and ')} — some older items may not be listed yet.`);
  if (gaps.size) logJob(job, `Reddit's newest-first list of your ${[...gaps].join(' and ')} left out ${gapItems} older items that deep scan found (Reddit doesn't fill the gaps left by deleted items) — a few more may be missing.`);
}

// Logging in as another account starts with an empty list.
function setUser(s, user) {
  if (!s.user || String(s.user.name).toLowerCase() !== String(user.name).toLowerCase()) {
    s.items = new Map();
    s.scanInfo = null;
    s.limitSeen = [];
  }
  s.user = user;
}

function randomText(len = 24) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  return Array.from(crypto.randomBytes(len), (b) => chars[b % chars.length]).join('');
}

const apiErrors = (out) => {
  const errs = out && out.json && out.json.errors;
  return errs && errs.length ? errs.map((e) => (Array.isArray(e) ? e.filter(Boolean).join(' ') : String(e))).join('; ') : '';
};

// Reddit's own per-user limit on edits ("you are doing that too much. try again in 5 minutes").
function rateLimitWait(out) {
  const errs = (out && out.json && out.json.errors) || [];
  const rl = errs.find((e) => Array.isArray(e) && e[0] === 'RATELIMIT');
  if (!rl) return 0;
  let secs = Number(out.json.ratelimit);
  if (!(secs > 0)) {
    const m = String(rl[1] || '').match(/(\d+)\s*(second|minute|hour)/i);
    secs = m ? Number(m[1]) * ({ second: 1, minute: 60, hour: 3600 }[m[2].toLowerCase()]) : 60;
  }
  return Math.min(secs, 3600) * 1000 + 1000;
}

// Edit refusals that won't change if we try again later (as opposed to "too fast" or a network
// problem). Only after one of these does "Edit, then delete" delete without the overwrite.
const PERMANENT_EDIT_ERRORS = new Set(['TOO_OLD', 'NOT_AUTHOR', 'DELETED_COMMENT', 'DELETED_LINK', 'NO_THING_ID', 'THREAD_LOCKED', 'COMMENT_LOCKED']);
const permanentEditError = (out, msg) => {
  const codes = ((out && out.json && out.json.errors) || []).map((e) => (Array.isArray(e) ? String(e[0]) : ''));
  return codes.some((c) => PERMANENT_EDIT_ERRORS.has(c)) || /\b(locked|archived|too old|piece of history)\b/i.test(msg);
};

async function editItem(s, job, it, text) {
  const sent = text.replace(/\{random\}/g, () => randomText());
  let out;
  for (let tries = 0; ; tries++) {
    out = await reddit(s, 'POST', '/api/editusertext', { api_type: 'json', thing_id: it.id, text: sent, raw_json: 1 }, job);
    const wait = rateLimitWait(out);
    if (!wait || tries >= 5) break;
    rate.slow = Math.min(rate.slow * 2, 8);
    note(job, `Reddit says we're editing too fast — waiting ${Math.ceil(wait / 1000)}s before trying again…`);
    await pause(job, wait);
    note(job, '');
    if (job.cancel) throw cancelError();
  }
  const err = apiErrors(out);
  if (err) throw Object.assign(new Error(err), { permanent: permanentEditError(out, err) });
  const thing = out && out.json && out.json.data && out.json.data.things && out.json.data.things[0];
  const fresh = thing && normalize(thing);
  it.body = fresh ? fresh.body : sent;
  if (fresh) it.raw = { ...it.raw, ...thing.data };
  it.edited = true;
  return sent;
}

async function deleteItem(s, job, it) {
  const out = await reddit(s, 'POST', '/api/del', { id: it.id }, job);
  const err = apiErrors(out);
  if (err) throw new Error(err);
  s.items.delete(it.id);
  job.removed.push(it.id);
}

const labelOf = (it) => `${it.kind} in r/${it.subreddit} (${it.id})`;

async function runAction(s, job, { action, ids, text, delayMs, keep = [], leave = new Set() }) {
  const processed = [];
  const keepSet = new Set(keep.map((k) => String(k).toLowerCase()));
  let sameFailures = 0;
  let lastFailure = '';
  let failure = null;
  job.actionStartedAt = Date.now();
  try {
    for (const id of ids) {
      if (job.cancel) break;
      const it = s.items.get(id);
      let worked = false;
      try {
        if (!it) { job.skipped++; logJob(job, `Skipped ${id}: it's no longer in the scanned list.`); continue; }
        if (keepSet.has(it.subreddit.toLowerCase())) { job.skipped++; logJob(job, `Skipped ${labelOf(it)}: r/${it.subreddit} is in your "Keep subreddits" list.`); continue; }
        if (leave.has(id)) { job.skipped++; job.leftForMedia = (job.leftForMedia || 0) + 1; logJob(job, `Skipped ${labelOf(it)}: its images or videos aren't in the backup.`); continue; }
        const wantsEdit = action === 'edit' || action === 'edit_delete';
        const wantsDelete = action === 'delete' || action === 'edit_delete';
        let sent = null;
        if (wantsEdit) {
          if (!it.isSelf || it.archived) {
            const why = !it.isSelf ? 'only text posts and comments can be edited' : 'Reddit doesn\'t allow editing archived items';
            if (!wantsDelete) { job.skipped++; logJob(job, `Skipped ${labelOf(it)}: ${why}.`); continue; }
          } else {
            try {
              sent = await editItem(s, job, it, text);
              if (!wantsDelete) logJob(job, `Edited ${labelOf(it)}`);
            } catch (e) {
              if (e.cancelled || e.auth || !wantsDelete) throw e;
              // Deleted items can never be edited again, so only delete without the overwrite
              // when Reddit will never allow the edit. Otherwise leave it for another try.
              if (!e.permanent && !e.refused) throw new Error(`not deleted, because overwriting it first didn't work (${e.message}). Run "Edit, then delete" again for it later`);
              logJob(job, `Reddit won't let ${labelOf(it)} be edited (${e.message}) — deleting it without the overwrite.`);
            }
            if (wantsDelete && sent !== null) await pause(job, writeGap(delayMs));
            if (job.cancel) {
              // Stopped between the overwrite and the delete: the overwrite still gets checked.
              if (sent !== null) {
                processed.push({ id, it, sent, deleted: false });
                job.ok++;
                logJob(job, `Edited ${labelOf(it)} (stopped before deleting it)`);
              }
              break;
            }
          }
        }
        if (wantsDelete) {
          await deleteItem(s, job, it);
          logJob(job, `Deleted ${labelOf(it)}`);
        }
        processed.push({ id, it, sent, deleted: wantsDelete });
        job.ok++;
        worked = true;
        sameFailures = 0;
      } catch (e) {
        if (e.cancelled) break;
        job.failed++;
        if (e.auth) throw e; // the login stopped working: stop instead of failing every remaining item
        logJob(job, `FAILED ${it ? labelOf(it) : id}: ${e.message}`);
        sameFailures = e.message === lastFailure ? sameFailures + 1 : 1;
        lastFailure = e.message;
        if (sameFailures >= 5) throw new Error(`The last 5 items all failed the same way, so the rest were left alone: ${e.message}`);
      } finally {
        job.done++;
      }
      if (worked) await pause(job, writeGap(delayMs));
    }
  } catch (e) {
    failure = e;
  }
  // Also after an error: whatever was changed so far gets double-checked.
  if (processed.length) await verifyChanges(s, job, processed);
  if (failure) throw failure;
}

// Ask Reddit whether the edits/deletes really went through, and put back anything that didn't.
async function verifyChanges(s, job, processed) {
  const norm = (x) => String(x || '').replace(/\s+/g, ' ').trim();
  const lookup = async (list, info) => {
    for (let i = 0; i < list.length; i += 100) {
      const batch = list.slice(i, i + 100);
      const data = await reddit(s, 'GET', '/api/info', { id: batch.map((p) => p.id).join(','), raw_json: 1 }, job);
      for (const c of (data && data.data && data.data.children) || []) if (c && c.data) info.set(c.data.name, c);
      job.phase.done = Math.min(i + 100, list.length);
    }
  };
  // Did this change not go through? (Something Reddit no longer returns at all is gone.)
  const notDone = (p, c) => {
    const d = c && c.data;
    if (!d) return false;
    if (p.deleted) return !!(d.author && d.author !== '[deleted]');
    return p.sent !== null && norm(p.it.kind === 'comment' ? d.body : d.selftext) !== norm(p.sent);
  };
  // This check also runs after Stop (it's about one request per 100 items), so a change that
  // silently did nothing is never reported as done.
  job.verifying = true;
  try {
    job.phase = { text: 'Checking with Reddit that the changes went through', done: 0, total: processed.length };
    await sleep(1500);
    const info = new Map();
    await lookup(processed, info);
    let bad = processed.filter((p) => notDone(p, info.get(p.id)));
    if (bad.length) {
      // Reddit sometimes takes a few seconds to show a change everywhere: look once more.
      job.phase = { text: 'Checking a few changes again', done: 0, total: bad.length };
      await pause(job, 5000);
      await lookup(bad, info);
      bad = bad.filter((p) => notDone(p, info.get(p.id)));
    }
    for (const p of bad) {
      const fresh = normalize(info.get(p.id));
      if (fresh) {
        // Reddit's answer here has no post title for comments: keep the one from before.
        if (!fresh.title && p.it.title) { fresh.title = p.it.title; fresh.raw.link_title = p.it.title; }
        s.items.set(fresh.id, fresh);
      }
      logJob(job, p.deleted
        ? `Still on Reddit after deleting: ${labelOf(p.it)} — it's back in the list so you can try again.`
        : `The edit didn't stick for ${labelOf(p.it)}.`);
    }
    job.ok -= bad.length;
    job.failed += bad.length;
    logJob(job, bad.length
      ? `Checked with Reddit: ${bad.length} of ${processed.length} changes did not go through.`
      : `Checked with Reddit: all ${processed.length} changes went through.`);
  } catch (e) {
    if (e.cancelled) return;
    logJob(job, `Couldn't double-check the results with Reddit (${e.message}). You can scan again to see what's left.`);
  } finally {
    job.verifying = false;
    job.phase = null;
  }
}

function startJob(s, type, total, fn) {
  if (s.job && s.job.status === 'running') throw Object.assign(new Error('Please wait — something is already running.'), { status: 409 });
  const job = newJob(s, type, total);
  (async () => {
    try {
      await fn(job);
      job.status = job.cancel ? 'stopped' : 'done';
    } catch (e) {
      if (e.cancelled || job.cancel) {
        job.status = 'stopped';
      } else {
        job.status = 'error';
        job.error = e.message;
        logJob(job, 'ERROR: ' + e.message);
      }
    }
    job.phase = null;
    job.note = '';
    if (type === 'scan') logJob(job, `${job.status === 'done' ? 'Finished' : 'Stopped'}: ${s.items.size} items found.`);
    else if (type !== 'backup') logJob(job, `Finished: ${job.ok} ok, ${job.failed} failed, ${job.skipped} skipped.`);
    job.finishedAt = Date.now();
  })();
  return job;
}

// What the page sees of a job. While polling, the page says what it already has
// (?job=<id>&seq=<log lines seen>&hidden=<lines left out>&removed=<deleted ids seen>) and only
// gets what's new, so checking on a long job stays cheap. After old routine lines were left
// out of the log, it gets the whole log again.
function jobView(j, q = null) {
  if (!j) return null;
  const { cancel, log, removed, aborts, ...rest } = j;
  const same = !!q && q.get('job') === j.id;
  const missing = same && Number(q.get('hidden') || 0) === j.logHidden ? j.logSeq - Number(q.get('seq')) : NaN;
  const lines = Number.isInteger(missing) && missing >= 0 && missing <= log.length ? log.slice(log.length - missing) : log;
  const seen = same ? Number(q.get('removed')) : NaN;
  const from = Number.isInteger(seen) && seen >= 0 && seen <= removed.length ? seen : 0;
  return {
    ...rest,
    cancelling: !!cancel,
    now: Date.now(),
    logFrom: j.logSeq - lines.length,
    log: lines,
    removedFrom: from,
    removed: removed.slice(from),
  };
}

// ---------------------------------------------------------------- routes

async function handleApi(req, res, s, url) {
  const route = `${req.method} ${url.pathname}`;
  const needUser = () => { if (!s.user) throw Object.assign(new Error('Not logged in'), { status: 401 }); };

  if (req.method === 'GET' && url.pathname.startsWith('/api/backups/')) {
    needUser();
    const name = decodeURIComponent(url.pathname.slice('/api/backups/'.length));
    if (!listBackups(s.user.name).some((b) => b.name === name)) return send(res, 404, { error: 'No such backup' });
    const file = path.join(BACKUP_DIR, name);
    const st = fs.statSync(file);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': st.size,
      'Content-Disposition': `attachment; filename="${name}"`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': 'sandbox',
      'Cache-Control': 'no-store',
    });
    return fs.createReadStream(file).pipe(res);
  }

  switch (route) {
    case 'GET /api/status':
      return send(res, 200, {
        configured: !!(CLIENT_ID && CLIENT_SECRET),
        redirectUri: REDIRECT_URI,
        user: s.user ? { name: s.user.name } : null,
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
        setUser(s, await reddit(s, 'GET', '/api/v1/me'));
      } catch (e) {
        s.auth = null;
        throw e;
      }
      return send(res, 200, { ok: true, user: s.user.name });
    }

    case 'POST /api/logout':
      stopJob(s.job);
      s.auth = null; // a job still finishing can't use the login any more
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

    case 'GET /api/backups':
      needUser();
      return send(res, 200, { backups: listBackups(s.user.name) });

    case 'POST /api/backup': {
      needUser();
      const body = await readBody(req);
      const opts = cleanOpts(body.opts);
      if (body.threadUrl !== undefined) {
        const job = startJob(s, 'backup', 0, async (j) => {
          const id = await threadIdFrom(body.threadUrl, j);
          if (!id) throw new Error('That doesn\'t look like a link to a Reddit post. It should look like https://www.reddit.com/r/sub/comments/abc123/title/');
          if (opts.format === 'csv') opts.format = 'html'; // a thread can't be shown in a spreadsheet
          await backupInJob(s, j, [], 'thread-' + id, { ...opts, threads: true }, ['t3_' + id]);
        });
        return send(res, 200, { job: jobView(job) });
      }
      const ids = Array.isArray(body.ids) ? body.ids : null;
      const arr = (ids ? ids.map((id) => s.items.get(id)).filter(Boolean) : [...s.items.values()]).sort((a, b) => b.created - a.created);
      if (!arr.length) throw new Error(ids ? 'Select some items first.' : 'Scan your account first.');
      const job = startJob(s, 'backup', 0, (j) => backupInJob(s, j, arr, ids ? 'selected' : 'all', opts));
      return send(res, 200, { job: jobView(job) });
    }

    case 'POST /api/action': {
      needUser();
      const { action, ids, text, delayMs, keep, opts } = await readBody(req);
      if (!['edit', 'delete', 'edit_delete'].includes(action)) throw new Error('Unknown action');
      if (!Array.isArray(ids) || !ids.length) throw new Error('Select some items first.');
      if (action !== 'delete' && !String(text || '').trim()) throw new Error('Enter replacement text first.');
      if (action !== 'delete' && String(text).replace(/\{random\}/g, 'x'.repeat(24)).length > MAX_TEXT) {
        throw new Error(`The replacement text is too long: Reddit allows at most ${MAX_TEXT.toLocaleString('en-US')} characters in a comment.`);
      }
      const delay = Math.min(Math.max(Number(delayMs) || 0, MIN_WRITE_GAP), 60_000);
      const targets = ids.map((id) => s.items.get(id)).filter(Boolean);
      if (!targets.length) throw new Error('Those items aren\'t in the scanned list any more. Scan again, then pick them.');
      const job = startJob(s, action, ids.length, async (j) => {
        // Safety net: a backup of everything about to be changed is written first.
        const res = await safetyBackup(s, j, targets, action, cleanOpts(opts));
        if (j.cancel) return;
        // Items whose own images or videos couldn't be saved in it are left alone this time.
        const lost = res.lostMedia || [];
        if (lost.length) logJob(j, `Images or videos of ${lost.length === 1 ? '1 item' : `${lost.length} items`} couldn't be saved in the backup (${lost[0].reason}), so ${lost.length === 1 ? 'it is' : 'they are'} left alone. Try again later, or untick "Images & videos" to change ${lost.length === 1 ? 'it' : 'them'} without saving the files.`);
        await runAction(s, j, { action, ids, text: String(text || ''), delayMs: delay, keep: Array.isArray(keep) ? keep : [], leave: new Set(lost.map((x) => x.id)) });
      });
      return send(res, 200, { job: jobView(job) });
    }

    case 'GET /api/job':
      return send(res, 200, { job: jobView(s.job, url.searchParams) });

    case 'POST /api/job/cancel':
      stopJob(s.job);
      return send(res, 200, { ok: true });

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
    if (err) return back(err === 'access_denied' ? 'You chose not to allow access on Reddit.' : `Reddit returned: ${err}`);
    if (!s.oauthState || url.searchParams.get('state') !== s.oauthState) return back('Login state mismatch — please try again');
    s.oauthState = null;
    try {
      s.auth = { mode: 'oauth' };
      applyToken(s, await tokenRequest({ grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: REDIRECT_URI }));
      setUser(s, await reddit(s, 'GET', '/api/v1/me'));
    } catch (e) {
      s.auth = null;
      return back(e.message);
    }
    res.writeHead(302, { Location: '/' });
    return res.end();
  }
  return send(res, 404, 'Not found');
}

// The web app uses the same stylesheet as the extension.
const SHARED = { '/style.css': path.join(__dirname, 'extension', 'app.css') };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  let file = SHARED[url.pathname];
  if (!file) {
    try { file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(rel))); } catch { return send(res, 400, 'Bad request'); }
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, 'Not found');
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, 'Not found');
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
  fs.createReadStream(file).pipe(res);
}

// When the server only listens on this computer, only accept requests addressed to it by that
// name, which stops other websites from reaching it through DNS tricks.
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|::1)$/i.test(HOST);
function hostAllowed(req) {
  if (!LOOPBACK) return true;
  const h = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

const server = http.createServer(async (req, res) => {
  if (!hostAllowed(req)) return send(res, 403, 'Open this app at http://localhost:' + PORT);
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, 'Bad request'); }
  const isApi = url.pathname.startsWith('/api/');
  try {
    if (!isApi && !url.pathname.startsWith('/auth/')) return serveStatic(req, res, url);
    // State-changing API calls must come from this app's own pages.
    if (req.method === 'POST') {
      let from = null;
      try { from = req.headers.origin ? new URL(req.headers.origin).host : req.headers.host; } catch {}
      if (from !== req.headers.host) return send(res, 403, { error: 'Cross-origin request blocked' });
      if (isApi && !/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'Expected JSON' });
    }
    const s = getSession(req, res);
    if (isApi) return await handleApi(req, res, s, url);
    return await handleAuth(req, res, s, url);
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 400, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Reddit History Manager running at http://localhost:${PORT}`);
  if (!CLIENT_ID || !CLIENT_SECRET) console.log('⚠  REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET not set — copy .env.example to .env and fill them in.');
});
