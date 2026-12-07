/*
 * Reddit History Manager — backup builder.
 *
 * Shared by the Chrome extension (loaded with <script>, exposes window.BackupKit)
 * and the self-hosted web app (require()'d by server.js). It has no dependencies:
 * everything environment-specific (Reddit requests, media downloads) is passed in.
 *
 * Formats:
 *   html  one self-contained web page: double-click to open, images built in, search box
 *   zip   web page + separate media files + thread pages + backup.json + backup.csv
 *   csv   spreadsheet (text only)
 *   json  raw data (text only)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BackupKit = factory();
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const REDDIT = 'https://www.reddit.com';
  const FORMATS = ['html', 'zip', 'csv', 'json'];
  const MAX_THREAD_CALLS = 60;                   // extra requests per thread ("load more" / "continue this thread")
  const MAX_LINKED_THREAD_CALLS = 300;           // ...for a thread saved by its link, the one thing that backup is for
  const MAX_TRIES = 3;                           // times Reddit may hand a comment back unanswered before giving up on it
  // A comment missing from a "load more" answer is asked for again in batches of these sizes, the
  // last time on its own (see fetchThread).
  const RECHECK_BATCHES = [100, 20, 5, 1];
  const ROOM = 50;                               // an answer this small (found + missing) without "load more" in it had room to spare
  const MAX_FILE_BYTES = 200 * 1024 * 1024;      // skip any single image/video larger than this
  const MAX_TOTAL_MEDIA = 1024 * 1024 * 1024;    // stop downloading media after 1 GB in one backup
  const MAX_PAGE_MEDIA = 150 * 1024 * 1024;      // a single web page holds at most this much; above it we save a .zip
  const MAX_ZIP_ENTRIES = 65000;                 // classic ZIP limit is 65535 entries
  const MEDIA_CONCURRENCY = 4;                   // media servers are not Reddit's API, so we can fetch in parallel
  // Images and videos are only downloaded from Reddit, Imgur and Giphy. Anything hosted elsewhere is
  // kept as a link (or saved from Reddit's own copy, when it has one), so a backup never fetches
  // files from servers nobody vetted.
  const MEDIA_HOST = /(^|\.)(reddit\.com|redd\.it|redditmedia\.com|imgur\.com|giphy\.com)$/i;

  // ------------------------------------------------------------------ small helpers

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uniq = (a) => [...new Set(a.filter(Boolean))];
  const cancelled = () => Object.assign(new Error('Cancelled'), { cancelled: true });
  // Is Reddit id a (base 36, e.g. "kx3ab1") newer than b?
  const newer = (a, b) => a.length > b.length || (a.length === b.length && a > b);

  // Which post a link pasted into "Save thread by link" points to: { id } for a post (normal,
  // old.reddit, short redd.it and gallery links, or t3_<id>); { resolve: url } for a share link or a
  // v.redd.it video link, which lead to their post (only Reddit knows which); { media: true } for the
  // address of a picture or video file (a video link has both); or null.
  function parseThreadLink(input) {
    const s = String(input || '').trim();
    const end = '(?:[/?#.]|$)';
    // .../comments/<id>, on Reddit or on the many sites that show Reddit threads under the same
    // path. A subreddit or user that is itself called "comments" (/r/comments/comments/<id>) is
    // skipped over, so the id is still the part after the second "comments".
    const m = s.match(new RegExp(`(?:^|/)(?:(?:r|u|user)/[^/?#\\s]+/)?comments/([a-z0-9]{2,12})${end}`, 'i'))
      || s.match(new RegExp(`(?:^|//)(?:www\\.)?redd\\.it/([a-z0-9]{2,12})${end}`, 'i'))
      || s.match(new RegExp(`reddit\\.com/gallery/([a-z0-9]{2,12})${end}`, 'i'))
      || s.match(/^t3_([a-z0-9]{2,12})$/i);
    if (m) return { id: m[1].toLowerCase() };
    const share = s.match(/reddit\.com(\/r\/[A-Za-z0-9_]+\/s\/[A-Za-z0-9]+)/i);
    if (share) return { resolve: REDDIT + share[1] };
    const video = s.match(/(?:^|\/\/)v\.redd\.it\/([a-z0-9]+)\/?(?:[?#]|$)/i);
    if (video) return { resolve: 'https://v.redd.it/' + video[1], media: true };
    // i.redd.it, v.redd.it files, preview.redd.it ... and Reddit's picture viewer (reddit.com/media?url=...)
    if (/(?:^|\/\/)(?!www\.)[a-z0-9.-]+\.redd\.it\//i.test(s) || /reddit\.com\/media\?/i.test(s)) return { media: true };
    return null;
  }

  // Only http(s) links are ever written into the backup pages (no javascript:, data:, file: ...).
  function safeUrl(u) {
    if (!u) return '';
    try {
      const x = new URL(String(u).trim(), REDDIT);
      return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : '';
    } catch { return ''; }
  }

  // An address media may be downloaded from (always over https).
  function mediaSource(u) {
    try {
      const x = new URL(u);
      if ((x.protocol !== 'https:' && x.protocol !== 'http:') || !MEDIA_HOST.test(x.hostname)) return '';
      x.protocol = 'https:';
      return x.href;
    } catch { return ''; }
  }

  const fmtDate = (t) => (t ? new Date(t * 1000).toLocaleString() : '');
  const isoDate = (t) => (t ? new Date(t * 1000).toISOString() : '');
  const plural = (n, w, many) => `${n} ${n === 1 ? w : many || w + 's'}`;

  function fileStamp(d) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
  }

  function fmtBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  async function toDataUrl(buf, type) {
    if (typeof Buffer !== 'undefined' && typeof window === 'undefined') {
      return `data:${type};base64,${Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString('base64')}`;
    }
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error || new Error('Could not read file'));
      r.readAsDataURL(new Blob([buf], { type }));
    });
  }

  // ------------------------------------------------------------------ ZIP writer (stored = no compression;
  // images and videos are already compressed, and this keeps it fast and simple)

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  // crc32(b, crc32(a)) === crc32(a followed by b), so big files can be checksummed in pieces.
  function crc32(buf, prev = 0) {
    let c = (prev ^ 0xffffffff) >>> 0;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  const utf8 = (s) => new TextEncoder().encode(s);

  class Zip {
    constructor(date = new Date()) {
      this.entries = [];
      this.parts = [];
      this.offset = 0;
      this.names = new Set();
      this.time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
      this.date = (Math.max(date.getFullYear() - 1980, 0) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    }

    get count() { return this.entries.length; }
    get size() { return this.offset; }

    // data: a string, bytes, or an array of strings/bytes that are written one after another.
    add(name, data) {
      if (this.names.has(name)) return false;
      if (this.entries.length >= MAX_ZIP_ENTRIES) throw new Error('Too many files for one backup — back up fewer items at a time');
      const chunks = (Array.isArray(data) ? data : [data]).map((p) => (typeof p === 'string' ? utf8(p) : p));
      let size = 0;
      let crc = 0;
      for (const c of chunks) { size += c.length; crc = crc32(c, crc); }
      if (this.offset + size > 0xfffffff0) throw new Error('Backup is larger than 4 GB — back up fewer items at a time');
      this.names.add(name);
      const nameBytes = utf8(name);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true);   // local file header signature
      h.setUint16(4, 20, true);           // version needed (2.0)
      h.setUint16(6, 0x0800, true);       // flags: names are UTF-8
      h.setUint16(8, 0, true);            // method: stored
      h.setUint16(10, this.time, true);
      h.setUint16(12, this.date, true);
      h.setUint32(14, crc, true);
      h.setUint32(18, size, true);
      h.setUint32(22, size, true);
      h.setUint16(26, nameBytes.length, true);
      h.setUint16(28, 0, true);
      for (const c of [h, nameBytes, ...chunks]) this.parts.push(c);
      this.entries.push({ nameBytes, crc, size, offset: this.offset });
      this.offset += 30 + nameBytes.length + size;
      return true;
    }

    blob() {
      const cd = [];
      let cdSize = 0;
      for (const e of this.entries) {
        const c = new DataView(new ArrayBuffer(46));
        c.setUint32(0, 0x02014b50, true); // central directory signature
        c.setUint16(4, 20, true);         // version made by: MS-DOS / 2.0
        c.setUint16(6, 20, true);         // version needed
        c.setUint16(8, 0x0800, true);     // UTF-8 names
        c.setUint16(10, 0, true);         // stored
        c.setUint16(12, this.time, true);
        c.setUint16(14, this.date, true);
        c.setUint32(16, e.crc, true);
        c.setUint32(20, e.size, true);
        c.setUint32(24, e.size, true);
        c.setUint16(28, e.nameBytes.length, true);
        // extra length, comment length, disk number, internal attrs: 0
        c.setUint32(38, 0x20, true);      // external attrs: MS-DOS "archive" bit (regular file)
        c.setUint32(42, e.offset, true);
        cd.push(c, e.nameBytes);
        cdSize += 46 + e.nameBytes.length;
      }
      const end = new DataView(new ArrayBuffer(22));
      end.setUint32(0, 0x06054b50, true);
      end.setUint16(8, this.entries.length, true);
      end.setUint16(10, this.entries.length, true);
      end.setUint32(12, cdSize, true);
      end.setUint32(16, this.offset, true);
      return new Blob([...this.parts, ...cd, end], { type: 'application/zip' });
    }
  }

  // ------------------------------------------------------------------ Reddit data

  function slimComment(d) {
    return {
      id: d.name,
      parent_id: d.parent_id,
      author: d.author,
      body: d.body || '',
      score: d.score,
      created_utc: d.created_utc,
      edited: d.edited || false,
      permalink: d.permalink ? REDDIT + d.permalink : '',
      is_submitter: !!d.is_submitter,
      links: mediaUrls(d).map((m) => m.url),
    };
  }

  function slimPost(d) {
    return {
      id: d.name,
      title: d.title || '',
      author: d.author,
      subreddit: d.subreddit,
      selftext: d.selftext || '',
      url: d.url_overridden_by_dest || d.url || '',
      is_self: !!d.is_self,
      permalink: d.permalink ? REDDIT + d.permalink : '',
      score: d.score,
      num_comments: d.num_comments,
      created_utc: d.created_utc,
      over_18: !!d.over_18,
      crosspost: crosspostOf(d),
    };
  }

  // The post a crosspost shares (its own url only points to that post).
  function crosspostOf(d) {
    const x = d && Array.isArray(d.crosspost_parent_list) && d.crosspost_parent_list[0];
    if (!x || typeof x !== 'object') return null;
    return {
      id: x.name || '', title: x.title || '', author: x.author || '', subreddit: x.subreddit || '',
      selftext: x.selftext || '', is_self: !!x.is_self, url: x.url_overridden_by_dest || x.url || '',
      permalink: x.permalink ? REDDIT + x.permalink : '',
    };
  }

  async function fetchInfo(reddit, ids, onProgress, isCancelled) {
    const out = new Map();
    for (let i = 0; i < ids.length; i += 100) {
      if (isCancelled()) throw cancelled();
      const data = await reddit('GET', '/api/info.json', { id: ids.slice(i, i + 100).join(','), raw_json: 1 });
      for (const c of (data && data.data && data.data.children) || []) if (c && c.data) out.set(c.data.name, c.data);
      if (onProgress) onProgress(Math.min(i + 100, ids.length), ids.length);
    }
    return out;
  }

  // maxCalls: extra requests allowed for this thread. onProgress(n) is told how many comments
  // have been collected so far.
  async function fetchThread(reddit, postId, isCancelled, { maxCalls = MAX_THREAD_CALLS, onProgress = null } = {}) {
    const id36 = postId.replace(/^t3_/, '');
    const data = await reddit('GET', `/comments/${id36}.json`, { limit: 500, sort: 'old', raw_json: 1 });
    const post = data && data[0] && data[0].data && data[0].data.children && data[0].data.children[0] && data[0].data.children[0].data;
    if (!post) throw new Error('Reddit returned an unexpected page for this thread');
    const comments = new Map();
    const have = (k) => comments.has('t1_' + k);
    // Comment ids behind "load more comments", grouped by depth, so that one request only asks
    // for comments at the same depth. A "continue this thread" answer counts depth from its own
    // first comment, so the ids found in it are kept in groups of their own.
    const more = new Map();     // group -> { key, depth, ids: [id36] }
    const queued = new Set();   // ids waiting in a group
    // Reddit answers "load more" with about 100 comments at most, replies included. Top-level
    // comments it didn't get to come back in a new "load more"; deeper ones are just left out. A
    // deleted comment takes a place among the 100 too, but isn't in the answer. So a comment
    // missing from an answer was deleted, or there was no room left for it: it's asked for again,
    // in ever smaller batches and finally on its own (RECHECK_BATCHES), and only counts as deleted
    // once an answer that clearly had room for it still leaves it out.
    const again = new Map();    // group|round -> { key, depth, round, ids: [id36] }
    const waiting = new Set();  // ids waiting in `again`
    const gone = new Set();     // ids left out of an answer that had room for them: deleted or removed
    const crowded = new Map();  // id36 -> times it seemed crowded out of an answer (see below)
    const tries = new Map();    // id36 -> answers that handed it back in a "load more" without any of what was asked
    const given = new Set();    // ids given up on after MAX_TRIES such answers
    const cont = [];            // parent comment ids behind "continue this thread"
    const contSeen = new Set();
    const walk = (children, scope = '') => {
      for (const c of children || []) {
        if (!c || !c.data) continue;
        if (c.kind === 't1') {
          if (!comments.has(c.data.name)) comments.set(c.data.name, slimComment(c.data));
          if (c.data.replies && c.data.replies.data) walk(c.data.replies.data.children, scope);
        } else if (c.kind === 'more') {
          const ids = c.data.children || [];
          if (ids.length) {
            const depth = Number.isFinite(c.data.depth) ? c.data.depth : -1;
            const key = scope + depth;
            for (const k of ids) {
              if (have(k) || queued.has(k) || waiting.has(k)) continue;
              if ((tries.get(k) || 0) >= MAX_TRIES) { given.add(k); continue; }
              gone.delete(k); // listed again: ask once more
              if (!more.has(key)) more.set(key, { key, depth, ids: [] });
              more.get(key).ids.push(k);
              queued.add(k);
            }
          } else if (c.data.id === '_' && c.data.parent_id && c.data.parent_id.startsWith('t1_') && !contSeen.has(c.data.parent_id)) {
            contSeen.add(c.data.parent_id);
            cont.push(c.data.parent_id);
          }
        }
      }
    };
    const pending = () => cont.length > 0 || queued.size > 0 || waiting.size > 0;
    // What to ask for next: the shallowest comments first, whether new or asked for once before;
    // then "continue this thread"; the smaller batches last, so that each round's batches fill up.
    const nextBatch = () => {
      let best = null;
      for (const g of more.values()) if (g.ids.length && (!best || g.depth < best.depth)) best = g;
      for (const g of again.values()) if (g.round === 0 && g.ids.length && (!best || g.depth < best.depth)) best = g;
      if (best || cont.length) return best;
      for (const g of again.values()) if (g.ids.length && (!best || g.round < best.round || (g.round === best.round && g.depth < best.depth))) best = g;
      return best;
    };
    walk(data[1] && data[1].data && data[1].data.children);
    let calls = 0;
    let problem = null;         // why the rest couldn't be fetched, if a request failed
    // Stop and login problems end the whole backup; anything else only ends this thread early.
    const ask = async (method, path, params) => {
      try {
        return await reddit(method, path, params);
      } catch (e) {
        if (e.cancelled || e.auth) throw e;
        problem = (e && e.message) || 'Reddit stopped answering';
        return null;
      }
    };
    while (pending() && calls < maxCalls) {
      if (isCancelled()) throw cancelled();
      const from = nextBatch();
      if (from) {
        const rc = from.round === undefined ? null : from; // asked for before?
        // Oldest first, so that one batch holds comments of about the same age: Reddit fills an
        // answer oldest first, and replies to an old comment then crowd out fewer of the others.
        from.ids.sort((a, b) => (newer(a, b) ? 1 : newer(b, a) ? -1 : 0));
        const batch = from.ids.splice(0, rc ? RECHECK_BATCHES[rc.round] : 100);
        batch.forEach((k) => (rc ? waiting : queued).delete(k));
        const asked = batch.filter((k) => !have(k));
        if (!asked.length) continue;
        calls++;
        const r = await ask('GET', '/api/morechildren.json', {
          api_type: 'json', link_id: postId, children: asked.join(','), sort: 'old', limit_children: false, raw_json: 1,
        });
        if (problem) break;
        const things = (r && r.json && r.json.data && r.json.data.things) || [];
        const got = new Set();
        const stubbed = new Set();
        let full = false;       // a "load more" in the answer: Reddit ran out of room
        for (const t of things) {
          if (t && t.kind === 't1' && t.data) got.add(t.data.id);
          else if (t && t.kind === 'more' && t.data && (t.data.children || []).length) { full = true; t.data.children.forEach((k) => stubbed.add(k)); }
        }
        // Handed back in a new "load more" by an answer with none of what was asked: that counts
        // against them (walk gives up on them after MAX_TRIES). Otherwise it's just Reddit
        // handing out a long list in parts.
        if (!asked.some((k) => got.has(k))) asked.forEach((k) => { if (stubbed.has(k)) tries.set(k, (tries.get(k) || 0) + 1); });
        walk(things);
        const missing = asked.filter((k) => !got.has(k) && !stubbed.has(k) && !have(k));
        if (missing.length) {
          // Reddit numbers comments in the order they're written and fills an answer oldest first
          // (sort=old). So a comment older than one in the answer had its turn: it's missing
          // because it was deleted. One newer than all of them may just not have fitted.
          let newest = '';
          for (const k of got) if (newer(k, newest)) newest = k;
          // Deleted for sure: missing when asked for on its own, or from an answer that had room
          // to spare and in which it had its turn (deleted replies can use up the room, too), or
          // that had nothing at all in it.
          const roomy = !full && got.size + missing.length <= ROOM;
          const sure = (k) => (rc && RECHECK_BATCHES[rc.round] === 1) || (roomy && (!got.size || !newer(k, newest)));
          for (const k of missing) {
            if (sure(k)) { gone.add(k); continue; }
            // One that may not have fitted is asked for again in a full batch (a few times at
            // most); others, more likely deleted, in ever smaller ones.
            const pushedOut = (!rc || rc.round === 0) && newest && newer(k, newest) && (crowded.get(k) || 0) < MAX_TRIES;
            if (pushedOut) crowded.set(k, (crowded.get(k) || 0) + 1);
            const round = pushedOut ? 0 : rc ? rc.round + 1 : 1;
            if (round >= RECHECK_BATCHES.length) { given.add(k); continue; }
            const ak = from.key + '|' + round;
            if (!again.has(ak)) again.set(ak, { key: from.key, depth: from.depth, round, ids: [] });
            again.get(ak).ids.push(k);
            waiting.add(k);
          }
        }
      } else {
        if (!cont.length) break;
        calls++;
        const pid = cont.shift();
        const r = await ask('GET', `/comments/${id36}/_/${pid.replace(/^t1_/, '')}.json`, { limit: 500, sort: 'old', raw_json: 1 });
        if (problem) { cont.unshift(pid); break; }
        walk(r && r[1] && r[1].data && r[1].data.children, `${pid}:`);
      }
      if (onProgress) onProgress(comments.size);
    }
    const missing = (k) => !have(k);
    const incomplete = !!problem || cont.length > 0 || [...queued].some(missing) || [...waiting].some(missing) || [...given].some(missing);
    return { post, comments: [...comments.values()], incomplete, problem };
  }

  // ------------------------------------------------------------------ media

  const IMG_EXT = { 'image/jpg': 'jpg', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' };

  // Reddit keeps a video's sound in a separate file next to the picture-only one. The video's
  // playlist (DASHPlaylist.mpd) names both; these usual file names are only a fallback.
  const audioFor = (base) => ['DASH_AUDIO_128.mp4', 'DASH_AUDIO_64.mp4', 'DASH_audio.mp4', 'audio', 'CMAF_AUDIO_128.mp4', 'CMAF_AUDIO_64.mp4'].map((f) => base + f);
  const playlistFor = (u, base) => (/^https:\/\/v\.redd\.it\/[^?#]+\.mpd(\?|$)/.test(String(u || '')) ? String(u) : base + 'DASHPlaylist.mpd');

  // Reads a DASH playlist: returns the video files (best first, up to 1080p preferred) and the
  // sound files (best first) it lists, as full addresses.
  function parseDashManifest(xml, playlistUrl) {
    const out = { video: [], audio: [] };
    const attr = (tag, name) => { const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`, 'i')); return m ? m[1] : ''; };
    const unxml = (t) => t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
    const found = { video: [], audio: [] };
    for (const set of String(xml || '').split(/<AdaptationSet\b/i).slice(1)) {
      const head = set.slice(0, set.indexOf('>') + 1);
      const setIsAudio = /^audio/i.test(attr(head, 'contentType')) || /^audio\//i.test(attr(head, 'mimeType'));
      for (const rep of set.split(/<Representation\b/i).slice(1)) {
        const tag = rep.slice(0, rep.indexOf('>') + 1);
        const base = rep.match(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/i);
        if (!base) continue;
        let url;
        try { url = new URL(unxml(base[1].trim()), playlistUrl).href; } catch { continue; }
        if (!/^https:\/\//.test(url)) continue;
        const isAudio = setIsAudio || /^audio\//i.test(attr(tag, 'mimeType')) || /<AudioChannelConfiguration/i.test(rep);
        (isAudio ? found.audio : found.video).push({ url, bw: Number(attr(tag, 'bandwidth')) || 0, h: Number(attr(tag, 'height')) || 0 });
      }
    }
    found.video.sort((a, b) => ((a.h > 1080) - (b.h > 1080)) || b.h - a.h || b.bw - a.bw);
    found.audio.sort((a, b) => b.bw - a.bw);
    out.video = uniq(found.video.map((x) => x.url));
    out.audio = uniq(found.audio.map((x) => x.url));
    return out;
  }

  // Images/videos that belong to a post or comment. Each is { url, kind, alt?, audio? }:
  // url is the best version, alt are other copies to try if it fails (for example Reddit's
  // own copy of an image hosted elsewhere), audio are places a video's sound may be.
  function mediaUrls(d) {
    const out = [];
    if (!d || typeof d !== 'object') return out;
    // more: { dash: playlist address, guessed: true when url is only a likely file name }
    const add = (u, kind, alt = [], audio = null, more = null) => {
      const url = safeUrl(u);
      if (!url || out.some((x) => x.url === url)) return;
      const e = { url, kind };
      const alts = uniq(alt.map(safeUrl)).filter((a) => a !== url);
      if (alts.length) e.alt = alts;
      if (audio && audio.length) e.audio = audio;
      if (more) Object.assign(e, more);
      out.push(e);
    };
    const previewOf = (x) => {
      const img = x.preview && Array.isArray(x.preview.images) && x.preview.images[0];
      return (img && img.source && img.source.url) || '';
    };
    const sources = [d];
    if (Array.isArray(d.crosspost_parent_list) && d.crosspost_parent_list[0]) sources.push(d.crosspost_parent_list[0]);
    for (const x of sources) {
      if (x.media_metadata && typeof x.media_metadata === 'object') {
        const keys = x.gallery_data && Array.isArray(x.gallery_data.items)
          ? x.gallery_data.items.map((g) => g && g.media_id)
          : Object.keys(x.media_metadata);
        for (const k of keys) {
          const m = x.media_metadata[k];
          if (!m || typeof m !== 'object' || m.status === 'failed') continue;
          if (/^emote\|/.test(k) || m.t === 'sticker') continue; // subreddit emotes: tiny decorations, not content
          const id = String(m.id || k);
          if (m.e === 'RedditVideo') {
            // A video inside a text post: Reddit only lists a playlist. Its files are read from
            // the playlist when the backup is made; these usual file names are the fallback.
            const base = String(m.dashUrl || m.hlsUrl || '').replace(/[?#].*$/, '').replace(/\/[^/]*$/, '/');
            if (!/^https:\/\/v\.redd\.it\/[^/]+\/$/.test(base)) continue;
            const sizes = uniq([Number(m.y) || 0, 1080, 720, 480, 360, 240].filter((n) => n > 0));
            const files = sizes.flatMap((n) => [`${base}DASH_${n}.mp4`, `${base}CMAF_${n}.mp4`]);
            add(files[0], 'video', files.slice(1), m.isGif ? null : audioFor(base), { dash: playlistFor(m.dashUrl, base), guessed: true });
            continue;
          }
          const s = m.s || {};
          const ext = IMG_EXT[String(m.m || '').toLowerCase()];
          // i.redd.it has the original upload; s.u is Reddit's (smaller) re-encoded copy.
          const original = ext && /^[a-z0-9]+$/i.test(id) && m.e !== 'AnimatedImage' ? `https://i.redd.it/${id}.${ext}` : '';
          if (s.mp4) add(s.mp4, 'video', s.gif ? [s.gif] : []);
          else if (original) add(original, 'image', [s.u, s.gif].filter(Boolean));
          else if (s.gif || s.u) add(s.gif || s.u, 'image', [s.u].filter(Boolean));
        }
      }
      const rv = (x.secure_media && x.secure_media.reddit_video) || (x.media && x.media.reddit_video);
      if (rv && rv.fallback_url) {
        const base = String(rv.fallback_url).replace(/[?#].*$/, '').replace(/\/[^/]*$/, '/');
        const noSound = rv.is_gif || rv.has_audio === false;
        const dash = /^https:\/\/v\.redd\.it\/[^/]+\/$/.test(base) && !noSound ? { dash: playlistFor(rv.dash_url, base) } : null;
        add(rv.fallback_url, 'video', [], noSound ? null : audioFor(base), dash);
      }
      const pv = x.preview && x.preview.reddit_video_preview; // GIF-like clips: no sound
      if (pv && pv.fallback_url && !rv) add(pv.fallback_url, 'video');
      const u = x.url_overridden_by_dest || x.url || '';
      if (/\.(jpe?g|png|gif|webp)(\?|$)/i.test(u)) add(u, 'image', [previewOf(x)].filter(Boolean));
      else if (/^https?:\/\/i\.imgur\.com\/[^?#]+\.gifv(\?|$)/i.test(u)) add(u.replace(/\.gifv(\?.*)?$/i, '.mp4'), 'video');
      else if (/\.mp4(\?|$)/i.test(u)) add(u, 'video');
    }
    if (!out.length && previewOf(d)) add(previewOf(d), 'image');
    return out;
  }

  // The images/videos of a post or comment that may be downloaded, each with `from`: the addresses
  // to try, only on Reddit, Imgur and Giphy. (An image on another site is often also kept by Reddit
  // as a preview copy; that copy is used then.)
  function downloadable(d) {
    return mediaUrls(d)
      .map((m) => ({ ...m, from: uniq([m.url, ...(m.alt || [])].map(mediaSource)) }))
      .filter((m) => m.from.length > 0);
  }

  // The only types (and file name endings) a saved file can get. A server's Content-Type header is
  // never copied into the backup as it is: it could otherwise smuggle markup into the page.
  const EXT = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/aac': 'aac',
  };
  const TYPE_OF_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4a: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac' };

  // What a file really is, from its first bytes ('' if unknown).
  function sniffType(b) {
    if (!b || b.length < 12) return '';
    const is = (at, s) => { for (let k = 0; k < s.length; k++) if (b[at + k] !== s.charCodeAt(k)) return false; return true; };
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b[0] === 0x89 && is(1, 'PNG')) return 'image/png';
    if (is(0, 'GIF8')) return 'image/gif';
    if (is(0, 'RIFF') && is(8, 'WEBP')) return 'image/webp';
    if (is(4, 'ftyp')) {
      const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
      if (/^avi[fs]$/.test(brand)) return 'image/avif';
      if (/^M4[AB] $/.test(brand)) return 'audio/mp4';
      return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
    }
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
    if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'audio/aac';
    if (is(0, 'ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
    return '';
  }

  // A safe type for a downloaded file: what its bytes say, else the server's type or the address's
  // file name ending if either is a known media type, else a type no browser would run.
  function safeType(serverType, url, buf) {
    const sniffed = sniffType(buf);
    if (sniffed) return sniffed;
    const t = String(serverType || '').toLowerCase() === 'image/jpg' ? 'image/jpeg' : String(serverType || '').toLowerCase();
    if (EXT[t]) return t;
    try {
      const m = new URL(url).pathname.match(/\.([a-z0-9]{2,4})$/i);
      if (m && TYPE_OF_EXT[m[1].toLowerCase()]) return TYPE_OF_EXT[m[1].toLowerCase()];
    } catch {}
    return 'application/octet-stream';
  }

  // ------------------------------------------------------------------ Reddit markdown → safe HTML (a readable subset)

  // Everything is escaped and only http(s) links are kept. Every saved post and comment of yours also
  // keeps its text exactly as written (srcHtml), so nothing is lost if something renders oddly.

  const isBlank = (l) => /^\s*$/.test(l);
  const LIST_RE = /^(\s*)([*+-]|(\d{1,9})[.)])\s+/;
  const isHr = (l) => /^ {0,3}([-*_])([ \t]*\1){2,}[ \t]*$/.test(l);
  const isQuote = (l) => /^\s*>(?!!)/.test(l);
  const isHeading = (l) => /^ {0,3}#{1,6}(\s|$)/.test(l);

  // The opening line of a fenced code block ("```" or "~~~"). A backtick fence can't have backticks
  // after it, so "```npm install``` fixed it" is ordinary text with code in it.
  function fenceOf(line) {
    const f = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
    return f && !(f[2][0] === '`' && f[3].includes('`')) ? { indent: f[1].length, ch: f[2][0], len: f[2].length } : null;
  }

  function md(src) {
    if (!src) return '';
    const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (isBlank(line)) { i++; continue; }
      const fence = fenceOf(line);
      if (fence) {
        const close = new RegExp(`^ {0,3}${fence.ch === '`' ? '`' : '~'}{${fence.len},}\\s*$`);
        const strip = new RegExp(`^ {0,${fence.indent}}`);
        const buf = [];
        i++;
        while (i < lines.length && !close.test(lines[i])) buf.push(lines[i++].replace(strip, ''));
        i++;
        out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`);
        continue;
      }
      if (/^( {4}|\t)/.test(line)) {
        const buf = [];
        while (i < lines.length && (/^( {4}|\t)/.test(lines[i]) || isBlank(lines[i]))) buf.push(lines[i++].replace(/^( {4}|\t)/, ''));
        out.push(`<pre><code>${esc(buf.join('\n').replace(/\n+$/, ''))}</code></pre>`);
        continue;
      }
      if (isQuote(line)) {
        const buf = [];
        while (i < lines.length && isQuote(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
        out.push(`<blockquote>${md(buf.join('\n'))}</blockquote>`);
        continue;
      }
      if (isHr(line)) { out.push('<hr>'); i++; continue; }
      const h = line.match(/^ {0,3}#{1,6}\s+(.*?)(\s+#+)?\s*$/);
      if (h) { out.push(`<p><strong>${inline(h[1])}</strong></p>`); i++; continue; }
      const lm = line.match(LIST_RE);
      if (lm) {
        const ordered = lm[3] !== undefined;
        const entries = [];
        while (i < lines.length) {
          const l = lines[i];
          const m = l.match(LIST_RE);
          if (m && (m[3] !== undefined) === ordered && !isHr(l)) { entries.push([l.slice(m[0].length)]); i++; continue; }
          // Lines that carry on the current item (indented, or plain text right below it).
          if (!m && !isBlank(l) && !fenceOf(l) && !isQuote(l) && !isHeading(l) && !isHr(l)) { entries[entries.length - 1].push(l.trim()); i++; continue; }
          break;
        }
        // A numbered list starts at the number that was typed ("2014. What a year" stays 2014).
        const start = ordered ? Number(lm[3]) : 1;
        const tag = ordered ? 'ol' : 'ul';
        out.push(`<${tag}${start !== 1 ? ` start="${start}"` : ''}>${entries.map((b) => `<li>${b.map(inline).join('<br>')}</li>`).join('')}</${tag}>`);
        continue;
      }
      const buf = [line];
      i++;
      while (i < lines.length && !isBlank(lines[i]) && !fenceOf(lines[i]) && !isQuote(lines[i]) && !isHeading(lines[i]) && !isHr(lines[i])) {
        const m = lines[i].match(LIST_RE);
        if (m && (m[3] === undefined || Number(m[3]) === 1)) break; // only these lists can start right below text
        buf.push(lines[i++]);
      }
      out.push(`<p>${buf.map(inline).join('<br>')}</p>`);
    }
    return out.join('');
  }

  // The text exactly as it was written, below the rendered version (when it has any markdown in it).
  function srcHtml(text) {
    return text && /[*_`~>#[\]()|^\\&<]|^\s*([-+]|\d+[.)])\s|\n/.test(text)
      ? `<details class="src"><summary>Original text</summary><pre>${esc(text)}</pre></details>` : '';
  }

  // [text](address), where the address may contain balanced parentheses; bare web addresses (which
  // may too, like Wikipedia's "Mercury_(planet)"); and r/name, u/name.
  const LINK_RE = /\[([^\]\n]+)\]\(\s*(?:<([^>\n]*)>|((?:[^()\s]|\((?:[^()\s]|\([^()\s]*\))*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)|(https?:\/\/(?:[^\s<>()[\]]|\([^\s<>()[\]]*\))*(?:[^\s<>()[\].,;:!?'"*_~]|\([^\s<>()[\]]*\)))|(^|[\s(])(\/?(?:r|u)\/[A-Za-z0-9_-]{2,21})/g;

  const NAMED_ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", hellip: '…', mdash: '—', ndash: '–', zwj: '‍', zwnj: '‌' };
  // &nbsp;, &#x200B; (which Reddit's editor adds for empty lines) and the like, as characters.
  function decodeEntities(s) {
    return String(s).replace(/&(#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,8});/g, (m, e) => {
      if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : m;
      }
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, e) ? NAMED_ENTITIES[e] : m;
    });
  }

  function emphasis(escaped) {
    return escaped
      .replace(/\*\*(?=\S)([^*]+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^\w])__(?=\S)([^_]+?)__(?!\w)/g, '$1<strong>$2</strong>')
      .replace(/(^|[^*\w])\*(?=\S)([^*]+?)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_(?=\S)([^_]+?)_(?!\w)/g, '$1<em>$2</em>')
      .replace(/~~(?=\S)([^~]+?)~~/g, '<del>$1</del>')
      .replace(/&gt;!(.+?)!&lt;/g, '<span class="spoiler" title="Spoiler">$1</span>')
      .replace(/\^\(([^)]+)\)/g, '<sup>$1</sup>')
      .replace(/\^([^\s^]+)/g, '<sup>$1</sup>');
  }

  // Plain text: entities decoded, \* and other backslash escapes shown as the character itself
  // (and never read as markdown), then emphasis.
  function textHtml(t) {
    const kept = [];
    const s = decodeEntities(String(t).replace(/[\u0001\u0002]/g, ''))
      .replace(/\\([!-/:-@[-`{-~])/g, (m, c) => { kept.push(c); return `\u0001${kept.length - 1}\u0002`; });
    return emphasis(esc(s)).replace(/\u0001(\d+)\u0002/g, (m, k) => esc(kept[k]));
  }

  function linkify(text) {
    let html = '';
    let last = 0;
    LINK_RE.lastIndex = 0;
    let m;
    while ((m = LINK_RE.exec(text))) {
      html += textHtml(text.slice(last, m.index));
      if (m[1] !== undefined) {
        const u = safeUrl(decodeEntities(m[2] !== undefined ? m[2] : m[3]));
        html += u ? `<a href="${esc(u)}" rel="noopener noreferrer">${textHtml(m[1])}</a>` : textHtml(m[0]);
      } else if (m[4] !== undefined) {
        const u = safeUrl(m[4]);
        html += u ? `<a href="${esc(u)}" rel="noopener noreferrer">${esc(m[4])}</a>` : esc(m[4]);
      } else {
        const name = m[6].replace(/^\//, '');
        html += `${esc(m[5])}<a href="${esc(REDDIT + '/' + name)}" rel="noopener noreferrer">${esc(m[6])}</a>`;
      }
      last = m.index + m[0].length;
    }
    return html + textHtml(text.slice(last));
  }

  // One line: `code` spans (opened and closed by the same number of backticks, so ``a`b`` works)
  // are kept literally; everything else gets links and emphasis.
  function inline(s) {
    const str = String(s);
    let html = '';
    let last = 0;
    let i = 0;
    while (i < str.length) {
      if (str[i] !== '`') { i++; continue; }
      let n = 1;
      while (str[i + n] === '`') n++;
      let close = -1;
      for (let j = i + n; j < str.length;) {
        if (str[j] !== '`') { j++; continue; }
        let k = 1;
        while (str[j + k] === '`') k++;
        if (k === n) { close = j; break; }
        j += k;
      }
      if (close < 0) { i += n; continue; }
      let code = str.slice(i + n, close);
      if (/^ [\s\S]* $/.test(code) && /[^ ]/.test(code)) code = code.slice(1, -1);
      html += linkify(str.slice(last, i)) + `<code>${esc(code)}</code>`;
      i = last = close + n;
    }
    return html + linkify(str.slice(last));
  }

  // ------------------------------------------------------------------ CSV (opens in Excel / Google Sheets / Numbers)

  // Spreadsheet apps can't hold more than 32,767 characters in one cell, so longer texts (a Reddit
  // post can have 40,000) continue in extra "… (continued)" columns at the end of the row.
  const CSV_CELL_MAX = 32000;

  function csvCell(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
    let s = v == null ? '' : String(v);
    // Stop spreadsheet apps from running text that starts like a formula (e.g. "=HYPERLINK(...)").
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  // Cell-sized parts of a text: never split inside an emoji, and never so that a part starts like a
  // formula (it would get a ' in front, which isn't part of the text).
  function cellParts(s) {
    const parts = [];
    let rest = String(s);
    while (rest.length > CSV_CELL_MAX) {
      let cut = CSV_CELL_MAX;
      for (let k = 0; k < 20 && /[\udc00-\udfff=+\-@\t\r]/.test(rest[cut]); k++) cut--;
      parts.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    parts.push(rest);
    return parts;
  }

  // info.split is set to the number of texts that continue in an extra column.
  function recordsToCSV(records, info = {}) {
    const cols = ['id', 'type', 'subreddit', 'date', 'score', 'title', 'text', 'link', 'permalink', 'edited', 'archived',
      'post_title', 'post_author', 'post_text', 'replying_to_author', 'replying_to_text', 'media'];
    const rows = records.map((r) => {
      const c = r.context || {};
      return [
        r.id, r.kind, r.subreddit, isoDate(r.created), r.score, r.title, r.body, r.kind === 'post' && !r.isSelf ? r.url : '',
        r.permalink, r.edited ? 'yes' : '', r.archived ? 'yes' : '',
        c.post ? c.post.title : '', c.post ? c.post.author : '', c.post ? c.post.selftext : '',
        c.parent ? c.parent.author : '', c.parent ? c.parent.body : '',
        (r.media || []).flatMap((m) => [m.file || m.url, m.audio && m.audio.file]).filter(Boolean).join(' '),
      ];
    });
    const extra = cols.map(() => 0);
    for (const row of rows) {
      row.forEach((v, k) => { if (typeof v === 'string' && v.length > CSV_CELL_MAX) extra[k] = Math.max(extra[k], cellParts(v).length - 1); });
    }
    const head = cols.slice();
    cols.forEach((name, k) => { for (let p = 1; p <= extra[k]; p++) head.push(`${name} (continued${extra[k] > 1 ? ' ' + p : ''})`); });
    info.split = 0;
    const lines = [head.join(',')];
    for (const row of rows) {
      const more = [];
      const cells = row.map((v, k) => {
        if (!extra[k]) return v;
        const parts = typeof v === 'string' ? cellParts(v) : [v];
        if (parts.length > 1) info.split++;
        for (let p = 1; p <= extra[k]; p++) more.push(parts[p] || '');
        return parts[0];
      });
      lines.push([...cells, ...more].map(csvCell).join(','));
    }
    return '﻿' + lines.join('\r\n') + '\r\n';
  }

  // ------------------------------------------------------------------ HTML viewer

  const VIEW_CSS = `
:root{--bg:#f6f7f8;--card:#fff;--text:#1a1a1b;--muted:#5f6368;--border:#e3e5e8;--accent:#d93a00;--mine:#fff4ee;--ctx:#f2f4f6;--code:#eef0f2}
@media (prefers-color-scheme:dark){:root{--bg:#0e1113;--card:#181c1f;--text:#e6e8ea;--muted:#9aa0a6;--border:#2a3136;--accent:#ff6a2b;--mine:#2a1e18;--ctx:#20262a;--code:#252b30}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent)}.wrap{max-width:880px;margin:0 auto;padding:0 16px}
.top{background:var(--card);border-bottom:1px solid var(--border);position:sticky;top:0;z-index:5;padding:12px 0}
.top h1{font-size:20px;margin:0}.muted{color:var(--muted);font-size:13px}
.tools{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;align-items:center}
.tools input,.tools select{font:inherit;font-size:14px;padding:6px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--text)}
.tools input{flex:1;min-width:180px}
.card{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:14px;margin:14px 0}
.item{content-visibility:auto;contain-intrinsic-size:auto 260px}
.meta{font-size:12px;color:var(--muted);margin-bottom:8px;overflow-wrap:anywhere}.meta b{color:var(--text)}
.label{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin-bottom:4px}
.ctx{background:var(--ctx);border-radius:8px;padding:10px 12px;margin-bottom:8px}
.mine{background:var(--mine);border-left:3px solid var(--accent);border-radius:8px;padding:10px 12px}
h2{font-size:18px;margin:24px 0 8px}h3{margin:0 0 6px;font-size:16px;overflow-wrap:anywhere}
.text{overflow-wrap:anywhere}.text p{margin:0 0 .6em}.text p:last-child{margin-bottom:0}
.text blockquote{margin:.4em 0;padding:0 0 0 10px;border-left:3px solid var(--border);color:var(--muted)}
.text pre{background:var(--code);padding:8px;border-radius:6px;overflow:auto;white-space:pre-wrap}
.text code{background:var(--code);padding:0 4px;border-radius:4px;font-size:13px}.text pre code{background:none;padding:0}
.text ul,.text ol{margin:.3em 0;padding-left:22px}
.spoiler{background:var(--text);color:var(--text);border-radius:3px}.spoiler:hover,.spoiler:focus{background:transparent}
.media{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.media img,.media video{max-width:100%;max-height:480px;border-radius:6px;background:var(--ctx);display:block}
.media img[data-media]:not([src]),.media video[data-media]:not([src]){width:240px;height:160px}
.missing{font-size:13px;color:var(--muted);overflow-wrap:anywhere}
.badge{display:inline-block;font-size:11px;padding:0 6px;border-radius:4px;background:var(--ctx);color:var(--muted);margin-left:4px}
details.thread{background:var(--card);border:1px solid var(--border);border-radius:10px;margin:12px 0;padding:0 14px}
details.thread>summary{cursor:pointer;padding:12px 0;font-weight:600}details.thread[open]>summary{border-bottom:1px solid var(--border);margin-bottom:8px}
.c{border-left:2px solid var(--border);padding:6px 0 2px 12px;margin:6px 0 0 4px}
.c.me>.cb{background:var(--mine);border-radius:6px;padding:4px 8px}
.c .who{font-size:12px;color:var(--muted)}.c .who b{color:var(--text)}
.c .c .c .c .c .c .c .c .c .c{margin-left:0;padding-left:6px}
details.src{margin-top:6px;font-size:12px;color:var(--muted)}details.src>summary{cursor:pointer;width:max-content}
details.src pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--code);color:var(--text);padding:8px;border-radius:6px;margin:6px 0 0;font-size:13px}
.empty{text-align:center;color:var(--muted);padding:40px 0}
.zipwarn{background:#fff3cd;color:#664d03;border:1px solid #ffe69c;border-radius:10px;padding:12px 14px;margin:14px 0;font-weight:600}
@media (prefers-color-scheme:dark){.zipwarn{background:#332701;color:#ffda6a;border-color:#664d03}}
footer{margin:30px 0 40px}
@media print{.top{position:static}.tools{display:none}.item{content-visibility:visible}details.thread{break-inside:avoid}}
`;

  // Runs inside the saved backup page: search/filter/sort, lazy-loading of built-in images, opening thread links.
  const VIEWER_JS = `(function(){
var $=function(id){return document.getElementById(id)};
var box=$('items'),tools=$('tools');
var items=box?Array.prototype.slice.call(box.querySelectorAll('.item')):[];
if(tools&&items.length){tools.hidden=false}
var q=$('q'),fk=$('fk'),fs=$('fs'),so=$('so'),count=$('count'),none=$('none');
function txt(el){return el._t||(el._t=el.textContent.toLowerCase())}
function apply(){
  var t=q.value.trim().toLowerCase(),k=fk.value,s=fs.value,n=0;
  for(var i=0;i<items.length;i++){var el=items[i];
    var ok=(!k||el.getAttribute('data-kind')===k)&&(!s||el.getAttribute('data-sub')===s)&&(!t||txt(el).indexOf(t)!==-1);
    el.hidden=!ok;if(ok)n++}
  count.textContent=n===items.length?items.length+' items':n+' of '+items.length+' items';
  if(none)none.hidden=n!==0;
}
function sort(){var v=so.value;
  var by=function(a,b){var ta=+a.getAttribute('data-t'),tb=+b.getAttribute('data-t'),sa=+a.getAttribute('data-score'),sb=+b.getAttribute('data-score');
    return v==='old'?ta-tb:v==='top'?(sb-sa)||(tb-ta):v==='low'?(sa-sb)||(tb-ta):tb-ta};
  items.slice().sort(by).forEach(function(el){box.appendChild(el)});
}
if(q){var timer;q.addEventListener('input',function(){clearTimeout(timer);timer=setTimeout(apply,150)});
  fk.addEventListener('change',apply);fs.addEventListener('change',apply);so.addEventListener('change',sort);apply()}
function load(el){var src=$('m-'+el.getAttribute('data-media'));if(src&&!el.src){el.src=src.textContent.replace(/\\s+/g,'')}
  var a=el.getAttribute('data-audio');if(a){var au=$('au-'+a),s2=$('m-'+a);if(au&&s2&&!au.src)au.src=s2.textContent.replace(/\\s+/g,'')}}
// Reddit videos: the sound is a separate file, played along with the picture.
Array.prototype.forEach.call(document.querySelectorAll('video[data-audio]'),function(v){var a=$('au-'+v.getAttribute('data-audio'));if(!a)return;
  var sync=function(){if(Math.abs(a.currentTime-v.currentTime)>0.3){try{a.currentTime=v.currentTime}catch(e){}}};
  var go=function(){sync();if(!v.paused){var p=a.play();if(p&&p.catch)p.catch(function(){})}};
  v.addEventListener('play',go);v.addEventListener('playing',go);v.addEventListener('seeked',sync);v.addEventListener('timeupdate',sync);
  v.addEventListener('pause',function(){a.pause()});v.addEventListener('waiting',function(){a.pause()});v.addEventListener('ended',function(){a.pause()});
  v.addEventListener('ratechange',function(){a.playbackRate=v.playbackRate});
  v.addEventListener('volumechange',function(){a.volume=v.volume;a.muted=v.muted})});
// Opened from inside the .zip (e.g. Windows' zip preview): pictures and threads can't load.
var zw=$('zipwarn');if(zw){var show=function(){zw.hidden=false};
  if(/[\\\\/](Temp\\d*_[^\\\\/]*\\.zip|7zO[^\\\\/]*)[\\\\/]/i.test(decodeURIComponent(location.pathname)))show();
  var f=document.querySelector('.media img[src]');if(f){var probe=new Image();probe.onerror=show;probe.src=f.getAttribute('src')}}
var lazy=document.querySelectorAll('[data-media]');
if('IntersectionObserver' in window){var io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting){load(e.target);io.unobserve(e.target)}})},{rootMargin:'800px'});
  Array.prototype.forEach.call(lazy,function(el){io.observe(el)})}
else{Array.prototype.forEach.call(lazy,load)}
function openHash(){var id=decodeURIComponent(location.hash.slice(1));var el=id&&document.getElementById(id);
  if(el&&el.tagName==='DETAILS'){el.open=true;el.scrollIntoView()}}
window.addEventListener('hashchange',openHash);openHash();
})();`;

  function pageStart(title, extraHead = '') {
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="generator" content="Reddit History Manager">
<title>${esc(title)}</title><style>${VIEW_CSS}</style>${extraHead}</head><body>`;
  }

  // mode 'page': media built into the page (lazy-loaded); 'zip': media/ files next to the page.
  function mediaHtml(list, mode, prefix) {
    if (!list || !list.length) return '';
    const tags = list.map((m) => {
      const au = m.audio && (mode === 'page' ? m.audio.id : m.audio.file) ? m.audio : null;
      if (m.id && mode === 'page') {
        return m.kind === 'video'
          ? `<video controls preload="none" data-media="${m.id}"${au ? ` data-audio="${au.id}"` : ''}></video>${au ? `<audio preload="none" id="au-${au.id}"></audio>` : ''}`
          : `<img alt="" data-media="${m.id}">`;
      }
      if (m.file && mode === 'zip') {
        // preload="none": a page with hundreds of videos would otherwise open a player for each
        // one at once, and Chrome refuses more than about a thousand.
        const src = esc(prefix + m.file);
        return m.kind === 'video'
          ? `<video controls preload="none" src="${src}"${au ? ` data-audio="${esc(au.id)}"` : ''}></video>${au ? `<audio preload="none" id="au-${esc(au.id)}" src="${esc(prefix + au.file)}"></audio>` : ''}`
          : `<a href="${src}"><img loading="lazy" alt="" src="${src}"></a>`;
      }
      const u = safeUrl(m.url);
      if (!u) return '';
      const what = m.kind === 'video' ? 'Video' : 'Image';
      return m.error
        ? `<div class="missing">${what} (not saved: ${esc(m.error)}): <a href="${esc(u)}" rel="noopener noreferrer">${esc(u)}</a></div>`
        : `<div class="missing">${what}: <a href="${esc(u)}" rel="noopener noreferrer">${esc(u)}</a></div>`;
    });
    return `<div class="media">${tags.join('')}</div>`;
  }

  // The address a link post points to. Left out only when it's the post's own page, or its own
  // gallery while the gallery's pictures are shown; links to other Reddit posts and comments stay.
  function linkHtml(url, postId, hideGallery) {
    const u = safeUrl(url);
    if (!u) return '';
    const id36 = String(postId || '').replace(/^t3_/, '').replace(/[^a-z0-9]/gi, '');
    if (id36) {
      const own = new RegExp(`^https?://([a-z0-9-]+\\.)?reddit\\.com/(r/[^/]+/)?comments/${id36}([/?#]|$)`, 'i');
      const gallery = new RegExp(`^https?://([a-z0-9-]+\\.)?reddit\\.com/gallery/${id36}([/?#]|$)`, 'i');
      if (own.test(u) || (hideGallery && gallery.test(u))) return '';
    }
    return `<div><a href="${esc(u)}" rel="noopener noreferrer">${esc(u)}</a></div>`;
  }

  // What a crosspost shares: the original post's title, text and link.
  function crosspostHtml(x) {
    if (!x) return '';
    const orig = safeUrl(x.permalink);
    return `<div class="ctx"><div class="label">Crosspost of a post by u/${esc(x.author)} in r/${esc(x.subreddit)}</div><h3>${esc(x.title)}</h3>` +
      `${x.selftext ? `<div class="text">${md(x.selftext)}</div>` : ''}${x.is_self ? '' : linkHtml(x.url, x.id, false)}` +
      `${orig ? `<div class="muted"><a href="${esc(orig)}" rel="noopener noreferrer">the original post</a></div>` : ''}</div>`;
  }

  // A post's link (or, for a crosspost, what it shares).
  const postLinkHtml = (p, media) => (p.crosspost ? crosspostHtml(p.crosspost)
    : p.is_self || p.isSelf ? '' : linkHtml(p.url, p.id, (media || []).length > 0));

  function threadHref(id, mode, prefix) {
    return mode === 'page' ? `#th-${id}` : `${prefix}threads/${id}.html`;
  }

  function itemHtml(r, mode) {
    const c = r.context || {};
    const kind = r.kind === 'post' ? 'Post' : 'Comment';
    const meta = [
      kind, `<b>r/${esc(r.subreddit)}</b>`, esc(fmtDate(r.created)), plural(r.score, 'point'),
      r.edited ? 'edited' : '', r.archived ? 'archived' : '',
      r.permalink ? `<a href="${esc(safeUrl(r.permalink))}" rel="noopener noreferrer">open on Reddit</a>` : '',
      r.threadId ? `<a href="${esc(threadHref(r.threadId, mode, ''))}">whole thread</a>` : '',
    ].filter(Boolean).join(' · ');
    let ctx = '';
    if (c.post) {
      ctx += `<div class="ctx"><div class="label">Post by u/${esc(c.post.author)} in r/${esc(c.post.subreddit)}</div>
<h3>${esc(c.post.title)}</h3>${c.post.selftext ? `<div class="text">${md(c.post.selftext)}</div>` : ''}${postLinkHtml(c.post, c.post.media)}${mediaHtml(c.post.media, mode, '')}</div>`;
    } else if (r.kind === 'comment' && r.title) {
      ctx += `<div class="ctx"><div class="label">Post</div><h3>${esc(r.title)}</h3></div>`;
    }
    if (c.parent) {
      ctx += `<div class="ctx"><div class="label">Replying to u/${esc(c.parent.author)}</div><div class="text">${md(c.parent.body)}</div>${mediaHtml(c.parent.media, mode, '')}</div>`;
    }
    const mine = `<div class="mine"><div class="label">You wrote</div>${r.kind === 'post' ? `<h3>${esc(r.title)}</h3>` : ''}` +
      `${r.body ? `<div class="text">${md(r.body)}</div>${srcHtml(r.body)}` : ''}${r.kind === 'post' ? postLinkHtml(r, r.media) : ''}${mediaHtml(r.media, mode, '')}</div>`;
    return `<article class="card item" id="it-${esc(r.id)}" data-kind="${r.kind}" data-sub="${esc(String(r.subreddit || '').toLowerCase())}" data-t="${Number(r.created) || 0}" data-score="${Number(r.score) || 0}">
<div class="meta">${meta}</div>${ctx}${mine}</article>`;
  }

  function commentTreeHtml(th, user) {
    const ids = new Set(th.comments.map((c) => c.id));
    const kids = new Map();
    for (const c of th.comments) {
      const parent = ids.has(c.parent_id) ? c.parent_id : th.id;
      if (!kids.has(parent)) kids.set(parent, []);
      kids.get(parent).push(c);
    }
    for (const list of kids.values()) list.sort((a, b) => (a.created_utc || 0) - (b.created_utc || 0));
    const byId = new Map(th.comments.map((c) => [c.id, c]));
    const shown = new Set();
    const one = (c, children, replyTo) => {
      const links = c.links && c.links.length
        ? `<div class="media">${c.links.map((u) => `<a href="${esc(u)}" rel="noopener noreferrer">image/video</a>`).join(' ')}</div>` : '';
      return `<div class="c${user && c.author === user ? ' me' : ''}"><div class="cb"><div class="who"><b>u/${esc(c.author)}</b>${c.is_submitter ? '<span class="badge">OP</span>' : ''}` +
        `${replyTo ? ` · replying to u/${esc(replyTo)}` : ''} · ${plural(c.score, 'point')} · ${esc(fmtDate(c.created_utc))}</div><div class="text">${md(c.body)}</div>${links}</div>${children}</div>`;
    };
    const render = (parentId, depth) => (kids.get(parentId) || []).map((c) => {
      shown.add(c.id);
      return one(c, depth < 40 ? render(c.id, depth + 1) : '');
    }).join('');
    let html = render(th.id, 0);
    // Replies nested deeper than 40 levels are listed below, in order, rather than left out.
    const rest = th.comments.filter((c) => !shown.has(c.id)).sort((a, b) => (a.created_utc || 0) - (b.created_utc || 0));
    if (rest.length) {
      html += `<p class="muted">${plural(rest.length, 'more reply', 'more replies')} nested too deep to indent:</p>` +
        rest.map((c) => one(c, '', (byId.get(c.parent_id) || {}).author)).join('');
    }
    return html;
  }

  function threadBodyHtml(th, mode, prefix, user) {
    const p = th.post;
    return `<article class="card">
<div class="meta"><b>r/${esc(p.subreddit)}</b> · posted by u/${esc(p.author)} · ${esc(fmtDate(p.created_utc))} · ${plural(p.score, 'point')} · ${plural(p.num_comments || 0, 'comment')}${p.permalink ? ` · <a href="${esc(safeUrl(p.permalink))}" rel="noopener noreferrer">open on Reddit</a>` : ''}</div>
<h3>${esc(p.title)}</h3>${p.selftext ? `<div class="text">${md(p.selftext)}</div>` : ''}${postLinkHtml(p, th.media)}${mediaHtml(th.media, mode, prefix)}</article>
<p class="muted">${plural(th.comments.length, 'comment')} saved${th.problem ? ' (Reddit stopped answering partway, so some comments were not saved)' : th.incomplete ? ' (very large thread: some deep or collapsed comments were not saved)' : ''}.${user ? ` Comments by u/${esc(user)} are highlighted.` : ''}</p>
${commentTreeHtml(th, user)}`;
  }

  function indexHtml(model, mode) {
    const { meta, records, threads } = model;
    const posts = records.filter((r) => r.kind === 'post').length;
    const subs = uniq(records.map((r) => String(r.subreddit || '').toLowerCase())).sort();
    const summary = [
      records.length ? `${plural(posts, 'post')} · ${plural(records.length - posts, 'comment')}` : '',
      threads.length ? plural(threads.length, 'saved thread') : '',
      `saved ${esc(new Date(meta.exportedAt).toLocaleString())}`,
    ].filter(Boolean).join(' · ');
    const tools = records.length ? `<div class="tools" id="tools" hidden>
<input type="search" id="q" placeholder="Search text, titles, subreddits…" aria-label="Search">
<select id="fk" aria-label="Type"><option value="">Posts &amp; comments</option><option value="post">Posts only</option><option value="comment">Comments only</option></select>
<select id="fs" aria-label="Subreddit"><option value="">All subreddits</option>${subs.map((s) => `<option value="${esc(s)}">r/${esc(s)}</option>`).join('')}</select>
<select id="so" aria-label="Sort"><option value="new">Newest first</option><option value="old">Oldest first</option><option value="top">Highest score</option><option value="low">Lowest score</option></select>
<span class="muted" id="count"></span></div>` : '';
    // Returned as a list of pieces (one per item/thread) so very big backups never need one giant string.
    const out = [`<header class="top"><div class="wrap"><h1>Reddit backup — u/${esc(meta.user)}</h1><div class="muted">${summary}</div>${tools}</div></header><main class="wrap">`];
    if (mode === 'zip') {
      out.push('<div class="zipwarn" id="zipwarn" hidden>Pictures and threads can\'t be shown while this page is opened from inside the .zip file. ' +
        'Close it, right-click the .zip file and choose "Extract All" (on a Mac: double-click the .zip), then open index.html from the new folder.</div>');
    }
    if (records.length) {
      out.push('<section id="items">');
      for (const r of records) out.push(itemHtml(r, mode), '\n');
      out.push('</section><p class="empty" id="none" hidden>Nothing matches your search.</p>');
    }
    if (threads.length) {
      out.push(`<h2>${threads.length === 1 && !records.length ? 'Saved thread' : 'Saved threads'}</h2>`);
      if (mode === 'page') {
        const open = threads.length === 1 && !records.length ? ' open' : '';
        for (const th of threads) {
          out.push(`<details class="thread" id="th-${esc(th.id)}"${open}><summary>${esc(th.post.title)} <span class="muted">r/${esc(th.post.subreddit)} · ${plural(th.comments.length, 'comment')}</span></summary>${threadBodyHtml(th, mode, '', meta.user)}</details>\n`);
        }
      } else {
        out.push(`<div class="card">${threads.map((th) => `<p><a href="threads/${esc(th.id)}.html">${esc(th.post.title)}</a> <span class="muted">r/${esc(th.post.subreddit)} · ${plural(th.comments.length, 'comment')}</span></p>`).join('')}</div>`);
      }
    }
    if (!records.length && !threads.length) out.push('<p class="empty">This backup is empty.</p>');
    if (meta.warnings.length) {
      out.push(`<details class="card"><summary>${plural(meta.warnings.length, 'note')} about this backup</summary><ul>${meta.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>`);
    }
    out.push(`<footer class="muted">Made with Reddit History Manager. ${mode === 'page' ? 'Everything, including images, is inside this one file, so you can move or copy it anywhere.' : 'Keep this page together with its media and threads folders.'}</footer></main>`);
    return out;
  }

  // backup.json as a list of pieces (one per record/thread), for the same reason.
  function jsonParts(model) {
    const out = [`{\n"meta": ${JSON.stringify(model.meta, null, 2)},\n"records": [\n`];
    model.records.forEach((r, i) => out.push((i ? ',\n' : '') + JSON.stringify(r)));
    out.push('\n],\n"threads": [\n');
    model.threads.forEach((t, i) => out.push((i ? ',\n' : '') + JSON.stringify(t)));
    out.push('\n]\n}\n');
    return out;
  }

  // ------------------------------------------------------------------ build

  /**
   * Build a backup.
   *   items         scanned items ({ id, kind, subreddit, title, body, url, permalink, score, created, edited, isSelf, archived, raw })
   *   label         short word used in the file name (e.g. "all", "delete")
   *   opts          { format: 'html'|'zip'|'csv'|'json', media, context, threads }
   *   extraThreads  extra post ids (t3_...) to save as whole threads
   *   deps          { reddit(method, path, params), fetchMedia(url) -> { buf: Uint8Array, type }, user, isCancelled?(), now? }
   *                 (a fetchMedia error with gone: true means the file doesn't exist any more)
   *   progress      (text, done, total) => void
   * Returns { filename, blob, format, warnings, itemCount, mediaCount, mediaBytes, threadCount, lostMedia }.
   * lostMedia lists the items ({ id, reason }) whose own images/videos exist but couldn't be saved
   * (for example a network problem, or the backup's size limit), so they can be left alone.
   */
  async function buildBackup({ items = [], label = 'backup', opts = {}, extraThreads = [], deps, progress = () => {} }) {
    const now = deps.now || new Date();
    const isCancelled = deps.isCancelled || (() => false);
    let format = FORMATS.includes(opts.format) ? opts.format : 'html';
    const warnings = [];
    const wantMedia = !!opts.media && (format === 'html' || format === 'zip');
    const wantThreads = (!!opts.threads && format !== 'csv') || extraThreads.length > 0;
    if (opts.threads && format === 'csv') warnings.push('Whole threads can\'t go in a spreadsheet, so they were left out. Choose the web page or ZIP format to keep them.');

    const comments = items.filter((i) => i.kind === 'comment');
    const posts = new Map();     // t3 -> raw post (context)
    const parents = new Map();   // t1 -> raw parent comment
    const threads = new Map();   // t3 -> { post (raw), comments, incomplete }

    if (opts.context && comments.length) {
      const linkIds = uniq(comments.map((c) => c.raw && c.raw.link_id));
      const parentIds = uniq(comments.map((c) => c.raw && c.raw.parent_id).filter((p) => p && p.startsWith('t1_')));
      (await fetchInfo(deps.reddit, linkIds, (d, t) => progress('Getting the posts you commented on', d, t), isCancelled)).forEach((v, k) => posts.set(k, v));
      (await fetchInfo(deps.reddit, parentIds, (d, t) => progress('Getting the comments you replied to', d, t), isCancelled)).forEach((v, k) => parents.set(k, v));
      const missingParents = parentIds.filter((id) => !parents.has(id)).length;
      if (missingParents) warnings.push(`${plural(missingParents, 'comment')} you replied to could not be found (probably removed).`);
    }

    const threadIds = uniq([
      ...(wantThreads && opts.threads ? items.map((i) => (i.kind === 'post' ? i.id : i.raw && i.raw.link_id)) : []),
      ...extraThreads,
    ]);
    const linked = new Set(extraThreads);
    for (let i = 0; i < threadIds.length; i++) {
      if (isCancelled()) throw cancelled();
      progress('Saving whole threads', i, threadIds.length);
      try {
        const th = await fetchThread(deps.reddit, threadIds[i], isCancelled, {
          maxCalls: linked.has(threadIds[i]) ? MAX_LINKED_THREAD_CALLS : MAX_THREAD_CALLS,
          // A big thread takes a while: show that it's moving.
          onProgress: (n) => progress(`Saving whole threads (${n} comments in this one so far)`, i, threadIds.length),
        });
        threads.set(threadIds[i], th);
        if (!posts.has(threadIds[i])) posts.set(threadIds[i], th.post);
        if (th.problem) warnings.push(`Only part of the thread "${th.post.title}" could be saved (${plural(th.comments.length, 'comment')}): ${th.problem}`);
        else if (th.incomplete) warnings.push(`The thread "${th.post.title}" is very large; some deep or collapsed comments were not saved.`);
      } catch (e) {
        if (e.cancelled || e.auth) throw e;
        // Saving just one thread by link: if it can't be loaded there is nothing to save.
        if (!items.length && threadIds.length === 1) throw new Error(`Couldn't save that thread: ${e.message}`);
        warnings.push(`Could not save the thread ${threadIds[i]}: ${e.message}`);
      }
    }
    if (threadIds.length) progress('Saving whole threads', threadIds.length, threadIds.length);

    // ---- media: your own posts/comments, plus (if asked) the posts/comments they reply to
    const media = new Map(); // url -> { id, url, kind, type, buf, bytes, file, error, gone, audio }
    const lostMedia = [];
    let mediaTotal = 0;
    if (wantMedia) {
      let seq = 0;
      const wanted = [];
      const want = (d, owner) => downloadable(d).forEach((m) => {
        if (media.has(m.url)) return;
        media.set(m.url, { url: m.url, kind: m.kind, id: String(++seq) });
        wanted.push({ ...m, owner });
      });
      for (const it of items) want(it.raw, it.id);
      for (const id of extraThreads) if (posts.has(id)) want(posts.get(id), id);
      if (opts.contextMedia) {
        for (const [id, d] of posts) want(d, id);
        for (const [id, d] of parents) want(d, id);
      }
      let done = 0;
      let stopped = false;
      let silent = 0;
      const counters = {};
      // Tries each copy in turn and returns the first that downloads. If none does, the error says
      // whether the file is gone for good (gone) or might still download another time.
      const firstWorking = async (urls) => {
        const errs = [];
        for (const u of urls) {
          if (isCancelled()) throw cancelled();
          try {
            return { ...(await deps.fetchMedia(u)), from: u };
          } catch (e) {
            if (e.cancelled) throw e;
            errs.push(e);
          }
        }
        if (!errs.length) throw Object.assign(new Error('no copy of it could be found'), { gone: true });
        const e = errs.find((x) => !x.gone) || errs[0];
        throw Object.assign(new Error(e.message || 'download failed'), { gone: errs.every((x) => x.gone) });
      };
      // The file addresses a video's playlist lists (nothing if it can't be read).
      const fromPlaylist = async (url) => {
        try {
          const { buf } = await deps.fetchMedia(url);
          return parseDashManifest(new TextDecoder().decode(buf), url);
        } catch (e) {
          if (e.cancelled) throw e;
          return { video: [], audio: [] };
        }
      };
      const fits = (n) => {
        if (n > MAX_FILE_BYTES) throw new Error(`too large (${fmtBytes(n)})`);
        if (mediaTotal + n > MAX_TOTAL_MEDIA) { stopped = true; throw new Error('skipped, backup too large'); }
        mediaTotal += n;
      };
      progress('Downloading images and videos', 0, wanted.length);
      const queue = wanted.slice();
      const worker = async () => {
        while (queue.length) {
          if (isCancelled()) throw cancelled();
          const w = queue.shift();
          const entry = media.get(w.url);
          if (stopped) { entry.error = 'skipped, backup too large'; done++; continue; }
          try {
            const only = (list) => (list || []).map(mediaSource).filter(Boolean);
            let videoUrls = w.from;
            let soundUrls = w.audio ? only(w.audio) : null;
            if (w.dash) {
              const pl = await fromPlaylist(w.dash);
              // A guessed file name goes after the playlist's own files; a known one stays first.
              videoUrls = uniq(w.guessed ? [...only(pl.video), ...videoUrls] : [...videoUrls, ...only(pl.video)]);
              if (soundUrls) soundUrls = uniq([...only(pl.audio), ...soundUrls]);
            }
            const got = await firstWorking(videoUrls);
            fits(got.buf.length);
            const type = safeType(got.type, got.from, got.buf);
            const n = counters[w.owner] = (counters[w.owner] || 0) + 1;
            Object.assign(entry, {
              buf: got.buf, bytes: got.buf.length, from: got.from, type,
              kind: /^video\//.test(type) ? 'video' : /^image\//.test(type) ? 'image' : w.kind,
              file: `media/${w.owner}_${n}.${EXT[type] || 'bin'}`,
            });
            if (soundUrls && soundUrls.length && entry.kind === 'video') {
              try {
                const a = await firstWorking(soundUrls);
                fits(a.buf.length);
                let at = safeType(a.type, a.from, a.buf);
                if (at === 'video/mp4' || !EXT[at]) at = 'audio/mp4';
                entry.audio = { id: String(++seq), buf: a.buf, bytes: a.buf.length, type: at, file: `media/${w.owner}_${n}_sound.${EXT[at]}` };
              } catch (e) {
                if (e.cancelled) throw e;
                silent++;
              }
            }
          } catch (e) {
            if (e.cancelled) throw e;
            entry.error = e.message || 'download failed';
            entry.gone = !!e.gone;
          }
          done++;
          progress('Downloading images and videos', done, wanted.length);
        }
      };
      await Promise.all(Array.from({ length: Math.min(MEDIA_CONCURRENCY, wanted.length) }, worker));
      const failed = [...media.values()].filter((m) => m.error);
      if (failed.length) warnings.push(`${failed.length === 1 ? '1 image or video' : `${failed.length} images or videos`} could not be saved (kept as links): ${failed.slice(0, 5).map((m) => `${m.url} (${m.error})`).join('; ')}${failed.length > 5 ? '; …' : ''}`);
      if (stopped) warnings.push(`This backup reached the ${fmtBytes(MAX_TOTAL_MEDIA)} limit for images and videos, so some were skipped. Back up fewer items at a time to get them all.`);
      if (silent) warnings.push(`${silent === 1 ? '1 video was' : `${silent} videos were`} saved without sound (Reddit didn't have a sound track for ${silent === 1 ? 'it' : 'them'}).`);
      // Your own posts and comments whose pictures/videos still exist but aren't in this backup.
      for (const it of items) {
        const missed = downloadable(it.raw).map((m) => media.get(m.url)).filter((e) => e && e.error && !e.gone);
        if (missed.length) lostMedia.push({ id: it.id, reason: missed[0].error });
      }
      if (format === 'html' && mediaTotal > MAX_PAGE_MEDIA) {
        format = 'zip';
        warnings.push(`The images and videos (${fmtBytes(mediaTotal)}) are too big for one web page, so this backup was saved as a .zip instead. Unzip it and open index.html.`);
      }
    }

    const mediaFor = (d) => (wantMedia ? mediaUrls(d).map((m) => {
      const e = media.get(m.url) || {};
      const out = { url: m.url, kind: e.kind || m.kind };
      if (e.buf) { out.id = e.id; out.file = e.file; }
      if (e.error) out.error = e.error;
      if (e.buf && e.audio) out.audio = { id: e.audio.id, file: e.audio.file };
      return out;
    }) : []);

    // ---- assemble the records
    const records = items.map((it) => {
      const { raw, ...rest } = it;
      const rec = { ...rest, media: mediaFor(raw) };
      const xpost = crosspostOf(raw);
      if (xpost) rec.crosspost = xpost;
      if (it.kind === 'comment') {
        const p = posts.get(raw && raw.link_id);
        const par = raw && raw.parent_id && raw.parent_id.startsWith('t1_') ? parents.get(raw.parent_id) : null;
        rec.context = opts.context ? {
          post: p ? { ...slimPost(p), media: mediaFor(p) } : null,
          parent: par ? { ...slimComment(par), media: mediaFor(par) } : null,
        } : undefined;
      }
      const tid = it.kind === 'post' ? it.id : raw && raw.link_id;
      rec.threadId = threads.has(tid) ? tid : null;
      rec.raw = raw;
      return rec;
    });
    const threadList = [...threads.entries()].map(([id, th]) => ({
      id, post: slimPost(th.post), media: mediaFor(th.post), comments: th.comments, incomplete: th.incomplete,
      ...(th.problem ? { problem: th.problem } : {}),
    }));
    const meta = {
      exportedAt: now.toISOString(),
      user: deps.user,
      format,
      options: { media: !!opts.media, contextMedia: !!opts.contextMedia, context: !!opts.context, threads: !!opts.threads },
      itemCount: records.length,
      threadCount: threadList.length,
      warnings,
    };
    const model = { meta, records, threads: threadList };
    const viewRecords = records.map(({ raw, ...r }) => r); // the HTML never needs raw data

    // ---- write the chosen format
    progress('Writing the backup file', 0, 1);
    if (isCancelled()) throw cancelled();
    const base = `${deps.user || 'reddit'}-${label}-${fileStamp(now)}`.replace(/[^\w.-]+/g, '_');
    let blob;
    let filename;
    if (format === 'csv') {
      filename = `${base}.csv`;
      const info = {};
      blob = new Blob([recordsToCSV(viewRecords, info)], { type: 'text/csv;charset=utf-8' });
      if (info.split) {
        warnings.push(`${info.split === 1 ? '1 text was' : `${info.split} texts were`} too long for one spreadsheet cell, so ${info.split === 1 ? 'it continues' : 'they continue'} in a "(continued)" column at the end of the row.`);
      }
    } else if (format === 'json') {
      filename = `${base}.json`;
      blob = new Blob(jsonParts(model), { type: 'application/json' });
    } else if (format === 'zip') {
      filename = `${base}.zip`;
      const zip = new Zip(now);
      for (const m of media.values()) {
        if (m.buf) { zip.add(m.file, m.buf); m.buf = null; }
        if (m.audio && m.audio.buf) { zip.add(m.audio.file, m.audio.buf); m.audio.buf = null; }
      }
      const viewModel = { ...model, records: viewRecords };
      zip.add('index.html', [pageStart(`Reddit backup — u/${meta.user}`), ...indexHtml(viewModel, 'zip'), `<script>${VIEWER_JS}</script></body></html>`]);
      for (const th of threadList) {
        zip.add(`threads/${th.id}.html`, [pageStart(th.post.title),
          `<header class="top"><div class="wrap"><a href="../index.html">← Back to the backup</a></div></header><main class="wrap">`,
          threadBodyHtml(th, 'zip', '../', meta.user), `</main><script>${VIEWER_JS}</script></body></html>`]);
      }
      zip.add('backup.json', jsonParts(model));
      zip.add('backup.csv', recordsToCSV(viewRecords));
      zip.add('README.txt', 'Open index.html in your web browser to read this backup.\r\n' +
        'On Windows, extract the .zip first (right-click it, then "Extract All"), or the pictures won\'t show.\r\n' +
        'backup.csv opens in Excel or Google Sheets; backup.json has all the raw data.\r\n' +
        (warnings.length ? '\r\nNotes:\r\n- ' + warnings.join('\r\n- ') + '\r\n' : ''));
      blob = zip.blob();
    } else {
      filename = `${base}.html`;
      const parts = [pageStart(`Reddit backup — u/${meta.user}`), ...indexHtml({ ...model, records: viewRecords }, 'page')];
      const embed = async (id, buf, type) => {
        if (isCancelled()) throw cancelled();
        const url = await toDataUrl(buf, EXT[type] ? type : 'application/octet-stream');
        // Only ever "data:<known type>;base64,<letters>" goes into the page.
        if (!/^data:[a-z]+\/[a-z0-9.+-]+;base64,$/.test(url.slice(0, url.indexOf(',') + 1))) throw new Error('a downloaded file could not be added to the web page');
        parts.push(`\n<script type="text/x-media" id="m-${id}">`, url, '</script>');
      };
      for (const m of media.values()) {
        if (m.buf) { await embed(m.id, m.buf, m.type); m.buf = null; }
        if (m.audio && m.audio.buf) { await embed(m.audio.id, m.audio.buf, m.audio.type); m.audio.buf = null; }
      }
      parts.push(`\n<script>${VIEWER_JS}</script></body></html>`);
      blob = new Blob(parts, { type: 'text/html;charset=utf-8' });
    }
    progress('Writing the backup file', 1, 1);
    return {
      filename, blob, format, warnings,
      itemCount: records.length,
      threadCount: threadList.length,
      mediaCount: [...media.values()].filter((m) => m.file && !m.error).length,
      mediaBytes: mediaTotal,
      lostMedia,
    };
  }

  return { FORMATS, buildBackup, mediaUrls, downloadable, parseDashManifest, parseThreadLink, md, safeUrl, esc, recordsToCSV, Zip, crc32, fmtBytes, safeType };
});
