use super::*;
use std::net::IpAddr;

#[derive(Default)]
pub(super) struct Navigation {
    pub loader: String,
    pub url: String,
    pub status: u16,
    pub mime: String,
    pub redirected: bool,
    pub challenged: bool,
}

pub(super) fn navigation_error() -> Value {
    issue("SITE_UNREACHABLE", "无法打开官网，请检查网络后重试。")
}
fn parse_trace(text: &str) -> Option<Value> {
    let mut ips = text.lines().filter_map(|l| l.strip_prefix("ip="));
    let ip = ips.next()?.parse::<IpAddr>().ok()?;
    // An HTTPS trace with one IP is sufficient. Countries are
    // neither a condition for access nor part of the application state.
    ips.next()
        .is_none()
        .then(|| json!({"exitIp":ip.to_string()}))
}
impl Browser {
    pub(super) fn load_page(
        &mut self,
        page: &Page,
        url: &str,
        timeout: Duration,
    ) -> Result<Navigation, Value> {
        self.load_document(page, Some(url), timeout)
    }

    fn navigate_or_reload(&mut self, page: &Page, url: Option<&str>) -> Reply {
        let nav = self.load_document(page, url, Duration::from_secs(45))?;
        if nav.challenged {
            return Err(issue(
                "VERIFICATION_REQUIRED",
                "请在 Camoufox 中完成网站验证，然后重新检查登录。",
            ));
        }
        Ok(json!({"status":nav.status}))
    }

    pub fn navigate(&mut self, page: &Page, url: &str) -> Reply {
        self.navigate_or_reload(page, Some(url))
    }
    pub fn reload(&mut self, page: &Page) -> Reply {
        self.navigate_or_reload(page, None)
    }
    pub fn trace(&mut self) -> Reply {
        let mut page = self.pages()?.into_iter().next().ok_or_else(closed)?;
        for (index, url) in [
            "https://www.cloudflare.com/cdn-cgi/trace",
            "https://chatgpt.com/cdn-cgi/trace",
        ]
        .into_iter()
        .enumerate()
        {
            if index > 0 {
                let previous = page;
                page = self.new_page()?;
                let _ = self.close_page(&previous);
            }
            let response = match self.load_page(&page, url, Duration::from_secs(8)) {
                Ok(response) => response,
                Err(e)
                    if matches!(
                        e["code"].as_str(),
                        Some("CANCELLED" | "PROXY_CERTIFICATE" | "BROWSER_CLOSED")
                    ) =>
                {
                    return Err(e)
                }
                Err(_) => continue,
            };
            if response.url != url
                || response.redirected
                || response.status != 200
                || response.mime != "text/plain"
                || response.challenged
            {
                continue;
            }
            let frame = self.main_frame(&page)?;
            if frame.url != url || frame.loader != response.loader {
                continue;
            }
            let body = self.evaluate(&frame, "document.body.innerText.slice(0,8192)")?;
            if let Some(result) = body.as_str().and_then(parse_trace) {
                return Ok(result);
            }
        }
        Err(issue(
            "PROXY_CHECK_FAILED",
            "未能通过节点验证出口，请检查节点是否有效后重试。",
        ))
    }
    pub fn challenge(&mut self, page: &Page) -> Result<bool, Value> {
        let frame = self.main_frame(page)?;
        self.evaluate(&frame,r#"(() => {
            if (/just a moment|checking your browser|verify you are human|请稍候/i.test(document.title) ||
                document.querySelector('#challenge-running,#challenge-stage')) return true;
            return [...document.querySelectorAll('iframe[src*="challenges.cloudflare.com"]')].some(frame => {
                if (frame.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
                const rect = frame.getBoundingClientRect();
                if (rect.width < 10 || rect.height < 10) return false;
                for (let current = frame; current; current = current.parentElement) {
                    const style = getComputedStyle(current);
                    if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') return false;
                }
                return true;
            });
        })()"#)?.as_bool().ok_or_else(interrupted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trace_uses_one_ip_and_ignores_location() {
        for extra in ["loc=US", "loc=PH", "loc=BR", "loc=ZZ", ""] {
            assert_eq!(
                parse_trace(&format!("ip=2001:db8::1\r\n{extra}\r\n")).unwrap(),
                json!({"exitIp":"2001:db8::1"})
            );
        }
        for invalid in [
            "ip=invalid\nloc=JP",
            "ip=203.0.113.1\nip=203.0.113.2",
            "loc=US",
            "",
        ] {
            assert!(parse_trace(invalid).is_none());
        }
    }
}
