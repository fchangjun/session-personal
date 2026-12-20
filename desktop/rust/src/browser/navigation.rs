use super::*;
use std::net::IpAddr;

#[derive(Default)]
pub(super) struct Navigation {
    session: String,
    frame: String,
    pub loader: String,
    pub url: String,
    pub status: u16,
    pub mime: String,
    pub redirected: bool,
    pub challenged: bool,
    ready: Option<String>,
}

impl Navigation {
    pub(super) fn update(&mut self, session: &str, method: &str, params: &Value) {
        if session != self.session || params["frameId"] != self.frame {
            return;
        }
        match method {
            "Network.requestWillBeSent" if params["type"] == "Document" => {
                self.redirected |= params["redirectResponse"].is_object();
            }
            "Network.responseReceived" if params["type"] == "Document" => {
                let response = &params["response"];
                self.loader = params["loaderId"].as_str().unwrap_or_default().to_owned();
                self.url = response["url"].as_str().unwrap_or_default().to_owned();
                self.status = response["status"].as_f64().unwrap_or_default() as u16;
                self.mime = response["mimeType"].as_str().unwrap_or_default().to_owned();
                self.challenged = response["headers"].as_object().is_some_and(|headers| {
                    headers.iter().any(|(name, val)| {
                        name.eq_ignore_ascii_case("cf-mitigated") && val == "challenge"
                    })
                });
            }
            "Page.lifecycleEvent" if params["name"] == "DOMContentLoaded" => {
                self.ready = params["loaderId"].as_str().map(str::to_owned);
            }
            _ => {}
        }
    }
}

fn navigation_error() -> Value {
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
        let session_id = self.attach(&page.id)?;
        let session = Some(session_id.as_str());
        let deadline = Instant::now() + timeout;
        let tree = self.until(session, "Page.getFrameTree", json!({}), deadline)?;
        let frame_id = tree["frameTree"]["frame"]["id"]
            .as_str()
            .unwrap_or(&page.id)
            .to_owned();
        self.until(session, "Page.enable", json!({}), deadline)?;
        self.until(
            session,
            "Page.setLifecycleEventsEnabled",
            json!({"enabled":true}),
            deadline,
        )?;
        self.until(session, "Network.enable", json!({}), deadline)?;
        self.navigation = Some(Navigation {
            session: session_id.clone(),
            frame: frame_id,
            ..Navigation::default()
        });
        let result = (|| {
            let outcome = self.until(session, "Page.navigate", json!({"url":url}), deadline)?;
            if let Some(e) = outcome["errorText"].as_str() {
                return Err(if e.starts_with("net::ERR_CERT_") {
                    issue(
                        "PROXY_CERTIFICATE",
                        "网站证书验证失败，连接已停止。请检查网络环境。",
                    )
                } else if matches!(
                    e,
                    "net::ERR_CONNECTION_CLOSED" | "net::ERR_CONNECTION_RESET"
                ) {
                    issue(
                        "PROXY_CONNECTION_CLOSED",
                        "连接已断开，请检查网络环境或更换节点。",
                    )
                } else {
                    navigation_error()
                });
            }
            if let Some(loader) = outcome["loaderId"].as_str() {
                loop {
                    let nav = self.navigation.as_ref().ok_or_else(interrupted)?;
                    if !nav.loader.is_empty() && nav.loader != loader {
                        // The top-level document was replaced while loading.
                        return Err(interrupted());
                    }
                    if nav.ready.as_deref() == Some(loader) {
                        break;
                    }
                    self.receive(deadline)?;
                }
                if self.navigation.as_ref().is_none_or(|n| n.loader != loader) {
                    return Err(interrupted());
                }
            }
            Ok(())
        })();
        let nav = self.navigation.take().ok_or_else(interrupted)?;
        // Avoid keeping network events (which may include cookies) enabled
        // during idle, authentication or payment form editing.
        let _ = self.cdp(session, "Network.disable", json!({}));
        let _ = self.cdp(session, "Page.disable", json!({}));
        result?;
        Ok(nav)
    }
    pub fn navigate(&mut self, page: &Page, url: &str) -> Reply {
        let nav = self.load_page(page, url, Duration::from_secs(45))?;
        if nav.challenged {
            return Err(issue(
                "VERIFICATION_REQUIRED",
                "请在 Chrome 完成网站验证，然后重新检查登录。",
            ));
        }
        Ok(json!({"status":nav.status}))
    }
    pub fn reload(&mut self, page: &Page) -> Reply {
        let session_id = self.attach(&page.id)?;
        let session = Some(session_id.as_str());
        let deadline = Instant::now() + Duration::from_secs(45);
        let tree = self.until(session, "Page.getFrameTree", json!({}), deadline)?;
        let frame_id = tree["frameTree"]["frame"]["id"]
            .as_str()
            .unwrap_or(&page.id)
            .to_owned();
        self.until(session, "Page.enable", json!({}), deadline)?;
        self.until(
            session,
            "Page.setLifecycleEventsEnabled",
            json!({"enabled":true}),
            deadline,
        )?;
        self.until(session, "Network.enable", json!({}), deadline)?;
        self.navigation = Some(Navigation {
            session: session_id.clone(),
            frame: frame_id,
            ..Navigation::default()
        });
        let result = (|| {
            self.until(session, "Page.reload", json!({}), deadline)?;
            let mut expected = None;
            loop {
                let nav = self.navigation.as_ref().ok_or_else(interrupted)?;
                if !nav.loader.is_empty() {
                    let loader = expected.get_or_insert_with(|| nav.loader.clone());
                    if &nav.loader != loader {
                        return Err(interrupted());
                    }
                    if nav.ready.as_deref() == Some(loader.as_str()) {
                        break;
                    }
                }
                self.receive(deadline)?;
            }
            Ok(())
        })();
        let nav = self.navigation.take().ok_or_else(interrupted)?;
        let _ = self.cdp(session, "Network.disable", json!({}));
        let _ = self.cdp(session, "Page.disable", json!({}));
        result?;
        if nav.challenged {
            return Err(issue(
                "VERIFICATION_REQUIRED",
                "请在 Chrome 完成网站验证，然后重新检查登录。",
            ));
        }
        Ok(json!({"status":nav.status}))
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
