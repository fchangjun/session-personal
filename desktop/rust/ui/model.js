// The agreed reference snapshot, not a live price feed. Blank quotes remain blank.
export const plans = [
  { id: 'free', name: 'Free' },
  { id: 'go', name: 'Go', us: ['$8', '¥53'] },
  { id: 'plus', name: 'Plus', ph: ['₱982.14', '¥104'], us: ['$20', '¥133'] },
  { id: '100', name: 'Pro 100', ph: ['₱5,794.64', '¥614'], us: ['$100', '¥667'] },
  { id: '200', name: 'Pro 200', ph: ['₱8,919.64', '¥944'], us: ['$200', '¥1,334'] },
  { id: '500', name: 'Pro 500', ph: ['₱29,008.93', '¥3,071'], us: ['$500', '¥3,336'] },
];
export const planName = id => plans.find(item => item.id === id)?.name || (id === 'pro' ? 'Pro' : '未确认');
export function defaultPlan(current, last) {
  if (last && last !== current && plans.some(p => p.id === last && p.us)) return last;
  return current && !['free', 'go'].includes(current) ? '' : 'plus';
}
export const addressKeys = ['name', 'country', 'line1', 'line2', 'city', 'region', 'postalCode'];
export const labels = { name: '持卡人姓名', country: '国家或地区', line1: '街道地址', line2: '地址补充', city: '城市', region: '州 / 省', postalCode: '邮编' };
const names = new Intl.DisplayNames(['en'], { type: 'region' });
export const countryName = code => /^[A-Z]{2}$/.test(code) ? names.of(code) : '';
export const countries = 'PH US CN HK TW JP SG MY GB CA AU DE FR IN KR TH VN ID NZ BR MX ES IT NL CH SE AE AT BE CZ DK FI GR HU IE IL IS NO PL PT RO SA TR UA ZA AR BD BG BH BN CL CO CR CY DO EE EG HR KE KW KZ LK LT LU LV MD MT NG OM PA PE PK PR PY QA RS SI SK SV UY AD AG AL AM AO AW AZ BA BB BF BI BJ BM BO BS BT BW BZ CD CF CG CI CM CV DJ DM DZ EC ET FJ FM GA GD GE GF GH GI GM GN GP GQ GT GU GW GY HN HT IM IQ JE JM JO KG KH KI KM KN LA LB LC LI LR LS MA MC ME MG MH MK ML MO MP MQ MR MU MV MW MZ NA NC NE NI NP PF PG PW RE RW SB SC SN SR ST SZ TD TG TN TO TT TZ UG UZ VA VC VU WS XK ZM ZW'.split(' ');
export function copyAddress(address, field) {
  const value = key => (key === 'country' ? countryName(address.country) : address[key] || '').trim();
  return field ? value(field) : addressKeys.map(value).filter(Boolean).join('\n');
}
export function completeNode(c, savedPassword) {
  return !!(c.host && Number.isInteger(c.port) && c.port > 0 && c.port < 65536 &&
    c.username.trim() && (c.password || savedPassword) && Number.isInteger(c.width) &&
    c.width >= 640 && c.width <= 3840 && Number.isInteger(c.height) && c.height >= 480 && c.height <= 2160);
}
export function completeCard(input, saved) {
  const b = input.billing;
  return !!((saved || (/^\d{12,19}$/.test(input.cardNumber.replace(/[\s-]/g, '')) &&
    !isExpired(input.expiry))) &&
    /^\d{3,4}$/.test(input.cvc) && b.name && b.country && b.line1 && b.city &&
    (!['US','CA'].includes(b.country) || b.region) && (!['US','CA','GB'].includes(b.country) || b.postalCode));
}
export function isExpired(expiry, now = new Date()) {
  const parts = /^(0[1-9]|1[0-2])\/(\d{2}|\d{4})$/.exec(expiry);
  if (!parts) return true;
  const year = Number(parts[2]) + (parts[2].length === 2 ? 2000 : 0);
  return year < now.getFullYear() || (year === now.getFullYear() && Number(parts[1]) < now.getMonth() + 1);
}
export function formatCard(value) {
  const digits = value.replace(/\D/g, '').slice(0,19);
  return digits.replace(/(\d{4})(?=\d)/g, '$1 ');
}
export function formatExpiry(value) {
  const digits = value.replace(/\D/g, '').slice(0,6);
  return digits.length > 2 ? digits.slice(0,2) + '/' + digits.slice(2) : digits;
}
