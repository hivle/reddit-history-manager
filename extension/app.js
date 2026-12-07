'use strict';
// Reddit History Manager — Chrome extension app.
// Talks to reddit.com with the browser's own login (cookies + modhash): no server, no API keys.
// backup.js (window.BackupKit) is loaded before this file.

const REDDIT = 'https://www.reddit.com';
const $ = (id) => document.getElementById(id);
const esc = BackupKit.esc;

// ---------------------------------------------------------------- state

let me = null;               // { name, modhash }
let items = new Map();       // id -> item (with raw Reddit data)
let list = [];               // all items, newest first
let filtered = [];
let filteredIds = new Set();
const selected = new Set();
let page = 0;
let scanInfo = null;         // { capped: [...], gaps: [...], deep, partial }
let limitSeen = [];          // lists ('posts', 'comments') in which an earlier scan saw Reddit leave items out
let job = null;
let lastBackupId = null;     // chrome.downloads id of the last backup, for "Show backup file"

// ---------------------------------------------------------------- timers that keep their pace in background tabs

// Chrome throttles timers in hidden tabs (down to about once a minute). Timers in a worker
// are not throttled that way, so every wait goes through timer-worker.js.
const timerWorker = (() => { try { return new Worker('timer-worker.js'); } catch { return null; } })();
const timerCallbacks = new Map();
let timerSeq = 0;
if (timerWorker) {
  timerWorker.onmessage = (e) => {
    const cb = timerCallbacks.get(e.data);
    if (cb) { timerCallbacks.delete(e.data); cb(); }
  };
}

// A timer with a cancel(), so timeouts that are no longer needed don't pile up.
function timer(ms) {
  let id = 0;
  const promise = new Promise((resolve) => {
    if (!timerWorker) { id = setTimeout(resolve, ms); return; }
    id = ++timerSeq;
    timerCallbacks.set(id, resolve);
    timerWorker.postMessage({ id, ms });
  });
  const cancel = () => {
    if (!timerWorker) clearTimeout(id);
    else if (timerCallbacks.delete(id)) timerWorker.postMessage({ clear: id });
  };
  return { promise, cancel };
}

function sleep(ms) {
  return ms > 0 ? timer(ms).promise : Promise.resolve();
}

// Has the user pressed Stop? (Checking with Reddit what was changed still goes ahead after Stop.)
const stopRequested = () => !!(job && job.cancel && !job.verifying);

// A wait that ends early when the user presses Stop.
async function pause(ms) {
  const end = Date.now() + ms;
  while (!stopRequested()) {
    const left = end - Date.now();
    if (left <= 0) return;
    await sleep(Math.min(left, 400));
  }
}

const cancelError = () => Object.assign(new Error('Stopped'), { cancelled: true });
const authError = (status) => Object.assign(new Error(
  `Reddit says you're not logged in (HTTP ${status}). Open reddit.com in this browser, log in, then come back and try again.`), { auth: true });
const accountError = (name) => Object.assign(new Error(
  `This browser is now logged in to Reddit as u/${name}, not u/${me ? me.name : '?'}. Log back in as u/${me ? me.name : '?'} on reddit.com, or reload this page to work with u/${name}.`), { auth: true });
// Reddit's answer to traffic it doesn't trust (VPNs, proxies, some networks): an HTML 403 page.
const BLOCK_PAGE = /blocked by network security|use your developer token/i;
const blockedError = () => Object.assign(new Error(
  'Reddit blocked this request as suspicious ("blocked by network security"). This happens with VPNs, proxies, iCloud Private Relay and some work or school networks. Turn those off for reddit.com or try another network, check that you\'re logged in on reddit.com, then try again.'), { auth: true, blocked: true });
// Reddit shows the same page to anyone who isn't logged in, so when even the login check gets it,
// being logged out is the likelier reason.
const loggedOutError = () => Object.assign(new Error(
  'Reddit isn\'t letting this page in: most likely you\'re not logged in any more. Open reddit.com in this browser, log in, then come back and try again. (If you are logged in there, a VPN, proxy, iCloud Private Relay or a work or school network can cause this too: turn it off for reddit.com or try another network.)'), { auth: true, blocked: true });

// ---------------------------------------------------------------- talking to Reddit

const pacing = {
  nextAt: 0,        // earliest time the next request may start
  lastAt: 0,        // when the last request started
  slow: 1,          // multiplies the pause between changes after rate limiting; eases back to 1
  remaining: null,  // x-ratelimit-remaining: requests left in Reddit's current window
  limit: 0,         // requests allowed per window (remaining + used)
  resetAt: 0,       // when Reddit's rate-limit window resets
};
const MIN_GAP = 120;          // ms between any two requests to Reddit
const MIN_WRITE_GAP = 500;    // ms between two edits/deletes, whatever the pause setting says

function note(msg) {
  if (job && job.note !== msg) { job.note = msg; invalidate('job'); }
}

async function waitForTurn() {
  const now = Date.now();
  let wait = pacing.nextAt - now;
  if (pacing.remaining !== null && pacing.resetAt > now) {
    const left = pacing.resetAt - now;
    if (pacing.remaining < 1) wait = Math.max(wait, left + 500);
    // Once most of Reddit's allowance for this window is used up, spread the rest evenly over
    // the time that's left, so progress slows down a little instead of stopping for minutes.
    else if (pacing.remaining < pacing.limit * 0.25) wait = Math.max(wait, left / pacing.remaining - (now - pacing.lastAt));
  }
  if (wait > 0) {
    if (wait > 2500) note(`Waiting ${Math.ceil(wait / 1000)}s for Reddit's rate limit…`);
    await pause(wait);
    note('');
  }
  pacing.lastAt = Date.now();
  pacing.nextAt = pacing.lastAt + MIN_GAP;
}

function readRateHeaders(h) {
  const rem = parseFloat(h.get('x-ratelimit-remaining'));
  const used = parseFloat(h.get('x-ratelimit-used'));
  const reset = parseFloat(h.get('x-ratelimit-reset'));
  if (!Number.isNaN(rem)) {
    pacing.remaining = rem;
    pacing.limit = Math.max(pacing.limit, rem + (Number.isNaN(used) ? 0 : used));
  }
  if (!Number.isNaN(reset)) pacing.resetAt = Date.now() + reset * 1000;
}

// The pause after each edit/delete: at least half a second, with a little randomness so the
// rhythm doesn't look automated, and longer while Reddit is asking us to slow down.
const writeGap = (delayMs) => (Math.max(delayMs, MIN_WRITE_GAP) + Math.random() * 400) * pacing.slow;

function retryAfterMs(h, attempt) {
  const ra = parseFloat(h.get('retry-after'));
  if (!Number.isNaN(ra)) return Math.max(ra * 1000, 2000);
  const reset = parseFloat(h.get('x-ratelimit-reset'));
  if (!Number.isNaN(reset) && reset > 0) return Math.max(reset * 1000 + 500, 2000);
  return Math.min(5000 * 2 ** attempt, 120000);
}

// fetch with a timeout that also covers reading the answer. read(res, stillAlive) reads the body
// and its result is returned as `body`; calling stillAlive() restarts the countdown, so a big
// download only times out if it stalls. The timer runs in the worker, so it works in background tabs.
// A stoppable request (a download) is broken off as soon as the user presses Stop.
async function http(url, init = {}, timeoutMs = 60000, read = null, stoppable = false) {
  const j = stoppable && job && job.status === 'running' ? job : null;
  if (j && j.cancel) throw cancelError();
  const ctrl = new AbortController();
  let timedOut = false;
  let t = null;
  const stillAlive = () => {
    if (t) t.cancel();
    const mine = timer(timeoutMs);
    t = mine;
    mine.promise.then(() => { if (t === mine) { timedOut = true; ctrl.abort(); } });
  };
  stillAlive();
  if (j) j.downloads.add(ctrl);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const body = read ? await read(res, stillAlive) : undefined;
    return { res, body };
  } catch (e) {
    if (j && j.cancel && !timedOut) throw cancelError();
    if (e && e.keep) throw e;
    throw new Error(timedOut ? 'the request timed out' : (e && e.message) || 'network error');
  } finally {
    t.cancel();
    if (j) j.downloads.delete(ctrl);
  }
}

async function waitUntilOnline() {
  note('No internet connection — waiting for it to come back…');
  while (navigator.onLine === false && !stopRequested()) await sleep(1500);
  note('');
}

// A short, plain description of an answer Reddit wasn't expected to give (never the raw page).
function httpProblem(status, text) {
  if (status >= 500) return `Reddit is having problems right now (HTTP ${status}). Try again in a few minutes.`;
  let detail = '';
  try { const d = JSON.parse(text); detail = String(d.message || d.reason || d.explanation || '').slice(0, 100); } catch {}
  return `Reddit answered HTTP ${status}${detail ? ` (${detail})` : ''}.`;
}

// Is this browser still logged in to the same Reddit account? Returns the fresh login, or
// throws an auth error (logged out / another account). Network problems are passed through.
async function checkLogin(status = 401) {
  const fresh = await fetchMe();
  if (!fresh) throw meBlocked ? loggedOutError() : authError(status);
  if (me && fresh.name.toLowerCase() !== me.name.toLowerCase()) throw accountError(fresh.name);
  me = fresh; // the modhash (Reddit's anti-forgery token) may have changed
  return fresh;
}

// ---------------------------------------------------------------- talking to Reddit through a reddit.com tab

// Some browsers and settings (Brave Shields, strict tracking prevention, some work computers)
// don't let this page use your Reddit login, or Reddit may not trust requests that come from an
// extension page. Requests made inside a reddit.com tab always count as Reddit's own, so when the
// direct way doesn't work, everything goes through such a tab instead: opened in the background,
// and closed again when this page closes (background.js does that). The tab is remembered per app
// tab, so a reloaded app finds it again, and it's only ever closed while it still shows the page
// the app opened in it: if you use that tab for something else, it's left alone.
const ROUTE_URL = REDDIT + '/robots.txt';
// uselessFor: the job in which going through the tab was tried for a refused request and didn't help.
const tabRoute = { on: false, tabId: null, url: null, opening: null, uselessFor: undefined };

// This page's own tab id (null if it can't be told).
const myTab = new Promise((resolve) => {
  try { chrome.tabs.getCurrent((t) => resolve(t ? t.id : null)); } catch { resolve(null); }
});

async function storeRouteTab(info) {
  try {
    const id = await myTab;
    if (id === null || !chrome.storage.session) return;
    if (info) await chrome.storage.session.set({ ['routeTab:' + id]: info });
    else await chrome.storage.session.remove('routeTab:' + id);
  } catch {}
}

async function storedRouteTab() {
  try {
    const id = await myTab;
    if (id === null || !chrome.storage.session) return null;
    return (await chrome.storage.session.get('routeTab:' + id))['routeTab:' + id] || null;
  } catch {
    return null;
  }
}

// The tab, if it still shows the page the app opened in it; null otherwise.
async function ourRouteTab(info) {
  if (!info || info.tabId === null || info.tabId === undefined) return null;
  try {
    const tab = await chrome.tabs.get(info.tabId);
    return tab && tab.url === info.url ? tab : null;
  } catch {
    return null;
  }
}

function forgetRouteTab() {
  tabRoute.tabId = null;
  tabRoute.url = null;
  storeRouteTab(null);
}

// Closes the reddit.com tab, but only if it still shows the page the app opened in it.
async function closeRouteTab() {
  const info = tabRoute.tabId !== null ? { tabId: tabRoute.tabId, url: tabRoute.url } : await storedRouteTab();
  forgetRouteTab();
  const tab = await ourRouteTab(info);
  if (tab) chrome.tabs.remove(tab.id).catch(() => {});
}

function waitForTabLoad(tabId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const t = timer(timeoutMs);
    const finish = (err) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      t.cancel();
      if (err) reject(err); else resolve();
    };
    const onUpdated = (id, info) => { if (id === tabId && info.status === 'complete') finish(); };
    const onRemoved = (id) => { if (id === tabId) finish(new Error('the reddit.com tab was closed')); };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    t.promise.then(() => finish(new Error('the reddit.com tab took too long to open')));
    chrome.tabs.get(tabId).then((tab) => { if (tab.status === 'complete') finish(); }, () => finish(new Error('the reddit.com tab was closed')));
  });
}

// The background reddit.com tab, opened (again) if needed.
async function routeTab() {
  if (tabRoute.opening) return tabRoute.opening;
  if (tabRoute.tabId === null) {
    const stored = await storedRouteTab(); // left open by this tab's app before it was reloaded
    if (stored && tabRoute.tabId === null && !tabRoute.opening) { tabRoute.tabId = stored.tabId; tabRoute.url = stored.url; }
  }
  if (tabRoute.tabId !== null && !tabRoute.opening) {
    const tab = await ourRouteTab({ tabId: tabRoute.tabId, url: tabRoute.url });
    if (tab) {
      if (tab.status !== 'complete') await waitForTabLoad(tab.id);
      return tab.id;
    }
    if (!tabRoute.opening) forgetRouteTab(); // closed, or now used for something else: leave it alone
  }
  if (!tabRoute.opening) {
    tabRoute.opening = (async () => {
      const tab = await chrome.tabs.create({ url: ROUTE_URL, active: false });
      tabRoute.tabId = tab.id;
      tabRoute.url = ROUTE_URL;
      await storeRouteTab({ tabId: tab.id, url: ROUTE_URL });
      chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
      await waitForTabLoad(tab.id);
      const loaded = await chrome.tabs.get(tab.id);
      if (loaded.url && loaded.url !== ROUTE_URL) { // Reddit sent it on somewhere else
        tabRoute.url = loaded.url;
        await storeRouteTab({ tabId: tab.id, url: loaded.url });
      }
      return tab.id;
    })().finally(() => { tabRoute.opening = null; });
  }
  return tabRoute.opening;
}

// One request made from inside the reddit.com tab. Answers like http(url, init, …, r => r.text()).
async function httpViaTab(url, init, timeoutMs = 60000) {
  const tabId = await routeTab();
  const run = chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    args: [String(url), init.method || 'GET', init.headers || {}, init.body === undefined ? null : String(init.body)],
    func: async (u, m, h, b) => {
      try {
        const r = await fetch(u, { method: m, headers: h, body: b, credentials: 'same-origin', cache: 'no-store' });
        const keep = ['x-ratelimit-remaining', 'x-ratelimit-used', 'x-ratelimit-reset', 'retry-after', 'content-type'];
        return { status: r.status, url: r.url, headers: keep.map((k) => [k, r.headers.get(k)]).filter((kv) => kv[1] !== null), text: await r.text() };
      } catch (e) {
        return { error: String((e && e.message) || e) };
      }
    },
  });
  const t = timer(timeoutMs);
  let out;
  try {
    const results = await Promise.race([run, t.promise.then(() => { throw new Error('the request timed out'); })]);
    out = results && results[0] && results[0].result;
  } catch (e) {
    // The tab was closed, went to another site, or hangs: start with a fresh one next time.
    closeRouteTab();
    throw new Error((e && e.message) || 'the reddit.com tab didn\'t answer');
  } finally {
    t.cancel();
  }
  if (!out) { closeRouteTab(); throw new Error('the reddit.com tab didn\'t answer'); }
  if (out.error) throw new Error(out.error);
  return { res: { status: out.status, ok: out.status >= 200 && out.status < 300, url: out.url, headers: new Headers(out.headers) }, body: out.text };
}

function announceTabRoute() {
  const msg = 'Your browser doesn\'t let this page use your Reddit login directly, so it now talks to Reddit through a reddit.com tab in the background. Leave that tab open; it closes when you close this page.';
  if (job && job.status === 'running') logJob(msg); else showAlert(msg, true);
}

// Can a reddit.com tab use the login where this page couldn't? If so, all requests go through
// it from now on. Otherwise the tab is closed again. quiet: don't tell the user yet; the caller
// does that once a request through the tab has actually worked.
async function tryTabRoute(quiet = false) {
  if (tabRoute.on || !(chrome.scripting && chrome.tabs)) return false;
  try {
    const { res, body } = await httpViaTab(REDDIT + '/api/me.json?raw_json=1', { method: 'GET', headers: { Accept: 'application/json' } }, 30000);
    const d = res.ok ? (JSON.parse(body) || {}).data : null;
    if (d && d.name && d.modhash && !(me && d.name.toLowerCase() !== me.name.toLowerCase())) {
      tabRoute.on = true;
      if (me) me.modhash = d.modhash;
      if (!quiet) announceTabRoute();
      return true;
    }
  } catch {}
  closeRouteTab();
  return false;
}

// Reddit answers a change made without a login with HTTP 200 and the error USER_REQUIRED ("Please
// log in to do that"), not with an error status: {"json": {"errors": [["USER_REQUIRED", …]]}}, or
// without api_type=json, {"jquery": […".error.USER_REQUIRED"…], "success": false}.
const needsLogin = (out) => !!out && typeof out === 'object' && (
  ((out.json && out.json.errors) || []).some((e) => Array.isArray(e) && e[0] === 'USER_REQUIRED')
  || (out.success === false && /\.error\.USER_REQUIRED\b/.test(JSON.stringify(out.jquery || ''))));

async function reddit(method, path, params = {}) {
  let loginChecked = false;
  let triedTab = false;
  // Set while this call has just switched to the reddit.com tab and it isn't clear yet whether
  // that helps. If the call ends any other way (Stop, a network or server problem...), the tab
  // isn't kept on unasked (see finally).
  let switchedHere = false;
  try {
    for (let attempt = 0; ; attempt++) {
      if (stopRequested()) throw cancelError();
      await waitForTurn();
      if (stopRequested()) throw cancelError();

      const url = new URL(REDDIT + path);
      const init = { method, credentials: 'include', cache: 'no-store', headers: { Accept: 'application/json' } };
      if (method === 'GET') {
        for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
      } else {
        init.body = new URLSearchParams({ ...params, uh: (me && me.modhash) || '' });
        init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
        if (me && me.modhash) init.headers['X-Modhash'] = me.modhash;
      }

      let res;
      let text;
      try {
        ({ res, body: text } = tabRoute.on ? await httpViaTab(url, init) : await http(url, init, 60000, (r) => r.text()));
      } catch (e) {
        if (stopRequested()) throw cancelError();
        const inJob = !!(job && job.status === 'running');
        // After Stop, the final check with Reddit gets one more try, but doesn't wait for long.
        const stopping = !!(job && job.cancel);
        if (navigator.onLine === false) {
          if (!inJob) throw new Error('No internet connection. Connect, then click Retry.');
          if (stopping) throw new Error('no internet connection');
          await waitUntilOnline();
          attempt--;
          continue;
        }
        if (attempt < (stopping ? 1 : inJob ? 6 : 1)) {
          const s = Math.min(2 ** (attempt + 1), 60);
          note(`Connection problem (${e.message}) — trying again in ${s}s…`);
          await pause(s * 1000);
          note('');
          continue;
        }
        throw new Error(`Could not reach reddit.com (${e.message}). Check your internet connection, then try again.`);
      }

      readRateHeaders(res.headers);
      const stopping = !!(job && job.cancel);
      if (res.status === 429) {
        if (attempt >= (stopping ? 2 : 8)) throw new Error('Reddit keeps asking us to slow down. Wait a few minutes, then try again with a longer pause between changes.');
        const wait = retryAfterMs(res.headers, attempt);
        pacing.slow = Math.min(pacing.slow * 2, 8);
        pacing.nextAt = Date.now() + wait;
        note(`Reddit asked us to slow down — waiting ${Math.ceil(wait / 1000)}s…`);
        continue;
      }
      if (res.status >= 500 && attempt < (stopping ? 1 : 5)) {
        const s = 2 ** (attempt + 1);
        note(`Reddit had a hiccup (HTTP ${res.status}) — trying again in ${s}s…`);
        await pause(s * 1000);
        note('');
        continue;
      }
      const blockPage = (!res.ok || /^\s*</.test(text || '')) && BLOCK_PAGE.test(text || '');
      // A change Reddit turned down with HTTP 200 because it doesn't see a login counts as refused.
      let answer;
      if (method === 'POST' && res.ok && text) { try { answer = JSON.parse(text); } catch {} }
      const loginNeeded = needsLogin(answer);
      if (blockPage || res.status === 401 || res.status === 403 || loginNeeded) {
        if (path === '/api/me.json') throw blockPage ? blockedError() : authError(res.status); // fetchMe makes sense of these
        // Logged out, switched accounts, or just not allowed? Ask Reddit who we are. (Reddit shows
        // its "blocked" page to visitors who aren't logged in, too. And if only this page has lost
        // the login, checking it switches to going through a reddit.com tab.)
        if (!loginChecked) {
          loginChecked = true;
          const wasOn = tabRoute.on;
          await checkLogin(loginNeeded ? 401 : res.status);
          if (tabRoute.on !== wasOn || (method === 'POST' && !blockPage)) continue; // try again: through the tab, or with the fresh modhash
        }
        // Still refused, although logged in: maybe only requests from this page are. Try once from
        // a reddit.com tab; not again in this job if that didn't help before.
        if ((blockPage || method === 'POST') && !triedTab && !tabRoute.on && tabRoute.uselessFor !== job) {
          triedTab = true;
          if (await tryTabRoute(true)) { switchedHere = true; continue; }
        }
        if (blockPage) throw blockedError(); // (finally turns the tab off again if it didn't help)
        throw Object.assign(new Error(method === 'POST'
          ? `Reddit refused this change (${loginNeeded ? 'it says to log in first' : `HTTP ${res.status}`}), although you're still logged in as u/${me.name}.`
          : `Reddit refused access (HTTP ${res.status}). It may be private, quarantined or removed.`), { refused: true });
      }

      if (!res.ok) throw new Error(httpProblem(res.status, text));
      let out = answer;
      if (out === undefined && text) {
        try {
          out = JSON.parse(text);
        } catch {
          throw new Error(/<html|<!doctype/i.test(text)
            ? 'Reddit sent a web page instead of data — you may have been logged out. Open reddit.com, log in, then try again.'
            : `Reddit sent an unexpected answer for ${path}`);
        }
      }
      if (switchedHere) { switchedHere = false; announceTabRoute(); } // the tab got through where this page couldn't
      if (pacing.slow > 1) pacing.slow = Math.max(1, pacing.slow * 0.9);
      return out === undefined ? {} : out;
    }
  } finally {
    if (switchedHere) { // the tab didn't help, or it never got the chance: go back to the direct way
      tabRoute.on = false;
      tabRoute.uselessFor = job;
      closeRouteTab();
    }
  }
}

// Who is logged in to Reddit in this browser? null if nobody is. Reddit refuses the question
// outright (401/403, or its "blocked by network security" page) when nobody is logged in; that
// page can also mean Reddit distrusts the network, so meBlocked is set after it, for the message.
let meBlocked = false;
async function fetchMe() {
  let d = null;
  let failure = null;
  try {
    const data = await reddit('GET', '/api/me.json', { raw_json: 1 });
    d = data && data.data;
  } catch (e) {
    if (e.cancelled || !e.auth) throw e; // a network problem: say so, rather than "log in"
    failure = e;
  }
  // No login here (or no modhash, which every change needs)? The browser may only be keeping it
  // from this page: ask from inside a reddit.com tab before saying you're logged out. Not again
  // during a job in which that already didn't work (the job ends because of it, and the check of
  // its results would only open and close the tab once more).
  const inJob = !!(job && job.status === 'running');
  if (!(d && d.name && d.modhash) && !tabRoute.on && !(inJob && tabRoute.uselessFor === job)) {
    if (await tryTabRoute()) return fetchMe();
    if (inJob) tabRoute.uselessFor = job;
  }
  meBlocked = !!(failure && failure.blocked);
  return !failure && d && d.name ? { name: d.name, modhash: d.modhash || '' } : null;
}

const MAX_MEDIA_FILE = 200 * 1024 * 1024;

// Downloads one image/video for a backup. Gives up on files over 200 MB, and on links that lead
// to web pages or are gone (marked gone: the file doesn't exist any more). Network problems and
// server errors get two more tries; without internet it waits for the connection to come back.
// Pressing Stop breaks off the download.
async function fetchMedia(url) {
  const giveUp = (msg, gone = true) => Object.assign(new Error(msg), { keep: true, gone });
  const read = async (res, stillAlive) => {
    if (!res.ok) throw (res.status >= 500 || res.status === 429 ? new Error(`HTTP ${res.status}`) : giveUp(`HTTP ${res.status}`));
    const len = Number(res.headers.get('content-length'));
    if (len > MAX_MEDIA_FILE) throw giveUp(`too large (${BackupKit.fmtBytes(len)})`, false);
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (/^text\/html/.test(type)) throw giveUp('the link points to a web page, not a file');
    if (/^https:\/\/i\.imgur\.com\/removed\.png/.test(res.url)) throw giveUp('it was removed from Imgur');
    if (!res.body || !res.body.getReader) return { buf: new Uint8Array(await res.arrayBuffer()), type };
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      if (job && job.cancel) { reader.cancel().catch(() => {}); throw cancelError(); }
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_MEDIA_FILE) { reader.cancel().catch(() => {}); throw giveUp(`too large (over ${BackupKit.fmtBytes(MAX_MEDIA_FILE)})`, false); }
      chunks.push(value);
      stillAlive();
    }
    const buf = new Uint8Array(size);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }
    return { buf, type };
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return (await http(url, { credentials: 'omit', referrerPolicy: 'no-referrer' }, 60000, read, true)).body;
    } catch (e) {
      if (e.cancelled || (job && job.cancel)) throw e.cancelled ? e : cancelError();
      if (e.keep) throw e;
      if (navigator.onLine === false && job && job.status === 'running') {
        await waitUntilOnline();
        if (job && job.cancel) throw cancelError();
        attempt--;
        continue;
      }
      if (attempt >= 2) throw e;
      await pause(attempt === 0 ? 2000 : 6000);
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
    permalink: d.permalink ? REDDIT + d.permalink : '',
    score: Number(d.score) || 0,
    created: Number(d.created_utc) || 0,
    edited: d.edited || false,
    isSelf: isComment ? true : !!d.is_self,
    archived: !!d.archived,
    raw: d,
  };
}

// ---------------------------------------------------------------- saving files

async function saveFile(filename, blob) {
  const url = URL.createObjectURL(blob);
  try {
    if (!(chrome.downloads && chrome.downloads.download)) {
      const a = Object.assign(document.createElement('a'), { href: url, download: filename });
      document.body.appendChild(a); a.click(); a.remove();
      await sleep(3000);
      return null;
    }
    const id = await chrome.downloads.download({ url, filename: `reddit-backups/${filename}`, saveAs: false, conflictAction: 'uniquify' });
    // Wait until the file is really on disk: a safety backup must exist before anything is deleted.
    for (;;) {
      const [d] = await chrome.downloads.search({ id });
      if (!d) throw new Error('the download was removed before it finished');
      if (d.state === 'complete') return id;
      if (d.state === 'interrupted') {
        if (d.error === 'USER_CANCELED') throw Object.assign(new Error('Saving the backup file was cancelled'), { userCancelled: true });
        throw new Error(`Chrome could not save the file (${d.error || 'interrupted'})`);
      }
      await sleep(250);
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------------------------------------------------------------- backups

function backupFormat() {
  const el = document.querySelector('input[name="bkFormat"]:checked');
  return el ? el.value : 'html';
}

const backupOpts = () => ({
  format: backupFormat(),
  media: $('bkMedia').checked,
  contextMedia: $('bkMedia').checked && $('bkCtxMedia').checked,
  context: $('bkContext').checked,
  threads: $('bkThreads').checked,
});

const FORMAT_NAMES = { html: 'web page', zip: 'ZIP archive', csv: 'spreadsheet', json: 'data file' };

// Runs a backup inside the current job and saves it to Downloads/reddit-backups/.
async function backupInJob(j, arr, label, opts, extraThreads = []) {
  const res = await BackupKit.buildBackup({
    items: arr, label, opts, extraThreads,
    deps: { reddit, fetchMedia, user: me.name, isCancelled: () => !!j.cancel },
    progress: (text, done, total) => { j.phase = { text, done, total }; invalidate('job'); },
  });
  j.phase = { text: 'Saving the file to your Downloads folder', done: 0, total: 1 };
  invalidate('job');
  lastBackupId = await saveFile(res.filename, res.blob);
  j.phase = null;
  const extras = [
    res.mediaCount ? `${res.mediaCount} images/videos (${BackupKit.fmtBytes(res.mediaBytes)})` : '',
    res.threadCount ? `${res.threadCount} threads` : '',
  ].filter(Boolean).join(', ');
  logJob(`Saved ${FORMAT_NAMES[res.format]} backup: Downloads/reddit-backups/${res.filename} — ${res.itemCount} items${extras ? ', ' + extras : ''}.`);
  for (const w of res.warnings) logJob('Note: ' + w);
  return res;
}

// The automatic backup before edits/deletes. If the full backup can't be made (for example
// Reddit won't give the extra details), a basic one is made from the scanned data instead,
// which needs no network. If even that can't be saved, the job stops before changing anything.
// Returns the backup's result; its lostMedia lists the items ({ id, reason }) whose own images or
// videos were wanted in the backup but aren't in it.
async function safetyBackup(j, arr, action) {
  const opts = backupOpts();
  try {
    return await backupInJob(j, arr, action, opts);
  } catch (e) {
    if (e.cancelled || j.cancel) throw cancelError();
    if (e.userCancelled || e.auth || (!opts.media && !opts.context && !opts.threads)) throw e;
    logJob(`The full backup didn't work (${e.message}). Saving a basic backup from the scanned data instead…`);
    const res = await backupInJob(j, arr, action, { format: opts.format, media: false, context: false, threads: false });
    // The basic backup has no images or videos, so items that have some aren't fully backed up.
    res.lostMedia = opts.media && (opts.format === 'html' || opts.format === 'zip')
      ? arr.filter((it) => BackupKit.downloadable(it.raw).length).map((it) => ({ id: it.id, reason: 'the full backup didn\'t work' }))
      : [];
    return res;
  }
}

// Asks what to do with items whose images or videos couldn't be saved: 'skip' (leave them
// alone, the default), 'anyway' (change them too) or 'stop'.
function askAboutLostMedia(lost) {
  return new Promise((resolve) => {
    const n = lost.length;
    const dlg = $('lostDlg');
    $('lBody').textContent = `${n === 1 ? '1 of the items you picked has' : `${n} of the items you picked have`} images or videos that couldn't be saved in the backup (${n > 1 ? 'for example: ' : ''}${lost[0].reason}). `
      + `If you change ${n === 1 ? 'it' : 'them'} now, those files may be lost for good. You can try again later, or untick "Images & videos" to go ahead without them.`;
    $('lSkip').textContent = n === 1 ? 'Leave that one alone' : `Leave those ${n} alone`;
    note('Waiting for your answer…');
    dlg.returnValue = '';
    dlg.onclose = () => { note(''); resolve(dlg.returnValue || 'stop'); };
    dlg.showModal();
  });
}

// ---------------------------------------------------------------- jobs

const JOB_NAMES = { backup: 'Backing up', scan: 'Scanning', import: 'Adding your data export', edit: 'Editing', delete: 'Deleting', edit_delete: 'Editing & deleting' };

// Lines that only report one routine step; when the log gets long, these go first, so the
// backup's file name, its notes, failures and errors stay visible however long the job runs.
const ROUTINE_LINE = /^\[[^\]]*\] (Deleted |Edited |Skipped |Posts, |Comments, )/;
const LOG_MAX = 2000;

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

function logJob(msg) {
  if (!job) return;
  job.logSeq = (job.logSeq || 0) + 1;
  job.log.push(`[${new Date().toLocaleTimeString()}] ${msg}`);
  job.logHidden = (job.logHidden || 0) + trimLog(job.log, LOG_MAX);
  invalidate('job');
}

// While a job runs, this tab holds a lock: that keeps Chrome from freezing the tab, and it tells
// other tabs of this app that a job is running (two at once would get in each other's way).
let releaseLock = null;
const JOB_LOCK = 'reddit-history-manager-job';

// Takes the lock; false if another tab of the app holds it.
function takeJobLock() {
  if (releaseLock) return Promise.resolve(true);
  return new Promise((resolve) => {
    try {
      if (!navigator.locks) { resolve(true); return; }
      navigator.locks.request(JOB_LOCK, { ifAvailable: true }, (lock) => {
        if (!lock) { resolve(false); return null; }
        const held = new Promise((r) => { releaseLock = r; });
        resolve(true);
        return held;
      }).catch(() => resolve(true));
    } catch {
      resolve(true);
    }
  });
}

// Keep Chrome from discarding this tab while a job runs; let go of the lock afterwards.
function keepAlive(on) {
  myTab.then((id) => { if (id !== null) chrome.tabs.update(id, { autoDiscardable: !on }).catch(() => {}); });
  if (!on && releaseLock) {
    releaseLock();
    releaseLock = null;
  }
}

let jobStarting = false;
async function runJob(type, total, fn) {
  if ((job && job.status === 'running') || jobStarting) { showAlert('Please wait — something is already running.'); return; }
  jobStarting = true;
  try {
    if (!(await takeJobLock())) {
      showAlert('Reddit History Manager is already busy in another tab. Let it finish there (or stop it there), then try again.');
      return;
    }
  } finally {
    jobStarting = false;
  }
  job = {
    type, status: 'running', total, done: 0, ok: 0, failed: 0, skipped: 0, found: 0,
    log: [], cancel: false, note: '', phase: null, startedAt: Date.now(),
    downloads: new Set(), // AbortControllers of the downloads in progress (Stop breaks them off)
  };
  lastBackupId = null;
  keepAlive(true);
  invalidate('job');
  try {
    await checkLogin(); // still logged in, and still as the same account?
    await fn(job);
    job.status = job.cancel ? 'stopped' : 'done';
  } catch (e) {
    if (e.cancelled || job.cancel) {
      job.status = 'stopped';
    } else {
      job.status = 'error';
      job.error = e.message;
      logJob('ERROR: ' + e.message);
    }
  } finally {
    keepAlive(false);
  }
  job.phase = null;
  job.note = '';
  const j = job;
  if (type === 'scan' || type === 'import') {
    logJob(`${j.status === 'done' ? 'Finished' : 'Stopped'}: ${items.size} items ${type === 'scan' ? 'found' : 'in the list'}.`);
  } else if (type !== 'backup') {
    logJob(`Finished: ${j.ok} ok, ${j.failed} failed, ${j.skipped} skipped.`);
  }
  invalidate('list');

  if (j.status === 'error') {
    const changed = type === 'scan' || type === 'import' || type === 'backup' ? '' : j.ok ? ` ${j.ok} item(s) were changed before this happened.` : ' Nothing was changed.';
    showAlert(`Stopped: ${j.error}${/[.!?]$/.test(j.error) ? '' : '.'}${changed}`);
  } else if (type === 'scan') {
    showAlert(j.status === 'done' ? `Scan complete: ${items.size} items found.` : `Scan stopped early: ${items.size} items found so far.`, j.status === 'done');
  } else if (type === 'import') {
    showAlert(j.status === 'done' ? `Data export added: ${j.found} more items in the list (${items.size} in total).` : `Stopped: ${j.found} items from your data export were added so far.`, j.status === 'done');
  } else if (type === 'backup') {
    showAlert(j.status === 'done' ? 'Backup saved to Downloads/reddit-backups/.' : 'Backup stopped — nothing was saved.', j.status === 'done');
  } else {
    const verb = j.status === 'stopped' ? 'Stopped' : 'Done';
    showAlert(`${verb}: ${j.ok} ok, ${j.failed} failed, ${j.skipped} skipped.${j.failed ? ' Details are in the log below.' : ''}`, j.failed === 0);
  }
}

async function runScan(j, { posts, comments, deep }) {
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
  j.total = sources.length;
  const found = new Map();
  const capped = new Set();
  const gaps = new Set(); // lists where other sort orders found items the newest-first one didn't have
  let gapItems = 0;
  items = found;          // the table fills in while scanning
  scanInfo = { capped: [], deep, partial: true };

  const listing = async (src, sort, t) => {
    let after = null;
    let pages = 0;
    let listed = 0;
    let oldest = Infinity;
    const before = found.size;
    do {
      if (j.cancel) break;
      const data = await reddit('GET', `/user/${encodeURIComponent(me.name)}/${src}.json`, { limit: 100, sort, t, after, raw_json: 1 });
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
      j.found = found.size;
      invalidate('list');
    } while (after && pages < 12);
    j.done++;
    j.ok++;
    logJob(`${src === 'submitted' ? 'Posts' : 'Comments'}, ${sort}${t ? ' (' + t + ')' : ''}: ${listed} listed, ${found.size - before} new — ${found.size} total`);
    return { listed, oldest };
  };

  // While a list's other sort orders are walked: which list, and how many items were found before.
  let extraFor = null;
  let extraFrom = 0;
  const noteGaps = async () => {
    if (extraFor && found.size > extraFrom && !capped.has(extraFor)) {
      gaps.add(extraFor);
      gapItems += found.size - extraFrom;
      await rememberLimit([extraFor]);
    }
    extraFor = null;
  };

  let complete = false;
  try {
    for (const [src, label] of sources) {
      if (j.cancel) break;
      const { listed, oldest } = await listing(src, 'new');
      if (listed >= 900) { capped.add(label); await rememberLimit([label]); }
      if (!deep) continue;
      // "Top of the past week" etc. can only add something if that period reaches further back
      // than the newest-first listing did.
      const reachedDays = oldest === Infinity ? 0 : (Date.now() / 1000 - oldest) / 86400;
      const sorts = extraSorts.filter(([, t]) => !WINDOW_DAYS[t] || WINDOW_DAYS[t] > reachedDays);
      j.total += sorts.length;
      extraFor = label;
      extraFrom = found.size;
      for (const [sort, t] of sorts) {
        if (j.cancel) break;
        await listing(src, sort, t);
      }
      await noteGaps();
    }
    // Reddit's lists leave out older items, so the ones from your data export are looked up directly.
    const extra = [...exportIds].filter((id) => !found.has(id) && (id.startsWith('t3_') ? posts : comments));
    if (extra.length && !j.cancel) {
      const r = await lookupMine(j, extra, 'Looking up the items from your data export');
      for (const it of r.mine) found.set(it.id, it);
      j.found = found.size;
      if (r.deleted.length || r.others.length) {
        for (const id of [...r.deleted, ...r.others]) exportIds.delete(id);
        await saveExportIds();
      }
      logJob(`Items from your data export: ${r.mine.length} found` + (r.deleted.length ? `, ${r.deleted.length} deleted since` : '')
        + (r.missing.length ? `, ${r.missing.length} not found on Reddit` : '') + ` — ${found.size} total`);
      invalidate('list');
      if (r.error) throw r.error; // what was found so far stays in the list, marked as incomplete
    }
    complete = !j.cancel;
  } finally {
    // After Stop or a problem too, what was seen of Reddit's limits is kept: for the note above the
    // list, and remembered for later scans.
    await noteGaps();
    scanInfo = { capped: [...capped], gaps: [...gaps], deep, partial: !complete };
    await rememberLimit([...capped, ...gaps]);
    // Reddit leaving items out while nothing from your data export is left is new: the export
    // doesn't account for those items.
    const seen = [...capped, ...gaps];
    if (!exportIds.size && seen.some((l) => exportDone.has(l))) {
      for (const l of seen) exportDone.delete(l);
      await saveExportIds();
    }
  }
  if (capped.size && !exportIds.size) logJob(`Reddit's 1000-item listing limit was reached for your ${[...capped].join(' and ')} — some older items may not be listed yet.`);
  if (gaps.size && !exportIds.size) logJob(`Reddit's newest-first list of your ${[...gaps].join(' and ')} left out ${gapItems} older items that deep scan found (Reddit doesn't fill the gaps left by deleted items) — a few more may be missing.`);
  const earlier = notCovered(limitSeen.filter((l) => !capped.has(l) && !gaps.has(l) && sources.some(([, label]) => label === l)));
  if (earlier.length) logJob(`An earlier scan saw Reddit's lists leave out some of your ${earlier.join(' and ')}, and Reddit doesn't list those again after newer ones are deleted — some may not be listed here.`);
}

// ---------------------------------------------------------------- your Reddit data export

// Ids (t1_…/t3_…) from your data export, minus the ones found deleted since. Reddit's own lists
// stop at about 1000 items, so these are looked up directly on every scan. Kept per account.
let exportIds = new Set();
// The kinds of item ('posts', 'comments') that a finished look-up of your data export covered.
let exportDone = new Set();
const exportKey = () => 'exportIds:' + me.name.toLowerCase();
const exportDoneKey = () => 'exportDone:' + me.name.toLowerCase();

// Of these kinds of item ('posts', 'comments'), the ones your data export doesn't account for.
// While it still has items, it's taken to cover everything. Once everything in it has been
// deleted, the kinds a finished look-up of it covered still count, so the notes that some items
// may be missing don't come back. (A scan that sees Reddit leave items out after that undoes it.)
const notCovered = (labels) => (exportIds.size ? [] : [...labels].filter((l) => !exportDone.has(l)));

async function loadExportIds() {
  exportIds = new Set();
  exportDone = new Set();
  limitSeen = [];
  try {
    const got = await chrome.storage.local.get([exportKey(), exportDoneKey(), limitKey()]);
    for (const id of got[exportKey()] || []) exportIds.add(id);
    // (Versions before 1.3 didn't keep this: an export added with one counts as looked up in full.)
    const done = got[exportDoneKey()] || [...exportIds].map((id) => (id.startsWith('t3_') ? 'posts' : 'comments'));
    exportDone = new Set(done);
    limitSeen = got[limitKey()] || [];
  } catch {}
  if (exportIds.size) $('importBox').open = true;
  renderExportNote();
}

// Once Reddit has been seen leaving items out of an account's lists, that's remembered: after
// you delete what the lists showed, they look short or empty, though older items remain.
const limitKey = () => 'limitSeen:' + me.name.toLowerCase();
async function rememberLimit(labels) {
  const all = [...new Set([...limitSeen, ...labels])];
  if (all.length === limitSeen.length) return;
  limitSeen = all;
  try { await chrome.storage.local.set({ [limitKey()]: all }); } catch {}
}

async function saveExportIds() {
  try {
    if (exportIds.size) await chrome.storage.local.set({ [exportKey()]: [...exportIds], [exportDoneKey()]: [...exportDone] });
    else {
      await chrome.storage.local.remove(exportKey());
      if (exportDone.size) await chrome.storage.local.set({ [exportDoneKey()]: [...exportDone] });
      else await chrome.storage.local.remove(exportDoneKey());
    }
  } catch (e) {
    const msg = `Your data export couldn't be remembered for next time (${(e && e.message) || 'storage error'}). It's used until you close this page; add it again after that.`;
    if (job && job.status === 'running') logJob(msg); else showAlert(msg);
  }
  renderExportNote();
}

function renderExportNote() {
  $('exportNote').classList.toggle('hidden', !exportIds.size);
  $('exportText').textContent = `Your data export is remembered: its ${exportIds.size.toLocaleString('en-US')} items are looked up again on every scan.`;
}

// Looks items up on Reddit by id, 100 per request. Sorts them into the ones that are still
// yours (with fresh details), deleted ones, ones Reddit doesn't return, and anyone else's.
// Stops early, with what it has, when the job is stopped. If something goes wrong part-way, it
// also returns what it has, with the problem in `error`, so nothing already looked up is lost.
async function lookupMine(j, ids, text) {
  const out = { mine: [], deleted: [], missing: [], others: [], checked: 0, error: null };
  const myName = me.name.toLowerCase();
  j.phase = { text, done: 0, total: ids.length };
  invalidate('job');
  try {
    for (let i = 0; i < ids.length && !j.cancel; i += 100) {
      const batch = ids.slice(i, i + 100);
      const data = await reddit('GET', '/api/info.json', { id: batch.join(','), raw_json: 1 });
      const seen = new Set();
      for (const c of (data && data.data && data.data.children) || []) {
        const it = normalize(c);
        if (!it || !batch.includes(it.id)) continue;
        seen.add(it.id);
        const author = String(c.data.author || '').toLowerCase();
        if (author === myName) out.mine.push(it);
        else if (!author || author === '[deleted]') out.deleted.push(it.id);
        else out.others.push(it.id);
      }
      for (const id of batch) if (!seen.has(id)) out.missing.push(id);
      out.checked = Math.min(i + 100, ids.length);
      j.phase.done = out.checked;
      invalidate('job');
    }
  } catch (e) {
    if (!e.cancelled) out.error = e;
  }
  if (!out.error) await fillPostTitles(j, out.mine);
  j.phase = null;
  return out;
}

// Comments looked up by id come without the title of the post they're on (only listings have
// it). This looks those posts up, 100 per request, and fills the titles in. They're only there
// to make the list and the backup easier to read, so a problem here is passed over.
async function fillPostTitles(j, list) {
  const need = list.filter((it) => it.kind === 'comment' && !it.title && it.raw && it.raw.link_id);
  const linkIds = [...new Set(need.map((it) => it.raw.link_id))];
  if (!linkIds.length) return;
  j.phase = { text: 'Getting the titles of the posts you commented on', done: 0, total: linkIds.length };
  invalidate('job');
  const titles = new Map();
  try {
    for (let i = 0; i < linkIds.length && !j.cancel; i += 100) {
      const data = await reddit('GET', '/api/info.json', { id: linkIds.slice(i, i + 100).join(','), raw_json: 1 });
      for (const c of (data && data.data && data.data.children) || []) if (c && c.data && c.data.title) titles.set(c.data.name, c.data.title);
      j.phase.done = Math.min(i + 100, linkIds.length);
      invalidate('job');
    }
  } catch {}
  for (const it of need) {
    const t = titles.get(it.raw.link_id);
    if (t) { it.title = t; it.raw.link_title = t; }
  }
}

async function runImport(j, files) {
  j.phase = { text: 'Reading your data export', done: 0, total: 1 };
  invalidate('job');
  const exp = await ExportKit.readExport(files);
  j.phase = null;
  if (!exp.read.length) {
    throw new Error('That doesn\'t look like a Reddit data export: there is no posts.csv or comments.csv in it. Pick the .zip file from Reddit\'s email (no need to unzip it), or the posts.csv and comments.csv files inside it.');
  }
  logJob(`Read ${exp.read.join(', ')}: ${exp.posts.length} posts and ${exp.comments.length} comments.`);
  const ids = [...exp.posts.map((id) => 't3_' + id), ...exp.comments.map((id) => 't1_' + id)];
  if (!ids.length) return;
  const r = await lookupMine(j, ids, 'Looking up your items on Reddit');
  let added = 0;
  for (const it of r.mine) {
    const old = items.get(it.id);
    if (!old) added++;
    // A comment looked up by id comes without its post's title, which isn't filled in after Stop
    // or a problem: keep the one the list has.
    else if (!it.title && old.title) { it.title = old.title; it.raw.link_title = old.title; }
    items.set(it.id, it);
  }
  j.found = added;
  // Remember what was checked, except what is deleted already or turned out not to be yours.
  // After a problem, the ones not checked yet are remembered too: the next scan looks them up.
  const drop = new Set([...r.deleted, ...r.others]);
  for (const id of r.error ? ids : ids.slice(0, r.checked)) if (!drop.has(id)) exportIds.add(id);
  // Then every item in the export has been looked up, or will be by the next scan.
  if (r.error || r.checked >= ids.length) for (const k of exp.kinds) exportDone.add(k);
  await saveExportIds();
  logJob(`${r.mine.length} are on Reddit (${added} weren't in the list yet)`
    + (r.deleted.length ? `, ${r.deleted.length} are deleted already` : '')
    + (r.missing.length ? `, ${r.missing.length} couldn't be found (removed by Reddit, or in a private or banned subreddit)` : '')
    + (r.others.length ? `, ${r.others.length} aren't yours and were left out` : '') + '.');
  invalidate('list');
  if (r.error) {
    const msg = r.error.message.replace(/[.!?]?$/, '.');
    throw Object.assign(new Error(`${msg} ${added} items from your data export were added to the list before this happened; the other ${ids.length - r.checked} will be looked up the next time you scan.`), { auth: r.error.auth });
  }
}

function randomText(len = 24) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(len)), (b) => chars[b % chars.length]).join('');
}

const apiErrors = (out) => {
  const errs = out && out.json && out.json.errors;
  if (errs && errs.length) return errs.map((e) => (Array.isArray(e) ? e.filter(Boolean).join(' ') : String(e))).join('; ');
  // Reddit's other answer format: {"jquery": [… ".error.SOME_CODE" …], "success": false}
  if (out && out.success === false) {
    const codes = [...new Set((JSON.stringify(out.jquery || '').match(/\.error\.[A-Z_]+/g) || []).map((c) => c.slice(7)))];
    return codes.length ? codes.join('; ') : 'Reddit said it didn\'t work';
  }
  return '';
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

async function editItem(it, text) {
  const sent = text.replace(/\{random\}/g, () => randomText());
  let out;
  for (let tries = 0; ; tries++) {
    out = await reddit('POST', '/api/editusertext', { api_type: 'json', thing_id: it.id, text: sent, raw_json: 1 });
    const wait = rateLimitWait(out);
    if (!wait || tries >= 5) break;
    pacing.slow = Math.min(pacing.slow * 2, 8);
    note(`Reddit says we're editing too fast — waiting ${fmtDuration(wait)} before trying again…`);
    await pause(wait);
    note('');
    if (job && job.cancel) throw cancelError();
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

async function deleteItem(it) {
  // (api_type=json: a refusal comes back as a readable error list, like for edits)
  const out = await reddit('POST', '/api/del', { id: it.id, api_type: 'json' });
  const err = apiErrors(out);
  if (err) throw new Error(err);
  items.delete(it.id);
  selected.delete(it.id);
  // Take the row out right away; the rest of the table is redrawn later, when there's time.
  const tr = document.querySelector(`#rows tr[data-id="${CSS.escape(it.id)}"]`);
  if (tr) tr.remove();
}

const labelOf = (it) => `${it.kind} in r/${it.subreddit} (${it.id})`;

async function runAction(j, { action, ids, text, delayMs, keep = [], leave = new Set() }) {
  const processed = [];
  const keepSet = new Set(keep);
  let sameFailures = 0;
  let lastFailure = '';
  j.actionStartedAt = Date.now();
  let failure = null;
  try {
    for (const id of ids) {
      if (j.cancel) break;
      // Deleting while logged in as someone else "succeeds" without doing anything, so check now and then.
      if (j.done && j.done % 50 === 0) await checkLogin();
      const it = items.get(id);
      let worked = false;
      try {
        if (!it) { j.skipped++; logJob(`Skipped ${id}: it's no longer in the scanned list.`); continue; }
        if (keepSet.has(it.subreddit.toLowerCase())) { j.skipped++; logJob(`Skipped ${labelOf(it)}: r/${it.subreddit} is in your "Keep subreddits" list.`); continue; }
        if (leave.has(id)) { j.skipped++; logJob(`Skipped ${labelOf(it)}: its images or videos aren't in the backup.`); continue; }
        const wantsEdit = action === 'edit' || action === 'edit_delete';
        const wantsDelete = action === 'delete' || action === 'edit_delete';
        let sent = null;
        if (wantsEdit) {
          if (!it.isSelf || it.archived) {
            const why = !it.isSelf ? 'only text posts and comments can be edited' : 'Reddit doesn\'t allow editing archived items';
            if (!wantsDelete) { j.skipped++; logJob(`Skipped ${labelOf(it)}: ${why}.`); continue; }
          } else {
            try {
              sent = await editItem(it, text);
              if (!wantsDelete) logJob(`Edited ${labelOf(it)}`);
            } catch (e) {
              if (e.cancelled || e.auth || !wantsDelete) throw e;
              // Deleted items can never be edited again, so only delete without the overwrite
              // when Reddit will never allow the edit. Otherwise leave it for another try.
              if (!e.permanent && !e.refused) throw new Error(`not deleted, because overwriting it first didn't work (${e.message}). Run "Edit, then delete" again for it later`);
              logJob(`Reddit won't let ${labelOf(it)} be edited (${e.message}) — deleting it without the overwrite.`);
            }
            if (wantsDelete && sent !== null) await pause(writeGap(delayMs));
            if (j.cancel) {
              // Stopped between the overwrite and the delete: the overwrite still gets checked.
              if (sent !== null) {
                processed.push({ id, it, sent, deleted: false });
                j.ok++;
                logJob(`Edited ${labelOf(it)} (stopped before deleting it)`);
              }
              break;
            }
          }
        }
        if (wantsDelete) {
          await deleteItem(it);
          logJob(`Deleted ${labelOf(it)}`);
        }
        processed.push({ id, it, sent, deleted: wantsDelete });
        j.ok++;
        worked = true;
        sameFailures = 0;
      } catch (e) {
        if (e.cancelled) break;
        j.failed++;
        if (e.auth) throw e;  // logged out / other account: stop instead of failing every remaining item
        logJob(`FAILED ${it ? labelOf(it) : id}: ${e.message}`);
        sameFailures = e.message === lastFailure ? sameFailures + 1 : 1;
        lastFailure = e.message;
        if (sameFailures >= 5) throw new Error(`The last 5 items all failed the same way, so the rest were left alone: ${e.message}`);
      } finally {
        j.done++;
        invalidate('list');
      }
      if (worked) await pause(writeGap(delayMs));
    }
  } catch (e) {
    failure = e;
  }
  // Also after an error: whatever was changed so far gets double-checked.
  if (processed.length) await verifyChanges(j, processed);
  if (failure) throw failure;
  if (j.loginProblem) throw j.loginProblem;
}

// Ask Reddit whether the edits/deletes really went through, and put back anything that didn't.
async function verifyChanges(j, processed) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const lookup = async (list, info) => {
    for (let i = 0; i < list.length; i += 100) {
      const batch = list.slice(i, i + 100);
      const data = await reddit('GET', '/api/info.json', { id: batch.map((p) => p.id).join(','), raw_json: 1 });
      for (const c of (data && data.data && data.data.children) || []) if (c && c.data) info.set(c.data.name, c);
      j.phase.done = Math.min(i + 100, list.length);
      invalidate('job');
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
  j.verifying = true;
  invalidate('job');
  try {
    j.phase = { text: 'Checking with Reddit that the changes went through', done: 0, total: processed.length };
    invalidate('job');
    await sleep(1500);
    const info = new Map();
    await lookup(processed, info);
    let bad = processed.filter((p) => notDone(p, info.get(p.id)));
    if (bad.length) {
      // Reddit sometimes takes a few seconds to show a change everywhere: look once more.
      j.phase = { text: 'Checking a few changes again', done: 0, total: bad.length };
      await pause(5000);
      await lookup(bad, info);
      bad = bad.filter((p) => notDone(p, info.get(p.id)));
    }
    for (const p of bad) {
      const fresh = normalize(info.get(p.id));
      if (fresh) {
        // Reddit's answer here has no post title for comments: keep the one from before.
        if (!fresh.title && p.it.title) { fresh.title = p.it.title; fresh.raw.link_title = p.it.title; }
        items.set(fresh.id, fresh);
      }
      logJob(p.deleted
        ? `Still on Reddit after deleting: ${labelOf(p.it)} — it's back in the list so you can try again.`
        : `The edit didn't stick for ${labelOf(p.it)}.`);
    }
    j.ok -= bad.length;
    j.failed += bad.length;
    if (bad.length) {
      // Changes that silently did nothing: is the browser now logged in as someone else?
      try { await checkLogin(); } catch (e) { if (e.auth) j.loginProblem = e; }
    }
    logJob(bad.length
      ? `Checked with Reddit: ${bad.length} of ${processed.length} changes did not go through.`
      : `Checked with Reddit: all ${processed.length} changes went through.`);
  } catch (e) {
    if (e.cancelled) return;
    logJob(`Couldn't double-check the results with Reddit (${e.message}). You can scan again to see what's left.`);
    if (e.auth && !j.loginProblem) j.loginProblem = e;
  } finally {
    j.verifying = false;
    j.phase = null;
    invalidate('list');
  }
}

// ---------------------------------------------------------------- rendering (batched, so big lists stay smooth)

const dirty = { list: false, table: false, job: false };
let flushQueued = false;
let lastTableAt = 0;
let lastTableCost = 0;
let delayedTable = false;

function invalidate(what) {
  if (what === 'list') { dirty.list = true; dirty.table = true; dirty.job = true; }
  else dirty[what] = true;
  if (flushQueued) return;
  flushQueued = true;
  const run = () => { if (flushQueued) { flushQueued = false; flush(); } };
  requestAnimationFrame(run);
  sleep(1000).then(run); // rAF doesn't run in background tabs; keep the tab title moving anyway
}

function flush() {
  if (dirty.job) { dirty.job = false; renderJob(); }
  if (dirty.list || dirty.table) {
    // While a job runs, redrawing the table may take at most about a tenth of the time.
    const busy = job && job.status === 'running';
    const minGap = busy ? Math.max(lastTableCost * 10, 250) : 0;
    const wait = minGap - (Date.now() - lastTableAt);
    if (wait > 0) {
      if (!delayedTable) { delayedTable = true; sleep(wait).then(() => { delayedTable = false; invalidate('table'); }); }
      return;
    }
    const t0 = performance.now();
    if (dirty.list) { dirty.list = false; rebuildList(); }
    dirty.table = false;
    renderTable();
    lastTableCost = performance.now() - t0;
    lastTableAt = Date.now();
  }
}

function showAlert(msg, ok = false) {
  const a = $('alert');
  a.textContent = msg;
  a.className = 'alert' + (ok ? ' ok' : '');
  clearTimeout(showAlert.t);
  showAlert.t = setTimeout(() => a.classList.add('hidden'), ok ? 8000 : 20000);
}

const subList = (v) => v.split(/[,\s]+/).map((x) => x.replace(/^\/?r\//i, '').toLowerCase()).filter(Boolean);
const pageSize = () => { const n = Number($('pageSize').value); return n > 0 ? n : Infinity; };

function rebuildList() {
  list = [...items.values()].sort((a, b) => b.created - a.created);
  for (const id of selected) if (!items.has(id)) selected.delete(id);
  applyFilters(false);
}

function applyFilters(draw = true) {
  const type = $('fType').value;
  const older = parseFloat($('fOlder').value);
  const maxScore = parseFloat($('fMaxScore').value);
  const only = subList($('fSubs').value);
  const keep = subList($('fKeep').value);
  const text = $('fText').value.trim().toLowerCase();
  const cutoff = Date.now() / 1000 - (older || 0) * 86400;
  filtered = list.filter((it) =>
    (!type || it.kind === type) &&
    (Number.isNaN(older) || it.created <= cutoff) &&
    (Number.isNaN(maxScore) || it.score <= maxScore) &&
    (!only.length || only.includes(it.subreddit.toLowerCase())) &&
    (!keep.includes(it.subreddit.toLowerCase())) &&
    (!text || `${it.title} ${it.body} ${it.subreddit}`.toLowerCase().includes(text)));
  filteredIds = new Set(filtered.map((it) => it.id));
  page = Math.min(page, Math.max(0, Math.ceil(filtered.length / pageSize()) - 1));
  if (draw) invalidate('table');
}

// Edits, deletes and "Back up selected" only ever use selected items the filters still show,
// so an item hidden by a filter (e.g. "Keep subreddits") is never touched by accident.
const selectedVisible = () => filtered.filter((it) => selected.has(it.id));
function hiddenSelectedCount() {
  let n = 0;
  for (const id of selected) if (!filteredIds.has(id)) n++;
  return n;
}

function pageRows() {
  const size = pageSize();
  return size === Infinity ? filtered : filtered.slice(page * size, page * size + size);
}

function renderCounts() {
  const posts = list.filter((i) => i.kind === 'post').length;
  const hidden = hiddenSelectedCount();
  const shown = selected.size - hidden;
  $('counts').textContent = list.length
    ? `${list.length} total (${posts} posts, ${list.length - posts} comments) · ${filtered.length} match · ${shown} selected` +
      (hidden ? ` (+${hidden} hidden by filters, left alone)` : '')
    : '';
  const rows = pageRows();
  $('pageCb').checked = rows.length > 0 && rows.every((r) => selected.has(r.id));
  $('selInfo').textContent = shown ? `${shown} selected` + (hidden ? ` · ${hidden} more hidden by filters won't be touched` : '')
    : hidden ? `the ${hidden} selected items are hidden by your filters` : 'Nothing selected yet';
}

const ROW_CHUNK = 1500;
let tableGen = 0;

function rowHtml(it) {
  const sel = selected.has(it.id);
  return `<tr class="${sel ? 'sel' : ''}" data-id="${esc(it.id)}">
      <td class="cb"><input type="checkbox" aria-label="Select" ${sel ? 'checked' : ''}></td>
      <td>${it.kind === 'post' ? 'Post' : 'Comment'}${it.archived ? '<span class="tag" title="Archived: can be deleted but not edited">archived</span>' : ''}${it.kind === 'post' && !it.isSelf ? '<span class="tag">link</span>' : ''}</td>
      <td class="nowrap">r/${esc(it.subreddit)}</td>
      <td class="content"><a href="${esc(it.permalink)}" target="_blank" rel="noopener" title="Open on Reddit">
        ${it.title ? `<div class="t">${it.kind === 'comment' ? 'on: ' : ''}${esc(it.title)}</div>` : ''}
        <div class="b">${esc(it.body || it.url || '')}</div></a></td>
      <td class="num">${it.score}</td>
      <td class="nowrap">${new Date(it.created * 1000).toLocaleDateString()}</td>
    </tr>`;
}

function renderTable() {
  const size = pageSize();
  const rows = pageRows();

  const hidden = list.length - filtered.length;
  $('filterNote').classList.toggle('hidden', hidden === 0);
  $('filterText').textContent = `Filters are hiding ${hidden} of ${list.length} items.`;

  const capped = scanInfo ? notCovered(scanInfo.capped) : [];
  const gaps = scanInfo ? notCovered(scanInfo.gaps || []) : [];
  const earlier = scanInfo ? notCovered(limitSeen) : [];
  let cap = '';
  if (scanInfo && scanInfo.partial && !(job && job.status === 'running' && job.type === 'scan')) {
    cap = 'The last scan stopped early, so this list may be incomplete. Scan again to see everything.';
  } else if (capped.length) {
    cap = `Reddit only lists about 1000 of your ${capped.join(' and ')}, so older ones may be missing here.` +
      (scanInfo.deep ? '' : ' Turn on Deep scan to find more.') +
      ' To find everything, add your Reddit data export in step 1.';
  } else if (gaps.length) {
    cap = `Reddit's newest-first list of your ${gaps.join(' and ')} doesn't fill the gaps left by deleted ones, so some older items may be missing here (deep scan found some of them). To find everything, add your Reddit data export in step 1.`;
  } else if (earlier.length) {
    cap = `An earlier scan saw Reddit's lists leave out some of your ${earlier.join(' and ')}, and Reddit doesn't list those again after newer ones are deleted, so some may still be missing here. To find everything, add your Reddit data export in step 1.`;
  }
  $('capNote').classList.toggle('hidden', !cap);
  $('capNote').textContent = cap;

  // A long list ("Show: All") is drawn in parts, so the page never freezes.
  const gen = ++tableGen;
  const tbody = $('rows');
  tbody.innerHTML = rows.length ? rows.slice(0, ROW_CHUNK).map(rowHtml).join('')
    : `<tr><td colspan="6" class="empty">${list.length ? 'Nothing matches these filters.' : job && job.type === 'scan' && job.status === 'running' ? 'Scanning…' : 'Scan your account to see your posts and comments.'}</td></tr>`;
  const more = (from) => {
    if (gen !== tableGen || from >= rows.length) return;
    tbody.insertAdjacentHTML('beforeend', rows.slice(from, from + ROW_CHUNK).filter((it) => items.has(it.id)).map(rowHtml).join(''));
    setTimeout(() => more(from + ROW_CHUNK), 0);
  };
  if (rows.length > ROW_CHUNK) setTimeout(() => more(ROW_CHUNK), 0);

  const pages = Math.max(1, Math.ceil(filtered.length / size));
  const start = size === Infinity ? 0 : page * size;
  const info = `Showing ${filtered.length ? start + 1 : 0}–${start + rows.length} of ${filtered.length}` + (pages > 1 ? ` · page ${page + 1} of ${pages}` : '');
  document.querySelectorAll('.pg-info').forEach((el) => { el.textContent = info; });
  document.querySelectorAll('[data-pg]').forEach((b) => {
    b.disabled = b.dataset.pg === '-1' ? page === 0 : page >= pages - 1;
    b.classList.toggle('hidden', pages <= 1);
  });
  renderCounts();
}

function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

function renderJob() {
  if (!job) return;
  $('jobCard').classList.remove('hidden');
  const running = job.status === 'running';
  const STATUS = { running: 'in progress', done: 'done', stopped: 'stopped', error: 'stopped because of an error' };
  $('jobTitle').textContent = `${JOB_NAMES[job.type]} — ${STATUS[job.status] || job.status}`;
  const ph = running && job.phase;
  let pct = ph ? (ph.total ? Math.round((ph.done / ph.total) * 100) : 0)
    : job.total ? Math.round((job.done / job.total) * 100) : running ? 0 : 100;
  pct = Math.max(0, Math.min(100, pct));
  $('bar').style.width = (running && pct === 0 ? 2 : pct) + '%';
  $('bar').parentElement.setAttribute('aria-valuenow', String(pct));

  let stats;
  if (ph) stats = `${ph.text}… ${ph.done}/${ph.total}`;
  else if (job.type === 'backup') stats = running ? 'Preparing…' : '';
  else if (job.type === 'scan') stats = `${job.done}/${job.total || '?'} listings · ${job.found} items found`;
  else if (job.type === 'import') stats = running ? 'Starting…' : `${job.found} items added`;
  else {
    stats = `${job.done}/${job.total} processed · ${job.ok} ok · ${job.failed} failed · ${job.skipped} skipped`;
    if (running && job.actionStartedAt && job.done >= 3 && job.done < job.total) {
      const per = (Date.now() - job.actionStartedAt) / job.done;
      stats += ` · about ${fmtDuration(per * (job.total - job.done))} left`;
    }
  }
  $('jobStats').textContent = stats;
  $('jobNote').textContent = job.note || '';
  $('jobNote').classList.toggle('hidden', !job.note);

  const log = $('jobLog');
  if (log.dataset.seq !== `${job.startedAt}:${job.logSeq || 0}`) {
    log.dataset.seq = `${job.startedAt}:${job.logSeq || 0}`;
    const stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
    const hiddenNote = job.logHidden ? `(${job.logHidden.toLocaleString('en-US')} routine lines from earlier are not shown)\n` : '';
    log.textContent = hiddenNote + job.log.join('\n');
    if (stick) log.scrollTop = log.scrollHeight;
  }

  $('cancelBtn').classList.toggle('hidden', !running);
  $('cancelBtn').disabled = !!job.cancel;
  $('showFileBtn').classList.toggle('hidden', running || lastBackupId === null);
  document.querySelectorAll('[data-action], [data-backup], #scanBtn, #threadBtn, #importBtn').forEach((b) => { b.disabled = running; });
  document.title = running ? `${pct}% · ${JOB_NAMES[job.type]} — Reddit History Manager` : 'Reddit History Manager';

  // Always-visible status bar at the bottom of the window while something runs.
  $('statusBar').classList.toggle('hidden', !running);
  if (running) {
    $('statusText').textContent = job.cancel && !job.verifying ? 'Stopping…'
      : `${JOB_NAMES[job.type]}… ${job.note ? job.note : stats}`;
    $('statusBarFill').style.width = (pct === 0 ? 2 : pct) + '%';
    $('statusStop').disabled = !!job.cancel;
  }
}

function confirmWord(title, body, word) {
  return new Promise((resolve) => {
    const dlg = $('confirmDlg');
    $('cTitle').textContent = title;
    $('cBody').textContent = body;
    $('cWord').textContent = word;
    $('cInput').value = '';
    $('cOk').disabled = true;
    $('cInput').oninput = () => { $('cOk').disabled = $('cInput').value.trim().toUpperCase() !== word; };
    dlg.returnValue = '';
    $('cCancel').onclick = () => dlg.close('cancel');
    dlg.onclose = () => resolve(dlg.returnValue === 'ok');
    dlg.showModal();
    $('cInput').focus();
  });
}

// ---------------------------------------------------------------- events

$('retryBtn').addEventListener('click', () => init());

let filterTimer = null;
['fType', 'fOlder', 'fMaxScore', 'fSubs', 'fKeep', 'fText'].forEach((id) => $(id).addEventListener('input', () => {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => { page = 0; applyFilters(); }, 150);
}));

// Selecting a row only updates that row, so clicking stays instant even with thousands of rows.
$('rows').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (!tr || e.target.closest('a')) return;
  const id = tr.dataset.id;
  if (!items.has(id)) return;
  const on = !selected.has(id);
  if (on) selected.add(id); else selected.delete(id);
  tr.classList.toggle('sel', on);
  const cb = tr.querySelector('input[type=checkbox]');
  if (cb) cb.checked = on;
  renderCounts();
});
$('pageCb').addEventListener('change', (e) => {
  for (const it of pageRows()) e.target.checked ? selected.add(it.id) : selected.delete(it.id);
  invalidate('table');
});
$('selAll').addEventListener('click', () => { filtered.forEach((i) => selected.add(i.id)); invalidate('table'); });
$('selNone').addEventListener('click', () => { selected.clear(); invalidate('table'); });
document.querySelectorAll('[data-pg]').forEach((b) => b.addEventListener('click', () => {
  page += Number(b.dataset.pg);
  invalidate('table');
  $('tableWrap').scrollIntoView({ block: 'nearest' });
}));
$('pageSize').addEventListener('change', () => { page = 0; invalidate('table'); });
$('fullText').addEventListener('change', (e) => $('tableWrap').classList.toggle('full', e.target.checked));
$('clearFilters').addEventListener('click', () => {
  ['fOlder', 'fMaxScore', 'fSubs', 'fKeep', 'fText'].forEach((id) => { $(id).value = ''; });
  $('fType').value = '';
  page = 0;
  applyFilters();
});

$('importBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = ''; // so picking the same file again still counts
  if (files.length) runJob('import', 0, (j) => runImport(j, files));
});
$('forgetExport').addEventListener('click', async () => {
  if (job && job.status === 'running') return showAlert('Please wait — something is already running.');
  exportIds = new Set();
  exportDone = new Set();
  await saveExportIds();
  invalidate('table');
  showAlert('Your data export is forgotten: scans only show what Reddit lists again.', true);
});

$('scanBtn').addEventListener('click', () => {
  const opts = { posts: $('scanPosts').checked, comments: $('scanComments').checked, deep: $('scanDeep').checked };
  if (!opts.posts && !opts.comments) return showAlert('Tick Posts, Comments, or both.');
  runJob('scan', 0, (j) => runScan(j, opts));
});

document.querySelectorAll('[data-backup]').forEach((btn) => btn.addEventListener('click', () => {
  if (!items.size) return showAlert('Scan your account first.');
  const scope = btn.dataset.backup;
  const arr = scope === 'selected' ? selectedVisible() : list.slice();
  if (scope === 'selected' && !arr.length) return showAlert(selected.size ? 'The selected items are all hidden by your filters. Clear the filters to see them.' : 'Select some items first.');
  runJob('backup', 0, (j) => backupInJob(j, arr, scope === 'selected' ? 'selected' : 'all', backupOpts()));
}));

async function threadIdFrom(input) {
  const link = BackupKit.parseThreadLink(input);
  if (!link) return null;
  if (link.id) return link.id;
  const mediaLink = () => new Error('That\'s the address of a picture or video, not of a post. Open the post itself and copy the address from the address bar instead.');
  if (!link.resolve) throw mediaLink();
  // A share link (reddit.com/r/<sub>/s/<code>) or video link (v.redd.it/<id>) redirects to its
  // post. If it doesn't, the page it leads to may name the post in its canonical address.
  await waitForTurn();
  const read = async (r) => {
    if (/\/comments\/[a-z0-9]{2,12}/i.test(r.url)) { if (r.body) r.body.cancel().catch(() => {}); return ''; }
    return (await r.text()).slice(0, 2000000);
  };
  const { res, body } = await http(link.resolve, { credentials: 'include', redirect: 'follow' }, 30000, read);
  const real = res.url.match(/\/comments\/([a-z0-9]{2,12})/i)
    || body.match(/<link[^>]+rel="canonical"[^>]+href="[^"]*\/comments\/([a-z0-9]{2,12})/i)
    || body.match(/<meta[^>]+property="og:url"[^>]+content="[^"]*\/comments\/([a-z0-9]{2,12})/i);
  if (real) return real[1].toLowerCase();
  if (BLOCK_PAGE.test(body)) throw blockedError();
  if (link.media) throw mediaLink();
  return null;
}

$('threadBtn').addEventListener('click', () => {
  const input = $('threadUrl').value;
  if (!input.trim()) return showAlert('Paste a link to a Reddit post first.');
  runJob('backup', 0, async (j) => {
    const id = await threadIdFrom(input);
    if (!id) throw new Error('That doesn\'t look like a link to a Reddit post. It should look like https://www.reddit.com/r/sub/comments/abc123/title/');
    const opts = { ...backupOpts(), threads: true };
    if (opts.format === 'csv') opts.format = 'html'; // a thread can't be shown in a spreadsheet
    await backupInJob(j, [], 'thread-' + id, opts, ['t3_' + id]);
  });
});

$('showFileBtn').addEventListener('click', () => { try { if (lastBackupId !== null) chrome.downloads.show(lastBackupId); } catch {} });

// Backup options: remember them, and grey out the ones a format can't use.
function syncBackupOptions() {
  const f = backupFormat();
  const textOnly = f === 'csv' || f === 'json';
  $('bkMedia').disabled = textOnly;
  $('bkCtxMedia').disabled = textOnly || !$('bkMedia').checked;
  $('bkThreads').disabled = f === 'csv';
  $('bkMedia').closest('label').classList.toggle('off', textOnly);
  $('bkCtxMedia').closest('label').classList.toggle('off', $('bkCtxMedia').disabled);
  $('bkThreads').closest('label').classList.toggle('off', f === 'csv');
}
try {
  const f = localStorage.getItem('bkFormat');
  const el = f && document.querySelector(`input[name="bkFormat"][value="${CSS.escape(f)}"]`);
  if (el) el.checked = true;
} catch {}
document.querySelectorAll('input[name="bkFormat"]').forEach((el) => el.addEventListener('change', () => {
  try { localStorage.setItem('bkFormat', backupFormat()); } catch {}
  syncBackupOptions();
}));
['bkMedia', 'bkCtxMedia', 'bkContext', 'bkThreads'].forEach((id) => {
  try { const v = localStorage.getItem(id); if (v !== null) $(id).checked = v === '1'; } catch {}
  $(id).addEventListener('change', () => { try { localStorage.setItem(id, $(id).checked ? '1' : '0'); } catch {} syncBackupOptions(); });
});
syncBackupOptions();

const ACTIONS = {
  edit: { word: 'EDIT', verb: 'overwrite the text of' },
  delete: { word: 'DELETE', verb: 'permanently delete' },
  edit_delete: { word: 'DELETE', verb: 'overwrite and then permanently delete' },
};

document.querySelectorAll('[data-action]').forEach((btn) => btn.addEventListener('click', async () => {
  const action = btn.dataset.action;
  if (job && job.status === 'running') return showAlert('Please wait — something is already running.');
  const targets = selectedVisible();
  const hidden = hiddenSelectedCount();
  if (!targets.length) return showAlert(hidden ? 'The selected items are all hidden by your filters, so nothing would be changed. Clear the filters to see them.' : 'Select some items first.');
  const text = $('editText').value;
  if (action !== 'delete' && !text.trim()) return showAlert('Enter replacement text first.');
  if (action !== 'delete' && text.replace(/\{random\}/g, 'x'.repeat(24)).length > 10000) return showAlert('The replacement text is too long: Reddit allows at most 10,000 characters in a comment.');
  const ids = targets.map((it) => it.id);
  const keep = subList($('fKeep').value);
  const n = ids.length;
  const a = ACTIONS[action];
  const delayMs = Math.min(Math.max(Number($('delay').value) || 0, MIN_WRITE_GAP), 60000);
  const est = fmtDuration(n * (delayMs + 800) * (action === 'edit_delete' ? 2 : 1));
  const noEdit = action === 'delete' ? 0 : targets.filter((it) => !it.isSelf || it.archived).length;
  const notes = [
    hidden ? `${hidden} other selected item${hidden > 1 ? 's are' : ' is'} hidden by your filters and won't be touched.` : '',
    noEdit ? `${noEdit} of them (link posts or archived items) can't be edited${action === 'edit' ? ' and will be skipped' : ', so they will only be deleted'}.` : '',
  ].filter(Boolean).join(' ');
  const ok = await confirmWord(`${a.word === 'EDIT' ? 'Edit' : 'Delete'} ${n} item${n > 1 ? 's' : ''}?`,
    `This will ${a.verb} ${n} item${n > 1 ? 's' : ''} on Reddit. It can't be undone. ${notes ? notes + ' ' : ''}A backup (${FORMAT_NAMES[backupFormat()]}) is saved to Downloads/reddit-backups/ first. It should take about ${est}; you can use other tabs meanwhile, but keep this one open.`, a.word);
  if (!ok) return;
  runJob(action, n, async (j) => {
    const res = await safetyBackup(j, ids.map((id) => items.get(id)).filter(Boolean), action);
    if (j.cancel) return;
    let leave = new Set();
    const lost = res.lostMedia || [];
    if (lost.length) {
      logJob(`Images or videos of ${lost.length === 1 ? '1 item' : `${lost.length} items`} couldn't be saved in the backup.`);
      const answer = await askAboutLostMedia(lost);
      if (answer === 'stop' || j.cancel) { j.cancel = true; logJob('Stopped before changing anything, as you chose.'); return; }
      if (answer === 'skip') leave = new Set(lost.map((x) => x.id));
      else logJob('Changing them anyway, as you chose.');
    }
    await runAction(j, { action, ids, text, delayMs, keep, leave });
  });
}));

function stopJob() {
  if (job && job.status === 'running' && !job.cancel) {
    job.cancel = true;
    // Downloads in progress are broken off right away.
    for (const ctrl of job.downloads) { try { ctrl.abort(); } catch {} }
    logJob('Stopping after the current step…');
    invalidate('job');
  }
}
$('cancelBtn').addEventListener('click', stopJob);
$('statusStop').addEventListener('click', stopJob);
$('statusDetails').addEventListener('click', () => $('jobCard').scrollIntoView({ behavior: 'smooth', block: 'start' }));

window.addEventListener('beforeunload', (e) => {
  if (job && job.status === 'running') { e.preventDefault(); e.returnValue = ''; }
});

// ---------------------------------------------------------------- start

async function init() {
  $('loginView').classList.add('hidden');
  $('appView').classList.add('hidden');
  $('loading').classList.remove('hidden');
  try {
    me = await fetchMe();
  } catch (e) {
    me = null;
    showAlert(e.message);
  }
  $('loading').classList.add('hidden');
  // A reddit.com tab left from before this page was reloaded, and no longer needed: close it.
  if (!tabRoute.on) closeRouteTab();
  if (!me) {
    $('loginView').classList.remove('hidden');
    $('userbox').classList.add('hidden');
    return;
  }
  $('appView').classList.remove('hidden');
  $('userbox').classList.remove('hidden');
  $('username').textContent = 'u/' + me.name;
  await loadExportIds();
  invalidate('list');
}

init();
