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
  if (typeof raw !== 'string') return null;
  const source = raw.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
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
  let rest = chosenCard
    ? `${source.slice(0, chosenCard.start)} | ${source.slice(chosenCard.end)}`
    : source;

  // 2. Locate expiry (MM/YY, MM/YYYY, or pipe/space separated MM + YY/YYYY).
  let expiry = '';
  const slashExpiry = /(?:^|[^\d/])(0[1-9]|1[0-2])\s*\/\s*(20\d{2}|\d{2})(?!\d)/.exec(rest);
  if (slashExpiry) {
    expiry = `${slashExpiry[1]}/${slashExpiry[2].slice(-2)}`;
    rest = `${rest.slice(0, slashExpiry.index)} | ${rest.slice(slashExpiry.index + slashExpiry[0].length)}`;
  } else {
    const splitExpiry = /(?:^|[|,\s：:])(0[1-9]|1[0-2])\s*[|,\s/]\s*(20[2-5]\d|[2-5]\d)(?=$|[|,\s])/.exec(rest);
    if (splitExpiry) {
      expiry = `${splitExpiry[1]}/${splitExpiry[2].slice(-2)}`;
      rest = `${rest.slice(0, splitExpiry.index)} | ${rest.slice(splitExpiry.index + splitExpiry[0].length)}`;
    }
  }

  // 3. Locate CVC (3 or 4 standalone digits).
  let cvc = '';
  const isAmex = chosenCard && /^3[47]/.test(chosenCard.digits);
  const labeledCvc = /(?:cvc|cvv|cvv2|csc|安全码|校验码)\s*[:：]?\s*(\d{3,4})(?!\d)/i.exec(rest);
  if (labeledCvc) {
    cvc = labeledCvc[1];
    rest = `${rest.slice(0, labeledCvc.index)} | ${rest.slice(labeledCvc.index + labeledCvc[0].length)}`;
  } else {
    const tokens = [...rest.matchAll(/(?<!\d)(\d{3,4})(?!\d)/g)]
      .filter(match => !/^20[2-5]\d$/.test(match[1]));
    const preferred = tokens.find(match => match[1].length === (isAmex ? 4 : 3)) || tokens[0];
    if (preferred) {
      cvc = preferred[1];
      rest = `${rest.slice(0, preferred.index)} | ${rest.slice(preferred.index + preferred[0].length)}`;
    }
  }

  // 4. Optional cardholder name (Latin name tokens after stripping field labels).
  const cleanedName = rest
    .replace(/\b(?:card\s*number|card|number|exp(?:iry|iration)?(?:\s*date)?|valid\s*thru|cvc|cvv|cvv2|csc|name|cardholder|holder)\b/gi, ' ')
    .replace(/(?:信用卡号|银行卡号|卡号|有效期|到期日|到期|安全码|校验码|持卡人姓名|持卡人|姓名)/g, ' ')
    .replace(/[|,/:：;；]+/g, ' ')
    .trim();
  const nameMatch = /([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*)+)/.exec(cleanedName);
  const billingName = nameMatch ? nameMatch[1].replace(/\s+/g, ' ').trim().slice(0, 200) : '';

  if (!chosenCard && !expiry && !cvc) return null;
  return {
    cardNumber: chosenCard ? formatCardDigits(chosenCard.digits) : '',
    expiry,
    cvc,
    billingName,
  };
}
