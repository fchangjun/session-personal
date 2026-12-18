use super::{issue, Node, Reply, Result};
use percent_encoding::percent_decode_str;
use serde_json::{json, Value};
use std::net::{IpAddr, Ipv6Addr};

fn invalid() -> Value {
    issue(
        "INVALID_PROXY",
        "请粘贴一条完整的节点信息，或分别填写地址、端口、用户名和密码。",
    )
}

pub(super) fn hostname(raw: &str) -> Option<&str> {
    if let Some(v6) = raw.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        return v6.parse::<Ipv6Addr>().ok().map(|_| v6);
    }
    if raw.parse::<IpAddr>().is_ok() {
        return Some(raw);
    }
    (raw.len() <= 253
        && raw.split('.').all(|part| {
            !part.is_empty()
                && part.len() <= 63
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
        }))
    .then_some(raw)
}

pub(super) fn authority(addr: &str) -> Option<(&str, u16)> {
    let (host, port) = addr.rsplit_once(':')?;
    if !port.bytes().all(|c| c.is_ascii_digit())
        || port.len() > 5
        || (host.contains(':') && !host.starts_with('['))
    {
        return None;
    }
    Some((
        hostname(host)?,
        port.parse::<u16>().ok().filter(|port| *port > 0)?,
    ))
}

pub(super) fn address(host: &str, port: u16) -> String {
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn protocol_ok(protocol: &str) -> bool {
    matches!(protocol, "auto" | "http" | "https" | "socks5")
}

fn credentials_ok(user: &str, pass: &str) -> bool {
    user.len() <= 2048
        && pass.len() <= 4096
        && (!user.is_empty() || pass.is_empty())
        && !user.chars().chain(pass.chars()).any(char::is_control)
}

pub fn validate(node: &Node) -> Result<()> {
    if !protocol_ok(&node.protocol)
        || !matches!(node.relay_mode.as_str(), "auto" | "direct" | "system")
        || !matches!(node.dns_mode.as_str(), "auto" | "proxy" | "local")
        || hostname(&node.host).is_none()
        || node.port == 0
        || node.username.trim().is_empty()
        || node.password.is_empty()
        || !credentials_ok(&node.username, &node.password)
    {
        return Err(invalid());
    }
    if !(640..=3840).contains(&node.width) || !(480..=2160).contains(&node.height) {
        return Err(issue(
            "INVALID_ENVIRONMENT",
            "窗口宽度须为 640 至 3840，高度须为 480 至 2160。",
        ));
    }
    Ok(())
}

fn decode(raw: &str) -> Result<String> {
    if raw.match_indices('%').any(|(i, _)| {
        !matches!(raw.as_bytes().get(i+1..i+3), Some([a,b]) if a.is_ascii_hexdigit() && b.is_ascii_hexdigit())
    }) {
        return Err(invalid());
    }
    percent_decode_str(raw)
        .decode_utf8()
        .map(|v| v.into_owned())
        .map_err(|_| invalid())
}

fn colon_form(value: &str) -> Option<(&str, &str, &str)> {
    let offset = if value.starts_with('[') {
        value.find(']')? + 1
    } else {
        0
    };
    let start = offset + value[offset..].find(':')? + 1;
    let end = start + value[start..].find(':')?;
    let endpoint = &value[..end];
    authority(endpoint)?;
    let (user, pass) = value[end + 1..].split_once(':')?;
    Some((endpoint, user, pass))
}

// A pasted string is parsed only. In particular, extraction URLs never make
// the application issue an HTTP request.
pub fn parse(raw: &str, default_protocol: &str) -> Reply {
    if !protocol_ok(default_protocol) || raw.len() > 8192 || raw.trim().is_empty() {
        return Err(invalid());
    }
    let raw = raw.trim();
    let (scheme, value) = match raw.split_once("://") {
        Some((s, rest)) if s.bytes().all(|b| b.is_ascii_alphanumeric()) => {
            let name = s.to_ascii_lowercase();
            if !protocol_ok(&name) || name == "auto" {
                return Err(invalid());
            }
            (Some(name), rest)
        }
        _ => (None, raw),
    };
    let normalized = value.replace("\r\n", "\n").replace('\r', "\n");
    let (endpoint, user, pass) = if let Some((address, auth)) = normalized.split_once('\n') {
        let (address, auth) = (address.trim(), auth.trim());
        let (user, pass) = auth.split_once(':').ok_or_else(invalid)?;
        if auth.contains('\n')
            || user.is_empty()
            || user.contains(char::is_whitespace)
            || pass.is_empty()
            || colon_form(auth).is_some()
            || (!address.ends_with('\\') && authority(auth).is_some())
        {
            return Err(invalid());
        }
        (
            address.strip_suffix('\\').unwrap_or(address),
            user.to_owned(),
            pass.to_owned(),
        )
    } else if let Some((addr, user, pass)) = colon_form(value) {
        (addr, user.to_owned(), pass.to_owned())
    } else if let Some((auth, addr)) = value.rsplit_once('@') {
        let (user, pass) = auth.split_once(':').ok_or_else(invalid)?;
        if scheme.is_some() {
            (addr, decode(user)?, decode(pass)?)
        } else {
            (addr, user.to_owned(), pass.to_owned())
        }
    } else {
        (value, String::new(), String::new())
    };
    let (host, port) = authority(endpoint).ok_or_else(invalid)?;
    if !credentials_ok(&user, &pass) {
        return Err(invalid());
    }
    Ok(
        json!({"host":host,"port":port,"username":user,"password":pass,"protocol":scheme.as_deref().unwrap_or(default_protocol)}),
    )
}
