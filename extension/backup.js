'use strict';
// Rich backups: context (post + parent comment), whole threads, media files,
// packaged into a single .zip with a readable offline index.html.
// Uses `reddit`, `me`, `esc` and `sleep` from app.js.

const MAX_MORE_CALLS = 20;           // "load more comments" requests per thread (~100 comments each)
const MAX_MEDIA_BYTES = 200 * 1024 * 1024;

// ---------------------------------------------------------------- minimal ZIP writer (stored, no compression)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

class Zip {
  constructor() { this.entries = []; this.parts = []; this.offset = 0; this.names = new Set(); }

  add(name, data) {
    if (this.names.has(name)) return;
    this.names.add(name);
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    const nameBytes = new TextEncoder().encode(name);
    const crc = crc32(bytes);
    const d = new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
    h.setUint16(8, 0, true); h.setUint16(10, time, true); h.setUint16(12, date, true);
    h.setUint32(14, crc, true); h.setUint32(18, bytes.length, true); h.setUint32(22, bytes.length, true);
    h.setUint16(26, nameBytes.length, true); h.setUint16(28, 0, true);
    this.parts.push(h, nameBytes, bytes);
    this.entries.push({ nameBytes, crc, size: bytes.length, offset: this.offset, time, date });
    this.offset += 30 + nameBytes.length + bytes.length;
  }

  blob() {
    const cdStart = this.offset;
    let cdSize = 0;
    const cd = [];
    for (const e of this.entries) {
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true);
      c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true); c.setUint16(12, e.time, true);
      c.setUint16(14, e.date, true); c.setUint32(16, e.crc, true); c.setUint32(20, e.size, true);
      c.setUint32(24, e.size, true); c.setUint16(28, e.nameBytes.length, true);
      c.setUint32(42, e.offset, true);
      cd.push(c, e.nameBytes);
      cdSize += 46 + e.nameBytes.length;
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, this.entries.length, true); end.setUint16(10, this.entries.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, cdStart, true);
    return new Blob([...this.parts, ...cd, end], { type: 'application/zip' });
  }
}

// ---------------------------------------------------------------- fetching context and threads

const uniq = (a) => [...new Set(a.filter(Boolean))];

async function fetchInfo(ids, onProgress) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const data = await reddit('GET', '/api/info.json', { id: ids.slice(i, i + 100).join(','), raw_json: 1 });
    for (const c of (data.data && data.data.children) || []) out.set(c.data.name, c.data);
    if (onProgress) onProgress(Math.min(i + 100, ids.length), ids.length);
  }
  return out;
}

function slimComment(d) {
  return {
    id: d.name, parent_id: d.parent_id, author: d.author, body: d.body || '', score: d.score,
    created_utc: d.created_utc, edited: d.edited || false, permalink: d.permalink ? REDDIT + d.permalink : '',
    is_submitter: !!d.is_submitter,
  };
}

function slimPost(d) {
  return {
    id: d.name, title: d.title, author: d.author, subreddit: d.subreddit, selftext: d.selftext || '',
    url: d.url, permalink: d.permalink ? REDDIT + d.permalink : '', score: d.score,
    num_comments: d.num_comments, created_utc: d.created_utc, over_18: !!d.over_18,
  };
}

async function fetchThread(postId) {
  const data = await reddit('GET', `/comments/${postId.replace(/^t3_/, '')}.json`, { limit: 500, sort: 'old', raw_json: 1 });
  const post = data[0].data.children[0].data;
  const comments = new Map();
  const more = [];
  const walk = (children) => {
    for (const c of children || []) {
      if (c.kind === 't1') {
        comments.set(c.data.name, slimComment(c.data));
        if (c.data.replies && c.data.replies.data) walk(c.data.replies.data.children);
      } else if (c.kind === 'more') {
        more.push(...(c.data.children || []));
      }
    }
  };
  walk(data[1].data.children);
  let calls = 0;
  while (more.length && calls < MAX_MORE_CALLS) {
    const batch = more.splice(0, 100);
    const r = await reddit('GET', '/api/morechildren.json', { api_type: 'json', link_id: postId, children: batch.join(','), raw_json: 1 });
    calls++;
    for (const c of (r.json && r.json.data && r.json.data.things) || []) {
      if (c.kind === 't1') comments.set(c.data.name, slimComment(c.data));
      else if (c.kind === 'more') more.push(...(c.data.children || []));
    }
  }
  return { post: slimPost(post), postRaw: post, comments: [...comments.values()], incomplete: more.length > 0 };
}

// ---------------------------------------------------------------- media

function mediaUrls(d) {
  const urls = [];
  const add = (u, kind) => { if (u && /^https?:/.test(u) && !urls.some((x) => x.url === u)) urls.push({ url: u, kind }); };
  if (!d) return urls;
  if (d.media_metadata) {
    const order = d.gallery_data && d.gallery_data.items ? d.gallery_data.items.map((g) => g.media_id) : Object.keys(d.media_metadata);
    for (const k of order) {
      const m = d.media_metadata[k];
      if (m && m.s) add(m.s.mp4 || m.s.gif || m.s.u, m.s.mp4 ? 'video' : 'image');
    }
  }
  const rv = (d.secure_media && d.secure_media.reddit_video) || (d.media && d.media.reddit_video);
  if (rv && rv.fallback_url) add(rv.fallback_url, 'video');
  const u = d.url_overridden_by_dest || d.url || '';
  if (/\.(jpe?g|png|gif|webp)(\?|$)/i.test(u)) add(u, 'image');
  else if (/^https:\/\/i\.imgur\.com\/.+\.gifv$/i.test(u)) add(u.replace(/\.gifv$/i, '.mp4'), 'video');
  if (!urls.length && d.preview && d.preview.images && d.preview.images[0] && d.preview.images[0].source) {
    add(d.preview.images[0].source.url, 'preview');
  }
  return urls;
}

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4' };

async function downloadMedia(url) {
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length'));
  if (len > MAX_MEDIA_BYTES) throw new Error('file too large');
  const type = (res.headers.get('content-type') || '').split(';')[0];
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > MAX_MEDIA_BYTES) throw new Error('file too large');
  const ext = EXT[type] || (new URL(url).pathname.match(/\.(\w{2,4})$/) || [])[1] || 'bin';
  return { buf, ext: ext.toLowerCase(), type };
}

// ---------------------------------------------------------------- build the backup

/**
 * items:  scanned items to back up
 * opts:   { media, context, threads }
 * extraThreads: extra post fullnames (t3_...) to save as whole threads
 * progress(text, done, total)
 */
async function buildBackup(items, label, opts, progress, extraThreads = []) {
  const zip = new Zip();
  const comments = items.filter((i) => i.kind === 'comment');
  const posts = new Map();     // t3 -> raw post data (context)
  const parents = new Map();   // t1 -> raw parent comment
  const threads = new Map();   // t3 -> thread
  const warnings = [];

  if (opts.context && comments.length) {
    const linkIds = uniq(comments.map((c) => c.raw.link_id));
    const parentIds = uniq(comments.map((c) => c.raw.parent_id).filter((p) => p && p.startsWith('t1_')));
    const got1 = await fetchInfo(linkIds, (d, t) => progress('Fetching the posts you commented on', d, t));
    got1.forEach((v, k) => posts.set(k, v));
    const got2 = await fetchInfo(parentIds, (d, t) => progress('Fetching the comments you replied to', d, t));
    got2.forEach((v, k) => parents.set(k, v));
  }

  const threadIds = uniq([
    ...(opts.threads ? items.map((i) => (i.kind === 'post' ? i.id : i.raw.link_id)) : []),
    ...extraThreads,
  ]);
  for (let i = 0; i < threadIds.length; i++) {
    progress('Saving whole threads', i, threadIds.length);
    try {
      const th = await fetchThread(threadIds[i]);
      threads.set(threadIds[i], th);
      if (!posts.has(threadIds[i])) posts.set(threadIds[i], th.postRaw);
      if (th.incomplete) warnings.push(`Thread ${th.post.title} is very large; only part of its comments were saved.`);
    } catch (e) {
      warnings.push(`Could not save thread ${threadIds[i]}: ${e.message}`);
    }
  }
  progress('Saving whole threads', threadIds.length, threadIds.length);

  // Media: your own posts/comments, plus the posts and parent comments they belong to.
  const mediaFiles = new Map(); // url -> { file, kind } | { error }
  if (opts.media) {
    const wanted = [];
    for (const it of items) wanted.push(...mediaUrls(it.raw).map((m) => ({ ...m, owner: it.id })));
    for (const [id, d] of posts) wanted.push(...mediaUrls(d).map((m) => ({ ...m, owner: id })));
    for (const [id, d] of parents) wanted.push(...mediaUrls(d).map((m) => ({ ...m, owner: id })));
    const unique = [];
    const seen = new Set();
    for (const w of wanted) if (!seen.has(w.url)) { seen.add(w.url); unique.push(w); }
    const counters = {};
    for (let i = 0; i < unique.length; i++) {
      progress('Downloading images and videos', i, unique.length);
      const w = unique[i];
      try {
        const { buf, ext } = await downloadMedia(w.url);
        counters[w.owner] = (counters[w.owner] || 0) + 1;
        const file = `media/${w.owner}_${counters[w.owner]}.${ext}`;
        zip.add(file, buf);
        mediaFiles.set(w.url, { file, kind: ext === 'mp4' ? 'video' : 'image' });
      } catch (e) {
        mediaFiles.set(w.url, { error: e.message });
        warnings.push(`Could not download ${w.url} (${e.message})`);
      }
    }
    progress('Downloading images and videos', unique.length, unique.length);
  }

  const mediaFor = (d) => (opts.media ? mediaUrls(d).map((m) => ({ url: m.url, ...(mediaFiles.get(m.url) || {}) })) : []);

  // Assemble records
  const records = items.map((it) => {
    const rec = { ...it, media: mediaFor(it.raw) };
    if (it.kind === 'comment') {
      const p = posts.get(it.raw.link_id);
      const par = parents.get(it.raw.parent_id);
      rec.context = {
        post: p ? { ...slimPost(p), media: mediaFor(p) } : null,
        parent: par ? { ...slimComment(par), media: mediaFor(par) } : null,
      };
    }
    rec.thread = threads.has(it.kind === 'post' ? it.id : it.raw.link_id) ? `threads/${(it.kind === 'post' ? it.id : it.raw.link_id)}.html` : null;
    return rec;
  });

  progress('Writing files', 0, 1);
  const meta = { exportedAt: new Date().toISOString(), user: me.name, options: opts, count: records.length, warnings };
  const threadList = [...threads.entries()].map(([id, th]) => ({ id, ...th, postRaw: undefined, postMedia: mediaFor(th.postRaw) }));
  zip.add('backup.json', JSON.stringify({ ...meta, items: records, threads: threadList }, null, 2));
  zip.add('backup.csv', recordsToCSV(records));
  zip.add('index.html', renderIndex(meta, records, threadList));
  for (const th of threadList) zip.add(`threads/${th.id}.html`, renderThread(th));
  if (warnings.length) zip.add('warnings.txt', warnings.join('\n'));

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const name = `${me.name}-${label}-${stamp}.zip`.replace(/[^\w.-]/g, '_');
  await saveFile(name, zip.blob());
  return { name, warnings, mediaCount: [...mediaFiles.values()].filter((m) => m.file).length, threadCount: threads.size };
}

// ---------------------------------------------------------------- CSV

function csvEscape(v) {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function recordsToCSV(records) {
  const cols = ['id', 'kind', 'subreddit', 'created_iso', 'score', 'title', 'body', 'url', 'permalink', 'edited', 'archived',
    'post_title', 'post_author', 'post_text', 'parent_author', 'parent_text', 'media_files', 'thread_file'];
  const lines = [cols.join(',')];
  for (const r of records) {
    const c = r.context || {};
    lines.push([
      r.id, r.kind, r.subreddit, new Date(r.created * 1000).toISOString(), r.score, r.title, r.body, r.url, r.permalink,
      r.edited ? 'yes' : '', r.archived ? 'yes' : '',
      c.post ? c.post.title : '', c.post ? c.post.author : '', c.post ? c.post.selftext : '',
      c.parent ? c.parent.author : '', c.parent ? c.parent.body : '',
      (r.media || []).map((m) => m.file || m.url).join(' '), r.thread || '',
    ].map(csvEscape).join(','));
  }
  return '﻿' + lines.join('\r\n');
}

// ---------------------------------------------------------------- offline HTML

const VIEW_CSS = `
:root{--bg:#f6f7f8;--card:#fff;--text:#1a1a1b;--muted:#6b6f73;--border:#e3e5e8;--accent:#d93a00;--mine:#fff4ee;--ctx:#f2f4f6}
@media (prefers-color-scheme:dark){:root{--bg:#0e1113;--card:#181c1f;--text:#e6e8ea;--muted:#9aa0a6;--border:#2a3136;--accent:#ff5714;--mine:#2a1e18;--ctx:#20262a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:860px;margin:0 auto;padding:16px}h1{font-size:22px;margin:8px 0}a{color:var(--accent)}
.muted{color:var(--muted);font-size:13px}.card{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:14px;margin:14px 0}
.meta{font-size:12px;color:var(--muted);margin-bottom:8px}.label{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin-bottom:4px}
.ctx{background:var(--ctx);border-radius:8px;padding:10px;margin-bottom:8px}.mine{background:var(--mine);border-left:3px solid var(--accent);border-radius:8px;padding:10px}
.text{white-space:pre-wrap;overflow-wrap:anywhere}h3{margin:0 0 6px;font-size:16px}
.media{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}.media img,.media video{max-width:100%;max-height:420px;border-radius:6px;background:#000}
.c{border-left:2px solid var(--border);padding:6px 0 2px 12px;margin:6px 0 0 4px}.c.me>.cb{background:var(--mine);border-radius:6px;padding:4px 6px}
.c .who{font-size:12px;color:var(--muted)}.c .who b{color:var(--text)}nav a{margin-right:12px}
`;

function mediaHTML(media, prefix) {
  if (!media || !media.length) return '';
  return `<div class="media">${media.map((m) => {
    if (m.file) {
      return m.kind === 'video'
        ? `<video controls preload="metadata" src="${esc(prefix + m.file)}"></video>`
        : `<a href="${esc(prefix + m.file)}"><img loading="lazy" src="${esc(prefix + m.file)}" alt=""></a>`;
    }
    return `<a href="${esc(m.url)}">${esc(m.url)}</a> <span class="muted">(not downloaded)</span>`;
  }).join('')}</div>`;
}

const fmtDate = (t) => new Date(t * 1000).toLocaleString();
const htmlPage = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${VIEW_CSS}</style></head><body><main>${body}</main></body></html>`;

function renderIndex(meta, records, threads) {
  const parts = [`<h1>Reddit backup — u/${esc(meta.user)}</h1>
    <p class="muted">${records.length} items · saved ${esc(new Date(meta.exportedAt).toLocaleString())}${threads.length ? ` · ${threads.length} threads` : ''}</p>`];
  if (meta.warnings.length) parts.push(`<p class="muted">${meta.warnings.length} warning(s), see warnings.txt</p>`);
  if (threads.length && !records.length) {
    parts.push(`<div class="card"><div class="label">Saved threads</div>${threads.map((t) => `<p><a href="threads/${esc(t.id)}.html">${esc(t.post.title)}</a> <span class="muted">r/${esc(t.post.subreddit)} · ${t.comments.length} comments</span></p>`).join('')}</div>`);
  }
  for (const r of records) {
    const c = r.context || {};
    parts.push(`<article class="card">
      <div class="meta">${r.kind === 'post' ? 'Post' : 'Comment'} · r/${esc(r.subreddit)} · ${esc(fmtDate(r.created))} · ${r.score} points ·
        <a href="${esc(r.permalink)}">open on Reddit</a>${r.thread ? ` · <a href="${esc(r.thread)}">whole thread</a>` : ''}</div>
      ${c.post ? `<div class="ctx"><div class="label">Post by u/${esc(c.post.author)}</div><h3>${esc(c.post.title)}</h3>
        ${c.post.selftext ? `<div class="text">${esc(c.post.selftext)}</div>` : ''}
        ${!c.post.selftext && c.post.url && !c.post.url.includes('/comments/') ? `<a href="${esc(c.post.url)}">${esc(c.post.url)}</a>` : ''}
        ${mediaHTML(c.post.media, '')}</div>` : r.kind === 'comment' && r.title ? `<div class="ctx"><div class="label">Post</div><h3>${esc(r.title)}</h3></div>` : ''}
      ${c.parent ? `<div class="ctx"><div class="label">Replying to u/${esc(c.parent.author)}</div><div class="text">${esc(c.parent.body)}</div>${mediaHTML(c.parent.media, '')}</div>` : ''}
      <div class="mine"><div class="label">You wrote</div>
        ${r.kind === 'post' ? `<h3>${esc(r.title)}</h3>` : ''}
        ${r.body ? `<div class="text">${esc(r.body)}</div>` : ''}
        ${r.kind === 'post' && !r.isSelf ? `<a href="${esc(r.url)}">${esc(r.url)}</a>` : ''}
        ${mediaHTML(r.media, '')}</div>
    </article>`);
  }
  return htmlPage(`Reddit backup — u/${meta.user}`, parts.join('\n'));
}

function renderThread(th) {
  const kids = new Map();
  const ids = new Set(th.comments.map((c) => c.id));
  for (const c of th.comments) {
    const parent = ids.has(c.parent_id) ? c.parent_id : th.id;
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(c);
  }
  const renderTree = (parentId, depth) => (kids.get(parentId) || []).map((c) => `
    <div class="c${c.author === me.name ? ' me' : ''}">
      <div class="cb"><div class="who"><b>u/${esc(c.author)}</b>${c.is_submitter ? ' (OP)' : ''} · ${c.score} points · ${esc(fmtDate(c.created_utc))}</div>
      <div class="text">${esc(c.body)}</div></div>
      ${depth < 60 ? renderTree(c.id, depth + 1) : ''}
    </div>`).join('');
  const p = th.post;
  return htmlPage(p.title, `
    <nav><a href="../index.html">← Back to backup</a><a href="${esc(p.permalink)}">Open on Reddit</a></nav>
    <article class="card">
      <div class="meta">r/${esc(p.subreddit)} · posted by u/${esc(p.author)} · ${esc(fmtDate(p.created_utc))} · ${p.score} points · ${p.num_comments} comments</div>
      <h1>${esc(p.title)}</h1>
      ${p.selftext ? `<div class="text">${esc(p.selftext)}</div>` : ''}
      ${!p.selftext && p.url && !p.url.includes('/comments/') ? `<a href="${esc(p.url)}">${esc(p.url)}</a>` : ''}
      ${mediaHTML(th.postMedia, '../')}
    </article>
    <p class="muted">${th.comments.length} comments saved${th.incomplete ? ' (thread is very large, some comments were not saved)' : ''}. Comments by u/${esc(me.name)} are highlighted.</p>
    ${renderTree(th.id, 0)}`);
}
