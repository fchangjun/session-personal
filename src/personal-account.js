// Runs in Chrome. A sign-in prompt takes precedence over a stale email
// behind it. Never return the prompt text, a redirect URL or form contents.
export function accountPageState({ url, readEmail = false }) {
  if (window.top !== window) return false;
  const origin = new URL(url).origin;
  const login = { kind:'account-pending', reason:'signin-required' };
  if (origin === 'https://chatgpt.com' && location.origin === 'https://auth.openai.com' &&
      /^\/(?:log-in|login|sign-in)(?:\/|$)/.test(location.pathname)) return login;
  if (location.origin !== origin) return false;
  if (/^\/(?:auth\/)?(?:login|log-in|signin|sign-in)\/?$/.test(location.pathname)) return login;
  if (location.pathname !== '/' && location.pathname !== '/settings/account') return false;
  const visible = el => {
    if (!el || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    for (let parent = el; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.visibility !== 'visible' || style.opacity === '0') return false;
    }
    return true;
  };
  const controls = document.querySelectorAll(
    '[data-testid="login-button"], :is(dialog,[role="dialog"],[role="alertdialog"]) :is(h1,h2,button,[role="button"]), main h1'
  );
  for (const control of controls) {
    if (visible(control) && (control.dataset.testid === 'login-button' ||
        /^(?:(?:请|請)?(?:重新)?(?:登录|登入)|(?:log|sign) in(?: again)?(?: to ChatGPT)?)$/i.test(control.innerText?.trim()))) return login;
  }
  if (!readEmail || location.href !== url) return false;
  const main = [...document.querySelectorAll('main')].filter(visible);
  if (main.length !== 1) return false;
  const headings = [...main[0].querySelectorAll('h1')].filter(visible);
  if (headings.length !== 1 || !/^(账户|账号|帳戶|帳號|account)$/i.test(headings[0].innerText.trim())) return false;

  const buttons = [...main[0].querySelectorAll('button[aria-label*="@"]')].filter(visible);
  const matches = [];
  for (const button of buttons) {
    const value = button.previousElementSibling;
    const field = button.parentElement;
    const label = field.previousElementSibling;
    if (!visible(label) || !/^(电子邮箱|电子邮件地址|邮箱|邮箱地址|電子郵件|電子郵件地址|電子信箱|電郵地址|e-?mail(?: address)?)$/i
      .test(label.innerText.trim().split('\n')[0].trim())) continue;
    // The displayed address and the labelled control must agree. Never
    // activate the button or accept an editable, masked or ambiguous value.
    if (!visible(value) || value.tagName !== 'SPAN' || value.isContentEditable ||
        value.querySelector('input,textarea,[contenteditable]')) return false;
    const email = value.innerText.trim();
    if (email.length > 254 || !/^[^\s@:：*•…<>]+@[^\s@:：*•…<>]+\.[^\s@:：*•…<>]+$/u.test(email) ||
        email.includes('..') || field.innerText.trim() !== email ||
        button.getAttribute('aria-label').split(/[:：]/).at(-1).trim() !== email) return false;
    matches.push(email);
  }
  return matches.length === 1 ? { kind:'authenticated', account:{email:matches[0],source:'settings'} } : false;
}

// Prefer the original, untouched home tab so the site keeps its tab-local
// state. A visible profile is only a navigation cue, never an identity.
function canNavigateInPlace(url) {
  if (window.top !== window || (location.href !== url && location.href !== new URL(url).origin + '/')) return false;
  if (document.querySelector('dialog[open],[role="dialog"],[role="alertdialog"],input[type="password"]')) return false;
  for (const field of document.querySelectorAll('textarea,input:is(:not([type]),[type="text"],[type="search"],[type="file"]),[contenteditable="true"]')) {
    if (field.type === 'file' ? field.files?.length : (field.value ?? field.textContent).trim()) return false;
  }
  return location.href === url || [...document.querySelectorAll('button,[role="button"]')].some(button =>
    button.getClientRects().length && (button.dataset.testid === 'accounts-profile-button' ||
      /^(打开个人资料菜单|開啟個人檔案選單|Open profile menu)$/i.test(button.getAttribute('aria-label'))));
}

// Recheck the document on every attempt, including before prefill. A previous
// render, even in the same tab, cannot establish the current account.
export async function verifyAccountSettings(context, runtime) {
  const url = new URL('/settings/account', runtime.origin).href;
  const pending = { kind:'account-pending', reason:'settings-unavailable' };
  const openPages = context.pages().filter(p => !p.isClosed());
  const original = openPages.find(p => p.url().startsWith(runtime.origin + '/'));
  const hasHostedCheckout = openPages.some(p => /^https:\/\/(?:pay\.openai\.com|checkout\.stripe\.com)\/c\/pay\//.test(p.url()));
  if (!original && !hasHostedCheckout) return pending;
  const originalUrl = original?.url() ?? '';
  const deadline = Date.now() + Math.min(15000, runtime.timeout);
  const remaining = () => Math.max(1, deadline - Date.now());
  let page, temporary = false, keepForVerification = false;
  const signInPrompt = async candidate => {
    const href = candidate.url();
    if (!href.startsWith(runtime.origin + '/') &&
        !(runtime.origin === 'https://chatgpt.com' && href.startsWith('https://auth.openai.com/'))) return false;
    return candidate.evaluate(accountPageState, {url}).catch(() => false);
  };
  try {
    for (const candidate of context.pages()) {
      const prompt = await signInPrompt(candidate);
      if (prompt) return prompt;
    }
    if (original && original.url() !== originalUrl) return pending;
    temporary = !original || !await original.evaluate(canNavigateInPlace, url);
    if (original && original.url() !== originalUrl) return pending;
    page = temporary ? await context.newPage() : original;
    const response = await page.goto(url, { waitUntil:'domcontentloaded', timeout:remaining() });
    if (!response) return pending;
    if (response.status() === 401) return { kind:'invalid', reason:'unauthorized' };
    if (await response.headerValue('cf-mitigated') === 'challenge' || await runtime.hasChallenge(page)) {
      keepForVerification = new URL(page.url()).origin === runtime.origin;
      return { kind:'attention' };
    }
    if ([403,429].includes(response.status())) return { kind:'attention' };
    const prompt = await signInPrompt(page);
    if (prompt) {
      keepForVerification = true;
      return prompt;
    }
    if (!response.ok() || response.request().redirectedFrom() || response.url() !== url || page.url() !== url ||
        !response.headers()['content-type']?.includes('text/html')) return pending;
    const handle = await page.waitForFunction(accountPageState, { url, readEmail:true }, { polling:150, timeout:remaining() });
    const result = await handle.jsonValue();
    await handle.dispose();
    if (await runtime.hasChallenge(page)) {
      keepForVerification = page.url().startsWith(runtime.origin + '/');
      return { kind:'attention' };
    }
    if (result.reason === 'signin-required') {
      keepForVerification = true;
      return result;
    }
    if (page.url() !== url || (original && original.isClosed()) || (temporary && original && original.url() !== originalUrl)) return pending;
    return result;
  } catch {
    // Page errors can contain the account address and navigation details.
    if (page && !page.isClosed() && await runtime.hasChallenge(page)) {
      keepForVerification = page.url().startsWith(runtime.origin + '/');
      return { kind:'attention' };
    }
    const prompt = page && !page.isClosed() && await signInPrompt(page);
    if (prompt) keepForVerification = true;
    return prompt || pending;
  } finally {
    if (temporary && page && !keepForVerification) await page.close().catch(() => {});
  }
}
