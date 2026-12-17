import { isIP } from 'node:net';
import { AppError } from './errors.js';

const protocols = ['http', 'https', 'socks5'];
const invalid = () => new AppError('INVALID_PROXY', '代理格式不正确，请检查协议、服务器、端口及认证信息。');

export function normalizeProxy(input) {
  if (!input || typeof input !== 'object') throw invalid();
  const protocol = input.protocol ?? 'socks5';
  const host = String(input.host ?? '').trim().replace(/^\[|\]$/g, '');
  const port = Number(input.port);
  const username = input.username ?? '';
  const password = input.password ?? '';
  if (input.relayMode !== undefined && !['direct', 'system'].includes(input.relayMode)) throw invalid();
  if (!protocols.includes(protocol) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !host || host.length > 253 || (!isIP(host) && !/^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host)) ||
      typeof username !== 'string' || typeof password !== 'string' ||
      username.length > 2048 || password.length > 4096 || /[\x00-\x1f\x7f]/.test(username + password) ||
      (!username && password)) throw invalid();
  return { protocol, host, port, username, password, ...(input.relayMode === 'system' ? { relayMode: 'system' } : {}) };
}

function endpoint(value) {
  const match = value.match(/^(\[[^\]]+\]|[^:\s/]+):(\d+)$/);
  if (!match) throw invalid();
  return { host: match[1], port: match[2] };
}

export function parseProxyInput(raw, defaultProtocol = 'socks5') {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 8192) throw invalid();
  let value = raw.trim();
  let protocol = defaultProtocol;
  const scheme = value.match(/^([a-z0-9]+):\/\//i);
  if (scheme) {
    protocol = scheme[1].toLowerCase();
    value = value.slice(scheme[0].length);
    if (!protocols.includes(protocol)) throw invalid();
  }
  // Extraction URLs are not proxy endpoints. Never fetch pasted URLs.
  let config;
  const colonFormat = value.match(/^(\[[^\]]+\]|[^:@\s/]+):(\d+):([^:]*):(.*)$/s);
  const at = value.lastIndexOf('@');
  if (colonFormat) {
    config = { host: colonFormat[1], port: colonFormat[2], username: colonFormat[3], password: colonFormat[4] };
  } else if (at >= 0) {
    const auth = value.slice(0, at);
    const colon = auth.indexOf(':');
    if (colon < 0) throw invalid();
    let username = auth.slice(0, colon), password = auth.slice(colon + 1);
    if (scheme) {
      try { username = decodeURIComponent(username); password = decodeURIComponent(password); } catch { throw invalid(); }
    }
    config = { ...endpoint(value.slice(at + 1)), username, password };
  } else {
    const match = value.match(/^(\[[^\]]+\]|[^:\s/]+):(\d+)(?::([^:]*):(.*))?$/s);
    if (!match) throw invalid();
    config = { host: match[1], port: match[2], username: match[3] ?? '', password: match[4] ?? '' };
  }
  return normalizeProxy({ protocol, ...config });
}

export function upstreamUrl(proxy) {
  const config = normalizeProxy(proxy);
  const url = new URL(`${config.protocol === 'socks5' ? 'socks5h' : config.protocol}://${config.host.includes(':') ? `[${config.host}]` : config.host}:${config.port}`);
  url.username = encodeURIComponent(config.username);
  url.password = encodeURIComponent(config.password);
  return url.toString();
}

export function publicProxy(config) {
  if (!config) return { configured: false, protocol: 'socks5', host: '', port: '', username: '', hasPassword: false };
  const { password, ...safe } = config;
  return { ...safe, configured: true, hasPassword: Boolean(password) };
}
