'use strict';
// A small stateful fake of the parts of Reddit this project uses, for automated tests.
// handle(method, url, headers, body) -> { status, headers, body } works for both
// Playwright request routing (extension tests) and a plain HTTP server (web app tests).

const fs = require('fs');
const path = require('path');

const PNG = fs.readFileSync(path.join(__dirname, '..', 'extension', 'icons', '128.png'));
const MP4 = Buffer.from('00000018667479706d703432000000006d703432', 'hex'); // tiny "ftyp" box

function createFakeReddit(opts = {}) {
  const user = opts.user || 'tester';
  const state = {
    loggedIn: opts.loggedIn !== false,
    modhash: 'mh123',
    things: new Map(),          // fullname -> data
    deletedSilentlyFails: new Set(opts.silentFail || []),
    rateLimitAt: new Set(opts.rateLimitAt || []),   // request numbers that get a 429
    serverErrorAt: new Set(opts.serverErrorAt || []),
    logoutAfterPosts: opts.logoutAfterPosts || 0,   // after N POSTs, the session "expires"
    switchUserAfterPosts: opts.switchUserAfterPosts || 0, // after N POSTs, the browser is logged in as someone else
    editRateLimit: opts.editRateLimit || 0,          // the first N edits get Reddit's RATELIMIT error
    editErrors: opts.editErrors || {},               // fullname -> error code editusertext answers with
    lockedEdits: new Set(opts.lockedEdits || []),     // fullnames whose edits Reddit refuses with a 403 (taken down, locked)
    loggedOutPost403: !!opts.loggedOutPost403,       // answer changes made without a login with a 403 instead of Reddit's usual 200 + USER_REQUIRED
    blocked: !!opts.blocked,                         // answer everything with the "blocked by network security" page
    rateWindow: opts.rateWindow || null,             // { limit, seconds }: a strict Reddit-style request allowance
    distrustExtension: !!opts.distrustExtension,     // the login only works for requests made inside a reddit.com page
    webAppKeys: !!opts.webAppKeys,                   // the app keys are a "web app": no username/password login
    tokenHiccups: opts.tokenHiccups || 0,            // the next N login-service requests get an HTML 503 page
    mediaErrors: opts.mediaErrors || {},              // media file path -> HTTP status it answers with (e.g. a 503 that doesn't go away)
    expireToken: false,                              // the next OAuth API request answers 401 (token ran out)
    distrusted: 0,                                   // requests from the extension page that were treated as logged out
    windowStart: 0,
    windowUsed: 0,
    got429: 0,
    edits: 0,
    currentUser: null,
    requests: [],
    posts: 0,
    n: 0,
  };
  const now = 1760000000;
  // _owner: who wrote it (stays when it's deleted, like Reddit's own precomputed listings)
  const add = (kind, d) => { state.things.set(d.name, { ...d, _kind: kind, _owner: d.author }); return d; };

  // ---- the user's own posts (various media types)
  const post = (id, extra) => add('t3', {
    name: 't3_' + id, id, subreddit: 'pics', author: user, title: 'Post ' + id, selftext: '', is_self: false,
    url: `https://www.reddit.com/r/pics/comments/${id}/x/`, permalink: `/r/pics/comments/${id}/x/`, score: 10,
    num_comments: 3, created_utc: now - 86400 * 5, archived: false, ...extra,
  });
  // an Imgur image that has since been removed; Reddit still has its own copy in preview
  post('img', { title: 'My cat', url: 'https://i.imgur.com/gone.png',
    preview: { images: [{ source: { url: 'https://external-preview.redd.it/cat.png?auto=webp&s=abc' } }] } });
  post('gal', {
    title: 'Gallery', url: 'https://www.reddit.com/gallery/gal', is_gallery: true,
    gallery_data: { items: [{ media_id: 'ga' }, { media_id: 'gb' }, { media_id: 'gc' }, { media_id: 'gd' }] },
    media_metadata: {
      ga: { status: 'valid', e: 'Image', m: 'image/png', id: 'ga', s: { u: 'https://preview.redd.it/ga.png?width=640&s=1' } },
      gb: { status: 'valid', e: 'Image', m: 'image/png', id: 'gb', s: { u: 'https://preview.redd.it/gb.png?width=640&s=2' } }, // original missing
      gc: { status: 'failed' },
      gd: { status: 'unprocessed', e: 'Image', m: 'image/png', id: 'gd' },
    },
  });
  post('self', { title: 'A text post', is_self: true, selftext: 'Hello **world** =1+1', url: 'https://www.reddit.com/r/pics/comments/self/x/',
    // a video inside the text post: Reddit only gives its playlist, which uses the newer CMAF_ names
    media_metadata: { iv1: { status: 'valid', e: 'RedditVideo', id: 'iv1', x: 640, y: 360, isGif: false,
      dashUrl: 'https://v.redd.it/iv1/DASHPlaylist.mpd?a=1&v=1&f=sd', hlsUrl: 'https://v.redd.it/iv1/HLSPlaylist.m3u8?a=1&v=1&f=sd' } } });
  post('old', { title: 'Archived text post', is_self: true, selftext: 'old stuff', archived: true, created_utc: now - 86400 * 900 });
  post('link', { title: 'A link', url: 'https://example.com/article', subreddit: 'news' });

  // ---- other people's posts that the user commented on
  const other = (id, extra) => add('t3', {
    name: 't3_' + id, id, subreddit: 'AskReddit', author: 'asker', title: 'Question ' + id, selftext: 'Tell me below.', is_self: true,
    url: `https://www.reddit.com/r/AskReddit/comments/${id}/q/`, permalink: `/r/AskReddit/comments/${id}/q/`, score: 99,
    num_comments: 7, created_utc: now - 86400 * 30, ...extra,
  });
  other('txt', { title: 'What is your favourite food?' });
  other('vid', { title: 'Funny video', subreddit: 'videos', is_self: false, selftext: '', url: 'https://v.redd.it/vid',
    secure_media: { reddit_video: { fallback_url: 'https://v.redd.it/vid/DASH_720.mp4?source=fallback', has_audio: true } } });
  other('priv', { title: 'Private post', subreddit: 'secret' });

  const comment = (id, link, parent, author, body, extra) => add('t1', {
    name: 't1_' + id, id, link_id: 't3_' + link, parent_id: parent, author, body, subreddit: link === 'vid' ? 'videos' : 'AskReddit',
    link_title: (state.things.get('t3_' + link) || {}).title || 'Post', permalink: `/r/x/comments/${link}/x/${id}/`,
    score: 2, created_utc: now - 86400 * 20, archived: false, ...extra,
  });
  comment('par', 'txt', 't3_txt', 'foodie', 'Pizza, obviously.');
  comment('m1', 'txt', 't1_par', user, 'Pineapple pizza is great');
  comment('r2', 'txt', 't1_m1', 'foodie', 'Bold take');
  comment('top2', 'txt', 't3_txt', 'other', 'Sushi');
  comment('late', 'txt', 't3_txt', 'latecomer', 'Loaded via load-more');
  comment('late2', 'txt', 't1_par', 'latecomer2', 'Nested load-more reply');
  comment('deep1', 'txt', 't1_top2', 'deepdiver', 'Behind continue-this-thread');
  comment('m2', 'vid', 't3_vid', user, 'Haha this is great');
  comment('evil', 'txt', 't3_txt', user, '=HYPERLINK("http://evil.example","click") [x](javascript:alert(1)) <script>alert(1)</script>');
  comment('arch', 'txt', 't3_txt', user, 'An archived comment', { archived: true });

  // ---- bulk comments to exceed the 1000 listing cap if asked
  for (let i = 0; i < (opts.bulkComments || 0); i++) {
    comment('b' + i, 'txt', 't3_txt', user, 'bulk comment ' + i, { score: i % 50, created_utc: now - 86400 * (40 + i) });
    // deletedBulk: the newest N of them were deleted earlier (they leave gaps in the listings)
    if (i < (opts.deletedBulk || 0)) Object.assign(state.things.get('t1_b' + i), { author: '[deleted]', body: '[deleted]' });
  }

  const strip = (d) => { const { _kind, _owner, ...rest } = d; return { kind: _kind, data: rest }; };
  const listing = (children, after = null) => ({ kind: 'Listing', data: { children, after } });

  function threadChildren(linkId) {
    // Build the tree for thread 'txt' with a "load more" and a "continue this thread" stub.
    const all = [...state.things.values()].filter((d) => d._kind === 't1' && d.link_id === linkId && !d._hidden);
    const byParent = new Map();
    for (const c of all) { if (!byParent.has(c.parent_id)) byParent.set(c.parent_id, []); byParent.get(c.parent_id).push(c); }
    const build = (pid, depth) => (byParent.get(pid) || []).filter((c) => !['late', 'late2', 'deep1'].includes(c.id)).map((c) => {
      const kids = build(c.name, depth + 1);
      if (c.id === 'top2') kids.push({ kind: 'more', data: { id: '_', name: 't1__', parent_id: 't1_top2', children: [], count: 0, depth: depth + 1 } });
      if (c.id === 'par') kids.push({ kind: 'more', data: { id: 'late2', name: 't1_late2', parent_id: 't1_par', children: ['late2'], count: 1, depth: depth + 1 } });
      const d = strip(c);
      d.data.replies = kids.length ? listing(kids) : '';
      return d;
    });
    const top = build(linkId, 0);
    if (linkId === 't3_txt') top.push({ kind: 'more', data: { id: 'late', name: 't1_late', parent_id: linkId, children: ['late'], count: 1, depth: 0 } });
    return top;
  }

  function json(status, obj, extraHeaders = {}) {
    return { status, headers: { 'content-type': 'application/json; charset=UTF-8', 'x-ratelimit-remaining': '95', 'x-ratelimit-reset': '30', ...extraHeaders }, body: JSON.stringify(obj) };
  }

  const MPD = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT5S"><Period>
<AdaptationSet contentType="video" id="0" maxHeight="360"><Representation bandwidth="800000" height="240" id="1" mimeType="video/mp4"><BaseURL>CMAF_240.mp4</BaseURL></Representation>
<Representation bandwidth="1200000" height="360" id="2" mimeType="video/mp4"><BaseURL>CMAF_360.mp4</BaseURL></Representation></AdaptationSet>
<AdaptationSet contentType="audio" id="1"><Representation audioSamplingRate="48000" bandwidth="66000" codecs="mp4a.40.2" id="3" mimeType="audio/mp4"><AudioChannelConfiguration value="2"/><BaseURL>CMAF_AUDIO_64.mp4</BaseURL></Representation></AdaptationSet>
</Period></MPD>`;

  // A Reddit-style allowance: `limit` requests per `seconds`-long window, then 429 until it resets.
  function rateHeaders() {
    const w = state.rateWindow;
    const now = Date.now();
    if (now - state.windowStart >= w.seconds * 1000) { state.windowStart = now; state.windowUsed = 0; }
    const reset = String(Math.max(1, Math.ceil((state.windowStart + w.seconds * 1000 - now) / 1000)));
    if (state.windowUsed >= w.limit) return { over: true, headers: { 'x-ratelimit-used': String(state.windowUsed), 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset } };
    state.windowUsed++;
    return { over: false, headers: { 'x-ratelimit-used': String(state.windowUsed), 'x-ratelimit-remaining': String(w.limit - state.windowUsed), 'x-ratelimit-reset': reset } };
  }

  function handle(method, rawUrl, headers = {}, body = '') {
    const u = new URL(rawUrl);
    // The browser's own background traffic (Google sign-in checks and the like) also lands here:
    // answer it without letting it count as one of the requests the tests look at.
    if (!/(^|\.)(reddit\.com|redd\.it|imgur\.com|giphy\.com|example\.com)$/.test(u.hostname)) {
      return { status: 404, headers: { 'content-type': 'text/plain' }, body: 'not part of the fake' };
    }
    if (!state.rateWindow || /(^|\.)redd\.it$|imgur\.com$|giphy\.com$/.test(u.hostname) || u.pathname === '/api/v1/access_token') return route(method, u, headers, body);
    const rl = rateHeaders();
    if (rl.over) {
      state.got429++;
      state.requests.push(`${method} ${u.host}${u.pathname}${u.search} -> 429`);
      return { status: 429, headers: { 'content-type': 'application/json', ...rl.headers }, body: '{"message": "Too Many Requests", "error": 429}' };
    }
    const r = route(method, u, headers, body);
    return { ...r, headers: { ...r.headers, ...rl.headers } };
  }

  function route(method, u, headers, body) {
    state.n++;
    state.requests.push(`${method} ${u.host}${u.pathname}${u.search}`);
    const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

    // media hosts
    if (/(^|\.)redd\.it$|imgur\.com$|giphy\.com$/.test(u.hostname)) {
      const nope = { status: 403, headers: { 'content-type': 'application/xml' }, body: '<Error>AccessDenied</Error>' };
      if (state.mediaErrors[u.pathname]) return { status: state.mediaErrors[u.pathname], headers: { 'content-type': 'text/plain' }, body: 'try again later' };
      if (u.hostname === 'v.redd.it') {
        // a link to a video (not to one of its files) leads to its post
        if (/^\/vidpost\/?$/.test(u.pathname)) return { status: 301, headers: { location: 'https://www.reddit.com/r/videos/comments/vid/funny_video/' }, body: '' };
        if (u.pathname === '/iv1/DASHPlaylist.mpd') return { status: 200, headers: { 'content-type': 'application/dash+xml' }, body: MPD };
        if (/\.mpd$/.test(u.pathname)) return nope;                              // older video: no playlist, file names are guessed
        if (/^\/iv1\/DASH_/.test(u.pathname)) return nope;                      // newer video: only the playlist's CMAF_ files exist
        if (/DASH_AUDIO_(128|64)\.mp4$/.test(u.pathname)) return nope;          // older video: sound is in DASH_audio.mp4
        return { status: 200, headers: { 'content-type': 'video/mp4' }, body: MP4 };
      }
      if (u.hostname === 'i.imgur.com' && u.pathname === '/gone.png') return { status: 302, headers: { location: 'https://i.imgur.com/removed.png' }, body: '' };
      if (u.hostname === 'i.redd.it' && u.pathname === '/gb.png') return nope;  // original gone, preview copy still there
      if (/missing/.test(u.pathname)) return { status: 404, headers: { 'content-type': 'text/plain' }, body: 'nope' };
      return { status: 200, headers: { 'content-type': 'image/png' }, body: PNG };
    }

    const blockPage = { status: 403, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<!doctype html><html><body><h1>whoa there, pardner!</h1><p>You\'ve been blocked by network security.</p><p>To continue, log in to your Reddit account or use your developer token</p></body></html>' };
    if (state.blocked && /reddit\.com$/.test(u.hostname)) return blockPage;
    if (state.rateLimitAt.has(state.n)) return json(429, { message: 'Too Many Requests', error: 429 }, { 'retry-after': '1', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1' });
    if (state.serverErrorAt.has(state.n)) return { status: 502, headers: { 'content-type': 'text/html' }, body: '<html>Bad gateway</html>' };

    const p = u.pathname.replace(/\.json$/, '');
    const params = method === 'GET' ? u.searchParams : new URLSearchParams(body || '');

    // OAuth (web app)
    if (p === '/api/v1/authorize') {
      return { status: 302, headers: { location: `${u.searchParams.get('redirect_uri')}?code=abc&state=${encodeURIComponent(u.searchParams.get('state'))}` }, body: '' };
    }
    if (p === '/api/v1/access_token') {
      if (!h.authorization) return json(401, { error: 401 });
      if (state.tokenHiccups > 0) {
        state.tokenHiccups--;
        return { status: 503, headers: { 'content-type': 'text/html' }, body: '<html><body><h1>upstream connect error</h1></body></html>' };
      }
      if (state.webAppKeys && params.get('grant_type') === 'password') return json(400, { error: 'unauthorized_client' });
      if (params.get('grant_type') === 'password' && params.get('password') !== 'pw') return json(200, { error: 'invalid_grant' });
      if (params.get('grant_type') === 'refresh_token' && !state.loggedIn) return json(400, { error: 'invalid_grant' });
      return json(200, { access_token: 'tok', refresh_token: 'ref', expires_in: 3600, scope: 'identity history read edit' });
    }
    if (method === 'POST') {
      state.posts++;
      if (state.logoutAfterPosts && state.posts > state.logoutAfterPosts) state.loggedIn = false;
      if (state.switchUserAfterPosts && state.posts > state.switchUserAfterPosts) state.currentUser = 'someone_else';
    }
    const who = state.currentUser || user;
    const viaOAuth = (h.authorization || '').toLowerCase() === 'bearer tok';
    // Like a browser that keeps the login from extension pages (or a Reddit that distrusts them):
    // requests the extension page makes itself arrive as "Sec-Fetch-Site: none" or with its Origin.
    const fromExtension = h['sec-fetch-site'] === 'none' || /^chrome-extension:/.test(h.origin || '');
    if (state.distrustExtension && fromExtension && /reddit\.com$/.test(u.hostname)) state.distrusted++;
    const viaCookie = /reddit_session=abc/.test(h.cookie || '') && !(state.distrustExtension && fromExtension);
    const authed = state.loggedIn && (viaOAuth || viaCookie || opts.ignoreCookies);
    // The OAuth API (used by the web app) answers 401 to a token that no longer works.
    if (/^bearer /i.test(h.authorization || '') && state.expireToken) { state.expireToken = false; return json(401, { message: 'Unauthorized', error: 401 }); }
    if (/^bearer /i.test(h.authorization || '') && !authed) return json(401, { message: 'Unauthorized', error: 401 });
    // Since October 2026 Reddit answers every .json request from someone who isn't logged in with
    // its "blocked by network security" page.
    if (!authed && u.hostname === 'www.reddit.com' && u.pathname.endsWith('.json')) return blockPage;

    if (u.pathname === '/robots.txt') return { status: 200, headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nDisallow: /\n' };

    // the normal web page for a post (where share links end up)
    if (/^\/r\/[^/]+\/comments\//.test(u.pathname) && !u.pathname.endsWith('.json')) {
      return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<!doctype html><title>post</title>' };
    }
    // share links redirect to the post; some only lead to a page that names the post as its canonical address
    const share = p.match(/^\/r\/[^/]+\/s\/([A-Za-z0-9]+)$/);
    if (share && share[1] === 'NoRedirect1') {
      return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<!doctype html><html><head><link rel="canonical" href="https://www.reddit.com/r/AskReddit/comments/txt/what_is_your_favourite_food/"></head><body>Loading</body></html>' };
    }
    if (share) return { status: 301, headers: { location: 'https://www.reddit.com/r/AskReddit/comments/txt/what_is_your_favourite_food/' }, body: '' };

    if (p === '/api/me' || p === '/api/v1/me') {
      if (!authed) return json(p === '/api/v1/me' ? 401 : 200, p === '/api/v1/me' ? { error: 401 } : {});
      return p === '/api/v1/me' ? json(200, { name: who, link_karma: 1, comment_karma: 2, created_utc: now - 1e8 })
        : json(200, { kind: 't2', data: { name: who, modhash: viaCookie ? state.modhash : null } });
    }

    if (method === 'POST') {
      if (!authed) {
        // Reddit (r2) answers a change made without a login with HTTP 200 and the error USER_REQUIRED.
        if (state.loggedOutPost403) return json(403, { message: 'Forbidden', error: 403 });
        if (params.get('api_type') === 'json') return json(200, { json: { errors: [['USER_REQUIRED', 'Please log in to do that.', null]] } });
        return json(200, { jquery: [[0, 1, 'call', ['body']], [1, 2, 'attr', 'find'], [2, 3, 'call', ['.error.USER_REQUIRED']], [3, 4, 'attr', 'show'], [4, 5, 'call', []], [5, 6, 'attr', 'text'], [6, 7, 'call', ['Please log in to do that.']]], success: false });
      }
      if (viaCookie && !viaOAuth && params.get('uh') !== state.modhash && h['x-modhash'] !== state.modhash) return json(403, { message: 'Forbidden', error: 403 });
    }

    const lst = p.match(new RegExp(`^/user/${user}/(submitted|comments)$`));
    if (lst) {
      if (!authed && method === 'GET' && opts.requireAuthForListings) return json(403, { error: 403 });
      const kind = lst[1] === 'submitted' ? 't3' : 't1';
      let arr = [...state.things.values()].filter((d) => d._kind === kind && d._owner === user);
      const sort = params.get('sort') || 'new';
      if (sort === 'top') arr.sort((a, b) => b.score - a.score || b.created_utc - a.created_utc);
      else if (sort === 'controversial') arr.sort((a, b) => a.score - b.score || a.created_utc - b.created_utc);
      else arr.sort((a, b) => b.created_utc - a.created_utc);
      // Reddit's listings are worked out ahead of time and stop at about 1000 items; items deleted
      // since then just drop out, and older ones don't move up to fill the gaps.
      arr = arr.slice(0, 1000).filter((d) => d.author === user);
      const after = params.get('after');
      const start = after ? arr.findIndex((d) => d.name === after) + 1 : 0;
      const limit = Math.min(Number(params.get('limit')) || 25, 100);
      const page = arr.slice(start, start + limit);
      return json(200, listing(page.map(strip), start + limit < arr.length ? page[page.length - 1].name : null));
    }

    if (p === '/api/info') {
      const ids = (params.get('id') || '').split(',').filter(Boolean);
      if (ids.length > 100) return json(400, { error: 'too many ids' });
      // Like Reddit: a comment looked up by id doesn't carry the title of its post.
      const noTitle = (t) => { if (t.kind === 't1') delete t.data.link_title; return t; };
      return json(200, listing(ids.map((id) => state.things.get(id)).filter(Boolean).map(strip).map(noTitle)));
    }

    let m = p.match(/^\/comments\/([a-z0-9]+)(?:\/_\/([a-z0-9]+))?$/i);
    if (m) {
      const postD = state.things.get('t3_' + m[1]);
      if (!postD) return json(404, { error: 404 });
      if (m[1] === 'priv') return json(403, { reason: 'private', message: 'Forbidden', error: 403 });
      if (m[2]) {
        // "continue this thread": the parent comment and its replies
        const parent = state.things.get('t1_' + m[2]);
        const kids = [...state.things.values()].filter((d) => d._kind === 't1' && d.parent_id === 't1_' + m[2]).map(strip);
        const pd = strip(parent);
        pd.data.replies = listing(kids);
        return json(200, [listing([strip(postD)]), listing([pd])]);
      }
      return json(200, [listing([strip(postD)]), listing(threadChildren('t3_' + m[1]))]);
    }

    if (p === '/api/morechildren') {
      // Like Reddit: only the shallowest of the requested comments are expanded in one call, and at
      // most 100. Top-level ones it didn't get to come back in a new "load more", others are left out.
      const depthOf = (d) => { let n = 0; let x = d; while (x && x.parent_id && x.parent_id.startsWith('t1_')) { n++; x = state.things.get(x.parent_id); } return n; };
      const kids = (params.get('children') || '').split(',').filter(Boolean).map((k) => state.things.get('t1_' + k)).filter(Boolean);
      const min = Math.min(...kids.map(depthOf));
      state.moreCalls = (state.moreCalls || 0) + 1;
      const now = kids.filter((d) => depthOf(d) === min).slice(0, 100);
      const rest = kids.filter((d) => !now.includes(d));
      const things = now.map(strip);
      if (rest.length && depthOf(rest[0]) === 0) things.push({ kind: 'more', data: { id: rest[0].id, name: rest[0].name, parent_id: rest[0].parent_id, children: rest.map((d) => d.id), count: rest.length, depth: 0 } });
      return json(200, { json: { errors: [], data: { things } } });
    }

    if (p === '/api/del' && method === 'POST') {
      const id = params.get('id');
      const d = state.things.get(id);
      if (d && !state.deletedSilentlyFails.has(id) && d.author === who) {
        d.author = '[deleted]';
        if (d._kind === 't1') d.body = '[deleted]'; else d.selftext = '[deleted]';
      }
      return json(200, {});
    }

    if (p === '/api/editusertext' && method === 'POST') {
      const id = params.get('thing_id');
      const d = state.things.get(id);
      if (!d) return json(200, { json: { errors: [['NO_THING_ID', 'id not found', 'thing_id']] } });
      if (state.lockedEdits.has(id)) return json(403, { message: 'Forbidden', error: 403, explanation: 'this content is locked and can not be edited' });
      if (d.archived) return json(200, { json: { errors: [['TOO_OLD', "that's a piece of history now; it's too late to edit", 'thing_id']] } });
      if (state.editErrors[id] === 'TOO_OLD') return json(200, { json: { errors: [['TOO_OLD', "that's a piece of history now; it's too late to edit", 'thing_id']] } });
      if (state.editErrors[id]) return json(200, { json: { errors: [[state.editErrors[id], 'something went wrong, try again', 'thing_id']] } });
      if (state.edits++ < state.editRateLimit) return json(200, { json: { ratelimit: 2.5, errors: [['RATELIMIT', 'you are doing that too much. try again in 2 seconds.', 'ratelimit']] } });
      const text = params.get('text');
      if (d._kind === 't1') d.body = text; else d.selftext = text;
      d.edited = now;
      return json(200, { json: { errors: [], data: { things: [strip(d)] } } });
    }

    return { status: 404, headers: { 'content-type': 'text/plain' }, body: 'not found: ' + p };
  }

  return { handle, state, user, count: (re) => state.requests.filter((r) => re.test(r)).length };
}

module.exports = { createFakeReddit, PNG, MP4 };
