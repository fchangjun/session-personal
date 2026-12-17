import { isIP } from 'node:net';
import { AppError } from './errors.js';
import { inspectSessionInput } from '../public/session-input.js';

export function parseSessionInput(input) {
  const { token, error } = inspectSessionInput(input);
  if (error) throw new AppError(error.code, error.message);
  return token;
}

// NextAuth splits cookies above 4096 - 163 bytes. Use the same chunk size
// so the site's own refresh overwrites every chunk by name.
export const SESSION_CHUNK_SIZE = 3933;

export function sessionCookies(token, origin = 'https://chatgpt.com') {
  const chunks = token.match(new RegExp(`.{1,${SESSION_CHUNK_SIZE}}`, 'g'));
  const { hostname } = new URL(origin);
  // ChatGPT refreshes the session as `Domain=.chatgpt.com` cookies. A
  // host-only copy would coexist with them under the same names, so the
  // server receives two sets of chunks, rebuilds a corrupt token and
  // returns an empty session. Write to the site's domain instead. Local
  // test hosts (IP / localhost) cannot carry a Domain attribute.
  const scope = isIP(hostname) || hostname === 'localhost' || !hostname.includes('.')
    ? { url: `${origin}/` }
    : { domain: `.${hostname}`, path: '/' };
  return chunks.map((value, index) => ({
    name: `__Secure-next-auth.session-token${chunks.length === 1 ? '' : `.${index}`}`,
    value,
    ...scope,
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
  }));
}
