import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AppError } from './errors.js';

const execute = promisify(execFile);
const unavailable = () => new AppError('SYSTEM_PROXY_UNAVAILABLE', '未找到可用的系统 HTTP/HTTPS 代理。请先连接你平时使用的网络代理，再重试；工具不会修改系统网络设置。');

function endpoint(protocol, address) {
  try {
    const url = new URL(`${protocol}://${address}`);
    const port = Number(address.match(/:(\d+)$/)?.[1]);
    if (!url.hostname || !Number.isInteger(port) || port < 1 || port > 65535 || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw unavailable();
    return `${protocol}://${url.hostname}:${port}`;
  } catch { throw unavailable(); }
}

// Read only: no PAC execution, changes to system preferences, or copying of PAC
// access-bearing URLs into the app configuration or logs. Complex/multi-route
// PAC scripts are intentionally rejected rather than selecting an arbitrary hop.
export function relayFromPac(source) {
  const endpoints = new Set();
  for (const match of source.matchAll(/return\s+['"]((?:PROXY|HTTPS)\s+[^'"\r\n]+)['"]/g)) {
    for (const hop of match[1].split(';')) {
      const item = /^(PROXY|HTTPS)\s+([^\s]+)$/.exec(hop.trim());
      if (item) endpoints.add(endpoint(item[1] === 'HTTPS' ? 'https' : 'http', item[2]));
    }
  }
  if (endpoints.size !== 1) throw unavailable();
  return [...endpoints][0];
}

export function parseSystemProxy(source) {
  const value = name => source.match(new RegExp(`^\\s*${name}\\s*:\\s*(.+)$`, 'm'))?.[1]?.trim();
  for (const prefix of ['HTTPS', 'HTTP']) {
    if (value(`${prefix}Enable`) === '1' && value(`${prefix}Proxy`) && value(`${prefix}Port`)) {
      return { relay: endpoint('http', `${value(`${prefix}Proxy`)}:${value(`${prefix}Port`)}`) };
    }
  }
  if (value('ProxyAutoConfigEnable') === '1' && value('ProxyAutoConfigURLString')) return { pacUrl: value('ProxyAutoConfigURLString') };
  throw unavailable();
}

export async function systemProxyRelay({ platform = process.platform, run = execute, fetchImpl = fetch, signal } = {}) {
  try {
    if (platform !== 'darwin') throw unavailable();
    const { stdout } = await run('/usr/sbin/scutil', ['--proxy'], { timeout: 5000, maxBuffer: 65536, signal });
    const route = parseSystemProxy(stdout);
    if (route.relay) return route.relay;
    const url = new URL(route.pacUrl);
    if (!['https:', 'http:'].includes(url.protocol)) throw unavailable();
    const timeout = AbortSignal.timeout(10000);
    const response = await fetchImpl(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error' });
    if (!response.ok) { await response.body?.cancel(); throw unavailable(); }
    const reader = response.body.getReader(); const chunks = []; let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        length += value.length;
        if (length > 512 * 1024) { await reader.cancel(); throw unavailable(); }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    return relayFromPac(Buffer.concat(chunks).toString('utf8'));
  } catch { throw unavailable(); }
}
