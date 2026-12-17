import { randomUUID } from 'node:crypto';
import { AppError } from './errors.js';
import { normalizeCardDetails } from './checkout-config.js';
import { findSubscriptionPlan } from '../public/subscription-plans.js';

export function detectCardBrand(digits) {
  if (/^4/.test(digits)) return 'Visa';
  if (/^(?:5[1-5]|2(?:2[2-9]|[3-6]\d|7[01]|720))/.test(digits)) return 'Mastercard';
  if (/^3[47]/.test(digits)) return 'Amex';
  if (/^6(?:011|5|4[4-9])/.test(digits)) return 'Discover';
  if (/^35(?:2[89]|[3-8]\d)/.test(digits)) return 'JCB';
  if (/^62/.test(digits)) return 'UnionPay';
  return 'Card';
}

function cleanText(value, label, { optional = false, limit = 200 } = {}) {
  const result = typeof value === 'string' ? value.trim() : '';
  if ((!optional && !result) || result.length > limit || /[\x00-\x1f\x7f]/.test(result)) {
    throw new AppError('INVALID_CARD_PROFILE', `请检查${label}。`);
  }
  return result;
}

// These strings also appear in lists and status responses. Catch obvious
// mis-pastes before saving, and protect older profiles when serializing them.
function containsSecret(value) {
  if (typeof value !== 'string') return false;
  const text = value.normalize('NFKC');
  return /(?:\d[\s-]*){12}/.test(text) ||
    /(?:cv[vc]2?|csc|安全码|校验码)\s*[:=#-]?\s*\d{3,4}/i.test(text) ||
    /(?:session|access)[_-]?token["']?\s*[:=]/i.test(text);
}

function sensitiveLabel(label) {
  return typeof label !== 'string' || containsSecret(label) || /^\d{3,4}$/.test(label.normalize('NFKC').trim());
}

// Read only verified legacy matches. Never carry over credential hashes.
function legacyEntry(input) {
  if (input?.verified !== true || input.source === 'manual') return [];
  const email = cleanText(input.email, '账号邮箱', { limit: 254 });
  const at = typeof input.at === 'string' ? Date.parse(input.at) : NaN;
  if (sensitiveLabel(email) || !Number.isFinite(at)) return [];
  const plan = typeof input.plan === 'string' ? input.plan.trim().toLowerCase() : '';
  return [{ email, verified: true, plan: plan === 'pro' || findSubscriptionPlan(plan) ? plan : '',
    at: new Date(at).toISOString() }];
}

export function normalizeCardProfile(input) {
  const { cardNumber, expiry, billing } = normalizeCardDetails(input);
  if (Object.values(billing).some(containsSecret)) {
    throw new AppError('INVALID_CARD_PROFILE', '请勿在账单地址中填写完整卡号、安全码或登录凭据。');
  }
  return { id: randomUUID(), cardNumber, expiry, billing,
    brand: detectCardBrand(cardNumber), last4: cardNumber.slice(-4) };
}

// Expired legacy cards remain visible for reviewing previous records.
export function normalizeStoredCard(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('Invalid card record');
  if (typeof record.id !== 'string' || !/^[a-f0-9-]{36}$/.test(record.id)) throw new Error('Invalid card id');
  const digits = typeof record.cardNumber === 'string' ? record.cardNumber.replace(/[\s-]/g, '') : '';
  if (!/^\d{12,19}$/.test(digits)) throw new Error('Invalid stored card digits');
  if (typeof record.expiry !== 'string' || !/^(0[1-9]|1[0-2])\/\d{2}$/.test(record.expiry)) throw new Error('Invalid stored expiry');
  const billing = record.billing;
  if (!billing || typeof billing !== 'object' || Array.isArray(billing)) throw new Error('Invalid stored billing');
  const brand = detectCardBrand(digits);
  const last4 = digits.slice(-4);
  const recharges = Array.isArray(record.recharges)
    ? record.recharges.flatMap(entry => {
      try { return legacyEntry(entry); } catch { return []; }
    }).slice(0, 500)
    : [];
  return {
    id: record.id,
    brand,
    last4,
    cardNumber: digits,
    expiry: record.expiry,
    billing: {
      name: cleanText(billing.name, '持卡人姓名'),
      country: cleanText(billing.country, '国家', { limit: 2 }).toUpperCase(),
      line1: cleanText(billing.line1, '街道地址'),
      line2: cleanText(billing.line2 ?? '', '地址补充', { optional: true }),
      city: cleanText(billing.city, '城市'),
      region: cleanText(billing.region ?? '', '州或省', { optional: true }),
      postalCode: cleanText(billing.postalCode ?? '', '邮政编码', { optional: true, limit: 20 }),
    },
    recharges,
  };
}

export function publicCardProfile({ id, brand, last4, expiry, billing, recharges }) {
  return {
    id, brand, last4, expiry, recharges,
    billing: Object.fromEntries(Object.entries(billing)
      .map(([key, value]) => [key, containsSecret(value) ? '' : value])),
  };
}
