import { AppError } from './errors.js';
import { findSubscriptionPlan } from '../public/subscription-plans.js';

export const proTiers = ['100', '200', '500'];

function invalid(message) {
  throw new AppError('INVALID_CHECKOUT', message);
}

function text(value, label, { optional = false, limit = 200 } = {}) {
  const result = typeof value === 'string' ? value.trim() : '';
  if ((!optional && !result) || result.length > limit || /[\x00-\x1f\x7f]/.test(result)) {
    invalid(`请检查${label}。`);
  }
  return result;
}

export function normalizeCheckout(input, now = new Date()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('请填写结账资料。');
  if (!findSubscriptionPlan(input.plan)?.checkout) invalid('请选择支持预填的个人付费套餐。');
  const card = normalizeCardDetails(input, now);
  const cvc = text(input.cvc, '安全码', { limit: 4 });
  if (!/^\d{3,4}$/.test(cvc)) invalid('安全码应为 3 或 4 位数字。');
  return { plan: input.plan, autoPay: false, ...card, cvc };
}

// Only reusable fields belong to a profile. The security code is per request.
export function normalizeCardDetails(input, now = new Date()) {
  const number = text(input.cardNumber, '信用卡号', { limit: 30 }).replace(/[\s-]/g, '');
  if (!/^\d{12,19}$/.test(number)) invalid('请检查信用卡号。');
  const sum = [...number].reverse().reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 ? 2 : 1);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  if (sum % 10 || /^0+$/.test(number)) invalid('请检查信用卡号。');
  const expiry = text(input.expiry, '有效期', { limit: 10 }).match(/^(\d{2})\s*\/?\s*(\d{2}|\d{4})$/);
  if (!expiry) invalid('有效期请填写 MM/YY，例如 12/29。');
  const month = Number(expiry[1]);
  const year = expiry[2].length === 2 ? 2000 + Number(expiry[2]) : Number(expiry[2]);
  if (month < 1 || month > 12 || year < now.getFullYear() || year > now.getFullYear() + 30 ||
      year === now.getFullYear() && month < now.getMonth() + 1) invalid('请检查信用卡有效期。');
  const billing = input.billing;
  if (!billing || typeof billing !== 'object' || Array.isArray(billing)) invalid('请填写账单地址。');
  const country = text(billing.country, '账单国家或地区', { limit: 2 }).toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) invalid('请选择账单国家或地区。');
  return {
    cardNumber: number,
    expiry: `${String(month).padStart(2, '0')}/${String(year).slice(-2)}`,
    billing: {
      name: text(billing.name, '持卡人姓名'),
      country,
      line1: text(billing.line1, '街道地址'),
      line2: text(billing.line2, '地址补充', { optional: true }),
      city: text(billing.city, '城市'),
      region: text(billing.region, '州或省', { optional: !['US', 'CA'].includes(country) }),
      postalCode: text(billing.postalCode, '邮政编码', { optional: !['US', 'CA', 'GB'].includes(country), limit: 20 }),
    },
  };
}
