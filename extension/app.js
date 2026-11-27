'use strict';
// Reddit History Manager — Chrome extension.
// Talks to reddit.com directly with the browser's existing login (cookies + modhash),
// so no server and no API keys are needed.

const REDDIT = 'https://www.reddit.com';
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let me = null;            // { name, modhash }
let items = new Map();    // id -> item (with raw Reddit data)
let list = [];            // items sorted newest first
let filtered = [];
const selected = new Set();
let page = 0;
let scanInfo = null;
let job = null;
const rate = { remaining: 100, resetAt: 0 };

// ---------------------------------------------------------------- Reddit requests

async function reddit(method, path, params = {}, attempt = 0) {
  if (rate.remaining < 2 && Date.now() < rate.resetAt) await sleep(rate.resetAt - Date.now() + 500);

  const url = new URL(REDDIT + path);
  const init = { method, credentials: 'include', headers: {} };
  if (method === 'GET') {
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  } else {
    init.body = new URLSearchParams({ ...params, uh: me.modhash || '' });
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    if (me.modhash) init.headers['X-Modhash'] = me.modhash;
  }

  let res;
  try { res = await fetch(url, init); } catch (e) {
    if (attempt < 3) { await sleep(2000 * 2 ** attempt); return reddit(method, path, params, attempt + 1); }
    throw new Error('Network error talking to reddit.com');
  }

  const rem = parseFloat(res.headers.get('x-ratelimit-remaining'));
  const reset = parseFloat(res.headers.get('x-ratelimit-reset'));
  if (!Number.isNaN(rem)) rate.remaining = rem;
  if (!Number.isNaN(reset)) rate.resetAt = Date.now() + reset * 1000;

  if ((res.status === 429 || res.status >= 500) && attempt < 5) {
    await sleep(res.status === 429 ? Math.max((reset || 10) * 1000, 2000) : 2000 * 2 ** attempt);
    return reddit(method, path, params, attempt + 1);
  }
  if (res.status === 403 && method === 'POST' && attempt === 0) {
    // The modhash (Reddit's anti-forgery token) may have rotated; fetch a fresh one and retry once.
    const fresh = await fetchMe().catch(() => null);
    if (fresh) { me = fresh; return reddit(method, path, params, attempt + 1); }
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(`Reddit refused the request (HTTP ${res.status}). Make sure you're still logged in on reddit.com.`);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`Reddit ${method} ${path} → HTTP ${res.status}: ${text.slice(0, 150)}`);
  try { return text ? JSON.parse(text) : {}; } catch { throw new Error(`Reddit returned an unexpected page for ${path}`); }
}

async function fetchMe() {
  const data = await reddit('GET', '/api/me.json', { raw_json: 1 });
  if (!data || !data.data || !data.data.name) return null;
  return { name: data.data.name, modhash: data.data.modhash || '' };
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
    permalink: d.permalink ? REDDIT + d.permalink : '',
    score: d.score,
    created: d.created_utc,
    edited: d.edited || false,
    isSelf: isComment ? true : !!d.is_self,
    archived: !!d.archived,
    raw: d,
  };
}

// ---------------------------------------------------------------- backups

async function saveFile(filename, content, type) {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  try {
    if (chrome.downloads && chrome.downloads.download) {
      await chrome.downloads.download({ url, filename: `reddit-backups/${filename}`, saveAs: false, conflictAction: 'uniquify' });
    } else {
      const a = Object.assign(document.createElement('a'), { href: url, download: filename });
      document.body.appendChild(a); a.click(); a.remove();
    }
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 120_000);
  }
}

const backupOpts = () => ({ media: $('bkMedia').checked, context: $('bkContext').checked, threads: $('bkThreads').checked });

// Runs a backup inside the current job, showing each phase in the progress bar.
async function backupInJob(j, arr, label, extraThreads = []) {
  const res = await buildBackup(arr, label, backupOpts(), (text, done, total) => {
    j.phase = { text, done, total };
    renderJob();
  }, extraThreads);
  j.phase = null;
  logJob(`Saved backup to Downloads/reddit-backups/${res.name} (${arr.length} items, ${res.mediaCount} media files, ${res.threadCount} threads)`);
  if (res.warnings.length) logJob(`${res.warnings.length} warning(s): ${res.warnings.slice(0, 3).join(' · ')}${res.warnings.length > 3 ? ' … (see warnings.txt in the zip)' : ''}`);
  return res;
}

// ---------------------------------------------------------------- jobs

function newJob(type, total) {
  job = { type, status: 'running', total, done: 0, ok: 0, failed: 0, skipped: 0, found: 0, log: [], cancel: false };
  renderJob();
  return job;
}

function logJob(msg) {
  job.log.push(`[${new Date().toLocaleTimeString()}] ${msg}`);
  if (job.log.length > 1000) job.log.splice(0, job.log.length - 1000);
  renderJob();
}

async function runJob(type, total, fn) {
  if (job && job.status === 'running') return showAlert('Something is already running.');
  newJob(type, total);
  try {
    await fn(job);
    job.status = job.cancel ? 'cancelled' : 'done';
  } catch (e) {
    job.status = 'error';
    job.error = e.message;
    logJob('ERROR: ' + e.message);
  }
  job.phase = null;
  renderJob();
  if (type !== 'backup') logJob(type === 'scan'
    ? `Finished: ${items.size} items found.`
    : `Finished: ${job.ok} ok, ${job.failed} failed, ${job.skipped} skipped.`);
  setList();
  if (job.status === 'error') {
    showAlert(type === 'scan' || type === 'backup'
      ? `Stopped: ${job.error}`
      : `Stopped: ${job.error}. ${job.ok ? `${job.ok} item(s) were changed before the error.` : 'Nothing was changed.'}`);
  } else if (type === 'scan') showAlert(`Scan ${job.status === 'done' ? 'complete' : job.status}: ${items.size} items found.`, job.status === 'done');
  else if (type === 'backup') showAlert(job.status === 'done' ? 'Backup saved to Downloads/reddit-backups/' : `Backup ${job.status}.`, job.status === 'done');
  else showAlert(`Done: ${job.ok} ok, ${job.failed} failed, ${job.skipped} skipped.`, job.failed === 0 && job.status !== 'error');
}

async function runScan(j, { posts, comments, deep }) {
  const sources = [];
  if (posts) sources.push('submitted');
  if (comments) sources.push('comments');
  // Each Reddit listing stops at ~1000 items. Deep scan merges several sort orders.
  const sorts = deep
    ? [['new'], ['top', 'all'], ['controversial', 'all'], ['hot'],
       ...['year', 'month', 'week'].flatMap((t) => [['top', t], ['controversial', t]])]
    : [['new']];
  j.total = sources.length * sorts.length;
  const found = new Map();
  const capped = new Set();

  for (const src of sources) {
    for (const [sort, t] of sorts) {
      if (j.cancel) return;
      let after = null, pages = 0, listed = 0;
      const before = found.size;
      do {
        const data = await reddit('GET', `/user/${encodeURIComponent(me.name)}/${src}.json`, { limit: 100, sort, t, after, raw_json: 1 });
        const children = (data.data && data.data.children) || [];
        for (const c of children) if (!found.has(c.data.name)) found.set(c.data.name, normalize(c));
        listed += children.length;
        after = data.data && data.data.after;
        pages++;
        j.found = found.size;
        renderJob();
      } while (after && pages < 12 && !j.cancel);
      if (listed >= 990) capped.add(src === 'submitted' ? 'posts' : 'comments');
      j.done++;
      j.ok++;
      logJob(`${src} sorted by ${sort}${t ? '/' + t : ''}: ${listed} listed, +${found.size - before} new (total ${found.size})`);
    }
  }
  if (j.cancel) return;
  items = found;
  scanInfo = { capped: [...capped], deep };
  if (capped.size) logJob(`Reddit's 1000-item listing limit was reached for ${[...capped].join(' and ')} — some older items may not be listed.`);
}

function randomText(len = 24) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(len)), (b) => chars[b % chars.length]).join('');
}

async function editItem(it, text) {
  const out = await reddit('POST', '/api/editusertext', { api_type: 'json', thing_id: it.id, text: text.replace(/\{random\}/g, () => randomText()) });
  const errs = out && out.json && out.json.errors;
  if (errs && errs.length) throw new Error(errs.map((e) => e.join(' ')).join('; '));
  const thing = out && out.json && out.json.data && out.json.data.things && out.json.data.things[0];
  if (thing) {
    const fresh = normalize(thing);
    it.body = fresh.body;
    it.raw = { ...it.raw, ...thing.data };
  }
  it.edited = true;
}

async function deleteItem(it) {
  const out = await reddit('POST', '/api/del', { id: it.id });
  const errs = out && out.json && out.json.errors;
  if (errs && errs.length) throw new Error(errs.map((e) => e.join(' ')).join('; '));
  items.delete(it.id);
  selected.delete(it.id);
}

async function runAction(j, { action, ids, text, delayMs }) {
  for (const id of ids) {
    if (j.cancel) break;
    const it = items.get(id);
    const label = it ? `${it.kind} ${id} in r/${it.subreddit}` : id;
    try {
      if (!it) { j.skipped++; logJob(`Skipped ${id}: not in scanned list`); continue; }
      if (action === 'edit' || action === 'edit_delete') {
        if (!it.isSelf) {
          if (action === 'edit') { j.skipped++; logJob(`Skipped ${label}: link posts can't be edited`); continue; }
        } else {
          try {
            await editItem(it, text);
            if (action === 'edit') logJob(`Edited ${label}`);
          } catch (e) {
            if (action === 'edit') throw e;
            logJob(`Edit failed for ${label} (${e.message}) — deleting anyway`);
          }
          if (action === 'edit_delete') await sleep(delayMs);
        }
      }
      if (action === 'delete' || action === 'edit_delete') {
        await deleteItem(it);
        logJob(`Deleted ${label}`);
      }
      j.ok++;
    } catch (e) {
      j.failed++;
      logJob(`FAILED ${label}: ${e.message}`);
    } finally {
      j.done++;
      setList();
    }
    if (delayMs) await sleep(delayMs);
  }
}

// ---------------------------------------------------------------- UI helpers

function showAlert(msg, ok = false) {
  const a = $('alert');
  a.textContent = msg;
  a.className = 'alert' + (ok ? ' ok' : '');
  clearTimeout(showAlert.t);
  showAlert.t = setTimeout(() => a.classList.add('hidden'), 8000);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const subList = (v) => v.split(/[,\s]+/).map((x) => x.replace(/^r\//i, '').toLowerCase()).filter(Boolean);
const pageSize = () => { const n = Number($('pageSize').value); return n > 0 ? n : Infinity; };

function setList() {
  list = [...items.values()].sort((a, b) => b.created - a.created);
  applyFilters();
}

function applyFilters() {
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
    (!text || (it.title + ' ' + it.body).toLowerCase().includes(text)));
  page = Math.min(page, Math.max(0, Math.ceil(filtered.length / pageSize()) - 1));
  render();
}

function pageRows() {
  const size = pageSize();
  return size === Infinity ? filtered : filtered.slice(page * size, page * size + size);
}

function render() {
  const size = pageSize();
  const rows = pageRows();
  const posts = list.filter((i) => i.kind === 'post').length;
  $('counts').textContent = list.length
    ? `${list.length} total (${posts} posts, ${list.length - posts} comments) · ${filtered.length} match · ${selected.size} selected`
    : '';

  const hidden = list.length - filtered.length;
  $('filterNote').classList.toggle('hidden', hidden === 0);
  $('filterText').textContent = `Filters are hiding ${hidden} of ${list.length} items.`;

  const capped = scanInfo && scanInfo.capped.length ? scanInfo.capped.join(' and ') : '';
  $('capNote').classList.toggle('hidden', !capped);
  $('capNote').textContent = capped
    ? `Reddit only lists about 1000 of your ${capped}, so some older ones may be missing here.` +
      (scanInfo.deep ? '' : ' Turn on Deep scan to find more.') +
      ' Tip: delete what you see, then scan again — older items move up into the list.'
    : '';

  $('rows').innerHTML = rows.length ? rows.map((it) => `
    <tr class="${selected.has(it.id) ? 'sel' : ''}" data-id="${esc(it.id)}">
      <td class="cb"><input type="checkbox" ${selected.has(it.id) ? 'checked' : ''}></td>
      <td>${it.kind === 'post' ? 'Post' : 'Comment'}${it.archived ? '<span class="tag" title="Archived: can be deleted but not edited">archived</span>' : ''}${it.kind === 'post' && !it.isSelf ? '<span class="tag">link</span>' : ''}</td>
      <td class="nowrap">r/${esc(it.subreddit)}</td>
      <td class="content"><a href="${esc(it.permalink)}" target="_blank" rel="noopener" title="Open on Reddit">
        ${it.title ? `<div class="t">${it.kind === 'comment' ? 'on: ' : ''}${esc(it.title)}</div>` : ''}
        <div class="b">${esc(it.body || it.url || '')}</div></a></td>
      <td class="num">${it.score}</td>
      <td class="nowrap">${new Date(it.created * 1000).toLocaleDateString()}</td>
    </tr>`).join('')
    : `<tr><td colspan="6" class="empty">${list.length ? 'Nothing matches these filters.' : 'Scan your account to see your posts and comments.'}</td></tr>`;

  const pages = Math.max(1, Math.ceil(filtered.length / size));
  const start = size === Infinity ? 0 : page * size;
  const info = `Showing ${filtered.length ? start + 1 : 0}–${start + rows.length} of ${filtered.length}` + (pages > 1 ? ` · page ${page + 1} of ${pages}` : '');
  document.querySelectorAll('.pg-info').forEach((el) => { el.textContent = info; });
  document.querySelectorAll('[data-pg]').forEach((b) => {
    b.disabled = b.dataset.pg === '-1' ? page === 0 : page >= pages - 1;
    b.classList.toggle('hidden', pages <= 1);
  });
  $('pageCb').checked = rows.length > 0 && rows.every((r) => selected.has(r.id));
}

const JOB_NAMES = { backup: 'Backing up', scan: 'Scanning', edit: 'Editing', delete: 'Deleting', edit_delete: 'Editing & deleting' };

function renderJob() {
  if (!job) return;
  $('jobCard').classList.remove('hidden');
  const running = job.status === 'running';
  $('jobTitle').textContent = `${JOB_NAMES[job.type]} — ${running ? 'in progress' : job.status}`;
  const ph = running && job.phase;
  const pct = ph ? (ph.total ? Math.round((ph.done / ph.total) * 100) : 5)
    : job.total ? Math.round((job.done / job.total) * 100) : running ? 5 : 100;
  $('bar').style.width = pct + '%';
  $('jobStats').textContent = ph ? `${ph.text}… ${ph.done}/${ph.total}`
    : job.type === 'backup' ? job.status
    : job.type === 'scan'
    ? `${job.done}/${job.total || '?'} listings · ${job.found} items found`
    : `${job.done}/${job.total} processed · ${job.ok} ok · ${job.failed} failed · ${job.skipped} skipped`;
  const log = $('jobLog');
  const stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
  log.textContent = job.log.join('\n');
  if (stick) log.scrollTop = log.scrollHeight;
  $('cancelBtn').classList.toggle('hidden', !running);
  document.querySelectorAll('[data-action], [data-backup], #scanBtn, #threadBtn').forEach((b) => { b.disabled = running; });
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
    dlg.onclose = () => resolve(dlg.returnValue === 'ok');
    dlg.showModal();
  });
}

// ---------------------------------------------------------------- events

$('retryBtn').addEventListener('click', () => init());

['fType', 'fOlder', 'fMaxScore', 'fSubs', 'fKeep', 'fText'].forEach((id) => $(id).addEventListener('input', () => { page = 0; applyFilters(); }));

$('rows').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (!tr || e.target.closest('a')) return;
  const id = tr.dataset.id;
  selected.has(id) ? selected.delete(id) : selected.add(id);
  render();
});
$('pageCb').addEventListener('change', (e) => {
  for (const it of pageRows()) e.target.checked ? selected.add(it.id) : selected.delete(it.id);
  render();
});
$('selAll').addEventListener('click', () => { filtered.forEach((i) => selected.add(i.id)); render(); });
$('selNone').addEventListener('click', () => { selected.clear(); render(); });
document.querySelectorAll('[data-pg]').forEach((b) => b.addEventListener('click', () => { page += Number(b.dataset.pg); render(); }));
$('pageSize').addEventListener('change', () => { page = 0; render(); });
$('fullText').addEventListener('change', (e) => $('tableWrap').classList.toggle('full', e.target.checked));
$('clearFilters').addEventListener('click', () => {
  ['fOlder', 'fMaxScore', 'fSubs', 'fKeep', 'fText'].forEach((id) => { $(id).value = ''; });
  $('fType').value = '';
  page = 0;
  applyFilters();
});

$('scanBtn').addEventListener('click', () => {
  const opts = { posts: $('scanPosts').checked, comments: $('scanComments').checked, deep: $('scanDeep').checked };
  if (!opts.posts && !opts.comments) return showAlert('Tick Posts, Comments, or both.');
  runJob('scan', 0, (j) => runScan(j, opts));
});

document.querySelectorAll('[data-backup]').forEach((btn) => btn.addEventListener('click', () => {
  if (!items.size) return showAlert('Scan your account first.');
  const scope = btn.dataset.backup;
  if (scope === 'selected' && !selected.size) return showAlert('Select some items first.');
  const arr = scope === 'selected' ? [...selected].map((id) => items.get(id)).filter(Boolean) : list;
  runJob('backup', 0, (j) => backupInJob(j, arr, scope === 'selected' ? 'selected' : 'all'));
}));

$('threadBtn').addEventListener('click', () => {
  const m = $('threadUrl').value.match(/(?:comments\/|redd\.it\/)([a-z0-9]+)/i);
  if (!m) return showAlert('Paste a Reddit post link, like https://www.reddit.com/r/sub/comments/abc123/title/');
  runJob('backup', 0, (j) => backupInJob(j, [], 'thread-' + m[1], ['t3_' + m[1].toLowerCase()]));
});

// Remember backup options between visits.
['bkMedia', 'bkContext', 'bkThreads'].forEach((id) => {
  try { const v = localStorage.getItem(id); if (v !== null) $(id).checked = v === '1'; } catch {}
  $(id).addEventListener('change', () => { try { localStorage.setItem(id, $(id).checked ? '1' : '0'); } catch {} });
});

const ACTIONS = {
  edit: { word: 'EDIT', verb: 'overwrite the text of' },
  delete: { word: 'DELETE', verb: 'permanently delete' },
  edit_delete: { word: 'DELETE', verb: 'overwrite and then permanently delete' },
};

document.querySelectorAll('[data-action]').forEach((btn) => btn.addEventListener('click', async () => {
  const action = btn.dataset.action;
  if (!selected.size) return showAlert('Select some items first.');
  const text = $('editText').value;
  if (action !== 'delete' && !text.trim()) return showAlert('Enter replacement text first.');
  const ids = [...selected];
  const n = ids.length;
  const a = ACTIONS[action];
  const ok = await confirmWord(`${a.word === 'EDIT' ? 'Edit' : 'Delete'} ${n} item${n > 1 ? 's' : ''}?`,
    `This will ${a.verb} ${n} item${n > 1 ? 's' : ''} on Reddit. It cannot be undone. A backup is saved to Downloads/reddit-backups/ first.`, a.word);
  if (!ok) return;
  const delayMs = Math.min(Math.max(Number($('delay').value) || 0, 0), 60_000);
  runJob(action, n, async (j) => {
    // Safety net: always save the originals before changing anything.
    // If the backup fails, the error stops the job before anything is changed.
    await backupInJob(j, ids.map((id) => items.get(id)).filter(Boolean), action);
    await runAction(j, { action, ids, text, delayMs });
  });
}));

$('cancelBtn').addEventListener('click', () => { if (job && job.status === 'running') { job.cancel = true; logJob('Stopping…'); } });

window.addEventListener('beforeunload', (e) => { if (job && job.status === 'running') { e.preventDefault(); e.returnValue = ''; } });

// ---------------------------------------------------------------- start

async function init() {
  $('loginView').classList.add('hidden');
  $('appView').classList.add('hidden');
  try {
    me = await fetchMe();
  } catch (e) {
    me = null;
    showAlert(e.message);
  }
  if (!me) {
    $('loginView').classList.remove('hidden');
    $('userbox').classList.add('hidden');
    return;
  }
  $('appView').classList.remove('hidden');
  $('userbox').classList.remove('hidden');
  $('username').textContent = 'u/' + me.name;
  setList();
}

init();
