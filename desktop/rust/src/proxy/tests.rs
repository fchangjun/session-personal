use super::*;
use std::{
    io::{BufRead, BufReader as Reader, Read, Write},
    net::{TcpListener as Listener, TcpStream as Socket},
};

fn node(port: u16, protocol: &str) -> Node {
    Node {
        protocol: protocol.into(),
        host: "127.0.0.1".into(),
        port,
        username: "test".into(),
        password: "pass".into(),
        relay_mode: "auto".into(),
        dns_mode: "auto".into(),
        width: 1280,
        height: 800,
    }
}

fn fixture() -> (Listener, u16) {
    let server = Listener::bind("127.0.0.1:0").unwrap();
    let port = server.local_addr().unwrap().port();
    (server, port)
}

fn request(bridge: &Bridge, target: &str) -> Reader<Socket> {
    let mut socket = Socket::connect(bridge.url().strip_prefix("http://").unwrap()).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    write!(
        socket,
        "CONNECT {target} HTTP/1.1\r\nProxy-Authorization: caller\r\n\r\n"
    )
    .unwrap();
    Reader::new(socket)
}

fn header(socket: &mut Reader<Socket>) -> String {
    let mut buf = String::new();
    while !buf.ends_with("\r\n\r\n") {
        assert_ne!(socket.read_line(&mut buf).unwrap(), 0);
    }
    buf
}

#[test]
fn pasted_node_forms_and_validation() {
    for raw in [
        "proxy.test:9010:test:pass",
        "proxy.test:9010\\\ntest:pass",
        "proxy.test:9010\r\ntest:pass",
        "test:pass@proxy.test:9010",
    ] {
        assert_eq!(
            parse(raw, "auto").unwrap(),
            json!({"host":"proxy.test","port":9010,"username":"test","password":"pass","protocol":"auto"})
        );
    }
    let parsed = parse("socks5://test:p%40ss%3Ax@[2001:db8::f]:9010", "http").unwrap();
    assert_eq!(parsed["password"], "p@ss:x");
    assert_eq!(parsed["host"], "2001:db8::f");
    assert_eq!(parsed["protocol"], "socks5");
    assert_eq!(
        parse("server.test:5010\\\r\ntest:p:@ss/!", "http").unwrap()["password"],
        "p:@ss/!"
    );
    for raw in [
        "proxy.test:443\nproxy2.test:8080",
        "host:90\nserver:90:u:pass",
        "host:90\\\nuser:pass\nextra",
        "https://proxy.test/extract?key=private",
        "host:0:u:p",
        "http://x:y%0d@proxy.test:80",
        "http://x:y%@proxy.test:80",
        "host:65536",
        "a:90:usr:\npass",
    ] {
        assert_eq!(parse(raw, "auto").unwrap_err()["code"], "INVALID_PROXY");
    }
    let mut config = node(9010, "http");
    config.dns_mode = "unknown".into();
    assert!(validate(&config).is_err());
    config.dns_mode = "proxy".into();
    config.password.clear();
    assert!(validate(&config).is_err());
}

#[test]
fn discovers_http_without_credentials_then_forwards_https_to_that_node_only() {
    let (server, port) = fixture();
    let provider = thread::spawn(move || {
        // No password is sent during SOCKS or HTTP discovery.
        let mut greeting = [0; 3];
        server
            .accept()
            .unwrap()
            .0
            .read_exact(&mut greeting)
            .unwrap();
        assert_eq!(greeting, [5, 1, 2]);
        let mut stream = Reader::new(server.accept().unwrap().0);
        assert_eq!(
            header(&mut stream),
            "CONNECT www.cloudflare.com:443 HTTP/1.1\r\nHost: www.cloudflare.com:443\r\n\r\n"
        );
        stream
            .get_mut()
            .write_all(b"HTTP/1.1 407 Auth required\r\n\r\n")
            .unwrap();
        let mut stream = Reader::new(server.accept().unwrap().0);
        assert_eq!(header(&mut stream),"CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: chatgpt.com:443\r\nProxy-Authorization: Basic dGVzdDpwYXNz\r\n\r\n");
        // The first bytes of a tunnel may already follow its response headers.
        stream
            .get_mut()
            .write_all(b"HTTP/1.1 200 OK\r\n\r\nping")
            .unwrap();
        let mut response = [0; 4];
        stream.read_exact(&mut response).unwrap();
        assert_eq!(&response, b"pong");
    });
    let bridge = start(&node(port, "auto"), Arc::default()).unwrap();
    assert_eq!(
        bridge.route(),
        json!({"protocol":"http","dnsMode":"proxy","relayMode":"direct"})
    );
    assert!(bridge.url().starts_with("http://127.0.0.1:"));
    assert!(header(&mut request(&bridge, "chatgpt.com:80")).contains("403"));
    let mut browser = request(&bridge, "chatgpt.com:443");
    assert!(header(&mut browser).contains("200"));
    let mut payload = [0; 4];
    browser.read_exact(&mut payload).unwrap();
    assert_eq!(&payload, b"ping");
    browser.get_mut().write_all(b"pong").unwrap();
    provider.join().unwrap();
    let url = bridge.url();
    drop(bridge);
    assert!(Socket::connect(url.strip_prefix("http://").unwrap()).is_err());
}

#[test]
fn socks_greeting_and_authenticated_connect() {
    let (server, port) = fixture();
    let provider = thread::spawn(move || {
        for discovery in [true, false] {
            let mut stream = server.accept().unwrap().0;
            let mut greeting = [0; 3];
            stream.read_exact(&mut greeting).unwrap();
            assert_eq!(greeting, [5, 1, 2]);
            stream.write_all(&[5, 2]).unwrap();
            if discovery {
                assert_eq!(stream.read(&mut [0; 1]).unwrap(), 0);
                continue;
            }
            let mut auth = [0; 11];
            stream.read_exact(&mut auth).unwrap();
            assert_eq!(&auth, b"\x01\x04test\x04pass");
            stream.write_all(&[1, 0]).unwrap();
            let mut connect = [0; 18];
            stream.read_exact(&mut connect).unwrap();
            assert_eq!(&connect, b"\x05\x01\x00\x03\x0bchatgpt.com\x01\xbb");
            stream
                .write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 1, 187])
                .unwrap();
        }
    });
    let bridge = start(&node(port, "auto"), Arc::default()).unwrap();
    assert_eq!(bridge.route()["protocol"], "socks5");
    assert!(header(&mut request(&bridge, "chatgpt.com:443")).contains("200"));
    provider.join().unwrap();
}

#[test]
fn proxy_failures_are_sanitized_and_only_trace_failures_are_reported() {
    let (server, port) = fixture();
    let provider = thread::spawn(move || {
        for response in [
            "HTTP/1.1 407 Auth required\r\n\r\n",
            "HTTP/1.1 403 Forbidden\nContent-Type: text/plain\n\nerrorMsg: Chinese Mainland IP not accessible",
            "HTTP/1.1 403 Forbidden\r\nerrorMsg: provider-secret\r\n\r\n",
            "HTTP/1.1 407 Auth required\r\n\r\n",
        ] {
            let mut stream = Reader::new(server.accept().unwrap().0);
            header(&mut stream);
            for chunk in response.as_bytes().chunks(8) { stream.get_mut().write_all(chunk).unwrap(); }
        }
    });
    let bridge = start(&node(port, "http"), Arc::default()).unwrap();
    assert!(header(&mut request(&bridge, "background.example:443")).contains("502"));
    assert!(bridge.failure().is_none());
    for code in [
        "PROXY_SOURCE_RESTRICTED",
        "PROXY_FORBIDDEN",
        "PROXY_AUTH_FAILED",
    ] {
        let response = header(&mut request(&bridge, "www.cloudflare.com:443"));
        assert!(response.contains("502"));
        let failure = bridge.failure().unwrap();
        assert_eq!(failure["code"], code);
        assert!(!failure.to_string().contains("provider-secret"));
    }
    provider.join().unwrap();
}

#[test]
fn cancelling_protocol_detection_closes_pending_socket() {
    let (server, port) = fixture();
    let cancel = Arc::new(AtomicBool::new(false));
    let flag = cancel.clone();
    let task = thread::spawn(move || start(&node(port, "auto"), flag));
    let mut socket = server.accept().unwrap().0;
    socket
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let mut greeting = [0; 3];
    socket.read_exact(&mut greeting).unwrap();
    assert_eq!(greeting, [5, 1, 2]);
    cancel.store(true, Ordering::Release);
    assert_eq!(task.join().unwrap().err().unwrap()["code"], "CANCELLED");
    assert_eq!(socket.read(&mut [0; 1]).unwrap(), 0);
}

#[tokio::test]
async fn system_relay_opens_only_a_tunnel_to_the_selected_node() {
    let (server, port) = fixture();
    let provider = thread::spawn(move || {
        let mut stream = Reader::new(server.accept().unwrap().0);
        let relay = header(&mut stream);
        assert!(relay.starts_with("CONNECT node.test:9010 HTTP/1.1"));
        assert!(!relay.contains("Authorization"));
        stream
            .get_mut()
            .write_all(b"HTTP/1.1 200 OK\r\n\r\n")
            .unwrap();
        let upstream = header(&mut stream);
        assert!(upstream.starts_with("CONNECT chatgpt.com:443 HTTP/1.1"));
        assert!(upstream.contains("Proxy-Authorization: Basic"));
        stream
            .get_mut()
            .write_all(b"HTTP/1.1 200 OK\r\n\r\n")
            .unwrap();
    });
    let mut config = node(9010, "http");
    config.host = "node.test".into();
    let upstream = Upstream {
        node: config,
        relay: Some(system::Relay {
            host: "127.0.0.1".into(),
            port,
            tls: false,
        }),
    };
    assert!(upstream.tunnel("chatgpt.com", 443).await.is_ok());
    provider.join().unwrap();
}

#[test]
fn tls_handshake_failure_never_sends_cleartext_proxy_credentials() {
    let (server, port) = fixture();
    let provider = thread::spawn(move || {
        let mut stream = server.accept().unwrap().0;
        let mut packet = [0; 4096];
        let n = stream.read(&mut packet).unwrap();
        assert!(packet[..n].starts_with(&[0x16, 0x03]));
        assert!(!String::from_utf8_lossy(&packet[..n]).contains("dGVzdDpwYXNz"));
        stream.write_all(b"HTTP/1.1 407 Not TLS\r\n\r\n").unwrap();
    });
    let bridge = start(&node(port, "https"), Arc::default()).unwrap();
    assert!(header(&mut request(&bridge, "chatgpt.com:443")).contains("502"));
    assert_eq!(bridge.failure().unwrap()["code"], "PROXY_CONNECTION_CLOSED");
    provider.join().unwrap();
}

#[tokio::test]
async fn local_resolution_rejects_private_targets_before_contacting_node() {
    let (server, port) = fixture();
    let mut config = node(port, "http");
    config.dns_mode = "local".into();
    let upstream = Upstream {
        node: config,
        relay: None,
    };
    for host in [
        "localhost",
        "127.0.0.1",
        "::ffff:127.0.0.1",
        "fd00::1",
        "169.254.169.254",
    ] {
        let error = timeout(Duration::from_secs(3), upstream.tunnel(host, 443))
            .await
            .unwrap()
            .err()
            .unwrap();
        assert_eq!(error["code"], "DNS_FAILED");
    }
    server.set_nonblocking(true).unwrap();
    assert_eq!(
        server.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}
