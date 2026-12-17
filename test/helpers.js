import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// A cold Chrome profile can take longer than five seconds to launch on
// shared macOS runners. Keep the service and checkout fixtures in sync.
export const chromeFixtureTimeout = 15000;

// The probe spans a browser launch, a network check, and profile cleanup.
// Return on either success or error so callers still assert the exact state.
export function waitForChromeProbe(service) {
  return eventually(() => service.snapshot().status !== 'testing', 45000);
}

export async function temporaryDirectory() { return fs.mkdtemp(path.join(os.tmpdir(), 'session-launcher-test-')); }
export async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return server.address().port;
}
export function trackSockets(server) {
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  return async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); };
}
export async function eventually(predicate, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 30)); }
  throw new Error('Timed out waiting for test condition');
}

export async function websiteFixture(directory) {
  const key = path.join(directory, 'key.pem'), cert = path.join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-subj', '/CN=session.test', '-days', '1'], { stdio: 'ignore' });
  const state = { mode: 'valid', requests: [], initialCookies: [], probes: 0, probePeerPorts: [] };
  const server = https.createServer({ key: await fs.readFile(key), cert: await fs.readFile(cert) }, (request, response) => {
    state.requests.push(request.url);
    if (request.url === '/cdn-cgi/trace' && state.trace) {
      response.setHeader('Content-Type', 'text/plain');
      return response.end(state.trace);
    }
    if (request.url === '/pricing' && state.mode === 'page-challenge') {
      response.writeHead(403, { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' });
      return response.end('<!doctype html><title>Just a moment</title><div id="challenge-stage">Verification required</div>');
    }
    if (request.url === '/probe' || request.url === '/probe-backup') {
      state.probes++;
      state.probePeerPorts.push(request.socket.remotePort);
      state.initialCookies.push(request.headers.cookie ?? '');
      if (state.mode === 'probe-timeout') return;
      if (request.url === '/probe' && state.mode === 'probe-primary-timeout') return;
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/probe' && state.mode === 'probe-primary-invalid') return response.end('{"ip":"not-an-ip"}');
      return response.end(JSON.stringify({ ip: '203.0.113.42' }));
    }
    if (request.url === '/api/auth/session') {
      if (state.mode === 'timeout') return;
      if (state.mode === 'session-unauthorized') { response.writeHead(401); return response.end('private-error-body'); }
      if (state.mode === 'session-http-error') { response.writeHead(503); return response.end(); }
      if (state.mode === 'session-disconnect') return request.socket.destroy();
      if (state.mode === 'challenge') { response.writeHead(403); return response.end('Verification required'); }
      response.setHeader('Content-Type', 'application/json');
      if (state.mode === 'session-invalid-json') return response.end('{');
      if (state.mode === 'session-delayed') { state.mode = 'valid'; return response.end('{}'); }
      if (state.mode === 'session-incomplete') return response.end(JSON.stringify({user:{email:'private@example.test'}}));
      const cookie = request.headers.cookie ?? '';
      return response.end(JSON.stringify(state.mode === 'invalid' || !cookie.includes('__Secure-next-auth.session-token=valid-token') ? {} : {
        user: { email: 'fixture@example.test', name: '测试账号' }, accessToken: 'fixture-access-token',
      }));
    }
    response.setHeader('Content-Type', 'text/html');
    response.end('<!doctype html><title>Local login fixture</title><h1>Offline test account</h1>');
  });
  const close = trackSockets(server);
  const port = await listen(server);
  return { state, port, origin: `https://session.test:${port}`, close };
}

export async function httpProxyFixture({ port: targetPort, username = 'u@ser', password = 'pa:ss@word%/?#', loopbackPorts = [] }) {
  const stats = { authenticated: 0, rejected: 0, targets: [], tunnelPorts: new Set() };
  const peers = new Set();
  const server = http.createServer((_request, response) => { response.writeHead(403); response.end(); });
  server.on('connect', (request, socket, head) => {
    const expected = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    if (request.headers['proxy-authorization'] !== expected) {
      stats.rejected++; socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fixture"\r\nContent-Length: 0\r\n\r\n'); return;
    }
    stats.authenticated++; stats.targets.push(request.url);
    const port = request.url === `session.test:${targetPort}` ? targetPort
      : loopbackPorts.find(value => request.url === `127.0.0.1:${value}`);
    if (!port) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const upstream = net.connect(port, '127.0.0.1', () => {
      stats.tunnelPorts.add(upstream.localPort);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    peers.add(upstream); upstream.on('close', () => peers.delete(upstream));
    upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy()); socket.on('close', () => upstream.destroy());
  });
  const closeServer = trackSockets(server);
  const port = await listen(server);
  return { config: { protocol: 'http', host: '127.0.0.1', port, username, password }, stats,
    close: async () => { for (const peer of peers) peer.destroy(); await closeServer(); } };
}

export async function socksProxyFixture({ port: targetPort, username = 'u@ser', password = 'pa:ss@word%/?#', targetHost = 'session.test' }) {
  const stats = { authenticated: 0, rejected: 0, targets: [] };
  const peers = new Set();
  const server = net.createServer(socket => {
    let buffer = Buffer.alloc(0), stage = 'greeting';
    function data(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length) {
        if (stage === 'greeting') {
          if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
          if (buffer[0] !== 5 || !buffer.subarray(2, 2 + buffer[1]).includes(2)) return socket.end(Buffer.from([5, 255]));
          buffer = buffer.subarray(2 + buffer[1]); socket.write(Buffer.from([5, 2])); stage = 'auth';
        } else if (stage === 'auth') {
          if (buffer.length < 2 || buffer.length < 3 + buffer[1]) return;
          const userLength = buffer[1], passLength = buffer[2 + userLength];
          const size = 3 + userLength + passLength;
          if (buffer.length < size) return;
          const user = buffer.subarray(2, 2 + userLength).toString();
          const pass = buffer.subarray(3 + userLength, size).toString();
          if (user !== username || pass !== password) { stats.rejected++; return socket.end(Buffer.from([1, 1])); }
          stats.authenticated++; socket.write(Buffer.from([1, 0])); buffer = buffer.subarray(size); stage = 'connect';
        } else if (stage === 'connect') {
          if (buffer.length < 5) return;
          let host, offset;
          if (buffer[3] === 3) { offset = 5 + buffer[4]; if (buffer.length < offset + 2) return; host = buffer.subarray(5, offset).toString(); }
          else if (buffer[3] === 1) { offset = 8; if (buffer.length < 10) return; host = [...buffer.subarray(4, 8)].join('.'); }
          else return socket.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
          const port = buffer.readUInt16BE(offset);
          stats.targets.push(`${host}:${port}`);
          if (host !== targetHost || port !== targetPort) return socket.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
          const remaining = buffer.subarray(offset + 2); buffer = Buffer.alloc(0); stage = 'tunnel'; socket.removeListener('data', data);
          const upstream = net.connect(targetPort, '127.0.0.1', () => {
            socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            if (remaining.length) upstream.write(remaining);
            socket.pipe(upstream); upstream.pipe(socket);
          });
          peers.add(upstream); upstream.on('close', () => peers.delete(upstream));
          upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy()); socket.on('close', () => upstream.destroy());
          return;
        } else return;
      }
    }
    socket.on('data', data);
    socket.on('error', () => {});
  });
  const closeServer = trackSockets(server);
  const port = await listen(server);
  return { config: { protocol: 'socks5', host: '127.0.0.1', port, username, password }, stats,
    close: async () => { for (const peer of peers) peer.destroy(); await closeServer(); } };
}
