'use strict';
// Tests for extension/export-reader.js, which reads Reddit's data export (.zip or .csv).
// The ZIP files are made with Python's zipfile module, the way real archivers make them.
// Run: node tests/export.test.js   (needs python3)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const ExportKit = require('../extension/export-reader.js');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'rhm-export-'));
let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) failures++; };

const COMMENTS = '﻿id,permalink,date,ip,subreddit,gildings,link,parent,body,media\r\n'
  + 'k1abc2d,https://www.reddit.com/r/AskReddit/comments/xyz123/what_is/k1abc2d/,2023-10-01 12:34:56 UTC,,AskReddit,0,https://www.reddit.com/r/AskReddit/comments/xyz123/what_is/,t1_k0zzz,"Some ""quoted"" text, with a comma\r\nand a line break",\r\n'
  + 't1_K2DEF3E,https://www.reddit.com/r/pics/comments/abc999/x/k2def3e/,2023-10-02 10:00:00 UTC,,pics,0,https://www.reddit.com/r/pics/comments/abc999/x/,t3_abc999,short,\r\n'
  + ',https://www.reddit.com/r/pics/comments/abc999/x/k3ghi4f/,2023-10-03 10:00:00 UTC,,pics,0,,t3_abc999,"id only in the link",\r\n'
  + 'not an id!,,,,,,,,,\r\n';
const POSTS = 'id,permalink,date,ip,subreddit,gildings,title,url,body\n'
  + 'p1aaaa,https://www.reddit.com/r/pics/comments/p1aaaa/my_cat/,2022-01-01 00:00:00 UTC,,pics,0,"My cat, again",https://i.redd.it/cat.png,\n'
  + 'p2bbbb,https://www.reddit.com/r/test/comments/p2bbbb/hello/,2022-01-02 00:00:00 UTC,,test,0,Hello,,"multi\nline\nbody"\n';
const SAVED = 'id,permalink\nzzother1,https://www.reddit.com/r/x/comments/zz/other/zzother1/\n';
const VOTES = 'id,permalink,direction\nvvother2,https://www.reddit.com/r/x/comments/vvother2/v/,up\n';

function pyZip(file, entries, { method = 'ZIP_DEFLATED', zip64 = false } = {}) {
  execFileSync('python3', ['-I', '-c', `
import json, sys, zipfile
entries = json.loads(sys.stdin.read())
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.${method}) as z:
    for name, text in entries:
        if ${zip64 ? 'True' : 'False'}:
            with z.open(name, 'w', force_zip64=True) as f:
                f.write(text.encode('utf-8'))
        else:
            z.writestr(name, text)
`, file], { input: JSON.stringify(entries) });
}

const fileOf = (p, name = path.basename(p)) => new File([fs.readFileSync(p)], name);

// A ZIP with every size and offset in ZIP64 records, as some archivers write big archives.
function zip64(entries) {
  const { crc32 } = require('../extension/backup.js');
  const zlib = require('zlib');
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const raw = Buffer.from(text);
    const comp = zlib.deflateRawSync(raw);
    const nm = Buffer.from(name);
    const crc = crc32(new Uint8Array(raw)) >>> 0;
    const lx = Buffer.alloc(20);
    lx.writeUInt16LE(1, 0); lx.writeUInt16LE(16, 2); lx.writeBigUInt64LE(BigInt(raw.length), 4); lx.writeBigUInt64LE(BigInt(comp.length), 12);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(45, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(0xffffffff, 18); lh.writeUInt32LE(0xffffffff, 22); lh.writeUInt16LE(nm.length, 26); lh.writeUInt16LE(lx.length, 28);
    parts.push(lh, nm, lx, comp);
    const cx = Buffer.alloc(28);
    cx.writeUInt16LE(1, 0); cx.writeUInt16LE(24, 2); cx.writeBigUInt64LE(BigInt(raw.length), 4); cx.writeBigUInt64LE(BigInt(comp.length), 12); cx.writeBigUInt64LE(BigInt(offset), 20);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(45, 4); ch.writeUInt16LE(45, 6); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(0xffffffff, 20); ch.writeUInt32LE(0xffffffff, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt16LE(cx.length, 30); ch.writeUInt32LE(0xffffffff, 42);
    central.push(ch, nm, cx);
    offset += lh.length + nm.length + lx.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end64 = Buffer.alloc(56);
  end64.writeUInt32LE(0x06064b50, 0); end64.writeBigUInt64LE(44n, 4); end64.writeUInt16LE(45, 12); end64.writeUInt16LE(45, 14);
  end64.writeBigUInt64LE(BigInt(entries.length), 24); end64.writeBigUInt64LE(BigInt(entries.length), 32);
  end64.writeBigUInt64LE(BigInt(cd.length), 40); end64.writeBigUInt64LE(BigInt(offset), 48);
  const loc = Buffer.alloc(20);
  loc.writeUInt32LE(0x07064b50, 0); loc.writeBigUInt64LE(BigInt(offset + cd.length), 8); loc.writeUInt32LE(1, 16);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0xffff, 8); end.writeUInt16LE(0xffff, 10); end.writeUInt32LE(0xffffffff, 12); end.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([...parts, cd, end64, loc, end]);
}

async function main() {
  // ---------------------------------------------------------------- CSV
  const rows = ExportKit.parseCSV(COMMENTS);
  check(rows.length === 5 && rows[0][0] === 'id' && rows[1][8] === 'Some "quoted" text, with a comma\r\nand a line break' && rows[1].length === 10,
    'CSV: byte order mark, quotes, commas and line breaks inside fields, CRLF line ends');
  check(JSON.stringify(ExportKit.parseCSV('a,b,\n"x",,"y"')) === JSON.stringify([['a', 'b', ''], ['x', '', 'y']]), 'CSV: empty fields and a last line without a line break');
  check(JSON.stringify(ExportKit.parseCSV('"unclosed,quote\nrest')) === JSON.stringify([['unclosed,quote\nrest']]), 'CSV: an unclosed quote takes the rest instead of failing');
  check(ExportKit.parseCSV('').length === 0 && ExportKit.parseCSV('﻿').length === 0, 'CSV: an empty file has no rows');

  const c = ExportKit.idsFromCSV(COMMENTS, null);
  check(c.kind === 'comment' && JSON.stringify(c.ids) === JSON.stringify(['k1abc2d', 'k2def3e', 'k3ghi4f']),
    `comments: ids from the id column (with or without t1_), or from the link when the id is missing (${c.ids})`);
  const p = ExportKit.idsFromCSV(POSTS, null);
  check(p.kind === 'post' && JSON.stringify(p.ids) === JSON.stringify(['p1aaaa', 'p2bbbb']), `posts are told apart from comments by their columns (${p.ids})`);
  check(ExportKit.idsFromCSV(SAVED, null).kind === null && ExportKit.idsFromCSV(VOTES, null).kind === null,
    'saved and voted items (other people\'s) are not taken for your own');

  // ---------------------------------------------------------------- ZIP
  const exportEntries = [['comments.csv', COMMENTS], ['posts.csv', POSTS], ['saved_comments.csv', SAVED], ['comment_votes.csv', VOTES], ['__MACOSX/._comments.csv', 'junk']];
  const deflated = path.join(OUT, 'export_deflated.zip');
  pyZip(deflated, exportEntries);
  let r = await ExportKit.readExport([fileOf(deflated)]);
  check(r.comments.length === 3 && r.posts.length === 2 && JSON.stringify(r.read) === JSON.stringify(['comments.csv', 'posts.csv']),
    `reads a compressed export ZIP, only its posts and comments files (${r.read})`);

  const nested = path.join(OUT, 'export_nested.zip');
  pyZip(nested, [['export_tester_20261201/comments.csv', COMMENTS], ['export_tester_20261201/post_headers.csv', POSTS.replace(/,body\n/, '\n')]]);
  r = await ExportKit.readExport([fileOf(nested)]);
  check(r.comments.length === 3 && r.posts.length === 2, 'files inside a folder in the ZIP, and the *_headers.csv variants, are found');

  const stored = path.join(OUT, 'export_stored.zip');
  pyZip(stored, exportEntries, { method: 'ZIP_STORED' });
  r = await ExportKit.readExport([fileOf(stored)]);
  check(r.comments.length === 3 && r.posts.length === 2, 'reads an uncompressed ZIP');

  const z64local = path.join(OUT, 'export_zip64_local.zip');
  pyZip(z64local, exportEntries, { zip64: true });
  r = await ExportKit.readExport([fileOf(z64local)]);
  check(r.comments.length === 3 && r.posts.length === 2, 'reads a ZIP with ZIP64 local headers');

  const z64 = path.join(OUT, 'export_zip64.zip');
  fs.writeFileSync(z64, zip64(exportEntries));
  let valid = '';
  try { valid = execFileSync('python3', ['-I', '-c', 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); print(z.testzip() is None, len(z.namelist()))', z64]).toString().trim(); } catch (e) { valid = e.message; }
  r = await ExportKit.readExport([fileOf(z64)]);
  check(valid === 'True 5' && r.comments.length === 3 && r.posts.length === 2, `reads a ZIP whose sizes and offsets are all in ZIP64 records (python zipfile: ${valid})`);

  // ---------------------------------------------------------------- loose CSV files, and things that aren't exports
  fs.writeFileSync(path.join(OUT, 'comments (1).csv'), COMMENTS);
  fs.writeFileSync(path.join(OUT, 'posts.csv'), POSTS);
  r = await ExportKit.readExport([fileOf(path.join(OUT, 'comments (1).csv')), fileOf(path.join(OUT, 'posts.csv'))]);
  check(r.comments.length === 3 && r.posts.length === 2, 'loose comments.csv / posts.csv files work too, even renamed');

  fs.writeFileSync(path.join(OUT, 'saved_comments.csv'), SAVED);
  r = await ExportKit.readExport([fileOf(path.join(OUT, 'saved_comments.csv'))]);
  check(r.read.length === 0, 'a file of saved items is not read as your own');

  const broken = path.join(OUT, 'broken.zip');
  fs.writeFileSync(broken, fs.readFileSync(deflated).subarray(0, 200));
  let err = null;
  try { await ExportKit.readExport([fileOf(broken)]); } catch (e) { err = e; }
  check(err && /can't be opened as a ZIP file/.test(err.message), `a damaged ZIP gives a clear message (${err && err.message})`);

  // ---------------------------------------------------------------- a big export stays quick
  let big = 'id,permalink,date,ip,subreddit,gildings,link,parent,body,media\n';
  for (let i = 0; i < 60000; i++) big += `c${i.toString(36)},https://www.reddit.com/r/x/comments/p/t/c${i.toString(36)}/,2020-01-01,,x,0,,t3_p,"comment number ${i}, with ""quotes""\nand a second line",\n`;
  const bigZip = path.join(OUT, 'big.zip');
  pyZip(bigZip, [['comments.csv', big]]);
  const t0 = Date.now();
  r = await ExportKit.readExport([fileOf(bigZip)]);
  check(r.comments.length === 60000 && Date.now() - t0 < 5000, `60,000 comments are read in ${Date.now() - t0} ms`);
}

main()
  .catch((e) => { console.log('FAIL  test crashed: ' + (e.stack || e.message)); failures++; })
  .finally(() => {
    fs.rmSync(OUT, { recursive: true, force: true });
    console.log(failures ? `\n${failures} check(s) failed` : '\nAll export reader checks passed');
    process.exit(failures ? 1 : 0);
  });
