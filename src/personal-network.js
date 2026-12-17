import { lookup } from 'node:dns/promises';
import { connect, isIP } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { AppError } from './errors.js';
import { normalizeProxy, parseProxyInput, upstreamUrl } from './proxy-config.js';

const invalid = () => new AppError('INVALID_PROXY', '请粘贴一条完整的节点信息，或分别填写地址、端口、用户名和密码。');
const cancelled = () => new AppError('CANCELLED', '连接测试已取消。');
const protocols = ['auto', 'socks5', 'http', 'https'];

// Keep "auto" in the desktop preferences. Only concrete protocols and routes
// may be handed to the shared proxy adapter, which is also used by v1.
export function parsePersonalNode(raw, protocol = 'auto') {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 8192 || !protocols.includes(protocol)) throw invalid();
  let value = raw.trim();
  if (/[\r\n]/.test(value)) {
    const lines = value.split(/\r\n?|\n/).map(line => line.trim());
    if (lines.length !== 2) throw invalid();
    const [address, auth] = lines;
    const endpoint = address.match(/^(?:(?:socks5|https?):\/\/)?(?:\[[^\]]+\]|[a-z0-9.-]+):\d{1,5}(\\)?$/i);
    // Reject two endpoints or a second full proxy. Never guess a port or
    // combine a list of unrelated addresses into one set of credentials.
    if (!endpoint || !/^[^:\s]+:.+$/u.test(auth) || /^[^:]+:\d{1,5}:.*:/.test(auth) ||
        (!endpoint[1] && /^[^:]+:\d{1,5}$/.test(auth))) throw invalid();
    value = address.replace(/\\$/, '') + ':' + auth;
  }
  const explicit = /^[a-z0-9]+:\/\//i.test(value);
  const parsed = parseProxyInput(value, protocol === 'auto' ? 'socks5' : protocol);
  return { ...parsed, protocol: explicit ? parsed.protocol : protocol };
}

export function personalNode(config) {
  const { protocol = 'auto', relayMode = 'auto', dnsMode = 'auto' } = config ?? {};
  if (!protocols.includes(protocol) || !['auto', 'direct', 'system'].includes(relayMode) ||
      !['auto', 'proxy', 'local'].includes(dnsMode)) throw invalid();
  const node = normalizeProxy({ ...config, protocol: protocol === 'auto' ? 'socks5' : protocol, relayMode: 'direct' });
  if (!node.username.trim() || !node.password) throw invalid();
  return { ...node, protocol, relayMode, dnsMode };
}

// Some providers put "errorMsg: ..." on the first line of a short body
// after an LF-only header block. Never carry raw proxy text into the UI.
const replyLimit = 8192;
function bodyReason(body = '') {
  return /^errormsg:[ \t]*([^\r\n]*)/i.exec(body)?.[1];
}
function denialReason(reply) {
  const [headers, body] = reply.split(/\r?\n\r?\n/,2);
  return /^errormsg:[ \t]*([^\r\n]*)/im.exec(headers)?.[1] ?? bodyReason(body);
}
function proxyForbidden(reason) {
  if (typeof reason === 'string' && /^Chinese Mainland IP not accessible$/i.test(reason.trim())) {
    return new AppError('PROXY_SOURCE_RESTRICTED', '节点拒绝连接（HTTP 403）。服务商提示不接受来自中国大陆 IP 的连接，请向服务商确认可用地区。');
  }
  return new AppError('PROXY_FORBIDDEN', '节点拒绝了检测请求（HTTP 403）。请向服务商核对访问限制。');
}

// Only talk to the endpoint the user supplied. Identify its protocol before
// sending credentials. An explicit scheme skips discovery, including HTTPS.
function greeting({ host, port }, protocol, signal) {
  if (signal?.aborted) throw cancelled();
  return new Promise((resolve, reject) => {
    const tls = protocol === 'https';
    const socket = tls ? connectTls({ host, port, servername: isIP(host) ? undefined : host }) : connect({ host, port });
    let received = Buffer.alloc(0), finished = false, bodyTimer;
    const timer = setTimeout(() => finish(false), 3600);
    function abort() { finish(false, cancelled()); }
    function finish(ok, error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(bodyTimer);
      signal?.removeEventListener('abort', abort);
      socket.destroy();
      if (!ok && !error && !signal?.aborted && protocol !== 'socks5') {
        const reply = received.toString('latin1');
        if (/^HTTP\/1\.[01] 403\b/.test(reply)) error = proxyForbidden(denialReason(reply));
      }
      if (error) reject(error);
      else resolve(ok);
    }
    signal?.addEventListener('abort', abort, { once: true });
    socket.once('error', error => {
      const offline = ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND'].includes(error.code);
      finish(false, offline ? new AppError('PROXY_UNREACHABLE', '无法连接节点，请核对地址和端口。') : null);
    });
    socket.once('end', () => finish(false));
    socket.once(tls ? 'secureConnect' : 'connect', () => {
      if (protocol === 'socks5') socket.write(Buffer.from([5, 1, 2]));
      else socket.write('CONNECT www.cloudflare.com:443 HTTP/1.1\r\nHost: www.cloudflare.com:443\r\n\r\n');
    });
    socket.on('data', chunk => {
      received = Buffer.concat([received, chunk.subarray(0, replyLimit - received.length)]);
      if (protocol === 'socks5') {
        if (received.length >= 2) finish(received[0] === 5 && received[1] === 2);
      } else if (received.includes(10) || received.length >= replyLimit) {
        const reply = received.toString('latin1');
        if (/^HTTP\/1\.[01] 403\b/.test(reply) && received.length < replyLimit) {
          if (!/\r?\n\r?\n/.test(reply)) return;
          // A fragmented or keep-alive reply must not stall detection.
          bodyTimer ??= setTimeout(() => finish(false), 500);
          return;
        }
        finish(/^HTTP\/1\.[01] (?:200|407)\b/.test(reply));
      }
    });
  });
}

export async function detectProtocol(endpoint, signal) {
  // An HTTPS proxy through a plain loopback tunnel cannot authenticate the
  // original proxy hostname. Never suppress certificate errors to enable it.
  const choices = endpoint.relayMode === 'system' ? ['socks5','http'] : ['socks5','http','https'];
  for (const protocol of choices) {
    if (await greeting(endpoint, protocol, signal)) return protocol;
  }
  throw new AppError('PROTOCOL_UNKNOWN', '未能识别节点协议，请检查节点是否有效，或在高级设置中指定协议。');
}

async function lookupTarget(hostname) {
  const results = await lookup(hostname, { all: true, order: 'ipv4first' });
  const entry = results.find(({ address }) => !/^(?:0\.|10\.|127\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|::|f[cd]|fe[89ab])/i.test(address));
  if (!entry) throw new AppError('DNS_FAILED', '本机未能解析网站地址。');
  return entry.address;
}

// The adapter always returns an upstream. Resolving the target locally only
// changes the CONNECT destination, not the browser's URL, SNI or TLS checks.
export async function personalRoute(node, endpoint, signal, resolve = lookupTarget) {
  const protocol = node.protocol === 'auto' ? await detectProtocol(endpoint, signal) : node.protocol;
  const upstreamProxyUrl = upstreamUrl({ ...endpoint, protocol });
  const route = {
    protocol,
    mode: node.mode,
    dnsMode: node.dnsMode === 'local' ? 'local' : 'proxy',
    autoDns: node.dnsMode === 'auto',
    onTunnelFailure({ response, customTag, head }) {
      // Chrome can make unrelated requests even before the first navigation.
      // Their proxy responses do not establish the result of the active trace.
      if (!customTag || customTag !== route.probeHost) return;
      if (response.statusCode === 407) {
        route.failure = new AppError('PROXY_AUTH_FAILED', '节点拒绝了认证，请核对用户名和密码。');
      } else if (response.statusCode === 403) {
        const reason = response.headers?.errormsg ?? bodyReason(head?.subarray(0, replyLimit).toString('latin1'));
        const denial = proxyForbidden(reason);
        if (denial.code === 'PROXY_SOURCE_RESTRICTED') route.failure = denial;
        // A single target or speculative CONNECT can be denied while the
        // browser still receives a valid trace on the same proxy.
        else route.deniedProbe = { hostname: customTag, error: denial };
      }
    },
    async prepare({ request, hostname, port, isHttp }) {
      if (signal?.aborted) throw cancelled();
      if (route.dnsMode === 'local' && !isIP(hostname.replace(/^\[|\]$/g, ''))) {
        const address = await resolve(hostname);
        if (signal?.aborted) throw cancelled();
        if (!isIP(address)) throw new AppError('DNS_FAILED', '本机未能解析网站地址。');
        const host = isIP(address) === 6 ? '[' + address + ']' : address;
        if (isHttp) {
          const url = new URL(request.url);
          url.hostname = host;
          request.url = url.href;
        } else {
          request.url = host + ':' + port;
        }
      }
      return { upstreamProxyUrl, customTag: hostname };
    },
    // This is the in-memory attempt, never the user's saved preferences.
    commit(country) { Object.assign(node, { protocol, dnsMode: route.dnsMode, exitCountry:country }); },
  };
  return route;
}
