'use strict';
// Serves the fake Reddit (fake-reddit.js) over real HTTPS on 127.0.0.1, so tests exercise the
// browser's own cookie, CORS and redirect handling instead of request interception.
// Chromium is pointed at it with --host-resolver-rules (see chromiumArgs below).
// Needs the `openssl` command to make a throwaway self-signed certificate.

const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function makeCert(dir) {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '2', '-subj', '/CN=www.reddit.com'], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

// getFake() returns the fake to use for each request, so a test can swap in a fresh one.
async function startFakeServer(dir, getFake) {
  const server = https.createServer(makeCert(dir), (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let r;
      try {
        r = getFake().handle(req.method, `https://${req.headers.host}${req.url}`, req.headers, Buffer.concat(chunks).toString());
      } catch (e) {
        r = { status: 500, headers: { 'content-type': 'text/plain' }, body: String((e && e.stack) || e) };
      }
      res.writeHead(r.status, r.headers);
      res.end(r.body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    chromiumArgs: [`--host-resolver-rules=MAP * 127.0.0.1:${port}, EXCLUDE localhost`, '--ignore-certificate-errors', '--no-proxy-server'],
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

module.exports = { startFakeServer };
