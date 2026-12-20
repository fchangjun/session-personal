// Pure client-side helper to split pasted virtual-card text into card fields.
// Input and output stay in memory and are never persisted or sent to any endpoint.

export function passesLuhn(digits) {
  if (!/^\d{12,19}$/.test(digits) || /^0+$/.test(digits)) return false;
  const sum = [...digits].reverse().reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 ? 2 : 1);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return sum % 10 === 0;
}

function formatCardDigits(digits) {
  if (/^3[47]\d{13}$/.test(digits)) {
    return `${digits.slice(0, 4)} ${digits.slice(4, 10)} ${digits.slice(10)}`;
  }
  return digits.replace(/(\d{4})(?=\d)/g, '$1 ');
}

export function parseCardText(raw) {
  if (typeof raw !== 'string' || raw.length > 600) return null;
  const source = raw.normalize('NFKC').replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!source || source.length > 600) return null;

  // Match complete common number formats first. A greedy run of up to 19
  // digits can otherwise absorb the month or security code after a space.
  const cardPattern = /(?<!\d)(?:\d{12,19}|\d{4}[ -]\d{6}[ -]\d{5}|(?:\d{4}[ -]){3}\d{4}|(?:\d[ -]?){11,18}\d)(?!\d)/g;
  let chosenCard = null;
  for (const match of source.matchAll(cardPattern)) {
    // Never mix a number from one card with the expiry or code of another.
    if (chosenCard) return null;
    const digits = match[0].replace(/\D/g, '');
    chosenCard = { digits, start: match.index, end: match.index + match[0].length };
  }
  if (!chosenCard) return null;
  let rest = source.slice(0, chosenCard.start) + ' | ' + source.slice(chosenCard.end);
  const remove = m => { rest = rest.slice(0,m.index) + ' | ' + rest.slice(m.index + m[0].length); };

  let expiry = '', cvc = '', billingName = '';
  const date = /(?:^|[^\d/])(0[1-9]|1[0-2])\s*[/|,\s]\s*(20\d{2}|\d{2})(?!\d)/.exec(rest);
  if (date) {
    expiry = date[1] + '/' + date[2].slice(-2);
    remove(date);
  }
  // Accept an explicit label. Without one, only accept a single isolated
  // code following an expiry. A street number must never become a CVC.
  const labeled = /(?:cvc2?|cvv2?|csc|安全码|校验码)\s*:?\s*(\d{3,4})(?!\d)/i.exec(rest);
  if (labeled) {
    cvc = labeled[1];
    remove(labeled);
  }
  const holder = /(?:\b(?:card\s*holder(?:\s*name)?|name)\b|持卡人姓名|持卡人|姓名)\s*:?\s*([\p{L}.'-]+(?: +[\p{L}.'-]+)*)(?=\s*[,|;]|$)/iu.exec(rest);
  if (holder && holder[1].length <= 120) {
    billingName = holder[1];
    remove(holder);
  }
  const remaining = rest
    .replace(/\b(?:card\s*number|card|number|exp(?:iry|iration)?(?:\s*date)?|valid\s*thru)\b/gi, ' ')
    .replace(/(?:信用卡号|银行卡号|卡号|有效期|到期日|到期)/g, ' ')
    .replace(/[|,/:;；]+/g, ' ').trim();
  if (expiry && !cvc && /^\d{3,4}$/.test(remaining)) cvc = remaining;
  // With no slash, MMYY is only unambiguous alongside a separate code.
  if (!expiry) {
    const pair = /^(0[1-9]|1[0-2])(\d{2})\s+(\d{3,4})$/.exec(remaining);
    if (pair && !cvc) {
      expiry = pair[1] + '/' + pair[2];
      cvc = pair[3];
    }
  }
  return {cardNumber:formatCardDigits(chosenCard.digits),expiry,cvc,billingName};
}
