use super::{
    config::{address, hostname},
    issue,
    system::Relay,
    Node, Result,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rustls::{pki_types::ServerName, ClientConfig, RootCertStore};
use serde_json::Value;
use std::{
    net::IpAddr,
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::{
    io::{
        AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt,
        BufReader,
    },
    net::{lookup_host, TcpStream},
    time::timeout,
};

pub(super) trait Wire: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Wire for T {}
pub(super) type Stream = BufReader<Box<dyn Wire>>;

fn unreachable() -> Value {
    issue("PROXY_UNREACHABLE", "无法连接节点，请核对地址和端口。")
}
pub(super) fn disconnected() -> Value {
    issue(
        "PROXY_CONNECTION_CLOSED",
        "节点连接中断，请检查地址、协议或重试。",
    )
}
fn auth_error() -> Value {
    issue("PROXY_AUTH_FAILED", "节点拒绝了认证，请核对用户名和密码。")
}
fn cert_error() -> Value {
    issue("PROXY_CERTIFICATE", "节点证书验证失败，已停止连接。")
}

pub(super) async fn connect(host: &str, port: u16) -> Result<Stream> {
    let socket = TcpStream::connect((host, port))
        .await
        .map_err(|_| unreachable())?;
    let _ = socket.set_nodelay(true);
    Ok(BufReader::new(Box::new(socket)))
}

pub(super) async fn secure(socket: Stream, host: &str) -> Result<Stream> {
    static TLS: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    let config = TLS.get_or_init(|| {
        #[expect(
            deprecated,
            reason = "The configured ring backend supports conventional TLS 1.2 and 1.3 only"
        )]
        let provider = rustls::crypto::ring::default_provider();
        Arc::new(
            ClientConfig::builder_with_provider(Arc::new(provider))
                .with_safe_default_protocol_versions()
                .expect("ring supports the standard rustls protocol versions")
                .with_root_certificates(RootCertStore::from_iter(
                    webpki_roots::TLS_SERVER_ROOTS.iter().cloned(),
                ))
                .with_no_client_auth(),
        )
    });
    let dns = ServerName::try_from(host.to_owned()).map_err(|_| cert_error())?;
    let client = tokio_rustls::TlsConnector::from(config.clone());
    let tls = client.connect(dns, socket).await.map_err(|err| {
        match err
            .get_ref()
            .and_then(|cause| cause.downcast_ref::<rustls::Error>())
        {
            Some(rustls::Error::InvalidCertificate(_) | rustls::Error::NoCertificatesPresented) => {
                cert_error()
            }
            _ => disconnected(),
        }
    })?;
    Ok(BufReader::new(Box::new(tls)))
}

// Keep any bytes following the header for the tunnel. No raw upstream
// headers, proxy credentials or exception details are passed to the WebView.
pub(super) async fn headers<S: AsyncBufRead + Unpin>(socket: &mut S) -> Result<String> {
    let mut socket = socket.take(16 * 1024);
    let mut buf = Vec::new();
    loop {
        let n = socket
            .read_until(b'\n', &mut buf)
            .await
            .map_err(|_| disconnected())?;
        if n == 0 {
            return Err(disconnected());
        }
        if matches!(&buf[buf.len() - n..], b"\r\n" | b"\n") {
            return Ok(String::from_utf8_lossy(&buf).into_owned());
        }
    }
}

pub(super) fn status(header: &str) -> Option<u16> {
    let mut parts = header.lines().next()?.split_ascii_whitespace();
    if !matches!(parts.next()?, "HTTP/1.0" | "HTTP/1.1") {
        return None;
    }
    parts.next()?.parse().ok()
}

fn restricted(line: &str) -> bool {
    line.split_once(':').is_some_and(|(k, v)| {
        k.eq_ignore_ascii_case("errormsg")
            && v.trim()
                .eq_ignore_ascii_case("Chinese Mainland IP not accessible")
    })
}

async fn forbidden(header: &str, socket: &mut Stream) -> Value {
    // Some gateways return the error as the first line of the response body.
    // A fragmented keep-alive response must not block detection indefinitely.
    let mut body = Vec::new();
    if !header.lines().any(restricted) {
        let _ = timeout(
            Duration::from_millis(500),
            socket.take(8192).read_until(b'\n', &mut body),
        )
        .await;
        if !restricted(&String::from_utf8_lossy(&body)) {
            return issue(
                "PROXY_FORBIDDEN",
                "节点拒绝了检测请求（HTTP 403），请向服务商核对访问限制。",
            );
        }
    }
    issue(
        "PROXY_SOURCE_RESTRICTED",
        "节点拒绝了当前来源的连接（HTTP 403），请向服务商确认可用地区。",
    )
}

async fn http(
    socket: &mut Stream,
    target: &str,
    auth: Option<&Node>,
    detecting: bool,
) -> Result<()> {
    let mut request = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n");
    if let Some(node) = auth {
        if node.username.contains(':') {
            return Err(auth_error());
        }
        let credentials = STANDARD.encode(format!("{}:{}", node.username, node.password));
        request.push_str(&format!("Proxy-Authorization: Basic {credentials}\r\n"));
    }
    request.push_str("\r\n");
    socket
        .write_all(request.as_bytes())
        .await
        .map_err(|_| disconnected())?;
    let reply = headers(socket).await?;
    match status(&reply) {
        Some(200) => Ok(()),
        Some(407) if detecting => Ok(()),
        Some(407) => Err(auth_error()),
        Some(403) => Err(forbidden(&reply, socket).await),
        _ => Err(disconnected()),
    }
}

async fn send(socket: &mut Stream, request: &[u8], reply: &mut [u8]) -> Result<()> {
    socket
        .write_all(request)
        .await
        .map_err(|_| disconnected())?;
    socket.read_exact(reply).await.map_err(|_| disconnected())?;
    Ok(())
}

async fn greeting(socket: &mut Stream) -> Result<()> {
    let mut method = [0; 2];
    send(socket, &[5, 1, 2], &mut method).await?;
    if method != [5, 2] {
        return Err(auth_error());
    }
    Ok(())
}

async fn socks(socket: &mut Stream, node: &Node, host: &str, port: u16) -> Result<()> {
    greeting(socket).await?;
    let mut auth = vec![1];
    for field in [&node.username, &node.password] {
        auth.push(field.len().try_into().map_err(|_| auth_error())?);
        auth.extend(field.as_bytes());
    }
    let mut result = [0; 2];
    send(socket, &auth, &mut result).await?;
    if result != [1, 0] {
        return Err(auth_error());
    }
    let mut request = vec![5, 1, 0];
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => {
            request.push(1);
            request.extend(ip.octets());
        }
        Ok(IpAddr::V6(ip)) => {
            request.push(4);
            request.extend(ip.octets());
        }
        Err(_) => {
            request.extend([3, host.len().try_into().map_err(|_| disconnected())?]);
            request.extend(host.as_bytes());
        }
    }
    request.extend(port.to_be_bytes());
    let mut prefix = [0; 4];
    send(socket, &request, &mut prefix).await?;
    if prefix[..3] != [5, 0, 0] {
        return Err(disconnected());
    }
    let len = match prefix[3] {
        1 => 4,
        3 => socket.read_u8().await.map_err(|_| disconnected())? as usize,
        4 => 16,
        _ => return Err(disconnected()),
    };
    socket
        .read_exact(&mut [0; 257][..len + 2])
        .await
        .map_err(|_| disconnected())?;
    Ok(())
}

fn public(address: IpAddr) -> bool {
    match address.to_canonical() {
        IpAddr::V4(ip) => {
            !(ip.octets()[0] == 0
                || ip.is_private()
                || ip.is_link_local()
                || ip.is_loopback()
                || ip.is_multicast()
                || ip.is_broadcast())
        }
        IpAddr::V6(ip) => {
            !(ip.is_unspecified()
                || ip.is_loopback()
                || ip.is_unique_local()
                || ip.is_unicast_link_local()
                || ip.is_multicast())
        }
    }
}

async fn destination(host: &str, local: bool) -> Result<String> {
    let failed = || issue("DNS_FAILED", "未能解析有效的网站地址。");
    if let Ok(ip) = host.parse::<IpAddr>() {
        return public(ip).then(|| ip.to_string()).ok_or_else(failed);
    }
    if !local {
        return Ok(host.to_owned());
    }
    lookup_host((host, 443))
        .await
        .map_err(|_| failed())?
        .map(|addr| addr.ip())
        .filter(|ip| public(*ip))
        .min_by_key(IpAddr::is_ipv6)
        .map(|ip| ip.to_string())
        .ok_or_else(failed)
}

pub(super) struct Upstream {
    pub node: Node,
    pub relay: Option<Relay>,
}
impl Upstream {
    // The relay connects only to the configured node. Never connect the
    // browser directly to a website, even if a proxy handshake fails.
    async fn socket(&self, protocol: &str) -> Result<Stream> {
        let host = hostname(&self.node.host).ok_or_else(unreachable)?;
        let port = self.node.port;
        let socket = if let Some(relay) = &self.relay {
            let mut socket = connect(&relay.host, relay.port).await?;
            if relay.tls {
                socket = secure(socket, &relay.host).await?;
            }
            http(&mut socket, &address(host, port), None, false)
                .await
                .map_err(|_| issue("SYSTEM_PROXY_UNAVAILABLE", "系统代理未能连接到所填节点。"))?;
            socket
        } else {
            connect(host, port).await?
        };
        if protocol == "https" {
            secure(socket, host).await
        } else {
            Ok(socket)
        }
    }

    async fn probe(&self, protocol: &str) -> Result<()> {
        let mut socket = self.socket(protocol).await?;
        if protocol == "socks5" {
            greeting(&mut socket).await
        } else {
            http(&mut socket, "www.cloudflare.com:443", None, true).await
        }
    }

    pub async fn detect(&mut self) -> Result<()> {
        if self.node.protocol != "auto" {
            return Ok(());
        }
        for protocol in ["socks5", "http", "https"] {
            match timeout(Duration::from_millis(3600), self.probe(protocol)).await {
                Ok(Ok(())) => {
                    self.node.protocol = protocol.into();
                    return Ok(());
                }
                Ok(Err(e))
                    if matches!(
                        e["code"].as_str(),
                        Some(
                            "PROXY_UNREACHABLE"
                                | "PROXY_FORBIDDEN"
                                | "PROXY_SOURCE_RESTRICTED"
                                | "SYSTEM_PROXY_UNAVAILABLE"
                                | "PROXY_CERTIFICATE"
                        )
                    ) =>
                {
                    return Err(e)
                }
                _ => {}
            }
        }
        Err(issue(
            "PROTOCOL_UNKNOWN",
            "未能识别节点协议，请在高级设置中指定协议。",
        ))
    }

    pub async fn tunnel(&self, host: &str, port: u16) -> Result<Stream> {
        let target = destination(host, self.node.dns_mode == "local").await?;
        let mut socket = self.socket(&self.node.protocol).await?;
        if self.node.protocol == "socks5" {
            socks(&mut socket, &self.node, &target, port).await?;
        } else {
            http(
                &mut socket,
                &address(&target, port),
                Some(&self.node),
                false,
            )
            .await?;
        }
        Ok(socket)
    }
}
