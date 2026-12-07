'use strict';
// Reads Reddit's data export: the .zip file Reddit emails you after a request at
// reddit.com/settings/data-request, or the posts.csv / comments.csv files inside it.
// Only the ids of your own posts and comments are taken from it. Everything else about them
// is looked up on Reddit again, so nothing out of date (or someone else's) gets into the list.
// Works in the extension page and in Node (for the tests).

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ExportKit = factory();
}(typeof self !== 'undefined' ? self : this, () => {
  const ID = /^[a-z0-9]{1,13}$/i;
  // The files with your own posts and comments. The export's other files list things you
  // saved, voted on or hid, which are mostly other people's, so they are left alone.
  const KINDS = { 'posts.csv': 'post', 'post_headers.csv': 'post', 'comments.csv': 'comment', 'comment_headers.csv': 'comment' };

  // RFC 4180 CSV: fields in double quotes may contain commas, line breaks and "" for a quote.
  function parseCSV(text) {
    const rows = [];
    const n = text.length;
    let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; // byte order mark
    if (i >= n) return rows;
    let row = [];
    for (;;) {
      let field = '';
      if (text.charCodeAt(i) === 34) {
        let j = i + 1;
        for (;;) {
          const q = text.indexOf('"', j);
          if (q === -1) { field += text.slice(j); i = n; break; } // no closing quote: take the rest
          field += text.slice(j, q);
          if (text.charCodeAt(q + 1) === 34) { field += '"'; j = q + 2; continue; }
          i = q + 1;
          break;
        }
      }
      // An unquoted field (or anything stray after a closing quote) runs to the next comma or line break.
      let j = i;
      while (j < n) {
        const c = text.charCodeAt(j);
        if (c === 44 || c === 10 || c === 13) break;
        j++;
      }
      field += text.slice(i, j);
      row.push(field);
      if (j >= n) { rows.push(row); return rows; }
      const c = text.charCodeAt(j);
      i = j + 1;
      if (c !== 44) { // end of the line
        if (c === 13 && text.charCodeAt(i) === 10) i++;
        rows.push(row);
        row = [];
        if (i >= n) return rows;
      }
    }
  }

  // The ids in one CSV file. kind is 'post' or 'comment', or null to tell from the columns
  // (comments have a "parent" column, posts a "title"). Returns kind null if it's neither.
  function idsFromCSV(text, kind) {
    const rows = parseCSV(text);
    if (!rows.length) return { kind, ids: [] };
    const head = rows[0].map((h) => h.trim().toLowerCase());
    const col = (name) => head.indexOf(name);
    if (!kind) kind = col('parent') >= 0 ? 'comment' : col('title') >= 0 ? 'post' : null;
    if (!kind || (col('id') < 0 && col('permalink') < 0)) return { kind: null, ids: [] };
    const idCol = col('id');
    const linkCol = col('permalink');
    const ids = [];
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      let id = idCol >= 0 ? String(row[idCol] || '').trim().replace(/^t[13]_/i, '') : '';
      if (!ID.test(id) && linkCol >= 0) {
        // https://www.reddit.com/r/<sub>/comments/<post id>/<title>/<comment id>/
        const m = String(row[linkCol] || '').match(/\/comments\/([a-z0-9]+)(?:\/[^/?#]*\/([a-z0-9]+))?/i);
        if (m) id = (kind === 'comment' ? m[2] : m[1]) || '';
      }
      if (ID.test(id)) ids.push(id.toLowerCase());
    }
    return { kind, ids };
  }

  // ---------------------------------------------------------------- ZIP (read in pieces, never all at once)

  const u16 = (b, o) => b[o] | (b[o + 1] << 8);
  const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  const u64 = (b, o) => u32(b, o) + u32(b, o + 4) * 2 ** 32;
  const bytes = async (blob, start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer());

  async function zipEntries(blob) {
    const tailStart = Math.max(0, blob.size - 65557);
    const tail = await bytes(blob, tailStart, blob.size);
    let e = -1;
    for (let p = tail.length - 22; p >= 0; p--) if (u32(tail, p) === 0x06054b50) { e = p; break; }
    if (e < 0) throw new Error('no ZIP directory');
    let count = u16(tail, e + 10);
    let cdSize = u32(tail, e + 12);
    let cdOffset = u32(tail, e + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      // ZIP64: the real numbers are in a second, bigger end record.
      const l = e - 20;
      if (l < 0 || u32(tail, l) !== 0x07064b50) throw new Error('damaged ZIP64 directory');
      const at = u64(tail, l + 8);
      const z = await bytes(blob, at, at + 56);
      if (u32(z, 0) !== 0x06064b50) throw new Error('damaged ZIP64 directory');
      count = u64(z, 32);
      cdSize = u64(z, 40);
      cdOffset = u64(z, 48);
    }
    const cd = await bytes(blob, cdOffset, cdOffset + cdSize);
    const entries = [];
    let p = 0;
    for (let k = 0; k < count && p + 46 <= cd.length && u32(cd, p) === 0x02014b50; k++) {
      const nameLen = u16(cd, p + 28);
      const extraLen = u16(cd, p + 30);
      const commentLen = u16(cd, p + 32);
      const entry = {
        flags: u16(cd, p + 8),
        method: u16(cd, p + 10),
        compSize: u32(cd, p + 20),
        size: u32(cd, p + 24),
        offset: u32(cd, p + 42),
        name: new TextDecoder().decode(cd.subarray(p + 46, p + 46 + nameLen)),
      };
      // ZIP64 extra field: the sizes and offset that didn't fit, in this order.
      for (let x = p + 46 + nameLen, end = x + extraLen; x + 4 <= end;) {
        const tag = u16(cd, x);
        const len = u16(cd, x + 2);
        if (tag === 1) {
          let q = x + 4;
          for (const k2 of ['size', 'compSize', 'offset']) {
            if (entry[k2] === 0xffffffff && q + 8 <= x + 4 + len) { entry[k2] = u64(cd, q); q += 8; }
          }
        }
        x += 4 + len;
      }
      entries.push(entry);
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  async function readEntry(blob, entry) {
    if (entry.flags & 1) throw new Error(`${entry.name} is password-protected`);
    const head = await bytes(blob, entry.offset, entry.offset + 30);
    if (u32(head, 0) !== 0x04034b50) throw new Error(`${entry.name} is damaged`);
    const start = entry.offset + 30 + u16(head, 26) + u16(head, 28);
    const data = blob.slice(start, start + entry.compSize);
    if (entry.method === 0) return data.text();
    if (entry.method !== 8) throw new Error(`${entry.name} is packed in a way this can't read`);
    return new Response(data.stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
  }

  // files: the picked files (one .zip, or .csv files). Returns the ids of your posts and
  // comments, and which files they came from.
  async function readExport(files) {
    const posts = new Set();
    const comments = new Set();
    const read = [];
    const kinds = new Set(); // 'posts' and/or 'comments': the files the export had
    const take = (res, name) => {
      if (!res.kind) return;
      for (const id of res.ids) (res.kind === 'post' ? posts : comments).add(id);
      read.push(name);
      kinds.add(res.kind === 'post' ? 'posts' : 'comments');
    };
    for (const file of files) {
      const name = file.name || 'file';
      const magic = await bytes(file, 0, 4);
      if ((magic.length === 4 && u32(magic, 0) === 0x04034b50) || /\.zip$/i.test(name)) {
        let entries;
        try {
          entries = await zipEntries(file);
        } catch (e) {
          throw new Error(`${name} can't be opened as a ZIP file (${e.message}). Pick the .zip file from Reddit's email just as it was downloaded.`);
        }
        for (const entry of entries) {
          const kind = KINDS[entry.name.split('/').pop().toLowerCase()];
          if (!kind) continue;
          let text;
          try {
            text = await readEntry(file, entry);
          } catch (e) {
            throw new Error(`Couldn't read ${entry.name} in ${name}: ${e.message}`);
          }
          take(idsFromCSV(text, kind), entry.name);
        }
      } else {
        take(idsFromCSV(await file.text(), KINDS[name.toLowerCase()] || null), name);
      }
    }
    return { posts: [...posts], comments: [...comments], read, kinds: [...kinds] };
  }

  return { readExport, parseCSV, idsFromCSV, zipEntries };
}));
