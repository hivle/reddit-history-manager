'use strict';
// End-to-end tests for the Chrome extension against the fake Reddit in fake-reddit.js.
// Run: node tests/extension.test.js   (needs Playwright with Chromium installed)

const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createFakeReddit } = require('./fake-reddit');
const { startFakeServer } = require('./https-fake');

const EXT = path.join(__dirname, '..', 'extension');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'rhm-ext-'));
let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) failures++; };

let fake = createFakeReddit();
let server;

// A Chromium profile with the extension loaded and a Reddit login cookie. The cookie is
// SameSite=Lax (the browser default) to check that Chrome still sends it from the extension.
async function launch(name, prefs) {
  const dir = path.join(OUT, name);
  if (prefs) {
    fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Default', 'Preferences'), JSON.stringify(prefs));
  }
  const ctx = await chromium.launchPersistentContext(dir, {
    channel: 'chromium', headless: true, ignoreHTTPSErrors: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, ...server.chromiumArgs],
  });
  await ctx.addCookies([{ name: 'reddit_session', value: 'abc', domain: '.reddit.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  return { ctx, extId: sw.url().split('/')[2] };
}

async function main() {
  server = await startFakeServer(OUT, () => fake);
  const { ctx, extId } = await launch('profile');
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // Opens the app. Unless stub is false, chrome.downloads is replaced so the test can read the
  // saved files and simulate a download that fails.
  const open = async (stub = true) => {
    await page.goto(`chrome-extension://${extId}/app.html`);
    await page.waitForSelector('#loading.hidden', { state: 'attached', timeout: 20000 });
    if (stub) await page.evaluate(() => {
      window.__files = [];
      window.__failDownload = false;
      let seq = 0;
      const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
      window.__downloadCalls = 0;
      chrome.downloads.download = async (o) => {
        window.__downloadCalls++;
        const buf = new Uint8Array(await (await fetch(o.url)).arrayBuffer());
        if (!window.__failDownload) window.__files.push({ name: o.filename, b64: b64(buf) });
        return ++seq;
      };
      // __failDownload: false, or a Chrome download error code such as 'FILE_NO_SPACE' or 'USER_CANCELED'
      chrome.downloads.search = async ({ id }) => [window.__failDownload ? { id, state: 'interrupted', error: window.__failDownload } : { id, state: 'complete' }];
      chrome.downloads.show = () => {};
    });
  };
  const alertText = () => page.textContent('#alert');
  // Clear the previous message first so a stale "Backup saved" can't satisfy the next wait.
  const act = async (sel) => { await page.evaluate(() => { document.getElementById('alert').textContent = ''; }); await page.click(sel); };
  const waitAlert = (re, timeout = 60000) => page.waitForFunction((src) => new RegExp(src).test(document.getElementById('alert').textContent), re.source, { timeout });
  const files = async () => {
    const list = await page.evaluate(() => window.__files.splice(0));
    return list.map((f) => {
      const p = path.join(OUT, path.basename(f.name));
      fs.writeFileSync(p, Buffer.from(f.b64, 'base64'));
      return p;
    });
  };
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
  const rowText = async (id) => {
    await page.selectOption('#pageSize', '0'); // the table is redrawn on the next frame
    const row = await page.waitForSelector(`#rows tr[data-id="${id}"]`, { timeout: 10000 }).catch(() => null);
    return row ? (await row.textContent()).replace(/\s+/g, ' ').trim() : '(row not shown)';
  };

  // ---------------------------------------------------------------- 1. logged out, then in
  fake = createFakeReddit({ loggedIn: false });
  await open();
  check(await page.isVisible('#loginView'), 'shows the log-in screen when logged out of Reddit');
  fake.state.loggedIn = true;
  await page.click('#retryBtn');
  await page.waitForSelector('#appView:not(.hidden)');
  check((await page.textContent('#username')) === 'u/tester', 'Retry picks up the Reddit login');

  // ---------------------------------------------------------------- 1b. Reddit's "blocked by network security" page
  // Reddit shows this page to anyone who isn't logged in, and to networks it distrusts: the log-in
  // screen covers both.
  fake = createFakeReddit({ blocked: true });
  await open();
  check(await page.isVisible('#loginView') && /VPN/.test(await page.textContent('#loginView')) && !/suspicious/.test(await alertText()),
    `Reddit's "blocked by network security" page leads to the log-in screen, which also mentions VPNs (${await alertText() || 'no alert'})`);
  fake = createFakeReddit();
  await page.click('#retryBtn');
  await page.waitForSelector('#appView:not(.hidden)');

  // ---------------------------------------------------------------- 2. small scan skips deep sorts
  await scan(true);
  check(/9 total/.test(await page.textContent('#counts')), `scan finds all 9 items (${await page.textContent('#counts')})`);
  check(fake.count(/sort=top/) >= 1 && !(await page.isVisible('#capNote')),
    'deep scan also checks other sort orders for a small account (deleted items leave gaps in Reddit\'s lists), and has nothing to warn about');

  // ---------------------------------------------------------------- 3. default web-page backup
  await page.check('#bkThreads');
  await page.check('#bkCtxMedia');
  check(await page.isChecked('input[name=bkFormat][value=html]'), 'web page is the default backup format');
  await act('[data-backup=all]');
  await waitAlert(/Backup saved/);
  let [htmlFile] = await files();
  check(htmlFile && htmlFile.endsWith('.html'), `web-page backup saved as a single .html file (${htmlFile && path.basename(htmlFile)})`);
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
    const imgs = await view.$$eval('img[data-media]', (els) => els.length);
    await view.evaluate(() => window.scrollTo(0, 0));
    await view.locator('img[data-media]').first().scrollIntoViewIfNeeded();
    await view.waitForTimeout(500);
    const loaded = await view.$$eval('img[data-media]', (els) => els.filter((e) => (e.getAttribute('src') || '').startsWith('data:image/')).length);
    check(imgs >= 3 && loaded >= 1, `images are built into the page and load (${loaded}/${imgs})`);
    const html = fs.readFileSync(htmlFile, 'utf8');
    check(!/<script>alert\(1\)<\/script>/.test(html) && !/href="javascript:/i.test(html), 'comment text cannot inject scripts or javascript: links');
    check(/Loaded via load-more/.test(html) && /Behind continue-this-thread/.test(html), 'whole thread includes "load more" and "continue this thread" replies');
    check(/Pizza, obviously\./.test(html), 'shows the comment each reply was answering');
    check(/Nested load-more reply/.test(html), '"load more" replies deeper in the thread are saved too');
    check(fake.count(/GET i\.redd\.it\/ga\.png/) === 1 && fake.count(/GET i\.redd\.it\/gd\.png/) === 1 && fake.count(/GET preview\.redd\.it\/gb\.png/) === 1,
      'gallery: original images are saved, with Reddit\'s copy used when an original is gone');
    check(fake.count(/GET external-preview\.redd\.it\/cat\.png/) === 1, 'an image removed from Imgur is saved from Reddit\'s own copy');
    check(fake.count(/GET v\.redd\.it\/vid\/DASH_audio\.mp4/) === 1 && /<audio preload="none" id="au-\d+"><\/audio>/.test(html) && /data-audio="\d+"/.test(html),
      'Reddit videos are saved with their sound');
    check(fake.count(/GET v\.redd\.it\/iv1\/DASHPlaylist\.mpd/) === 1 && fake.count(/GET v\.redd\.it\/iv1\/CMAF_360\.mp4/) === 1 &&
      fake.count(/GET v\.redd\.it\/iv1\/CMAF_AUDIO_64\.mp4/) === 1 && fake.count(/GET v\.redd\.it\/iv1\/DASH_/) === 0,
      'a video inside a text post is saved from its playlist, with sound (newer CMAF file names)');
    await view.locator('video[data-audio]').first().scrollIntoViewIfNeeded();
    await view.waitForTimeout(500);
    const soundSrc = await view.$eval('video[data-audio]', (v) => (document.getElementById('au-' + v.getAttribute('data-audio')) || {}).src || '');
    check(soundSrc.startsWith('data:audio/mp4;base64,'), 'the sound loads together with the video in the backup page');
    check(viewErrors.length === 0, `backup page has no script errors (${viewErrors.join('; ')})`);
    await view.close();
  }
  await page.uncheck('#bkCtxMedia');

  // ---------------------------------------------------------------- 4. ZIP, CSV and JSON
  await page.check('input[name=bkFormat][value=zip]');
  const videoRequests = fake.count(/GET v\.redd\.it\/vid\//);
  await act('[data-backup=all]');
  await waitAlert(/Backup saved/);
  const [zipFile] = await files();
  check(videoRequests > 0 && fake.count(/GET v\.redd\.it\/vid\//) === videoRequests, 'images from posts you replied to are only saved when that option is ticked');
  try {
    const names = execFileSync('python3', ['-I', '-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print("\\n".join(z.namelist()))', zipFile]).toString().split('\n');
    check(names.includes('index.html') && names.includes('backup.json') && names.includes('backup.csv') && names.some((n) => n.startsWith('media/')) && names.includes('threads/t3_txt.html'),
      `ZIP is valid and has the page, data, media and threads (${names.length - 1} files)`);
    const idx = execFileSync('python3', ['-I', '-c', 'import sys,zipfile; print(zipfile.ZipFile(sys.argv[1]).read("index.html").decode())', zipFile]).toString();
    check(/id="zipwarn" hidden/.test(idx), 'the ZIP\'s page can warn when it is opened without unzipping');
    const json = JSON.parse(execFileSync('python3', ['-I', '-c', 'import sys,zipfile; print(zipfile.ZipFile(sys.argv[1]).read("backup.json").decode())', zipFile]).toString());
    check(json.records.length === 9 && json.threads.length >= 1, 'the ZIP\'s backup.json is valid');
  } catch (e) { check(false, 'ZIP opens with Python zipfile: ' + e.message); }

  await page.check('input[name=bkFormat][value=csv]');
  check(await page.isDisabled('#bkMedia'), 'media option is greyed out for the spreadsheet format');
  await act('[data-backup=all]');
  await waitAlert(/Backup saved/);
  const [csvFile] = await files();
  const csv = fs.readFileSync(csvFile, 'utf8');
  check(csvFile.endsWith('.csv') && csv.includes(`"'=HYPERLINK(""http://evil.example`), 'CSV neutralises formula-like text');

  await page.check('input[name=bkFormat][value=json]');
  await act('[data-backup=all]');
  await waitAlert(/Backup saved/);
  const [jsonFile] = await files();
  const data = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
  check(data.records.length === 9 && Array.isArray(data.threads) && data.records[0].raw, 'JSON backup has all records with raw data and threads');

  // ---------------------------------------------------------------- 5. thread by share link
  await page.check('input[name=bkFormat][value=html]');
  await page.fill('#threadUrl', 'https://reddit.com/r/AskReddit/s/AbC123');
  await act('#threadBtn');
  await waitAlert(/Backup saved|Stopped/);
  const [threadFile] = await files();
  check(threadFile && /thread-txt/.test(threadFile) && /What is your favourite food/.test(fs.readFileSync(threadFile, 'utf8')), `saves a thread from a reddit.com/r/…/s/… share link (${threadFile && path.basename(threadFile)}; ${await alertText()})`);
  await page.fill('#threadUrl', 'https://www.reddit.com/r/AskReddit/s/NoRedirect1');
  await act('#threadBtn');
  await waitAlert(/Backup saved|Stopped/);
  const [threadFile2] = await files();
  check(threadFile2 && /thread-txt/.test(threadFile2), `a share link that doesn't redirect is followed through the page it leads to (${await alertText()})`);
  await page.fill('#threadUrl', 'https://v.redd.it/vidpost');
  await act('#threadBtn');
  await waitAlert(/Backup saved|Stopped/);
  const [threadFile3] = await files();
  check(threadFile3 && /thread-vid/.test(threadFile3), `a link to a video saves the thread of its post (${await alertText()})`);
  await page.fill('#threadUrl', 'https://i.redd.it/6dc1n2kv8xbc1.jpeg');
  await act('#threadBtn');
  await waitAlert(/Backup saved|Stopped/);
  check(/address of a picture or video, not of a post/.test(await alertText()) && !(await files()).length, `a link to a picture file is explained, not looked up as a post (${await alertText()})`);

  // ---------------------------------------------------------------- 5b. a thread that can't be loaded is not reported as saved
  await page.fill('#threadUrl', 'https://www.reddit.com/r/secret/comments/priv/private_post/');
  await act('#threadBtn');
  await waitAlert(/Backup saved|Stopped/);
  const privFiles = await files();
  check(privFiles.length === 0 && /Couldn't save that thread: Reddit refused access \(HTTP 403\)\. It may be private/.test(await alertText()),
    `a private thread gives a clear error instead of an empty backup (${await alertText()})`);

  // ---------------------------------------------------------------- 6. delete: safety backup first, then check with Reddit
  fake = createFakeReddit({ silentFail: ['t1_m2'] });
  await open();
  await scan(false);
  await selectWhere((id) => id.startsWith('t1_'));
  await page.fill('#delay', '0');
  await act('[data-action=delete]');
  await confirm('DELETE');
  await waitAlert(/^(Done|Stopped)/);
  const delFiles = await files();
  const firstDel = fake.state.requests.findIndex((r) => r.includes('/api/del'));
  check(delFiles.length === 1 && /-delete-/.test(delFiles[0]), 'a safety backup is saved before deleting');
  check(firstDel > 0, 'deletes were sent');
  const log = await page.textContent('#jobLog');
  check(/1 of 4 changes did not go through/.test(log), 'verification catches a delete that silently failed');
  check(/1 total/.test(await page.textContent('#counts')) || /6 total/.test(await page.textContent('#counts')), `the failed item is back in the list (${await page.textContent('#counts')})`);
  const row6 = await rowText('t1_m2');
  check(/on: Funny video/.test(row6), `the item put back keeps the title of its post (${row6})`);
  check(!(await page.isVisible('#statusBar')), 'status bar hides when the job ends');

  // ---------------------------------------------------------------- 7. edit: archived skipped, Reddit's edit limit waited out, edit verified
  fake.state.editRateLimit = 1;
  await selectWhere((id) => id === 't3_self' || id === 't3_old');
  await page.fill('#editText', 'gone {random}');
  await act('[data-action=edit]');
  await confirm('EDIT');
  await waitAlert(/^(Done|Stopped)/);
  await files();
  const elog = await page.textContent('#jobLog');
  check(/Skipped post in r\/pics \(t3_old\): Reddit doesn't allow editing archived items/.test(elog), 'archived post is skipped for edits');
  check(/all 1 changes went through/.test(elog) && /^gone [A-Za-z0-9]{24}$/.test(fake.state.things.get('t3_self').selftext), 'edit is applied and verified');
  check(fake.count(/POST www\.reddit\.com\/api\/editusertext/) === 2, 'when Reddit says "you are doing that too much", the edit is retried after waiting');

  // ---------------------------------------------------------------- 7b. filters protect selected items they hide; Enter confirms
  fake = createFakeReddit();
  await open();
  await scan(false);
  await selectWhere((id) => id.startsWith('t1_'));
  await page.fill('#fKeep', 'videos');
  await page.waitForFunction(() => /hidden by filters/.test(document.getElementById('counts').textContent));
  await page.fill('#delay', '0');
  await act('[data-action=delete]');
  const dlgText = await page.textContent('#cBody');
  check(/1 other selected item is hidden by your filters/.test(dlgText), 'the confirm box says which selected items will be left alone');
  await page.fill('#cInput', 'DELETE');
  await page.press('#cInput', 'Enter');
  await waitAlert(/^(Done|Stopped)/);
  await files();
  check(fake.state.things.get('t1_m2').author === 'tester' && fake.count(/\/api\/del/) === 3,
    `pressing Enter confirms, and an item hidden by "Keep subreddits" is not deleted (${fake.count(/\/api\/del/)} deleted)`);
  await page.fill('#fKeep', '');

  // ---------------------------------------------------------------- 7c. the browser switches to another Reddit account mid-job
  fake = createFakeReddit({ switchUserAfterPosts: 1 });
  await open();
  await scan(false);
  await selectWhere((id) => id.startsWith('t1_'));
  await page.fill('#delay', '0');
  await act('[data-action=delete]');
  await confirm('DELETE');
  await waitAlert(/^(Done|Stopped)/);
  await files();
  check(/now logged in to Reddit as u\/someone_else/.test(await alertText()) && /3 of 4 changes did not go through/.test(await page.textContent('#jobLog')),
    `notices when the browser switched to another Reddit account (${await alertText()})`);

  // ---------------------------------------------------------------- 7d. the Save dialog is cancelled: stop, don't ask again
  fake = createFakeReddit();
  await open();
  await scan(false);
  await selectWhere((id) => id.startsWith('t1_'));
  await page.evaluate(() => { window.__failDownload = 'USER_CANCELED'; });
  await act('[data-action=delete]');
  await confirm('DELETE');
  await waitAlert(/^(Done|Stopped)/);
  check(fake.count(/\/api\/del/) === 0 && await page.evaluate(() => window.__downloadCalls) === 1 && /cancelled\. Nothing was changed/.test(await alertText()),
    `cancelling the Save dialog stops before anything is deleted (${await alertText()})`);

  // ---------------------------------------------------------------- 7e. "Edit, then delete" when an edit fails
  fake = createFakeReddit({ editErrors: { t1_m1: 'SOMETHING_ODD', t1_m2: 'TOO_OLD' } });
  await open();
  await scan(false);
  await selectWhere((id) => id === 't1_m1' || id === 't1_m2');
  await page.fill('#editText', 'gone');
  await act('[data-action=edit_delete]');
  await confirm('DELETE');
  await waitAlert(/^(Done|Stopped)/);
  await files();
  const log7e = await page.textContent('#jobLog');
  check(fake.state.things.get('t1_m2').author === '[deleted]' && /won't let comment in r\/videos \(t1_m2\) be edited/.test(log7e),
    'an item Reddit will never let you edit is still deleted');
  check(fake.state.things.get('t1_m1').author === 'tester' && /not deleted, because overwriting it first didn't work/.test(log7e) && /1 ok, 1 failed/.test(await alertText()),
    `an item whose overwrite failed for another reason is left for another try, not deleted unedited (${await alertText()})`);

  // ---------------------------------------------------------------- 8. rate limiting and a server hiccup during a scan
  fake = createFakeReddit({ rateLimitAt: [3, 4], serverErrorAt: [6] });
  await open();
  await scan(false);
  check(/Scan complete: 9 items/.test(await alertText()), `scan survives "slow down" and server errors (${await alertText()})`);

  // ---------------------------------------------------------------- 9. logged out in the middle of deleting
  // Reddit answers a change made without a login with HTTP 200 and "USER_REQUIRED" (9), or with a
  // 403 (9b). Either way the job stops, only the changes that really happened count, and the
  // items that weren't deleted stay in the list.
  const listedIds = async () => {
    await page.selectOption('#pageSize', '0');
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    return page.$$eval('#rows tr[data-id]', (trs) => trs.map((t) => t.dataset.id));
  };
  for (const [name, opts] of [['9', {}], ['9b', { loggedOutPost403: true }]]) {
    fake = createFakeReddit({ logoutAfterPosts: 2, ...opts });
    await open();
    await scan(false);
    await selectWhere((id) => id.startsWith('t1_'));
    const chosen = (await listedIds()).filter((id) => id.startsWith('t1_'));
    await page.fill('#delay', '0');
    await act('[data-action=delete]');
    await confirm('DELETE');
    await waitAlert(/^(Done|Stopped)/);
    await files();
    const deleted = chosen.filter((id) => fake.state.things.get(id).author === '[deleted]');
    const listed = await listedIds();
    const kept = chosen.filter((id) => !deleted.includes(id));
    const alert9 = await alertText();
    check(/not logged in/.test(alert9) && /\b2 item\(s\) were changed/.test(alert9) && deleted.length === 2 && kept.length > 0 && kept.every((id) => listed.includes(id)) && !deleted.some((id) => listed.includes(id)),
      `(${name}) stops cleanly when Reddit logs you out mid-job: only real deletes count, the rest stay listed (${deleted.length} deleted, ${kept.filter((id) => listed.includes(id)).length} of ${kept.length} others listed; alert: ${alert9}; requests: ${fake.state.requests.filter((r) => /POST|\/api\/me/.test(r)).join(' | ')})`);
  }
  // 9c. logged out in the middle of editing: the login message, not "the last 5 items all failed"
  fake = createFakeReddit({ logoutAfterPosts: 1 });
  await open();
  await scan(false);
  await selectWhere((id) => id.startsWith('t1_'));
  await page.fill('#delay', '0');
  await page.fill('#editText', 'gone');
  await act('[data-action=edit]');
  await confirm('EDIT');
  await waitAlert(/^(Done|Stopped)/);
  await files();
  const alert9c = await alertText();
  check(/not logged in/.test(alert9c) && /\b1 item\(s\) were changed/.test(alert9c) && !/FAILED[\s\S]*FAILED/.test(await page.textContent('#jobLog')),
    `stops with the login message when Reddit logs you out in the middle of editing (${alert9c})`);

  // ---------------------------------------------------------------- 10. backup can't be saved -> nothing deleted
  fake = createFakeReddit();
  await open();
  await scan(false);
  await selectWhere((id) => id.startsWith('t1_'));
  await page.evaluate(() => { window.__failDownload = 'FILE_NO_SPACE'; });
  await act('[data-action=delete]');
  await confirm('DELETE');
  await waitAlert(/^(Done|Stopped)/);
  await files();
  check(fake.count(/\/api\/del/) === 0 && /Nothing was changed/.test(await alertText()), `nothing is deleted when the backup file can't be saved (${await alertText()})`);

  // ---------------------------------------------------------------- 11. Stop button
  // (the posts, which are deleted first, only pretend to be deleted: the check afterwards must notice)
  fake = createFakeReddit({ silentFail: ['t3_img', 't3_gal', 't3_self', 't3_link'] });
  await open();
  await scan(false);
  await selectWhere((id) => id.startsWith('t1_') || id.startsWith('t3_'));
  await page.fill('#delay', '1500');
  await act('[data-action=delete]');
  await confirm('DELETE');
  await page.waitForFunction(() => /Deleted/.test(document.getElementById('jobLog').textContent), null, { timeout: 30000 });
  check(await page.isVisible('#statusBar') && /%/.test(await page.title()), 'progress shows in the status bar and tab title');
  await page.click('#statusStop');
  await waitAlert(/^(Done|Stopped)/);
  await files();
  const n11 = fake.count(/\/api\/del/);
  check(/^Stopped/.test(await alertText()) && n11 >= 1 && n11 < 9, `Stop ends the job early (${n11} of 9 deleted)`);
  await page.waitForTimeout(1200);
  const gone11 = [...fake.state.things.values()].filter((d) => d._owner === 'tester' && d.author === '[deleted]').length;
  const shown11 = Number(((await page.textContent('#counts')).match(/(\d+) total/) || [])[1]);
  check(/Checked with Reddit: \d+ of \d+ changes did not go through/.test(await page.textContent('#jobLog')) && shown11 === 9 - gone11,
    `after Stop, the changes are still checked with Reddit: a delete that silently did nothing is reported and stays in the list (${shown11} shown, ${gone11} really deleted)`);

  // ---------------------------------------------------------------- 11b. some of your images couldn't be saved: ask before changing those items
  fake = createFakeReddit({ mediaErrors: { '/ga.png': 503 } }); // one gallery image can't be downloaded right now
  await open();
  await scan(false);
  await page.check('input[name=bkFormat][value=html]');
  await page.check('#bkMedia');
  await selectWhere((id) => id === 't3_gal' || id === 't3_link');
  await page.fill('#delay', '500');
  await act('[data-action=delete]');
  await confirm('DELETE');
  await page.waitForSelector('#lostDlg[open]', { timeout: 90000 });
  check(/1 of the items you picked has images or videos that couldn't be saved in the backup \(HTTP 503\)/.test(await page.textContent('#lBody')),
    `before deleting, the app asks about the item whose images couldn't be saved (${await page.textContent('#lBody')})`);
  await page.click('#lSkip');
  await waitAlert(/^(Done|Stopped)/);
  await files();
  check(fake.state.things.get('t3_gal').author === 'tester' && fake.state.things.get('t3_link').author === '[deleted]'
    && /Skipped .*t3_gal.*images or videos aren't in the backup/.test(await page.textContent('#jobLog')),
  `"Leave that one alone" deletes only the other items (${await alertText()})`);

  // ---------------------------------------------------------------- 12. deep scan past the 1000 cap, within a strict request allowance
  fake = createFakeReddit({ bulkComments: 1100, rateWindow: { limit: 30, seconds: 8 } });
  await open();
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
  await open();
  await scan(false);
  const shallow = Number(((await page.textContent('#counts')).match(/(\d+) total/) || [])[1]);
  check(/earlier scan saw Reddit's lists leave out some of your comments/.test(await page.textContent('#capNote')),
    `after the items an earlier scan found are deleted, the list still says Reddit may be leaving some out (${await page.textContent('#capNote')})`);
  await scan(true);
  const deepTotal = Number(((await page.textContent('#counts')).match(/(\d+) total/) || [])[1]);
  check(shallow === 9 && deepTotal === 109 && /gaps left by deleted ones/.test(await page.textContent('#capNote')),
    `deep scan finds the older items hidden behind deleted ones (${shallow} without, ${deepTotal} with deep scan) and says some may still be missing`);

  // ---------------------------------------------------------------- 12b. Reddit data export: everything past the 1000 cap
  fake = createFakeReddit({ bulkComments: 1100 });
  fake.state.things.get('t1_b1099').author = '[deleted]'; // deleted since the export was made
  await open();
  await scan(false);
  const totalNow = async () => Number(((await page.textContent('#counts')).match(/(\d+) total/) || [])[1]);
  const listed12 = await totalNow();
  const csvOf = (head, rows) => [head, ...rows].join('\r\n') + '\r\n';
  const myComments = ['m1', 'm2', 'evil', 'arch', ...Array.from({ length: 1100 }, (_, i) => 'b' + i), 'zzunknown'];
  const exportZip = path.join(OUT, 'export_tester_20261201.zip');
  execFileSync('python3', ['-I', '-c', `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    for name, text in json.loads(sys.stdin.read()):
        z.writestr(name, text)
`, exportZip], { input: JSON.stringify([
    ['export_tester_20261201/comments.csv', csvOf('id,permalink,date,ip,subreddit,gildings,link,parent,body,media',
      myComments.map((id) => `${id},https://www.reddit.com/r/AskReddit/comments/txt/x/${id}/,2025-01-01 00:00:00 UTC,,AskReddit,0,,t3_txt,"text, with ""quotes""",`))],
    ['export_tester_20261201/posts.csv', csvOf('id,permalink,date,ip,subreddit,gildings,title,url,body',
      ['img', 'gal', 'self', 'old', 'link'].map((id) => `${id},https://www.reddit.com/r/pics/comments/${id}/x/,2025-01-01 00:00:00 UTC,,pics,0,Title,,`))],
    ['export_tester_20261201/saved_comments.csv', csvOf('id,permalink', ['par,https://www.reddit.com/r/AskReddit/comments/txt/x/par/'])],
  ]) });
  await page.evaluate(() => { document.getElementById('alert').textContent = ''; });
  await page.setInputFiles('#importFile', exportZip);
  await waitAlert(/Data export added|^Stopped/);
  const log12b = await page.textContent('#jobLog');
  check(listed12 === 1005 && await totalNow() === 1108 && /103 more items in the list \(1108 in total\)/.test(await alertText()),
    `the data export adds the items Reddit's lists leave out (${listed12} listed, then ${await totalNow()}: ${await alertText()})`);
  check(/1 are deleted already/.test(log12b) && /1 couldn't be found/.test(log12b) && !(await page.isVisible('#capNote')) && fake.count(/\/api\/info/) === 13,
    `deleted and unknown items are left out, saved items of other people are ignored, and the 1000-item warning goes away (${fake.count(/\/api\/info/)} look-ups)`);
  const row12b = await rowText('t1_b1050');
  check(/on: What is your favourite food\?/.test(row12b), `a comment added from the data export shows the title of its post (${row12b})`);
  await open(); // later, in a new tab: the export is remembered
  check(/1,109 items are looked up again on every scan/.test(await page.textContent('#exportNote')), 'the data export is remembered for this account');
  await scan(false);
  const row12b2 = await rowText('t1_b1050');
  check(await totalNow() === 1108 && /on: What is your favourite food\?/.test(row12b2), `a new scan includes the items from the data export, with their post titles (${await totalNow()}: ${row12b2})`);
  await selectWhere((id) => id === 't1_b1050');
  await act('[data-action=delete]');
  await confirm('DELETE');
  await waitAlert(/^(Done|Stopped)/);
  await files();
  await scan(false);
  check(await totalNow() === 1107 && /1,108 items/.test(await page.textContent('#exportNote')), `an item deleted since then is left out of later scans (${await totalNow()})`);
  await page.click('#forgetExport');
  await scan(false);
  check(await totalNow() === 1005 && await page.isVisible('#capNote'), `"Forget it" goes back to what Reddit lists (${await totalNow()})`);
  // Everything is deleted after the data export was added: the list doesn't go back to saying
  // that some items may be missing (the export accounted for all of them).
  fake = createFakeReddit({ bulkComments: 1100 });
  await open();
  await scan(false);
  await page.evaluate(() => { document.getElementById('alert').textContent = ''; });
  await page.setInputFiles('#importFile', exportZip);
  await waitAlert(/Data export added|^Stopped/);
  for (const d of fake.state.things.values()) if (d._owner === 'tester') { d.author = '[deleted]'; d.body = '[deleted]'; d.selftext = '[deleted]'; }
  await act('#scanBtn'); // (an empty list shows no counts, so not scan())
  await waitAlert(/Scan (complete|stopped)/);
  check(/Scan complete/.test(await alertText()) && (await page.textContent('#counts')) === '' && !(await page.isVisible('#capNote')) && !(await page.isVisible('#exportNote')) && !/earlier scan saw/.test(await page.textContent('#jobLog')),
    `once everything in the data export has been deleted, the list doesn't say items may still be missing (${await alertText()} ${await page.textContent('#capNote')})`);

  // ---------------------------------------------------------------- 12c. the browser keeps the Reddit login from the extension page
  const routeTabs = () => ctx.pages().filter((p) => /^https:\/\/www\.reddit\.com\/robots\.txt/.test(p.url()));
  fake = createFakeReddit({ distrustExtension: true });
  await open();
  check(await page.isVisible('#appView') && (await page.textContent('#username')) === 'u/tester' && fake.state.distrusted > 0 && routeTabs().length === 1,
    `when the browser keeps the login from the extension page, a reddit.com tab in the background is used instead (${fake.state.distrusted} direct requests refused, ${routeTabs().length} tab)`);
  await scan(false);
  check(/9 total/.test(await page.textContent('#counts')), `scanning works through the reddit.com tab (${await page.textContent('#counts')})`);
  await selectWhere((id) => id === 't1_m1');
  await act('[data-action=delete]');
  await confirm('DELETE');
  await waitAlert(/^(Done|Stopped)/);
  await files();
  check(fake.state.things.get('t1_m1').author === '[deleted]' && /all 1 changes went through/.test(await page.textContent('#jobLog')),
    `deleting works through the reddit.com tab (${await alertText()})`);
  fake = createFakeReddit({ distrustExtension: true, loggedIn: false });
  await open();
  await page.waitForTimeout(500);
  check(await page.isVisible('#loginView') && routeTabs().length === 0,
    `really logged out: the log-in screen, and no reddit.com tab is left open (${routeTabs().length})`);

  // ---------------------------------------------------------------- 12d. changes Reddit refuses although you're logged in
  // (items taken down by Reddit, for example): a reddit.com tab is tried once, quietly, and not
  // again for the next refusal.
  fake = createFakeReddit({ lockedEdits: ['t3_self', 't1_m1', 't1_evil'] });
  await open();
  await scan(false);
  await selectWhere((id) => ['t3_self', 't1_m1', 't1_evil'].includes(id));
  await page.fill('#delay', '0');
  await act('[data-action=edit]');
  await confirm('EDIT');
  await waitAlert(/^(Done|Stopped)/);
  await files();
  const log12d = await page.textContent('#jobLog');
  const tabs12d = fake.count(/robots\.txt/);
  check(tabs12d <= 1 && routeTabs().length === 0 && !/doesn't let this page use your Reddit login/.test(log12d) && /3 failed/.test(await alertText()),
    `changes Reddit refuses are reported, without a reddit.com tab for each one (${tabs12d} tab opened; ${await alertText()})`);

  // ---------------------------------------------------------------- 13. the real chrome.downloads API
  fake = createFakeReddit();
  await open(false);
  await scan(false);
  await page.check('input[name=bkFormat][value=html]');
  await act('[data-backup=all]');
  await waitAlert(/Backup saved|^Stopped|failed/i, 90000);
  check(/Backup saved/.test(await alertText()), `backup saves through Chrome's real downloads (${await alertText()})`);

  check(errors.length === 0, `no script errors in the extension page (${errors.join('; ')})`);
  await ctx.close();

  // ---------------------------------------------------------------- 14. browser set to block third-party cookies
  {
    fake = createFakeReddit();
    const strict = await launch('strict-profile', { profile: { block_third_party_cookies: true, cookie_controls_mode: 1 } });
    const p2 = await strict.ctx.newPage();
    await p2.goto(`chrome-extension://${strict.extId}/app.html`);
    await p2.waitForSelector('#loading.hidden', { state: 'attached', timeout: 20000 });
    const name = await p2.textContent('#username').catch(() => '');
    check(await p2.isVisible('#appView') && name === 'u/tester', `still logged in when third-party cookies are blocked (${name || 'log-in screen shown'})`);
    const del = await p2.evaluate(async () => {
      const me = await (await fetch('https://www.reddit.com/api/me.json', { credentials: 'include' })).json();
      const r = await fetch('https://www.reddit.com/api/del', { method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Modhash': me.data.modhash }, body: 'id=t1_m1&uh=' + me.data.modhash });
      return r.status;
    });
    check(del === 200 && fake.state.things.get('t1_m1').author === '[deleted]', `deletes work when third-party cookies are blocked (HTTP ${del})`);
    await strict.ctx.close();
  }
}

main()
  .catch((e) => { console.log('FAIL  test crashed: ' + (e.stack || e.message)); failures++; })
  .finally(async () => {
    if (server) await server.close();
    console.log(failures ? `\n${failures} check(s) failed` : '\nAll extension checks passed');
    process.exit(failures ? 1 : 0);
  });
