'use strict';
// Page script for the self-hosted web app. The server (server.js) does the work: it talks to
// Reddit, makes the backups and runs scans, edits and deletes as jobs, which keep going even if
// this tab is closed. This page shows your items, starts jobs and follows their progress.

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const FORMAT_NAMES = { html: 'web page', zip: 'ZIP archive', csv: 'spreadsheet', json: 'data file' };
const JOB_NAMES = { backup: 'Backing up', scan: 'Scanning', edit: 'Editing', delete: 'Deleting', edit_delete: 'Editing & deleting' };

let items = new Map();       // id -> item
let list = [];               // all items, newest first
let filtered = [];
let filteredIds = new Set();
const selected = new Set();
let page = 0;
let scanInfo = null;         // { capped: [...], gaps: [...], limitSeen: [...], deep, partial }
let job = null;              // the server's latest job (its log is kept in jobLog)
let jobLog = [];
let logSeq = 0;              // log lines received so far
let removedSeen = 0;         // deleted ids received so far
let announced = null;        // id of the finished job whose result was already shown
let pollTimer = null;
let itemsGen = 0;
let itemsLoading = 0;
let lastItemsLoad = 0;

const running = () => !!job && job.status === 'running';

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

// ---------------------------------------------------------------- server calls

async function api(path, body) {
  let res;
  try {
    res = await fetch(path, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch {
    throw Object.assign(new Error('Can\'t reach the app. Is it still running? Start it again (npm start), then reload this page.'), { offline: true });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `The app answered HTTP ${res.status}`), { status: res.status });
  return data;
}

async function loadItems() {
  const gen = ++itemsGen;
  itemsLoading++;
  try {
    const data = await api('/api/items');
    if (gen !== itemsGen) return; // a newer request was started meanwhile; its answer wins
    items = new Map(data.items.map((it) => [it.id, it]));
    scanInfo = data.scan;
    lastItemsLoad = Date.now();
    invalidate('list');
  } finally {
    itemsLoading--;
  }
}

async function loadSaved() {
  try {
    const { backups } = await api('/api/backups');
    $('savedBox').classList.toggle('hidden', !backups.length);
    $('savedCount').textContent = `(${backups.length})`;
    $('savedList').innerHTML = backups.map((b) => `<li><a href="/api/backups/${encodeURIComponent(b.name)}" download>${esc(b.name)}</a>` +
      `<span class="muted">${fmtBytes(b.size)} · ${esc(new Date(b.time).toLocaleString())}</span></li>`).join('');
  } catch {}
}

function download(name) {
  const a = Object.assign(document.createElement('a'), { href: '/api/backups/' + encodeURIComponent(name), download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ---------------------------------------------------------------- following a job

// Takes the server's view of the job: only new log lines and deleted ids arrive while polling.
function setJob(j) {
  if (!j) return;
  if (!job || job.id !== j.id) { jobLog = []; logSeq = 0; removedSeen = 0; }
  // The server sends only the new lines, or the whole log after it left out old routine lines.
  if (j.logFrom === logSeq && (j.logHidden || 0) === ((job && job.id === j.id && job.logHidden) || 0)) jobLog.push(...j.log);
  else jobLog = j.log.slice();
  logSeq = j.logSeq;
  // Deleted items leave the list right away (their rows at once, the rest of the table later).
  if (j.removed.length) {
    for (const id of j.removed) {
      items.delete(id);
      selected.delete(id);
      const tr = document.querySelector(`#rows tr[data-id="${CSS.escape(id)}"]`);
      if (tr) tr.remove();
    }
    invalidate('list');
  }
  removedSeen = j.removedFrom + j.removed.length;
  job = j;
  invalidate('job');
}

function pollNow() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, 0);
}

async function poll() {
  pollTimer = null;
  let j;
  try {
    ({ job: j } = await api(`/api/job?job=${encodeURIComponent(job ? job.id : '')}&seq=${logSeq}&hidden=${(job && job.logHidden) || 0}&removed=${removedSeen}`));
  } catch (e) {
    if (e.status === 401) { location.reload(); return; } // the app was restarted: log in again
    if (job) { job.note = e.message; invalidate('job'); }
    pollTimer = setTimeout(poll, 3000);
    return;
  }
  if (!j) return;
  setJob(j);
  if (j.status === 'running') {
    // Show items as the scan finds them, without asking for the whole list every second.
    if (j.type === 'scan' && j.found !== items.size && !itemsLoading && Date.now() - lastItemsLoad > 2500) loadItems().catch(() => {});
    pollTimer = setTimeout(poll, document.hidden ? 4000 : 800);
  } else {
    finished(j);
  }
}

document.addEventListener('visibilitychange', () => { if (!document.hidden && pollTimer) pollNow(); });

async function finished(j) {
  if (announced === j.id) return;
  announced = j.id;
  if (j.type !== 'backup') await loadItems().catch(() => {});
  loadSaved();
  if (j.type === 'backup' && j.status === 'done' && j.files.length) download(j.files[j.files.length - 1]);

  if (j.status === 'error') {
    const changed = j.type === 'scan' || j.type === 'backup' ? '' : j.ok ? ` ${j.ok} item(s) were changed before this happened.` : ' Nothing was changed.';
    showAlert(`Stopped: ${j.error}${/[.!?]$/.test(j.error) ? '' : '.'}${changed}`);
  } else if (j.type === 'scan') {
    showAlert(j.status === 'done' ? `Scan complete: ${items.size} items found.` : `Scan stopped early: ${items.size} items found so far.`, j.status === 'done');
  } else if (j.type === 'backup') {
    showAlert(j.status === 'done' ? 'Backup saved to the backups/ folder and downloaded.' : 'Backup stopped — nothing was saved.', j.status === 'done');
  } else {
    const verb = j.status === 'stopped' ? 'Stopped' : 'Done';
    const left = j.leftForMedia ? ` ${j.leftForMedia} item${j.leftForMedia > 1 ? 's were' : ' was'} left alone because ${j.leftForMedia > 1 ? 'their' : 'its'} images or videos couldn't be saved in the backup: try again later, or untick "Images & videos" to change ${j.leftForMedia > 1 ? 'them' : 'it'} without saving the files.` : '';
    showAlert(`${verb}: ${j.ok} ok, ${j.failed} failed, ${j.skipped} skipped.${left}${j.failed ? ' Details are in the log below.' : ''}`, j.failed === 0 && !left);
  }
}

async function start(path, body) {
  if (running()) return showAlert('Please wait — something is already running.');
  try {
    const { job: j } = await api(path, body);
    setJob(j);
    pollNow();
  } catch (e) {
    showAlert(e.message);
  }
}

async function stopJob() {
  if (!running() || job.cancelling) return;
  job.cancelling = true;
  invalidate('job');
  try { await api('/api/job/cancel', {}); } catch (e) { showAlert(e.message); }
  pollNow();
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
  setTimeout(run, 1000); // rAF doesn't run in background tabs; keep the tab title moving anyway
}

function flush() {
  if (dirty.job) { dirty.job = false; renderJob(); }
  if (dirty.list || dirty.table) {
    // While a job runs, redrawing the table may take at most about a tenth of the time.
    const minGap = running() ? Math.max(lastTableCost * 10, 250) : 0;
    const wait = minGap - (Date.now() - lastTableAt);
    if (wait > 0) {
      if (!delayedTable) { delayedTable = true; setTimeout(() => { delayedTable = false; invalidate('table'); }, wait); }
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
      <td class="num">${Number(it.score) || 0}</td>
      <td class="nowrap">${new Date(it.created * 1000).toLocaleDateString()}</td>
    </tr>`;
}

function renderTable() {
  const size = pageSize();
  const rows = pageRows();

  const hidden = list.length - filtered.length;
  $('filterNote').classList.toggle('hidden', hidden === 0);
  $('filterText').textContent = `Filters are hiding ${hidden} of ${list.length} items.`;

  let cap = '';
  if (scanInfo && scanInfo.partial && !(running() && job.type === 'scan')) {
    cap = 'The last scan stopped early, so this list may be incomplete. Scan again to see everything.';
  } else if (scanInfo && scanInfo.capped.length) {
    cap = `Reddit only lists about 1000 of your ${scanInfo.capped.join(' and ')}, so older ones may be missing here.` +
      (scanInfo.deep ? '' : ' Turn on Deep scan to find more.') +
      ' To find everything, use the Chrome extension with your Reddit data export.';
  } else if (scanInfo && scanInfo.gaps && scanInfo.gaps.length) {
    cap = `Reddit's newest-first list of your ${scanInfo.gaps.join(' and ')} doesn't fill the gaps left by deleted ones, so some older items may be missing here (deep scan found some of them). To find everything, use the Chrome extension with your Reddit data export.`;
  } else if (scanInfo && scanInfo.limitSeen && scanInfo.limitSeen.length) {
    cap = `An earlier scan saw Reddit's lists leave out some of your ${scanInfo.limitSeen.join(' and ')}, and Reddit doesn't list those again after newer ones are deleted, so some may still be missing here. To find everything, use the Chrome extension with your Reddit data export.`;
  }
  $('capNote').classList.toggle('hidden', !cap);
  $('capNote').textContent = cap;

  // A long list ("Show: All") is drawn in parts, so the page never freezes.
  const gen = ++tableGen;
  const tbody = $('rows');
  tbody.innerHTML = rows.length ? rows.slice(0, ROW_CHUNK).map(rowHtml).join('')
    : `<tr><td colspan="6" class="empty">${list.length ? 'Nothing matches these filters.' : running() && job.type === 'scan' ? 'Scanning…' : 'Scan your account to see your posts and comments.'}</td></tr>`;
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

function renderJob() {
  if (!job) return;
  $('jobCard').classList.remove('hidden');
  const busy = running();
  const STATUS = { running: 'in progress', done: 'done', stopped: 'stopped', error: 'stopped because of an error' };
  $('jobTitle').textContent = `${JOB_NAMES[job.type] || job.type} — ${STATUS[job.status] || job.status}`;
  const ph = busy && job.phase;
  let pct = ph ? (ph.total ? Math.round((ph.done / ph.total) * 100) : 0)
    : job.total ? Math.round((job.done / job.total) * 100) : busy ? 0 : 100;
  pct = Math.max(0, Math.min(100, pct));
  $('bar').style.width = (busy && pct === 0 ? 2 : pct) + '%';
  $('bar').parentElement.setAttribute('aria-valuenow', String(pct));

  let stats;
  if (ph) stats = `${ph.text}… ${ph.done}/${ph.total}`;
  else if (job.type === 'backup') stats = busy ? 'Preparing…' : '';
  else if (job.type === 'scan') stats = `${job.done}/${job.total || '?'} listings · ${job.found} items found`;
  else {
    stats = `${job.done}/${job.total} processed · ${job.ok} ok · ${job.failed} failed · ${job.skipped} skipped`;
    if (busy && job.actionStartedAt && job.done >= 3 && job.done < job.total) {
      const per = (job.now - job.actionStartedAt) / job.done;
      stats += ` · about ${fmtDuration(per * (job.total - job.done))} left`;
    }
  }
  $('jobStats').textContent = stats;
  $('jobNote').textContent = job.note || '';
  $('jobNote').classList.toggle('hidden', !job.note);

  const log = $('jobLog');
  if (log.dataset.seq !== `${job.id}:${logSeq}`) {
    log.dataset.seq = `${job.id}:${logSeq}`;
    const stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
    const hiddenNote = job.logHidden ? `(${job.logHidden.toLocaleString('en-US')} routine lines from earlier are not shown)\n` : '';
    log.textContent = hiddenNote + jobLog.join('\n');
    if (stick) log.scrollTop = log.scrollHeight;
  }

  $('cancelBtn').classList.toggle('hidden', !busy);
  $('cancelBtn').disabled = !!job.cancelling;
  const file = !busy && job.files && job.files.length ? job.files[job.files.length - 1] : null;
  $('downloadBtn').classList.toggle('hidden', !file);
  if (file) { $('downloadBtn').href = '/api/backups/' + encodeURIComponent(file); $('downloadBtn').download = file; }
  document.querySelectorAll('[data-action], [data-backup], #scanBtn, #threadBtn').forEach((b) => { b.disabled = busy; });
  document.title = busy ? `${pct}% · ${JOB_NAMES[job.type]} — Reddit History Manager` : 'Reddit History Manager';

  // Always-visible status bar at the bottom of the window while something runs.
  $('statusBar').classList.toggle('hidden', !busy);
  if (busy) {
    $('statusText').textContent = job.cancelling && !job.verifying ? 'Stopping…'
      : `${JOB_NAMES[job.type]}… ${job.note ? job.note : stats}`;
    $('statusBarFill').style.width = (pct === 0 ? 2 : pct) + '%';
    $('statusStop').disabled = !!job.cancelling;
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

$('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  try {
    await api('/api/login/password', Object.fromEntries(new FormData(e.target)));
    location.reload();
  } catch (err) {
    showAlert(err.message);
  } finally {
    btn.disabled = false;
  }
});

$('logoutBtn').addEventListener('click', async () => {
  if (running() && !window.confirm('Something is still running. Log out and stop it?')) return;
  try { await api('/api/logout', {}); } catch {}
  location.reload();
});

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

$('scanBtn').addEventListener('click', () => {
  const opts = { posts: $('scanPosts').checked, comments: $('scanComments').checked, deep: $('scanDeep').checked };
  if (!opts.posts && !opts.comments) return showAlert('Tick Posts, Comments, or both.');
  start('/api/scan', opts);
});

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

document.querySelectorAll('[data-backup]').forEach((btn) => btn.addEventListener('click', () => {
  if (!items.size) return showAlert('Scan your account first.');
  const scope = btn.dataset.backup;
  const arr = scope === 'selected' ? selectedVisible() : null;
  if (arr && !arr.length) return showAlert(selected.size ? 'The selected items are all hidden by your filters. Clear the filters to see them.' : 'Select some items first.');
  start('/api/backup', { ids: arr ? arr.map((it) => it.id) : undefined, opts: backupOpts() });
}));

$('threadBtn').addEventListener('click', () => {
  const input = $('threadUrl').value.trim();
  if (!input) return showAlert('Paste a link to a Reddit post first.');
  start('/api/backup', { threadUrl: input, opts: backupOpts() });
});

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

// ---------------------------------------------------------------- edit / delete

const ACTIONS = {
  edit: { word: 'EDIT', verb: 'overwrite the text of' },
  delete: { word: 'DELETE', verb: 'permanently delete' },
  edit_delete: { word: 'DELETE', verb: 'overwrite and then permanently delete' },
};

document.querySelectorAll('[data-action]').forEach((btn) => btn.addEventListener('click', async () => {
  const action = btn.dataset.action;
  if (running()) return showAlert('Please wait — something is already running.');
  const targets = selectedVisible();
  const hidden = hiddenSelectedCount();
  if (!targets.length) return showAlert(hidden ? 'The selected items are all hidden by your filters, so nothing would be changed. Clear the filters to see them.' : 'Select some items first.');
  const text = $('editText').value;
  if (action !== 'delete' && !text.trim()) return showAlert('Enter replacement text first.');
  if (action !== 'delete' && text.replace(/\{random\}/g, 'x'.repeat(24)).length > 10000) return showAlert('The replacement text is too long: Reddit allows at most 10,000 characters in a comment.');
  const ids = targets.map((it) => it.id);
  const n = ids.length;
  const a = ACTIONS[action];
  const delayMs = Math.min(Math.max(Number($('delay').value) || 0, 500), 60000);
  const est = fmtDuration(n * (delayMs + 800) * (action === 'edit_delete' ? 2 : 1));
  const noEdit = action === 'delete' ? 0 : targets.filter((it) => !it.isSelf || it.archived).length;
  const notes = [
    hidden ? `${hidden} other selected item${hidden > 1 ? 's are' : ' is'} hidden by your filters and won't be touched.` : '',
    noEdit ? `${noEdit} of them (link posts or archived items) can't be edited${action === 'edit' ? ' and will be skipped' : ', so they will only be deleted'}.` : '',
  ].filter(Boolean).join(' ');
  const ok = await confirmWord(`${a.word === 'EDIT' ? 'Edit' : 'Delete'} ${n} item${n > 1 ? 's' : ''}?`,
    `This will ${a.verb} ${n} item${n > 1 ? 's' : ''} on Reddit. It can't be undone. ${notes ? notes + ' ' : ''}A backup (${FORMAT_NAMES[backupFormat()]}) is saved to the backups/ folder first. It should take about ${est}, and keeps going even if you close this tab.`, a.word);
  if (!ok) return;
  start('/api/action', { action, ids, text, delayMs, keep: subList($('fKeep').value), opts: backupOpts() });
}));

$('cancelBtn').addEventListener('click', stopJob);
$('statusStop').addEventListener('click', stopJob);
$('statusDetails').addEventListener('click', () => $('jobCard').scrollIntoView({ behavior: 'smooth', block: 'start' }));

// ---------------------------------------------------------------- start

async function init() {
  const err = new URLSearchParams(location.search).get('error');
  if (err) { showAlert(err); history.replaceState(null, '', '/'); }
  let st;
  try {
    st = await api('/api/status');
  } catch (e) {
    $('loading').textContent = e.message;
    return;
  }
  $('loading').classList.add('hidden');
  if (!st.user) {
    $('loginView').classList.remove('hidden');
    $('redirectUri').textContent = st.redirectUri;
    if (!st.configured) {
      $('notConfigured').classList.remove('hidden');
      $('oauthBtn').classList.add('hidden');
    }
    return;
  }
  $('appView').classList.remove('hidden');
  $('userbox').classList.remove('hidden');
  $('username').textContent = 'u/' + st.user.name;
  if (st.job) {
    if (st.job.status !== 'running') announced = st.job.id; // finished before this page opened
    setJob(st.job);
    if (st.job.status === 'running') pollNow();
  }
  invalidate('list');
  loadSaved();
  // Even when the list is empty: it also brings the notes about what Reddit's lists left out.
  await loadItems().catch((e) => showAlert(e.message));
}

init();
