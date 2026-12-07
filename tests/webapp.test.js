'use strict';
// End-to-end tests for the self-hosted web app (server.js + public/) against the fake Reddit.
// The server runs as a child process whose outgoing HTTPS requests go to the fake
// (tests/route-to-fake.js); the browser reaches the fake the same way the extension tests do.
// Run: node tests/webapp.test.js   (needs Playwright with Chromium installed, and openssl)

const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { createFakeReddit } = require('./fake-reddit');
const { startFakeServer } = require('./https-fake');

const ROOT = path.join(__dirname, '..');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'rhm-web-'));
const BK = path.join(OUT, 'backups');
let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) failures++; };

let fake = createFakeReddit();
let server;
let app;
let appLog = '';

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function startApp(fakePort) {
  const port = await freePort();
  app = spawn(process.execPath, ['-r', path.join(__dirname, 'route-to-fake.js'), path.join(ROOT, 'server.js')], {
    cwd: OUT,
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', FAKE_PORT: String(fakePort), BACKUP_DIR: BK,
      REDDIT_CLIENT_ID: 'test-client', REDDIT_CLIENT_SECRET: 'test-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  app.stdout.on('data', (d) => { appLog += d; });
  app.stderr.on('data', (d) => { appLog += d; });
  const t0 = Date.now();
  while (!/running at/.test(appLog)) {
    if (app.exitCode !== null || Date.now() - t0 > 15000) throw new Error('the app did not start:\n' + appLog);
    await new Promise((r) => setTimeout(r, 100));
  }
  return port;
}

// A plain request to the app, for the checks a browser page can't make (other Host or Origin headers).
function raw(port, { method = 'GET', pathname = '/', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function main() {
  server = await startFakeServer(OUT, () => fake);
  const port = await startApp(server.port);
  const base = `http://localhost:${port}`;
  const browser = await chromium.launch({ channel: 'chromium', args: server.chromiumArgs });
  const ctx = await browser.newContext({ acceptDownloads: true, ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const downloads = [];
  page.on('download', (d) => downloads.push(d));

  const open = async () => {
    await page.goto(base + '/');
    await page.waitForSelector('#loading.hidden', { state: 'attached', timeout: 20000 });
  };
  const alertText = () => page.textContent('#alert');
  // Clear the previous message first so a stale "Backup saved" can't satisfy the next wait.
  const act = async (sel) => { await page.evaluate(() => { document.getElementById('alert').textContent = ''; }); await page.click(sel); };
  const waitAlert = (re, timeout = 60000) => page.waitForFunction((src) => new RegExp(src).test(document.getElementById('alert').textContent), re.source, { timeout });
  // Files the browser downloaded since the last call (waits briefly for `expect` of them).
  const files = async (expect = 0) => {
    const t0 = Date.now();
    while (downloads.length < expect && Date.now() - t0 < 10000) await page.waitForTimeout(100);
    const out = [];
    for (const d of downloads.splice(0)) {
      const p = path.join(OUT, 'dl-' + d.suggestedFilename());
      await d.saveAs(p);
      out.push(p);
    }
    return out;
  };
  const saved = () => (fs.existsSync(BK) ? fs.readdirSync(BK) : []);
  const scan = async (deep = false) => {
    if (await page.isChecked('#scanDeep') !== deep) await page.click('#scanDeep');
    await act('#scanBtn');
    await waitAlert(/Scan (complete|stopped)/);
    await page.waitForFunction(() => /\d+ total/.test(document.getElementById('counts').textContent));
  };
  const confirm = async (word) => { await page.fill('#cInput', word); await page.click('#cOk'); };
  const selectWhere = async (fn) => {
    await page.selectOption('#pageSize', '0');
    await page.click('#selNone');
    const ids = await page.$$eval('#rows tr[data-id]', (trs) => trs.map((t) => t.dataset.id));
    for (const id of ids.filter(fn)) await page.click(`#rows tr[data-id="${id}"] td.cb`);
  };

  // ---------------------------------------------------------------- 1. log in (password, then Reddit's own login page)
  await open();
  check(await page.isVisible('#loginView') && await page.isVisible('#oauthBtn'), 'shows the log-in screen');
  await page.click('.pwlogin summary');
  await page.fill('input[name=username]', 'tester');
  await page.fill('input[name=password]', 'wrong');
  await act('#pwForm button');
  await waitAlert(/wrong username or password|failed|Stopped|HTTP/, 20000);
  check(/wrong username or password/.test(await alertText()), `a wrong password gives a clear message (${await alertText()})`);
  fake.state.webAppKeys = true;
  await page.fill('input[name=password]', 'pw');
  await act('#pwForm button');
  await waitAlert(/web app|failed|Stopped|HTTP/, 20000);
  check(/keys belong to a "web app".*Log in with Reddit/.test(await alertText()), `password login with "web app" keys explains what to do (${await alertText()})`);
  fake.state.webAppKeys = false;
  await page.fill('input[name=password]', 'pw');
  await page.click('#pwForm button');
  await page.waitForSelector('#appView:not(.hidden)');
  check((await page.textContent('#username')) === 'u/tester', 'logs in with username and password');
  const cookie = (await ctx.cookies()).find((c) => c.name === 'rc_sid');
  check(cookie && cookie.httpOnly && cookie.sameSite === 'Lax' && cookie.expires > Date.now() / 1000 + 6 * 86400,
    'the session cookie is HttpOnly and SameSite=Lax, and survives closing the browser (a week)');
  await page.click('#logoutBtn');
  await page.waitForSelector('#loginView:not(.hidden)');
  await page.click('#oauthBtn');
  await page.waitForSelector('#appView:not(.hidden)', { timeout: 20000 });
  check((await page.textContent('#username')) === 'u/tester' && fake.count(/authorize/) === 1, 'logs in through Reddit\'s own login page (OAuth)');

  // ---------------------------------------------------------------- 2. scan
  await scan(true);
  check(/9 total/.test(await page.textContent('#counts')), `scan finds all 9 items (${await page.textContent('#counts')})`);
  check(fake.count(/sort=top/) >= 1 && !(await page.isVisible('#capNote')),
    'deep scan also checks other sort orders for a small account (deleted items leave gaps in Reddit\'s lists), and has nothing to warn about');
  check(fake.count(/oauth\.reddit\.com\/user\/tester\/comments\?/) >= 1 && fake.count(/\.json/) === 0, 'uses the official API (oauth.reddit.com, no .json pages)');

  // ---------------------------------------------------------------- 2b. renewing the login during a job survives a hiccup at Reddit's login service
  fake.state.expireToken = true;
  fake.state.tokenHiccups = 2;
  await scan(false);
  check(/Scan complete/.test(await alertText()) && fake.state.tokenHiccups === 0 && /9 total/.test(await page.textContent('#counts')),
    `a hiccup while renewing the login is retried instead of stopping the job (${await alertText()})`);

  // ---------------------------------------------------------------- 3. default web-page backup
  await page.check('#bkThreads');
  await page.check('#bkCtxMedia');
  check(await page.isChecked('input[name=bkFormat][value=html]'), 'web page is the default backup format');
  await act('[data-backup=all]');
  await waitAlert(/Backup saved|Stopped/);
  check(/Backup saved/.test(await alertText()), `backup finishes (${await alertText()})`);
  const [htmlFile] = await files(1);
  check(htmlFile && htmlFile.endsWith('.html') && saved().some((n) => n.endsWith('.html')), `the backup is downloaded and kept in the backups folder (${htmlFile && path.basename(htmlFile)})`);
  {
    const view = await ctx.newPage();
    const viewErrors = [];
    view.on('pageerror', (e) => viewErrors.push(e.message));
    view.on('dialog', (d) => { viewErrors.push('dialog: ' + d.message()); d.dismiss(); });
    await view.goto('file://' + htmlFile);
    const n = await view.$$eval('.item', (els) => els.length);
    check(n === 9, `backup page shows all 9 items (${n})`);
    await view.fill('#q', 'pineapple');
    await view.waitForTimeout(400);
    const visible = await view.$$eval('.item', (els) => els.filter((e) => !e.hidden).length);
    check(visible === 1, `search box filters the backup page (${visible} match "pineapple")`);
    await view.fill('#q', '');
    await view.waitForTimeout(300);
    await view.locator('img[data-media]').first().scrollIntoViewIfNeeded();
    await view.waitForTimeout(500);
    const loaded = await view.$$eval('img[data-media]', (els) => els.filter((e) => (e.getAttribute('src') || '').startsWith('data:image/')).length);
    check(loaded >= 1, `images are built into the page and load (${loaded})`);
    const html = fs.readFileSync(htmlFile, 'utf8');
    check(!/<script>alert\(1\)<\/script>/.test(html) && !/href="javascript:/i.test(html), 'comment text cannot inject scripts or javascript: links');
    check(/Loaded via load-more/.test(html) && /Behind continue-this-thread/.test(html) && /Nested load-more reply/.test(html), 'whole threads include "load more" and "continue this thread" replies');
    check(/Pizza, obviously\./.test(html), 'shows the comment each reply was answering');
    check(fake.count(/GET i\.redd\.it\/ga\.png/) === 1 && fake.count(/GET preview\.redd\.it\/gb\.png/) === 1 && fake.count(/GET external-preview\.redd\.it\/cat\.png/) === 1,
      'gallery originals are saved, with Reddit\'s copies used when an original or an Imgur image is gone');
    check(fake.count(/GET v\.redd\.it\/vid\/DASH_audio\.mp4/) === 1 && /data-audio="\d+"/.test(html), 'Reddit videos are saved with their sound');
    check(fake.count(/GET v\.redd\.it\/iv1\/DASHPlaylist\.mpd/) === 1 && fake.count(/GET v\.redd\.it\/iv1\/CMAF_360\.mp4/) === 1 &&
      fake.count(/GET v\.redd\.it\/iv1\/CMAF_AUDIO_64\.mp4/) === 1 && fake.count(/GET v\.redd\.it\/iv1\/DASH_/) === 0,
      'a video inside a text post is saved from its playlist, with sound (newer CMAF file names)');
    check(viewErrors.length === 0, `backup page has no script errors (${viewErrors.join('; ')})`);
    await view.close();
  }
  await page.uncheck('#bkCtxMedia');
  await page.waitForFunction(() => !document.getElementById('savedBox').classList.contains('hidden'));
  check(/\(1\)/.test(await page.textContent('#savedCount')), 'the saved backups list shows the new backup');

  // ---------------------------------------------------------------- 4. ZIP, CSV and JSON
  await page.check('input[name=bkFormat][value=zip]');
  await act('[data-backup=all]');
  await waitAlert(/Backup saved|Stopped/);
  const [zipFile] = await files(1);
  try {
    const names = execFileSync('python3', ['-I', '-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print("\\n".join(z.namelist()))', zipFile]).toString().split('\n');
    check(names.includes('index.html') && names.includes('backup.json') && names.includes('backup.csv') && names.some((n) => n.startsWith('media/')) && names.includes('threads/t3_txt.html'),
      `ZIP is valid and has the page, data, media and threads (${names.length - 1} files)`);
  } catch (e) { check(false, 'ZIP opens with Python zipfile: ' + e.message); }

  await page.check('input[name=bkFormat][value=csv]');
  check(await page.isDisabled('#bkMedia'), 'media option is greyed out for the spreadsheet format');
  await act('[data-backup=all]');
  await waitAlert(/Backup saved|Stopped/);
  const [csvFile] = await files(1);
  check(csvFile && csvFile.endsWith('.csv') && fs.readFileSync(csvFile, 'utf8').includes(`"'=HYPERLINK(""http://evil.example`), 'CSV neutralises formula-like text');

  await page.check('input[name=bkFormat][value=json]');
  await selectWhere((id) => id === 't3_self' || id === 't1_m1');
  await act('[data-backup=selected]');
  await waitAlert(/Backup saved|Stopped/);
  const [jsonFile] = await files(1);
  const data = jsonFile && JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
  check(data && data.records.length === 2 && data.records[0].raw, `"Back up selected" saves just the selected items, with raw data (${data && data.records.length})`);
  await page.click('#selNone');

  // ---------------------------------------------------------------- 5. threads by link
  await page.check('input[name=bkFormat][value=html]');
  await page.fill('#threadUrl', 'https://reddit.com/r/AskReddit/s/AbC123');
  await act('#threadBtn');
  await waitAlert(/Backup saved|Stopped/);
  const [threadFile] = await files(1);
  check(threadFile && /thread-txt/.test(threadFile) && /What is your favourite food/.test(fs.readFileSync(threadFile, 'utf8')),
    `saves a thread from a reddit.com/r/…/s/… share link (${threadFile && path.basename(threadFile)}; ${await alertText()})`);

  await page.fill('#threadUrl', 'https://www.reddit.com/r/AskReddit/s/NoRedirect1');
  await act('#threadBtn');
  await waitAlert(/Backup saved|Stopped/);
  const [threadFile2] = await files(1);
  check(threadFile2 && /thread-txt/.test(threadFile2), `a share link that doesn't redirect is followed through the page it leads to (${await alertText()})`);
  await page.fill('#threadUrl', 'https://v.redd.it/vidpost');
  await act('#threadBtn');
  await waitAlert(/Backup saved|Stopped/);
  const [threadFile3] = await files(1);
  check(threadFile3 && /thread-vid/.test(threadFile3), `a link to a video saves the thread of its post (${await alertText()})`);
  await page.fill('#threadUrl', 'https://i.redd.it/6dc1n2kv8xbc1.jpeg');
  await act('#threadBtn');
  await waitAlert(/Backup saved|Stopped/);
  check(/address of a picture or video, not of a post/.test(await alertText()) && !(await files()).length, `a link to a picture file is explained, not looked up as a post (${await alertText()})`);

  await page.fill('#threadUrl', 'https://www.reddit.com/r/secret/comments/priv/private_post/');
  await act('#threadBtn');
  await waitAlert(/Backup saved|Stopped/);
  const privFiles = await files();
  check(privFiles.length === 0 && /Couldn't save that thread: Reddit refused access \(HTTP 403\)\. It may be private/.test(await alertText()),
    `a private thread gives a clear error instead of an empty backup (${await alertText()})`);

  // ---------------------------------------------------------------- 6. delete: safety backup first, then check with Reddit
  fake = createFakeReddit({ silentFail: ['t1_m2'] });
  await scan(false);
  await selectWhere((id) => id.startsWith('t1_'));
  await page.fill('#delay', '0');
  const before6 = saved().length;
  await act('[data-action=delete]');
  await confirm('DELETE');
  await waitAlert(/^(Done|Stopped)/);
  const firstDel = fake.state.requests.findIndex((r) => r.includes('/api/del'));
  check(saved().length === before6 + 1 && saved().some((n) => /-delete-/.test(n)) && (await files()).length === 0,
    'a safety backup is saved in the backups folder before deleting (and not pushed as a download)');
  check(firstDel > 0, 'deletes were sent');
  check(/1 of 4 changes did not go through/.test(await page.textContent('#jobLog')), 'verification catches a delete that silently failed');
  check(/6 total/.test(await page.textContent('#counts')), `the failed item is back in the list (${await page.textContent('#counts')})`);
  await page.selectOption('#pageSize', '0');
  check(/on: Funny video/.test((await page.textContent('#rows tr[data-id="t1_m2"]')) || ''), 'the item put back keeps the title of its post');
  check(!(await page.isVisible('#statusBar')) && await page.isVisible('#downloadBtn'), 'status bar hides when the job ends, and the safety backup can be downloaded');

  // ---------------------------------------------------------------- 7. edit: archived skipped, Reddit's edit limit waited out, edit verified
  fake.state.editRateLimit = 1;
  await selectWhere((id) => id === 't3_self' || id === 't3_old');
  await page.fill('#editText', 'gone {random}');
  await act('[data-action=edit]');
  await confirm('EDIT');
  await waitAlert(/^(Done|Stopped)/);
  const elog = await page.textContent('#jobLog');
  check(/Skipped post in r\/pics \(t3_old\): Reddit doesn't allow editing archived items/.test(elog), 'archived post is skipped for edits');
  check(/all 1 changes went through/.test(elog) && /^gone [A-Za-z0-9]{24}$/.test(fake.state.things.get('t3_self').selftext), 'edit is applied and verified');
  check(fake.count(/POST oauth\.reddit\.com\/api\/editusertext/) === 2, 'when Reddit says "you are doing that too much", the edit is retried after waiting');
  const rowText = await page.textContent('#rows tr[data-id="t3_self"]');
  check(/gone [A-Za-z0-9]{24}/.test(rowText), 'the list shows the new text after the edit');

  // ---------------------------------------------------------------- 7b. filters protect selected items they hide; Enter confirms
  fake = createFakeReddit();
  await scan(false);
  await selectWhere((id) => id.startsWith('t1_'));
  await page.fill('#fKeep', 'videos');
  await page.waitForFunction(() => /hidden by filters/.test(document.getElementById('counts').textContent));
  await page.fill('#delay', '0');
  await act('[data-action=delete]');
  check(/1 other selected item is hidden by your filters/.test(await page.textContent('#cBody')), 'the confirm box says which selected items will be left alone');
  await page.fill('#cInput', 'DELETE');
  await page.press('#cInput', 'Enter');
  await waitAlert(/^(Done|Stopped)/);
  check(fake.state.things.get('t1_m2').author === 'tester' && fake.count(/\/api\/del/) === 3,
    `pressing Enter confirms, and an item hidden by "Keep subreddits" is not deleted (${fake.count(/\/api\/del/)} deleted)`);
  await page.fill('#fKeep', '');

  // The server also refuses to touch a "Keep" subreddit, whatever the page sends.
  const keepJob = await page.evaluate(async () => {
    const post = (p, b) => fetch(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json());
    await post('/api/action', { action: 'delete', ids: ['t1_m2'], keep: ['Videos'], delayMs: 0, opts: { format: 'json', media: false, context: false, threads: false } });
    for (let i = 0; i < 100; i++) {
      const { job } = await (await fetch('/api/job')).json();
      if (job.status !== 'running') return job;
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  });
  check(keepJob && keepJob.skipped === 1 && fake.state.things.get('t1_m2').author === 'tester' && keepJob.log.some((l) => /Keep subreddits/.test(l)),
    'the server skips items in a "Keep subreddits" subreddit even if asked to change them');
  await open();

  // ---------------------------------------------------------------- 7c. "Edit, then delete" when an edit fails
  fake = createFakeReddit({ editErrors: { t1_m1: 'SOMETHING_ODD', t1_m2: 'TOO_OLD' } });
  await scan(false);
  await selectWhere((id) => id === 't1_m1' || id === 't1_m2');
  await page.fill('#editText', 'gone');
  await act('[data-action=edit_delete]');
  await confirm('DELETE');
  await waitAlert(/^(Done|Stopped)/);
  const log7c = await page.textContent('#jobLog');
  check(fake.state.things.get('t1_m2').author === '[deleted]' && /won't let comment in r\/videos \(t1_m2\) be edited/.test(log7c),
    'an item Reddit will never let you edit is still deleted');
  check(fake.state.things.get('t1_m1').author === 'tester' && /not deleted, because overwriting it first didn't work/.test(log7c) && /1 ok, 1 failed/.test(await alertText()),
    `an item whose overwrite failed for another reason is left for another try, not deleted unedited (${await alertText()})`);

  // ---------------------------------------------------------------- 7d. Reddit's "blocked by network security" page
  fake = createFakeReddit({ blocked: true });
  await act('#scanBtn');
  await waitAlert(/^(Done|Stopped)|Scan (complete|stopped)|blocked/);
  check(/blocked this request as suspicious.*VPN/.test(await alertText()),
    `Reddit's network-security block gets its own explanation (${await alertText()})`);

  // ---------------------------------------------------------------- 8. rate limiting and a server hiccup during a scan
  fake = createFakeReddit({ rateLimitAt: [3, 4], serverErrorAt: [6] });
  await scan(false);
  check(/Scan complete: 9 items/.test(await alertText()), `scan survives "slow down" and server errors (${await alertText()})`);

  // ---------------------------------------------------------------- 9. the Reddit login stops working in the middle of deleting
  fake = createFakeReddit({ logoutAfterPosts: 2 });
  await scan(false);
  await selectWhere((id) => id.startsWith('t1_'));
  await page.fill('#delay', '0');
  await act('[data-action=delete]');
  await confirm('DELETE');
  await waitAlert(/^(Done|Stopped)/);
  const deleted = [...fake.state.things.values()].filter((d) => d.author === '[deleted]').length;
  check(/no longer accepts this login/.test(await alertText()) && /2 item\(s\) were changed/.test(await alertText()) && deleted === 2,
    `stops cleanly when the Reddit login stops working mid-job (${deleted} deleted, alert: ${await alertText()})`);
  fake.state.loggedIn = true;

  // ---------------------------------------------------------------- 10. backup can't be saved -> nothing deleted
  fake = createFakeReddit();
  await scan(false);
  await selectWhere((id) => id.startsWith('t1_'));
  fs.renameSync(BK, BK + '.real');
  fs.writeFileSync(BK, 'not a folder');
  try {
    await act('[data-action=delete]');
    await confirm('DELETE');
    await waitAlert(/^(Done|Stopped)/);
  } finally {
    fs.unlinkSync(BK);
    fs.renameSync(BK + '.real', BK);
  }
  check(fake.count(/\/api\/del/) === 0 && /Could not save the backup file.*Nothing was changed/.test(await alertText()), `nothing is deleted when the backup file can't be saved (${await alertText()})`);

  // ---------------------------------------------------------------- 11. jobs keep running without the page; Stop button
  // (the posts, which are deleted first, only pretend to be deleted: the check afterwards must notice)
  fake = createFakeReddit({ silentFail: ['t3_img', 't3_gal', 't3_self', 't3_link'] });
  await scan(false);
  await selectWhere((id) => id.startsWith('t1_') || id.startsWith('t3_'));
  await page.fill('#delay', '1500');
  await act('[data-action=delete]');
  await confirm('DELETE');
  await page.waitForFunction(() => /Deleted/.test(document.getElementById('jobLog').textContent), null, { timeout: 30000 });
  await open(); // like closing the tab and coming back
  await page.waitForFunction(() => /Deleted/.test(document.getElementById('jobLog').textContent), null, { timeout: 10000 });
  check(await page.isVisible('#statusBar') && /%/.test(await page.title()), 'after reloading the page, the running job and its progress are shown again');
  {
    const { job } = JSON.parse((await raw(port, { pathname: '/api/status', headers: { Cookie: `rc_sid=${(await ctx.cookies()).find((c) => c.name === 'rc_sid').value}` } })).body);
    const q = await raw(port, { pathname: `/api/job?job=${job.id}&seq=${job.logSeq}&removed=${job.removed.length}`, headers: { Cookie: `rc_sid=${(await ctx.cookies()).find((c) => c.name === 'rc_sid').value}` } });
    const inc = JSON.parse(q.body).job;
    check(inc.log.length <= 1 && inc.removed.length <= 1, `polling only sends what's new (${inc.log.length} log lines, ${inc.removed.length} ids)`);
  }
  await page.click('#statusStop');
  await waitAlert(/^(Done|Stopped)/);
  const n11 = fake.count(/\/api\/del/);
  check(/^Stopped/.test(await alertText()) && n11 >= 1 && n11 < 9, `Stop ends the job early (${n11} of 9 deleted)`);
  await page.waitForTimeout(1200);
  const gone11 = [...fake.state.things.values()].filter((d) => d._owner === 'tester' && d.author === '[deleted]').length;
  const shown = Number(((await page.textContent('#counts')).match(/(\d+) total/) || [])[1]);
  check(/Checked with Reddit: \d+ of \d+ changes did not go through/.test(await page.textContent('#jobLog')) && shown === 9 - gone11,
    `after Stop, the changes are still checked with Reddit: deleted items leave the list, a delete that silently did nothing stays (${shown} shown, ${gone11} really deleted)`);

  // ---------------------------------------------------------------- 12. deep scan past the 1000 cap
  fake = createFakeReddit({ bulkComments: 1100, rateWindow: { limit: 30, seconds: 8 } });
  const t12 = Date.now();
  await scan(true);
  const total = Number(((await page.textContent('#counts')).match(/(\d+) total/) || [])[1]);
  check(total > 1000 && await page.isVisible('#capNote'), `deep scan finds more than the 1000 cap (${total}) and warns about the limit`);
  check(fake.state.got429 === 0, `requests are spread out so Reddit never has to say "slow down" (${fake.state.got429} refused, ${fake.state.requests.length} requests in ${Math.round((Date.now() - t12) / 1000)}s)`);
  check(fake.count(/sort=top&t=(day|week|month|year)/) === 0, 'deep scan skips "top of the past week" etc. when the newest-first list already reaches further back');

  // ---------------------------------------------------------------- 12a. deep scan when earlier deletions emptied the newest-first list
  // Reddit's lists stop at about 1000 items and don't fill the gaps deleted items leave: here the
  // newest 1000 comments were deleted, so the newest-first list shows almost nothing.
  fake = createFakeReddit({ bulkComments: 1100, deletedBulk: 1000 });
  await scan(false);
  const shallow = Number(((await page.textContent('#counts')).match(/(\d+) total/) || [])[1]);
  check(/earlier scan saw Reddit's lists leave out some of your comments/.test(await page.textContent('#capNote')),
    `after the items an earlier scan found are deleted, the list still says Reddit may be leaving some out (${await page.textContent('#capNote')})`);
  await scan(true);
  const deepTotal = Number(((await page.textContent('#counts')).match(/(\d+) total/) || [])[1]);
  check(shallow === 9 && deepTotal === 109 && /gaps left by deleted ones/.test(await page.textContent('#capNote')),
    `deep scan finds the older items hidden behind deleted ones (${shallow} without, ${deepTotal} with deep scan) and says some may still be missing`);

  // ---------------------------------------------------------------- 13. the server protects itself
  const sid = (await ctx.cookies()).find((c) => c.name === 'rc_sid').value;
  const json = { 'Content-Type': 'application/json', Cookie: `rc_sid=${sid}` };
  check((await raw(port, { method: 'POST', pathname: '/api/scan', headers: { ...json, Origin: 'https://evil.example' }, body: '{}' })).status === 403, 'another website can\'t start jobs (Origin check)');
  check((await raw(port, { method: 'POST', pathname: '/api/scan', headers: { Cookie: `rc_sid=${sid}`, 'Content-Type': 'text/plain' }, body: '{}' })).status === 415, 'a form-style POST is refused');
  check((await raw(port, { pathname: '/', headers: { Host: `evil.example:${port}` } })).status === 403, 'requests addressed to another host name are refused (DNS rebinding)');
  check((await raw(port, { pathname: '/api/backups/..%2Fserver.js', headers: json })).status === 404 && (await raw(port, { pathname: '/%2e%2e/server.js' })).status === 404,
    'files outside the backups and public folders can\'t be downloaded');
  const one = saved().find((n) => n.endsWith('.html'));
  const dl = await raw(port, { pathname: '/api/backups/' + one, headers: json });
  check(dl.status === 200 && /attachment/.test(dl.headers['content-disposition']) && /sandbox/.test(dl.headers['content-security-policy']) && dl.headers['x-content-type-options'] === 'nosniff',
    'backups are served as downloads, never as pages of this app');
  check((await raw(port, { pathname: '/api/backups/' + one })).status === 401, 'backups can\'t be downloaded without logging in');
  check((await raw(port, { pathname: '/style.css' })).status === 200, 'the shared stylesheet is served');

  check(errors.length === 0, `no script errors in the app page (${errors.join('; ')})`);
  await browser.close();
}

main()
  .catch((e) => { console.log('FAIL  test crashed: ' + (e.stack || e.message)); failures++; })
  .finally(async () => {
    if (app && app.exitCode === null) app.kill();
    if (server) await server.close();
    if (failures && appLog) console.log('\n--- app output ---\n' + appLog.slice(-3000));
    console.log(failures ? `\n${failures} check(s) failed` : '\nAll web app checks passed');
    process.exit(failures ? 1 : 0);
  });
