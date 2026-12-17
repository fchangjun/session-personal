import { inspectSessionInput } from './session-input.js';

// Pure client/server helper to extract non-sensitive account email hints and a SHA-256 token digest
// from pasted ChatGPT session JSON or JWT/opaque session tokens, so the UI can prioritize the card
// previously used to recharge that account without sending the raw token over the network while typing.

function decodeJwtPayload(jwt) {
  if (typeof jwt !== 'string') return null;
  const parts = jwt.trim().split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const json = typeof atob === 'function'
      ? decodeURIComponent(Array.from(atob(padded), ch => `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`).join(''))
      : Buffer.from(padded, 'base64').toString('utf8');
    const payload = JSON.parse(json);
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

function emailFromJwt(jwt) {
  const payload = decodeJwtPayload(jwt);
  if (!payload) return '';
  const direct = payload.email || payload?.['https://api.openai.com/profile']?.email || payload?.user?.email;
  return typeof direct === 'string' && direct.includes('@') ? direct.trim() : '';
}

export function extractTokenPreview(raw) {
  const { token, data, error } = inspectSessionInput(raw);
  if (error) return { email: '', sessionToken: '', error };
  const rawEmail = data?.user?.email ?? data?.account?.email ?? data?.email ?? '';
  const email = (typeof rawEmail === 'string' && rawEmail.includes('@') ? rawEmail.trim() : '') ||
    emailFromJwt(data?.accessToken) || emailFromJwt(token);
  return { email, sessionToken: token };
}

export async function sha256HexBrowser(text) {
  if (!text || !globalThis.crypto?.subtle) return '';
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
