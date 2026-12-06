'use strict';
// Test helper, preloaded into the web app's server (node -r ./tests/route-to-fake.js server.js).
// Sends every HTTPS request the server makes (Reddit, image hosts, ...) to the fake Reddit
// listening on 127.0.0.1:FAKE_PORT, which uses a throwaway self-signed certificate.

const tls = require('tls');

const port = Number(process.env.FAKE_PORT);
if (!port) throw new Error('route-to-fake: set FAKE_PORT');

const key = Symbol.for('undici.globalDispatcher.1');
globalThis.fetch().catch(() => {}); // loads Node's built-in fetch, which creates its default dispatcher
const Agent = globalThis[key] && globalThis[key].constructor;
if (!Agent) throw new Error('route-to-fake: could not find the fetch dispatcher of this Node version');

globalThis[key] = new Agent({
  connect(opts, callback) {
    const socket = tls.connect({ host: '127.0.0.1', port, servername: opts.hostname, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
    let done = false;
    socket.once('secureConnect', () => { if (!done) { done = true; callback(null, socket); } });
    socket.once('error', (e) => { if (!done) { done = true; callback(e, null); } });
  },
});
