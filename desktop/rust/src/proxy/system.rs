use super::{
    config::{authority, hostname},
    issue, transport, Result,
};
use regex::Regex;
use serde_json::Value;
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    time::timeout,
};
use url::{Position, Url};

#[derive(PartialEq)]
pub(super) struct Relay {
    pub host: String,
    pub port: u16,
    pub tls: bool,
}

fn unavailable() -> Value {
    issue(
        "SYSTEM_PROXY_UNAVAILABLE",
        "未找到可用的系统 HTTP/HTTPS 代理，请检查系统代理设置。",
    )
}

fn field<'a>(settings: &'a str, name: &str) -> Option<&'a str> {
    settings
        .lines()
        .filter_map(|s| s.split_once(':'))
        .find(|(k, _)| k.trim() == name)
        .map(|(_, v)| v.trim())
        .filter(|s| !s.is_empty())
}

fn explicit(settings: &str) -> Option<Relay> {
    for kind in ["HTTPS", "HTTP"] {
        if field(settings, &format!("{kind}Enable")) == Some("1") {
            let host = hostname(field(settings, &format!("{kind}Proxy"))?)?.to_owned();
            let port = field(settings, &format!("{kind}Port"))?
                .parse()
                .ok()
                .filter(|p| *p > 0)?;
            // macOS HTTPSProxy specifies a plain HTTP proxy for HTTPS URLs.
            return Some(Relay {
                host,
                port,
                tls: false,
            });
        }
    }
    None
}

// Never evaluate a PAC script. Accept a single unambiguous proxy target
// and discard any DIRECT fallback. Do not log or save its URL.
fn pac_proxy(source: &str) -> Result<Relay> {
    let returns = Regex::new(r#"return\s+['"]((?:PROXY|HTTPS)\s+[^'"\r\n]+)['"]"#).unwrap();
    let mut target = None;
    for value in returns.captures_iter(source) {
        for hop in value[1].split(';').map(str::trim) {
            if hop == "DIRECT" || hop.is_empty() {
                continue;
            }
            let (kind, endpoint) = hop
                .split_once(char::is_whitespace)
                .ok_or_else(unavailable)?;
            let (host, port) = authority(endpoint.trim()).ok_or_else(unavailable)?;
            let relay = Relay {
                host: host.to_owned(),
                port,
                tls: match kind {
                    "PROXY" => false,
                    "HTTPS" => true,
                    _ => return Err(unavailable()),
                },
            };
            if target.as_ref().is_some_and(|t| t != &relay) {
                return Err(unavailable());
            }
            target = Some(relay);
        }
    }
    target.ok_or_else(unavailable)
}

async fn fetch_pac(raw: &str) -> Result<Relay> {
    let url = Url::parse(raw).map_err(|_| unavailable())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(unavailable());
    }
    let host = url.host_str().and_then(hostname).ok_or_else(unavailable)?;
    let port = url.port_or_known_default().ok_or_else(unavailable)?;
    let mut stream = transport::connect(host, port).await?;
    if url.scheme() == "https" {
        stream = transport::secure(stream, host).await?;
    }
    let uri = &url[Position::BeforePath..Position::AfterQuery];
    let address = &url[Position::BeforeHost..Position::AfterPort];
    let request = format!("GET {uri} HTTP/1.0\r\nHost: {address}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|_| unavailable())?;
    let header = transport::headers(&mut stream).await?;
    if transport::status(&header) != Some(200)
        || header.lines().any(|line| {
            line.split_once(':')
                .is_some_and(|(k, _)| k.eq_ignore_ascii_case("transfer-encoding"))
        })
    {
        return Err(unavailable());
    }
    let mut content = String::new();
    const MAX: u64 = 512 * 1024;
    stream
        .take(MAX + 1)
        .read_to_string(&mut content)
        .await
        .map_err(|_| unavailable())?;
    if content.len() > MAX as usize {
        return Err(unavailable());
    }
    pac_proxy(&content)
}

pub(super) async fn relay() -> Result<Relay> {
    let output = timeout(
        Duration::from_secs(5),
        Command::new("/usr/sbin/scutil")
            .arg("--proxy")
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()
    .and_then(|r| r.ok())
    .filter(|o| o.status.success() && o.stdout.len() <= 65536)
    .ok_or_else(unavailable)?;
    let settings = String::from_utf8_lossy(&output.stdout);
    if let Some(relay) = explicit(&settings) {
        return Ok(relay);
    }
    if field(&settings, "ProxyAutoConfigEnable") != Some("1") {
        return Err(unavailable());
    }
    let url = field(&settings, "ProxyAutoConfigURLString").ok_or_else(unavailable)?;
    timeout(Duration::from_secs(10), fetch_pac(url))
        .await
        .ok()
        .and_then(|r| r.ok())
        .ok_or_else(unavailable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_precedes_pac_and_https_precedes_http() {
        let proxy = explicit("ProxyAutoConfigEnable : 1\nProxyAutoConfigURLString : http://example.test\nHTTPEnable : 1\nHTTPProxy : proxy.test\nHTTPPort : 9090\nHTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 9999").unwrap();
        assert_eq!(proxy.host, "127.0.0.1");
        assert_eq!(proxy.port, 9999);
        assert!(!proxy.tls);
        assert!(
            explicit("HTTPEnable : 1\nHTTPProxy : user:pass@example.test\nHTTPPort : 9090")
                .is_none()
        );
    }

    #[test]
    fn only_one_explicit_pac_hop_allowed() {
        let relay = pac_proxy("return 'HTTPS proxy.example:443; DIRECT'").unwrap();
        assert_eq!(relay.host, "proxy.example");
        assert!(relay.tls);
        for source in [
            "return 'DIRECT'",
            "return 'PROXY one.test:80; PROXY two.test:80'",
            "return 'PROXY user:pass@bad.test:80'",
        ] {
            assert!(pac_proxy(source).is_err());
        }
    }
}
