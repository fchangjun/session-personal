//! Login and identity checks. Authentication is decided by the official
//! same-origin session endpoint, never by a pasted email or a visible profile.
use super::*;

const SITE: &str = "https://chatgpt.com/";
const SETTINGS: &str = "https://chatgpt.com/settings/account";
const CHUNK: usize = 3933;

pub fn validate_token(input: &str) -> Result<String, Value> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err(issue(
            "TOKEN_REQUIRED",
            "请粘贴 sessionToken 或完整会话 JSON。",
        ));
    }
    let data;
    let mut token = raw;
    if raw.starts_with('{') {
        data = serde_json::from_str::<Value>(raw)
            .map_err(|_| issue("INVALID_JSON", "JSON 格式不正确，请复制完整内容。"))?;
        token = data["sessionToken"]
            .as_str()
            .or_else(|| data["session_token"].as_str())
            .unwrap_or_default();
        if token.is_empty() && data["accessToken"].is_string() {
            return Err(issue(
                "ACCESS_TOKEN_ONLY",
                "请重新复制包含 sessionToken 的完整会话。",
            ));
        }
    }
    if token.is_empty()
        || token.len() > 65536
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._~+/=-".contains(&b))
    {
        return Err(issue(
            "INVALID_TOKEN",
            "请核对 sessionToken 是否完整、是否包含多余字符。",
        ));
    }
    Ok(token.into())
}

pub(super) fn cookies(token: &str) -> Vec<Value> {
    // Match the site's chunk size and domain so a refresh replaces every
    // chunk instead of leaving duplicate host-only cookies behind.
    token
        .as_bytes()
        .chunks(CHUNK)
        .enumerate()
        .map(|(i, chunk)| {
            let suffix = if token.len() > CHUNK {
                format!(".{i}")
            } else {
                String::new()
            };
            json!({"name":format!("__Secure-next-auth.session-token{suffix}"),
            "value":String::from_utf8_lossy(chunk),"domain":".chatgpt.com","path":"/",
            "secure":true,"httpOnly":true,"sameSite":"Lax"})
        })
        .collect()
}
fn hosted(url: &str) -> bool {
    url.starts_with("https://pay.openai.com/c/pay/")
        || url.starts_with("https://checkout.stripe.com/c/pay/")
}
fn pending() -> Value {
    json!({"kind":"account-pending","reason":"settings-unavailable"})
}
fn attention() -> Value {
    json!({"kind":"attention"})
}

// Reduce the response inside the browser. No raw session body, access token,
// challenge body, HTML, headers or upstream error can reach the desktop.
const SESSION: &str = r#"(async()=>{
    if (location.origin !== 'https://chatgpt.com' || top !== self) return {kind:'attention'};
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const r = await fetch('/api/auth/session', {credentials:'same-origin',cache:'no-store',signal:controller.signal,redirect:'manual'});
        if (r.type==='opaqueredirect'||r.redirected||r.status===403||r.status===429||r.headers.get('cf-mitigated')==='challenge') return {kind:'attention'};
        if (r.status===401) return {kind:'invalid',reason:'unauthorized'};
        if (!r.ok) return {kind:'network'};
        if (!r.headers.get('content-type')?.includes('json')) return {kind:'attention'};
        const data=await r.json();
        if (data?.error) return {kind:'invalid',reason:'session-error'};
        if (!data?.user||typeof data.user!=='object'||Array.isArray(data.user)) return {kind:'invalid',reason:'no-user'};
        if (typeof data.accessToken!=='string'||!data.accessToken.trim()) return {kind:'invalid',reason:'incomplete'};
        const plan=[data.account?.plan_type,data.account?.planType,data.user.plan,data.plan]
          .find(v => typeof v==='string' && /^(?:free|go|plus|pro(?:[ _-]?(?:100|200|500))?)$/i.test(v));
        const email=typeof data.user.email==='string'?data.user.email.trim():'';
        return {kind:'authenticated',account:{
           email:email.length<=254&&/^[^\s@]+@[^\s@]+$/.test(email)?email:'',
           plan:plan?plan.toLowerCase().replace(/^pro[ _-]?(?=\d)/,''):null}};
    } catch {return {kind:'network'};}
    finally {clearTimeout(timer);}
})()"#;

// These DOM-only checks run in an isolated execution context. A sign-in
// prompt takes precedence over an email rendered behind it.
const SETTINGS_STATE: &str = r#"function accountPageState({ url, readEmail = false }) {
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
}"#;
const SAFE_TO_LEAVE: &str = r#"function canNavigateInPlace(url) {
  if (window.top !== window || (location.href !== url && location.href !== new URL(url).origin + '/')) return false;
  if (document.querySelector('dialog[open],[role="dialog"],[role="alertdialog"],input[type="password"]')) return false;
  for (const field of document.querySelectorAll('textarea,input:is(:not([type]),[type="text"],[type="search"],[type="file"]),[contenteditable="true"]')) {
    if (field.type === 'file' ? field.files?.length : (field.value ?? field.textContent).trim()) return false;
  }
  return location.href === url || [...document.querySelectorAll('button,[role="button"]')].some(button =>
    button.getClientRects().length && (button.dataset.testid === 'accounts-profile-button' ||
      /^(打开个人资料菜单|開啟個人檔案選單|Open profile menu)$/i.test(button.getAttribute('aria-label'))));
}"#;

impl Browser {
    pub fn login(&mut self, input: &str) -> Reply {
        let token = validate_token(input)?;
        let page = self
            .pages()?
            .into_iter()
            .find(|p| p.url == "about:blank")
            .ok_or_else(closed)?;
        self.command(
            None,
            "Browser.setCookies",
            json!({"cookies":cookies(&token)}),
        )?;
        drop(token);
        let response = self.load_page(&page, SITE, Duration::from_secs(45))?;
        if response.challenged || matches!(response.status, 403 | 429) {
            return Ok(attention());
        }
        self.verify()
    }

    fn read_session(&mut self, page: &Page) -> Reply {
        let frame = self.main_frame(page)?;
        if !frame.url.starts_with(SITE) {
            return Ok(attention());
        }
        let session = self.evaluate(&frame, SESSION)?;
        if session["kind"] == "network" {
            return Err(issue(
                "SESSION_NETWORK_ERROR",
                "无法读取官网会话，请检查网络后重试。",
            ));
        }
        if session["kind"] == "authenticated" && session["account"]["email"] == "" {
            return self.settings(page);
        }
        Ok(session)
    }

    pub fn verify(&mut self) -> Reply {
        let pages = self.pages()?;
        if pages.is_empty() {
            return Err(closed());
        }
        for page in &pages {
            if (page.url.starts_with(SITE) || hosted(&page.url)) && self.challenge(page)? {
                self.bring(page)?;
                return Ok(attention());
            }
        }
        if let Some(page) = pages.iter().find(|p| p.url.starts_with(SITE)) {
            return self.read_session(page);
        }
        if !pages.iter().any(|p| hosted(&p.url)) {
            return Ok(attention());
        }
        // A hosted checkout must never receive a session request. Recover a
        // temporary official tab and leave it open only for manual checks.
        let page = self.new_page()?;
        let result = (|| {
            let nav = self.load_page(&page, SITE, Duration::from_secs(15))?;
            if nav.challenged || self.challenge(&page)? {
                return Ok(attention());
            }
            let mut current = page.clone();
            current.url = self.main_frame(&page)?.url;
            self.read_session(&current)
        })();
        if !result
            .as_ref()
            .is_ok_and(|r| r["kind"] == "attention" || r["reason"] == "signin-required")
        {
            let _ = self.close_page(&page);
        }
        result
    }

    pub(super) fn settings_state(&mut self, page: &Page, read_email: bool) -> Reply {
        let frame = self.main_frame(page)?;
        let script = format!(
            "({SETTINGS_STATE})({{url:{},readEmail:{read_email}}})",
            json!(SETTINGS)
        );
        self.evaluate(&frame, &script)
    }

    fn settings(&mut self, original: &Page) -> Reply {
        for candidate in self.pages()? {
            if candidate.url.starts_with(SITE)
                || candidate.url.starts_with("https://auth.openai.com/")
            {
                let prompt = self.settings_state(&candidate, false)?;
                if prompt.is_object() {
                    self.bring(&candidate)?;
                    return Ok(prompt);
                }
            }
        }
        let frame = self.main_frame(original)?;
        if frame.url != original.url {
            return Ok(pending());
        }
        let safe =
            self.evaluate(&frame, &format!("({SAFE_TO_LEAVE})({})", json!(SETTINGS)))? == true;
        let page = if safe {
            original.clone()
        } else {
            self.new_page()?
        };
        let result = self.settings_in(&page, original, !safe);
        if !safe
            && !result
                .as_ref()
                .is_ok_and(|r| r["kind"] == "attention" || r["reason"] == "signin-required")
        {
            let _ = self.close_page(&page);
        }
        result.or_else(|e| {
            if e["code"] == "CANCELLED" || e["code"] == "BROWSER_CLOSED" {
                Err(e)
            } else {
                Ok(pending())
            }
        })
    }

    fn settings_in(&mut self, page: &Page, original: &Page, temporary: bool) -> Reply {
        let timeout = Duration::from_secs(15);
        let deadline = Instant::now() + timeout;
        let nav = self.load_page(page, SETTINGS, timeout)?;
        if nav.status == 401 {
            return Ok(json!({"kind":"invalid","reason":"unauthorized"}));
        }
        if nav.challenged || matches!(nav.status, 403 | 429) {
            return Ok(attention());
        }
        while Instant::now() < deadline {
            if self.challenge(page)? {
                return Ok(attention());
            }
            let result = self.settings_state(page, true)?;
            if result["reason"] == "signin-required" {
                return Ok(result);
            }
            let frame = self.main_frame(page)?;
            if nav.status != 200
                || nav.redirected
                || nav.url != SETTINGS
                || nav.mime != "text/html"
                || frame.url != SETTINGS
                || frame.loader != nav.loader
            {
                return Ok(pending());
            }
            if result["kind"] == "authenticated" {
                if temporary && self.main_frame(original)?.url != original.url {
                    return Ok(pending());
                }
                return Ok(result);
            }
            thread::sleep(Duration::from_millis(150));
        }
        Ok(pending())
    }
}
