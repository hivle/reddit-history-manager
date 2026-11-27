'use strict';
const $ = (id) => document.getElementById(id);
let scanInfo = null;
let lastDone = -1;
const pageSize = () => { const n = Number($('pageSize').value); return n > 0 ? n : Infinity; };
let items = [];
let filtered = [];
const selected = new Set();
let page = 0;
let pollTimer = null;
let lastJobStatus = null;

// ---------------------------------------------------------------- helpers
async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.body ? 'POST' : opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (opts.raw) {
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    return res;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function showAlert(msg, ok = false) {
  const a = $('alert');
  a.textContent = msg;
  a.className = 'alert' + (ok ? ' ok' : '');
  clearTimeout(showAlert.t);
  showAlert.t = setTimeout(() => a.classList.add('hidden'), 8000);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const subList = (v) => v.split(/[,\s]+/).map((x) => x.replace(/^r\//i, '').toLowerCase()).filter(Boolean);

// ---------------------------------------------------------------- init / auth
async function init() {
  const err = new URLSearchParams(location.search).get('error');
  if (err) { showAlert(err); history.replaceState(null, '', '/'); }
  const st = await api('/api/status');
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
  if (st.itemCount) await loadItems();
  if (st.job) { renderJob(st.job); if (st.job.status === 'running') startPolling(); }
}

$('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  try {
    await api('/api/login/password', { body: Object.fromEntries(f) });
    location.reload();
  } catch (err) { showAlert(err.message); } finally { btn.disabled = false; }
});

$('logoutBtn').addEventListener('click', async () => { await api('/api/logout', { body: {} }); location.reload(); });

// ---------------------------------------------------------------- items / filters
async function loadItems() {
  const data = await api('/api/items');
  items = data.items.sort((a, b) => b.created - a.created);
  scanInfo = data.scan;
  const ids = new Set(items.map((i) => i.id));
  for (const id of [...selected]) if (!ids.has(id)) selected.delete(id);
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
  filtered = items.filter((it) =>
    (!type || it.kind === type) &&
    (Number.isNaN(older) || it.created <= cutoff) &&
    (Number.isNaN(maxScore) || it.score <= maxScore) &&
    (!only.length || only.includes(it.subreddit.toLowerCase())) &&
    (!keep.includes(it.subreddit.toLowerCase())) &&
    (!text || (it.title + ' ' + it.body).toLowerCase().includes(text)));
  page = Math.min(page, Math.max(0, Math.ceil(filtered.length / pageSize()) - 1));
  render();
}

['fType', 'fOlder', 'fMaxScore', 'fSubs', 'fKeep', 'fText'].forEach((id) => $(id).addEventListener('input', () => { page = 0; applyFilters(); }));

function pageRows() {
  const size = pageSize();
  return size === Infinity ? filtered : filtered.slice(page * size, page * size + size);
}

function render() {
  const size = pageSize();
  const rows = pageRows();
  const posts = items.filter((i) => i.kind === 'post').length;
  $('counts').textContent = items.length
    ? `${items.length} total (${posts} posts, ${items.length - posts} comments) · ${filtered.length} match · ${selected.size} selected`
    : '';

  const hidden = items.length - filtered.length;
  $('filterNote').classList.toggle('hidden', hidden === 0);
  $('filterText').textContent = `Filters are hiding ${hidden} of ${items.length} items.`;

  const capped = scanInfo && scanInfo.capped && scanInfo.capped.length ? scanInfo.capped.join(' and ') : '';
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
    : `<tr><td colspan="6" class="empty">${items.length ? 'Nothing matches these filters.' : 'Scan your account to see your posts and comments.'}</td></tr>`;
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

// ---------------------------------------------------------------- scan
$('scanBtn').addEventListener('click', async () => {
  try {
    const { job } = await api('/api/scan', { body: { posts: $('scanPosts').checked, comments: $('scanComments').checked, deep: $('scanDeep').checked } });
    renderJob(job);
    startPolling();
  } catch (e) { showAlert(e.message); }
});

// ---------------------------------------------------------------- backup
document.querySelectorAll('[data-backup]').forEach((btn) => btn.addEventListener('click', async () => {
  const scope = btn.dataset.scope;
  if (!items.length) return showAlert('Scan your account first.');
  if (scope === 'selected' && !selected.size) return showAlert('Select some items first.');
  try {
    const res = await api('/api/backup', { raw: true, body: { format: btn.dataset.backup, ids: scope === 'selected' ? [...selected] : undefined } });
    const name = (res.headers.get('Content-Disposition') || '').match(/filename="(.+)"/)?.[1] || 'reddit-backup';
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (e) { showAlert(e.message); }
}));

// ---------------------------------------------------------------- edit / delete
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
  const n = selected.size;
  const a = ACTIONS[action];
  const ok = await confirmWord(`${a.word === 'EDIT' ? 'Edit' : 'Delete'} ${n} item${n > 1 ? 's' : ''}?`,
    `This will ${a.verb} ${n} item${n > 1 ? 's' : ''} on Reddit. It cannot be undone. A backup is saved to the backups/ folder first.`, a.word);
  if (!ok) return;
  try {
    const { job } = await api('/api/action', { body: { action, ids: [...selected], text, delayMs: Number($('delay').value) || 0 } });
    renderJob(job);
    startPolling();
  } catch (e) { showAlert(e.message); }
}));

// ---------------------------------------------------------------- jobs
const JOB_NAMES = { scan: 'Scanning', edit: 'Editing', delete: 'Deleting', edit_delete: 'Editing & deleting' };

function renderJob(job) {
  if (!job) return;
  $('jobCard').classList.remove('hidden');
  const running = job.status === 'running';
  $('jobTitle').textContent = `${JOB_NAMES[job.type] || job.type} — ${running ? 'in progress' : job.status}`;
  const pct = job.total ? Math.round((job.done / job.total) * 100) : running ? 5 : 100;
  $('bar').style.width = pct + '%';
  $('jobStats').textContent = job.type === 'scan'
    ? `${job.done}/${job.total || '?'} listings · ${job.found || 0} items found`
    : `${job.done}/${job.total} processed · ${job.ok} ok · ${job.failed} failed · ${job.skipped} skipped`;
  const log = $('jobLog');
  const stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
  log.textContent = job.log.join('\n');
  if (stick) log.scrollTop = log.scrollHeight;
  $('cancelBtn').classList.toggle('hidden', !running);
  document.querySelectorAll('[data-action], #scanBtn').forEach((b) => { b.disabled = running; });
}

function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    try {
      const { job } = await api('/api/job');
      renderJob(job);
      if (job.status !== 'running') {
        clearInterval(pollTimer);
        if (lastJobStatus !== job.id + job.status) {
          lastJobStatus = job.id + job.status;
          await loadItems();
          showAlert(job.type === 'scan' ? `Scan complete: ${items.length} items found.` : `Done: ${job.ok} ok, ${job.failed} failed, ${job.skipped} skipped.`, job.failed === 0 && job.status !== 'error');
        }
      } else if (job.type !== 'scan' && job.done !== lastDone) {
        lastDone = job.done;
        await loadItems();
      }
    } catch (e) { clearInterval(pollTimer); showAlert(e.message); }
  }, 1000);
}

$('cancelBtn').addEventListener('click', () => api('/api/job/cancel', { body: {} }).then((r) => renderJob(r.job)));

init().catch((e) => showAlert(e.message));
