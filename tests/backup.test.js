'use strict';
// Tests for extension/backup.js, the backup engine both apps share, without a browser.
// Run: node tests/backup.test.js   (needs python3 to look inside ZIP backups)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const BackupKit = require('../extension/backup.js');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'rhm-backup-'));
let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) failures++; };
// What a reader sees: the page's text without tags, with HTML entities decoded.
const visible = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
const MP4 = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32]);

(async () => {
  // ---------------------------------------------------------------- the user's own text in web-page backups
  const { md } = BackupKit;
  {
    const out = md('```js`x\ncode\n```');
    check(/js/.test(visible(out)) && /code/.test(visible(out)), `a line like \`\`\`js\`x isn't a code fence, and none of its text is lost (${out})`);
  }
  check(/<ol start="3">/.test(md('3. three\n4. four')), 'a numbered list keeps its first number');
  check(/href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)"/.test(md('[wiki](https://en.wikipedia.org/wiki/Foo_(bar))')), 'links with brackets in the address keep the whole address');
  {
    const out = md('a&#x200B;b&nbsp;c &amp; d');
    check(!/#x200B|nbsp/.test(out) && /&amp; d/.test(out), `Reddit's escaped characters are shown as characters, not codes (${out})`);
  }
  {
    const out = md('<script>alert(1)</script> [x](javascript:alert(1)) <img src=x onerror=alert(1)>');
    check(!/<script|<img|href="javascript/i.test(out), `markdown can't add scripts or script links to the page (${out})`);
  }
  check(/<em>it<\/em>/.test(md('_it_')) && /<strong>bold<\/strong>/.test(md('__bold__')), 'underscore emphasis is shown as emphasis');
  check(/<code>a `b` c<\/code>/.test(md('`` a `b` c ``')), 'code with backticks inside is kept whole');
  check(/\*not emphasis\*/.test(visible(md('\\*not emphasis\\*'))), 'backslash-escaped characters are shown as written');

  // ---------------------------------------------------------------- "Save thread by link"
  {
    const L = BackupKit.parseThreadLink;
    const cases = [
      ['https://www.reddit.com/r/pics/comments/abc123/a_title/', { id: 'abc123' }],
      ['https://old.reddit.com/r/pics/comments/ABC123/a_title/def456/?context=3', { id: 'abc123' }],
      ['https://redd.it/abc123', { id: 'abc123' }],
      ['redd.it/abc123?utm_source=share', { id: 'abc123' }],
      ['https://www.reddit.com/gallery/1abcd2e', { id: '1abcd2e' }],
      ['t3_abc123', { id: 'abc123' }],
      ['https://www.reddit.com/r/pics/s/AbCdEf123', { resolve: 'https://www.reddit.com/r/pics/s/AbCdEf123' }],
      ['https://i.redd.it/6dc1n2kv8xbc1.jpeg', { media: true }],
      ['https://v.redd.it/xyz987abc', { resolve: 'https://v.redd.it/xyz987abc', media: true }],
      ['https://v.redd.it/xyz987abc/DASH_720.mp4?source=fallback', { media: true }],
      ['https://imgur.com/gallery/abc123', null],
      ['https://preview.redd.it/abc.png?width=640', { media: true }],
      ['https://www.reddit.com/media?url=https%3A%2F%2Fi.redd.it%2Fabc.jpeg', { media: true }],
      ['https://example.com/comments', null],
      ['https://www.reddit.com/r/comments/comments/abc123/a_title/', { id: 'abc123' }],
      ['https://www.reddit.com/u/comments/comments/abc123/', { id: 'abc123' }],
      ['https://www.reddit.com/r/comments/', null],
      ['https://www.reveddit.com/v/pics/comments/abc123/a_title/', { id: 'abc123' }],
      ['https://www.reddit.com/user/someone/comments/abc123/a_title/', { id: 'abc123' }],
      ['https://reddit.com/comments/abc123', { id: 'abc123' }],
      ['https://redlib.example.org/r/pics/comments/abc123/a_title/', { id: 'abc123' }],
      ['https://web.archive.org/web/2023/https://www.reddit.com/r/pics/comments/abc123/', { id: 'abc123' }],
      ['hello', null],
    ];
    const wrong = cases.filter(([input, want]) => JSON.stringify(L(input)) !== JSON.stringify(want)).map(([input]) => `${input} → ${JSON.stringify(L(input))}`);
    check(!wrong.length, `post, short, gallery and share links are recognised, picture and video addresses aren't taken for posts (${wrong.join('; ') || 'all ' + cases.length + ' right'})`);
  }

  // ---------------------------------------------------------------- file types
  const { safeType } = BackupKit;
  check(safeType('text/html', 'https://i.redd.it/x.png', PNG) === 'image/png', 'a picture is recognised by its content, whatever the server says');
  check(safeType('image/png"><script>alert(1)</script>', 'https://i.redd.it/x', new Uint8Array(4)) === 'application/octet-stream', 'a strange file type from the server is never used');
  check(safeType('image/jpg', 'https://i.redd.it/x', new Uint8Array(4)) === 'image/jpeg', 'image/jpg is understood');
  check(safeType('', 'https://i.redd.it/x.html?.jpg', new Uint8Array(4)) === 'application/octet-stream', 'a misleading file name doesn\'t decide the type');

  // ---------------------------------------------------------------- spreadsheets keep long text
  {
    const long = 'x'.repeat(31990) + '😀' + 'y'.repeat(40000) + '=SUM(A1)';
    const info = {};
    const csv = BackupKit.recordsToCSV([{ id: 't3_a', kind: 'post', subreddit: 's', created: 1700000000, score: 1, title: 't', body: long, isSelf: true, permalink: 'p' }], info);
    const head = csv.replace(/^﻿/, '').split('\r\n')[0];
    const py = execFileSync('python3', ['-I', '-c', `
import csv, io, json, sys
rows = list(csv.reader(io.StringIO(sys.stdin.read().lstrip('\\ufeff'))))
h = rows[0]
r = dict(zip(h, rows[1]))
parts = [r['text']] + [r[k] for k in h if k.startswith('text (continued')]
print(json.dumps({'joined': ''.join(parts), 'max': max(len(p) for p in rows[1]), 'cols': h}))
`], { input: csv }).toString();
    const r = JSON.parse(py);
    check(info.split === 1 && /text \(continued/.test(head), 'text over the spreadsheet cell limit goes on in "continued" columns');
    check(r.joined === long && r.max <= 32767, `nothing is cut: the parts join up to the original text, each fits in a cell (longest ${r.max})`);
  }

  // ---------------------------------------------------------------- a full backup with media
  const posts = {
    a: { title: 'Picture A', url: 'https://i.redd.it/a.png', post_hint: 'image' },
    b: { title: 'Picture B', url: 'https://i.redd.it/b.png', post_hint: 'image' },
    c: { title: 'Picture C', url: 'https://i.redd.it/c.png', post_hint: 'image' },
    d: { title: 'Elsewhere', url: 'https://example.com/d.jpg', post_hint: 'image' },
    e: {
      title: 'Crossposted', url: '/r/y/comments/orig/original_post/', crosspost_parent: 't3_orig',
      crosspost_parent_list: [{ id: 'orig', name: 't3_orig', title: 'The original post', author: 'someone', subreddit: 'y', selftext: 'Original text here', is_self: true, url: 'https://www.reddit.com/r/y/comments/orig/original_post/', permalink: '/r/y/comments/orig/original_post/' }],
    },
    f: { title: 'Look at this thread', url: 'https://www.reddit.com/r/z/comments/other1/a_thread/' },
    g: { title: 'Gif', url: 'https://i.imgur.com/g.gifv' },
  };
  const items = Object.entries(posts).map(([id, x], n) => {
    const raw = { name: 't3_' + id, id, author: 'me', subreddit: 'pics', selftext: '', is_self: false, permalink: `/r/pics/comments/${id}/t/`, created_utc: 1700000000 - n, score: 1, ...x };
    return { id: raw.name, kind: 'post', subreddit: 'pics', title: raw.title, body: '', url: raw.url, permalink: 'https://www.reddit.com' + raw.permalink, score: 1, created: raw.created_utc, edited: false, isSelf: false, archived: false, raw };
  });
  const asked = [];
  const deps = {
    user: 'me',
    reddit: async (method, p) => { throw new Error('no Reddit requests expected: ' + p); },
    fetchMedia: async (url) => {
      asked.push(url);
      if (url === 'https://i.redd.it/a.png') return { buf: PNG, type: 'image/png"><script>alert(1)</script>' };
      if (url === 'https://i.redd.it/b.png') throw new Error('HTTP 503');
      if (url === 'https://i.redd.it/c.png') throw Object.assign(new Error('HTTP 404'), { gone: true });
      if (url === 'https://i.imgur.com/g.mp4') return { buf: MP4, type: 'video/mp4' };
      throw Object.assign(new Error('HTTP 404'), { gone: true });
    },
  };
  const res = await BackupKit.buildBackup({ items, label: 'test', opts: { format: 'html', media: true }, deps });
  const html = await res.blob.text();
  check(asked.includes('https://i.redd.it/a.png') && !asked.some((u) => /example\.com/.test(u)), 'images are only downloaded from Reddit, Imgur and Giphy');
  check(html.includes('https://example.com/d.jpg'), 'an image elsewhere is kept as a link');
  check(!/<script>alert\(1\)/.test(html) && /data:image\/png;base64,/.test(html), 'the server\'s file type can\'t put a script into the page');
  check(res.lostMedia.length === 1 && res.lostMedia[0].id === 't3_b',
    `the item whose picture couldn't be downloaded is reported, the one whose picture is gone isn't (${JSON.stringify(res.lostMedia)})`);
  check(/The original post/.test(html) && /Original text here/.test(html) && html.includes('https://www.reddit.com/r/y/comments/orig/original_post/'),
    'a crosspost shows the original post, its text and its link');
  check(html.includes('https://www.reddit.com/r/z/comments/other1/a_thread/'), 'a post linking to another Reddit thread keeps its link');

  const zres = await BackupKit.buildBackup({ items, label: 'test', opts: { format: 'zip', media: true }, deps });
  const zfile = path.join(OUT, 'b.zip');
  fs.writeFileSync(zfile, Buffer.from(await zres.blob.arrayBuffer()));
  const index = execFileSync('python3', ['-I', '-c', 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(z.read("index.html").decode())', zfile]).toString();
  const videos = index.match(/<video[^>]*>/g) || [];
  check(videos.length >= 1 && videos.every((v) => /preload="none"/.test(v)), `videos in a ZIP backup only load when played (${videos.length} video${videos.length === 1 ? '' : 's'})`);

  // ---------------------------------------------------------------- whole threads, however deep
  {
    const LEVELS = 60;
    let node = null;
    for (let i = LEVELS - 1; i >= 0; i--) {
      const data = { name: 't1_c' + i, id: 'c' + i, author: 'u' + i, body: 'level ' + i, parent_id: i ? 't1_c' + (i - 1) : 't3_deep', link_id: 't3_deep', created_utc: 1700000000 + i, score: 1, permalink: `/r/x/comments/deep/t/c${i}/` };
      if (node) data.replies = { kind: 'Listing', data: { children: [node] } };
      node = { kind: 't1', data };
    }
    const post = { kind: 't3', data: { name: 't3_deep', id: 'deep', title: 'Deep thread', author: 'op', subreddit: 'x', selftext: 'hi', is_self: true, permalink: '/r/x/comments/deep/t/', url: 'https://www.reddit.com/r/x/comments/deep/t/', created_utc: 1700000000 } };
    const tdeps = {
      user: 'me',
      reddit: async (method, p) => {
        if (p === '/comments/deep.json') return [{ kind: 'Listing', data: { children: [post] } }, { kind: 'Listing', data: { children: [node] } }];
        throw new Error('unexpected ' + p);
      },
      fetchMedia: async () => { throw new Error('no media expected'); },
    };
    const t = await BackupKit.buildBackup({ items: [], label: 'thread', opts: { format: 'html', threads: true }, extraThreads: ['t3_deep'], deps: tdeps });
    const page = await t.blob.text();
    const missing = [];
    for (let i = 0; i < LEVELS; i++) if (!new RegExp(`level ${i}(?!\\d)`).test(page)) missing.push(i);
    check(missing.length === 0, `every reply of a ${LEVELS}-level-deep thread is in the backup (${missing.length ? 'missing ' + missing.join(', ') : 'none missing'})`);
  }

  // ---------------------------------------------------------------- big threads, served the way Reddit does
  // A pretend Reddit for one thread, answering the way recordings of the real one show: the first
  // page holds the first `first` comments, the rest are behind "load more"; replies more than 10
  // levels deep are behind "continue this thread", whose page counts depth from its own first
  // comment; a "load more" request is answered with at most `cap` comments, replies included, only
  // for the shallowest of the comments asked for. Top-level comments it didn't get to come back in a
  // new "load more"; deeper ones are just left out. Deleted comments ({ deleted: true } in `list`,
  // without replies) take a place among them but are left out of the answer; `ghosts` are ids that
  // Reddit lists but doesn't have at all.
  function fakeThread({ id, list, first = 500, firstCont = 5, cap = 100, ghosts = [], stubborn = [], failAt = 0 }) {
    const byId = new Map();
    const kids = new Map([['', []]]);
    const hidden = new Set(list.filter((c) => c.deleted).map((c) => c.id));
    for (const c of list) {
      byId.set(c.id, { name: 't1_' + c.id, id: c.id, author: 'u' + c.id, body: `body ${c.id} end`, parent_id: c.parent ? 't1_' + c.parent : 't3_' + id, link_id: 't3_' + id, created_utc: 1700000000, score: 1, permalink: `/r/x/comments/${id}/t/${c.id}/` });
      if (!kids.has(c.parent || '')) kids.set(c.parent || '', []);
      kids.get(c.parent || '').push(c.id);
    }
    kids.get('').push(...ghosts);
    const depthOf = (cid) => { let n = 0; for (let x = byId.get(cid); x.parent_id.startsWith('t1_'); x = byId.get(x.parent_id.slice(3))) n++; return n; };
    const listing = (children) => ({ kind: 'Listing', data: { children } });
    const more = (parentName, ids, depth) => ({ kind: 'more', data: { id: ids[0], name: 't1_' + ids[0], parent_id: parentName, children: ids, count: ids.length, depth } });
    const tree = (p, d, budget) => {
      const ids = kids.get(p) || [];
      if (ids.length && d >= 10) return [{ kind: 'more', data: { id: '_', name: 't1__', parent_id: 't1_' + p, children: [], count: 0, depth: d } }];
      const out = [];
      for (let i = 0; i < ids.length; i++) {
        if (budget.n <= 0) { out.push(more(p ? 't1_' + p : 't3_' + id, ids.slice(i), d)); break; }
        if (!byId.has(ids[i])) continue;
        budget.n--;
        if (hidden.has(ids[i])) continue;
        const r = tree(ids[i], d + 1, budget);
        out.push({ kind: 't1', data: { ...byId.get(ids[i]), depth: d, replies: r.length ? listing(r) : '' } });
      }
      return out;
    };
    const post = { kind: 't3', data: { name: 't3_' + id, id, title: 'Big thread ' + id, author: 'op', subreddit: 'x', selftext: '', is_self: true, permalink: `/r/x/comments/${id}/t/`, url: `https://www.reddit.com/r/x/comments/${id}/t/`, created_utc: 1700000000 } };
    const stats = { more: 0, cont: 0, maxAsked: 0 };
    const live = [...byId.keys()].filter((k) => !hidden.has(k));
    const reddit = async (method, p, params) => {
      if (p === `/comments/${id}.json`) return [listing([post]), listing(tree('', 0, { n: first }))];
      const m = p.match(/^\/comments\/[a-z0-9]+\/_\/([a-z0-9]+)\.json$/);
      if (m && byId.has(m[1])) {
        stats.cont++;
        const r = tree(m[1], 1, { n: firstCont });
        return [listing([post]), listing([{ kind: 't1', data: { ...byId.get(m[1]), depth: 0, replies: r.length ? listing(r) : '' } }])];
      }
      if (p === '/api/morechildren.json') {
        stats.more++;
        if (failAt && stats.more >= failAt) throw new Error('Reddit is having problems right now (HTTP 503). Try again in a few minutes.');
        const asked = params.children.split(',');
        stats.maxAsked = Math.max(stats.maxAsked, asked.length);
        const known = asked.filter((k) => byId.has(k));
        const top = Math.min(...known.map(depthOf));
        const things = [];
        const left = [];
        let room = cap;
        const add = (cid) => {
          if (!hidden.has(cid)) things.push({ kind: 't1', data: { ...byId.get(cid), depth: depthOf(cid), replies: '' } });
          room--;
          const ks = kids.get(cid) || [];
          for (let i = 0; i < ks.length; i++) {
            if (room <= 0) { things.push(more('t1_' + cid, ks.slice(i), depthOf(ks[i]))); return; }
            add(ks[i]);
          }
        };
        for (const k of known) {
          if (room > 0 && depthOf(k) === top && !stubborn.includes(k)) add(k);
          else left.push(k);
        }
        if (left.length && depthOf(left[0]) === 0) things.push(more(byId.get(left[0]).parent_id, left, 0));
        return { json: { errors: [], data: { things } } };
      }
      throw new Error('unexpected request ' + p);
    };
    return { reddit, stats, ids: live, post };
  }
  const saved = (page) => new Set((page.match(/body (k[a-z0-9]+) end/g) || []).map((s) => s.split(' ')[1]));
  const noMedia = async () => { throw new Error('no media expected'); };
  {
    // 250 comments with 3 replies each (one of them with 150), each reply with a reply of its own,
    // a 25-level-deep chain under the first one with 8 more replies half-way down, and a deleted comment.
    const list = [];
    let n = 0;
    const next = () => 'k' + (n++).toString(36);
    const tops = [];
    for (let i = 0; i < 250; i++) {
      const t = next();
      tops.push(t);
      list.push({ id: t });
      for (let r = 0; r < (i === 60 ? 150 : 3); r++) { const c = next(); list.push({ id: c, parent: t }, { id: next(), parent: c }); }
    }
    let parent = tops[0];
    for (let lvl = 1; lvl <= 25; lvl++) {
      const c = next();
      list.push({ id: c, parent });
      if (lvl === 11) for (let s = 0; s < 8; s++) list.push({ id: next(), parent: c });
      parent = c;
    }
    const f = fakeThread({ id: 'big', list, ghosts: ['kgone1'] });
    const t = await BackupKit.buildBackup({ items: [], label: 'thread', opts: { format: 'html', threads: true }, extraThreads: ['t3_big'], deps: { user: 'me', reddit: f.reddit, fetchMedia: noMedia } });
    const got = saved(await t.blob.text());
    const missing = f.ids.filter((k) => !got.has(k));
    check(missing.length === 0, `a thread of ${f.ids.length} comments that Reddit hands out in parts is saved whole (${missing.length ? missing.length + ' missing, e.g. ' + missing.slice(0, 5).join(', ') : 'none missing'}; ${f.stats.more} "load more" and ${f.stats.cont} "continue this thread" requests)`);
    check(!t.warnings.some((w) => /very large/.test(w)), `...and isn't reported as incomplete because of a deleted comment (${t.warnings.join(' | ') || 'no notes'})`);
    check(f.stats.maxAsked <= 100, `no request asks for more than 100 comments at once (most: ${f.stats.maxAsked})`);
  }
  {
    // Whole threads of your own posts have a smaller allowance: a giant one is saved in part, and the backup says so.
    const list = Array.from({ length: 8000 }, (_, i) => ({ id: 'k' + i.toString(36) }));
    const f = fakeThread({ id: 'huge', list });
    const raw = { ...f.post.data, author: 'me' };
    const item = { id: 't3_huge', kind: 'post', subreddit: 'x', title: raw.title, body: '', url: raw.url, permalink: 'https://www.reddit.com' + raw.permalink, score: 1, created: raw.created_utc, edited: false, isSelf: true, archived: false, raw };
    const t = await BackupKit.buildBackup({ items: [item], label: 'mine', opts: { format: 'html', threads: true }, deps: { user: 'me', reddit: f.reddit, fetchMedia: noMedia } });
    check(t.warnings.some((w) => /Big thread huge.*very large/.test(w)), `a thread too big to finish is reported as incomplete (${f.stats.more} requests, ${saved(await t.blob.text()).size} of 8000 comments)`);
  }
  {
    // One comment Reddit never hands out: asked for a few times, then reported, without looping.
    const list = Array.from({ length: 10 }, (_, i) => ({ id: 'k' + i }));
    const f = fakeThread({ id: 'stub', list, first: 5, stubborn: ['k7'] });
    const t = await BackupKit.buildBackup({ items: [], label: 'thread', opts: { format: 'html', threads: true }, extraThreads: ['t3_stub'], deps: { user: 'me', reddit: f.reddit, fetchMedia: noMedia } });
    const got = saved(await t.blob.text());
    check(got.size === 9 && !got.has('k7') && f.stats.more <= 5 && t.warnings.some((w) => /very large/.test(w)),
      `a comment Reddit won't hand out is asked for a few times, then the backup says it's incomplete (${got.size} saved, ${f.stats.more} requests)`);
  }

  // One comment with 1000 replies of 2 replies each, and some replies deleted. Reddit leaves
  // deleted comments out of its answers but counts them in the 100 it hands out at a time, so
  // they look just like replies that didn't fit. Reddit numbers comments in the order they're
  // written: the replies to replies are written along the way, or all of them later.
  for (const [order, every] of [['along the way', 50], ['later', 50], ['later', 5]]) {
    let n = 0;
    const next = () => 'k' + (n++).toString(36);
    const replies = Array.from({ length: 1000 }, () => next());
    const list = [{ id: 'ktop' }];
    replies.forEach((r, i) => {
      if (i % every === every - 1) list.push({ id: r, parent: 'ktop', deleted: true });
      else {
        list.push({ id: r, parent: 'ktop' });
        if (order === 'along the way') list.push({ id: next(), parent: r }, { id: next(), parent: r });
      }
    });
    if (order === 'later') replies.forEach((r, i) => { if (i % every !== every - 1) list.push({ id: next(), parent: r }, { id: next(), parent: r }); });
    const f = fakeThread({ id: 'del', list, first: 50 });
    const t = await BackupKit.buildBackup({ items: [], label: 'thread', opts: { format: 'html', threads: true }, extraThreads: ['t3_del'], deps: { user: 'me', reddit: f.reddit, fetchMedia: noMedia } });
    const got = saved(await t.blob.text());
    const missing = f.ids.filter((k) => !got.has(k));
    check(missing.length === 0 && !t.warnings.length,
      `with every ${every}th of a thousand replies deleted, no other comment goes missing (replies to them written ${order}: ${missing.length} of ${f.ids.length} missing, ${f.stats.more} requests; ${t.warnings.join(' | ') || 'no notes'})`);
  }
  {
    // Reddit stops answering part-way through a big thread: what was fetched is kept, and the
    // backup says the thread is only partly saved.
    const list = Array.from({ length: 3000 }, (_, i) => ({ id: 'k' + i.toString(36) }));
    const f = fakeThread({ id: 'fail', list, failAt: 6 });
    const t = await BackupKit.buildBackup({ items: [], label: 'thread', opts: { format: 'html', threads: true }, extraThreads: ['t3_fail'], deps: { user: 'me', reddit: f.reddit, fetchMedia: noMedia } });
    const html = await t.blob.text();
    const got = saved(html);
    check(got.size >= 900 && got.size < 3000 && t.warnings.some((w) => /Only part of the thread "Big thread fail".*HTTP 503/.test(w)) && /Reddit stopped answering partway/.test(html),
      `when Reddit stops answering part-way, what was fetched is kept and the backup says so (${got.size} of 3000 saved; ${t.warnings.join(' | ')})`);
  }

  fs.rmSync(OUT, { recursive: true, force: true });
  console.log(failures ? `\n${failures} backup engine check(s) FAILED` : '\nAll backup engine checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
