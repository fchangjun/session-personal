use super::*;
use base64::{engine::general_purpose::STANDARD, Engine as _};

impl Browser {
    /// Test-only offline interception. Unknown URLs fail locally. No fixture
    /// registry or interception handler is shipped with the application.
    pub fn mock(&mut self, url: &str, status: u16, content_type: &str, content: &str) {
        let url = url.split('#').next().unwrap();
        self.fixtures.insert(url.into(),json!({"responseCode":status,
            "responseHeaders":[{"name":"Content-Type","value":format!("{content_type}; charset=utf-8")}],
            "body":STANDARD.encode(content)}));
    }
}

// Release checks use a dedicated root on each Mac. Exercise the real installer
// and protocol handshake without loading a website or personal credentials.
#[test]
#[ignore = "requires SESSION_TEST_CAMOUFOX_ROOT and downloads the pinned macOS build if absent"]
fn release_camoufox_install_and_launch() {
    let root = std::path::PathBuf::from(
        std::env::var_os("SESSION_TEST_CAMOUFOX_ROOT").expect("provide an isolated test cache"),
    );
    assert!(root.is_absolute());
    let cancel = Arc::new(AtomicBool::new(false));
    let progress = std::sync::atomic::AtomicU8::new(0);
    let result = install_camoufox(&cancel, &progress).unwrap();
    assert_eq!(result["status"], "installed");
    let exe = camoufox::executable().unwrap();
    assert!(exe.starts_with(root.join(camoufox::PIN.directory)));
    let mut browser = Browser::launch(None, 1280, 800, true, cancel).unwrap();
    let profile = browser._profile.path().to_owned();
    let pages = browser.pages().unwrap();
    assert_eq!(pages.len(), 1);
    assert_eq!(pages[0].url, "about:blank");
    assert!(browser.alive());
    drop(browser);
    assert!(!profile.exists());
}

#[test]
#[ignore = "requires the matching Camoufox macOS build"]
fn offline_camoufox_window_uses_a_fresh_profile_and_private_pipeline() {
    // Exercise the same visible-window flags as the desktop app. Requests
    // stay inside the local fixture and the browser closes with this test.
    let mut b = Browser::launch(None, 1280, 800, false, Arc::default()).unwrap();
    let path = b._profile.path().to_path_buf();
    let page = b.pages().unwrap().remove(0);
    let url = "https://example.test/";
    b.mock(url, 200, "text/html", "<title>Session · 本机测试</title><main>Camoufox 本机测试</main><script>window.pageOnly = true</script>");
    b.navigate(&page, url).unwrap();
    b.focus().unwrap();
    let frame = b.main_frame(&page).unwrap();
    assert_eq!(
        b.evaluate(
            &frame,
            "[document.title,typeof window.pageOnly, typeof RTCPeerConnection, document.cookie]"
        )
        .unwrap(),
        json!(["Session · 本机测试", "undefined", "undefined", ""])
    );
    assert!(b.alive());
    drop(b);
    assert!(!path.exists());
}

#[test]
#[ignore = "requires the matching Camoufox macOS build"]
fn offline_camoufox_identity_recheck_and_cleanup() {
    let cancel = Arc::new(AtomicBool::new(false));
    let mut b = Browser::launch(None, 1280, 800, true, cancel.clone()).unwrap();
    let path = b._profile.path().to_path_buf();
    assert!(path.is_dir());
    assert!(b.login("").is_err());
    let home = "https://chatgpt.com/";
    let api = "https://chatgpt.com/api/auth/session";
    b.mock(home, 200, "text/html", "<main>Example</main>");
    b.mock(api, 401, "application/json", "{}");
    assert_eq!(b.login("fixture").unwrap()["reason"], "unauthorized");
    b.mock(api,200,"application/json",r#"{"user":{"email":"user@example.test"},"accessToken":"local-fixture","account":{"planType":"free"}}"#);
    assert_eq!(
        b.verify().unwrap(),
        json!({"kind":"authenticated","account":{"email":"user@example.test","plan":"free"}})
    );
    let page = b.pages().unwrap().remove(0);
    let frame = b.main_frame(&page).unwrap();
    assert_eq!(
        b.evaluate(&frame, "typeof RTCPeerConnection").unwrap(),
        "undefined"
    );
    b.mock(
        home,
        200,
        "text/html",
        "<div id=challenge-stage>Test only</div>",
    );
    b.reload(&page).unwrap();
    assert!(b.evaluate(&frame, "true").is_err());
    assert_eq!(b.verify().unwrap()["kind"], "attention");
    let tab = b.new_page().unwrap();
    assert_eq!(b.pages().unwrap().len(), 2);
    b.close_page(&tab).unwrap();
    assert_eq!(b.pages().unwrap().len(), 1);
    cancel.store(true, Ordering::Release);
    assert_eq!(b.focus().unwrap_err()["code"], "CANCELLED");
    drop(b);
    assert!(!path.exists());
}

#[test]
#[ignore = "requires the matching Camoufox macOS build"]
fn offline_camoufox_trace_refuses_a_wrong_mime_or_challenge() {
    let mut b = Browser::launch(None, 1280, 800, true, Arc::default()).unwrap();
    let url = "https://www.cloudflare.com/cdn-cgi/trace";
    b.mock(url, 200, "text/html", "ip=192.0.2.6");
    b.mock(
        "https://chatgpt.com/cdn-cgi/trace",
        403,
        "text/plain",
        "ip=192.0.2.9",
    );
    assert_eq!(b.trace().unwrap_err()["code"], "PROXY_CHECK_FAILED");
    b.mock(url, 200, "text/plain", "ip=192.0.2.8\nloc=US");
    assert_eq!(b.trace().unwrap(), json!({"exitIp":"192.0.2.8"}));
}

#[test]
fn session_input_validation_and_secure_chunking() {
    for token in ["token", "a.b+c_=/", "token-~"] {
        assert_eq!(
            validate_token(&format!(r#"{{"sessionToken":"{token}"}}"#)).unwrap(),
            token
        );
        assert_eq!(validate_token(&format!(" {token} \n")).unwrap(), token);
    }
    for invalid in [
        "",
        "abc\nxyz",
        "abc;",
        "{",
        "{}",
        r#"{"accessToken":"x"}"#,
        &"x".repeat(65537),
    ] {
        assert!(validate_token(invalid).is_err());
    }
    let one = account::cookies(&"x".repeat(3933));
    assert_eq!(one[0]["name"], "__Secure-next-auth.session-token");
    let two = account::cookies(&"x".repeat(3934));
    assert_eq!(two[1]["name"], "__Secure-next-auth.session-token.1");
    assert_eq!(two[1]["value"], "x");
    assert_eq!(two[1]["domain"], ".chatgpt.com");
    assert_eq!(two[1]["secure"], true);
    assert_eq!(two[1]["httpOnly"], true);
}

#[test]
#[ignore = "requires the matching Camoufox macOS build"]
fn offline_camoufox_browser_pipe_frames_and_cleanup() {
    let cancel = Arc::new(AtomicBool::new(false));
    let mut browser = Browser::launch(None, 1280, 800, true, cancel.clone()).unwrap();
    let path = browser._profile.path().to_path_buf();
    let url = "https://chatgpt.com/?abc=1#pricing";
    let child = "https://js.stripe.com/mock";
    browser.mock(
        url,
        200,
        "text/html",
        &format!(r#"<html><body><iframe src="{child}"></iframe></body></html>"#),
    );
    browser.mock(child, 200, "text/html", "<div>Child</div>");
    let page = browser.pages().unwrap().remove(0);
    browser.navigate(&page, url).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    let frames = loop {
        let frames = browser.frames(&page).unwrap();
        if frames.iter().any(|f| f.url == child) {
            break frames;
        }
        assert!(Instant::now() < deadline, "missing child renderer");
        thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(frames[0].url, url);
    assert_eq!(browser.pages().unwrap()[0].url, url);
    let iframe = frames.iter().find(|f| f.url == child).unwrap();
    assert_eq!(iframe.ancestors, [url]);
    assert_eq!(
        browser.evaluate(iframe, "document.body.innerText").unwrap(),
        "Child"
    );
    let main = &frames[0];
    browser.mock(
        "https://chatgpt.com/other",
        200,
        "text/html",
        "<html>Next</html>",
    );
    browser
        .navigate(&page, "https://chatgpt.com/other")
        .unwrap();
    assert!(browser.evaluate(main, "true").is_err());
    cancel.store(true, Ordering::Release);
    assert_eq!(
        browser
            .command(None, "Browser.getInfo", json!({}))
            .unwrap_err()["code"],
        "CANCELLED"
    );
    drop(browser);
    assert!(!path.exists());
}

#[test]
#[ignore = "requires the matching Camoufox macOS build"]
fn offline_camoufox_identity_session_settings_and_challenge() {
    let mut b = Browser::launch(None, 1280, 800, true, Arc::new(AtomicBool::new(false))).unwrap();
    let endpoint = "https://chatgpt.com/api/auth/session";
    b.mock(
        "https://chatgpt.com/",
        200,
        "text/html",
        "<html><main>Home</main></html>",
    );
    b.mock(endpoint,200,"application/json",r#"{"user":{"email":"test@example.test"},"account":{"plan_type":"Pro 200"},"accessToken":"private"}"#);
    let account = b.login("sample-token").unwrap();
    assert_eq!(
        account,
        json!({"kind":"authenticated","account":{"email":"test@example.test","plan":"200"}})
    );
    b.mock(
        endpoint,
        200,
        "application/json",
        r#"{"user":{},"accessToken":"private"}"#,
    );
    let settings = "https://chatgpt.com/settings/account";
    let content = r#"<main><h1>Account</h1><section><div>Email</div><div><span>mock@example.test</span><button aria-label="Edit: mock@example.test"></button></div></section></main>"#;
    b.mock(settings, 200, "text/html", content);
    let result = b.verify().unwrap();
    assert_eq!(result["account"]["email"], "mock@example.test");
    assert_eq!(result["account"]["source"], "settings");
    assert_eq!(b.pages().unwrap().len(), 1);
    b.mock(endpoint, 200, "application/json", "{}");
    assert_eq!(b.verify().unwrap()["reason"], "no-user");
    b.mock(endpoint, 401, "application/json", "{}");
    assert_eq!(b.verify().unwrap()["reason"], "unauthorized");
    b.mock(endpoint, 403, "application/json", "{}");
    assert_eq!(b.verify().unwrap()["kind"], "attention");
}

#[test]
#[ignore = "requires the matching Camoufox macOS build"]
fn offline_camoufox_proxy_probe_fails_closed() {
    let mut b = Browser::launch(None, 1280, 800, true, Arc::new(AtomicBool::new(false))).unwrap();
    let first = "https://www.cloudflare.com/cdn-cgi/trace";
    let second = "https://chatgpt.com/cdn-cgi/trace";
    b.mock(first, 200, "text/html", "ip=203.0.113.1\nloc=US");
    b.mock(second, 403, "text/plain", "ip=203.0.113.1\nloc=US");
    assert_eq!(b.trace().unwrap_err()["code"], "PROXY_CHECK_FAILED");
    b.mock(first, 200, "text/plain", "ip=203.0.113.1\nloc=IE");
    assert_eq!(b.trace().unwrap(), json!({"exitIp":"203.0.113.1"}));
}

#[test]
#[ignore = "requires the matching Camoufox macOS build"]
fn offline_camoufox_settings_requires_exact_identity_and_preserves_drafts() {
    let mut b = Browser::launch(None, 1280, 800, true, Arc::new(AtomicBool::new(false))).unwrap();
    let home = "https://chatgpt.com/";
    let settings = "https://chatgpt.com/settings/account";
    let endpoint = "https://chatgpt.com/api/auth/session";
    let row = r#"<main><h1>账户</h1><section><div>电子邮箱</div><div><span>lin@example.test</span><button aria-label="更改邮箱：lin@example.test"></button></div></section></main>"#;
    b.mock(
        home,
        200,
        "text/html",
        r#"<button aria-label="Open profile menu">Me</button><textarea>draft</textarea>"#,
    );
    b.mock(
        endpoint,
        200,
        "application/json",
        r#"{"user":{},"accessToken":"private"}"#,
    );
    b.mock(
        settings,
        200,
        "text/html",
        &format!("{row}<dialog open><button>登录</button></dialog>"),
    );
    assert_eq!(
        b.login("sample-token").unwrap()["reason"],
        "signin-required"
    );
    assert_eq!(b.verify().unwrap()["reason"], "signin-required");
    let pages = b.pages().unwrap();
    assert_eq!(pages.len(), 2);
    let page = pages.iter().find(|p| p.url == home).unwrap();
    let frame = b.main_frame(page).unwrap();
    assert_eq!(
        b.evaluate(&frame, "document.querySelector('textarea').value")
            .unwrap(),
        "draft"
    );
    let page = pages.iter().find(|p| p.url == settings).unwrap();
    let frame = b.main_frame(page).unwrap();
    b.evaluate(&frame, "document.querySelector('dialog').remove()")
        .unwrap();
    assert_eq!(
        b.settings_state(page, true).unwrap()["account"]["email"],
        "lin@example.test"
    );
    for change in [
        "document.querySelector('span').contentEditable='true'",
        "document.querySelector('span').style.opacity='0'",
        "document.querySelector('button').setAttribute('aria-label','mismatch@example.test')",
        "document.querySelector('main').append(document.querySelector('section').cloneNode(true))",
    ] {
        b.evaluate(
            &frame,
            &format!("(document.body.innerHTML={}, {change}, true)", json!(row)),
        )
        .unwrap();
        assert_eq!(b.settings_state(page, true).unwrap(), false);
    }
}

#[test]
#[ignore = "requires the matching Camoufox macOS build"]
fn offline_camoufox_hosted_checkout_uses_temporary_site_tab_and_cancellation_interrupts_eval() {
    let cancel = Arc::new(AtomicBool::new(false));
    let mut b = Browser::launch(None, 1280, 800, true, cancel.clone()).unwrap();
    let hosted = "https://pay.openai.com/c/pay/example";
    b.mock(hosted, 200, "text/html", "<main>Checkout</main>");
    b.mock(
        "https://chatgpt.com/",
        200,
        "text/html",
        "<main>Home</main>",
    );
    b.mock(
        "https://chatgpt.com/api/auth/session",
        200,
        "application/json",
        r#"{"user":{"email":"test@example.test"},"accessToken":"private"}"#,
    );
    let page = b.pages().unwrap().remove(0);
    b.navigate(&page, hosted).unwrap();
    assert_eq!(b.verify().unwrap()["account"]["email"], "test@example.test");
    let pages = b.pages().unwrap();
    assert_eq!(pages.len(), 1);
    assert_eq!(pages[0].url, hosted);
    let frame = b.main_frame(&page).unwrap();
    let t = thread::spawn(move || {
        thread::sleep(Duration::from_millis(100));
        cancel.store(true, Ordering::Release);
    });
    let start = Instant::now();
    assert_eq!(
        b.evaluate(&frame, "new Promise(()=>{})").unwrap_err()["code"],
        "CANCELLED"
    );
    assert!(start.elapsed() < Duration::from_secs(3));
    t.join().unwrap();
}

#[test]
#[ignore = "requires the matching Camoufox macOS build"]
fn offline_camoufox_trace_rejects_redirection_to_a_valid_body() {
    let mut b = Browser::launch(None, 1280, 800, true, Arc::new(AtomicBool::new(false))).unwrap();
    let trace = "https://www.cloudflare.com/cdn-cgi/trace";
    let redirect = "https://www.cloudflare.com/redirect";
    b.mock(trace, 302, "text/plain", "");
    b.fixtures.get_mut(trace).unwrap()["responseHeaders"] =
        json!([{"name":"Location","value":redirect}]);
    b.mock(redirect, 200, "text/plain", "ip=203.0.113.7\nloc=US");
    b.mock(
        "https://chatgpt.com/cdn-cgi/trace",
        200,
        "text/plain",
        "ip=203.0.113.8\nloc=IE",
    );
    assert_eq!(b.trace().unwrap()["exitIp"], "203.0.113.8");
}

#[test]
#[ignore = "requires the matching Camoufox macOS build"]
fn offline_camoufox_sends_both_probes_through_the_selected_bridge() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let bridge = format!("http://{}", listener.local_addr().unwrap());
    let done = Arc::new(AtomicBool::new(false));
    let stop = done.clone();
    let proxy = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut seen = [false, false];
        while Instant::now() < deadline && !stop.load(Ordering::Acquire) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    stream
                        .set_read_timeout(Some(Duration::from_secs(1)))
                        .unwrap();
                    let mut request = String::new();
                    if BufReader::new(&stream).read_line(&mut request).is_err() {
                        continue;
                    }
                    for (index, host) in ["www.cloudflare.com", "chatgpt.com"].iter().enumerate() {
                        if request.starts_with(&format!("CONNECT {host}:443 ")) {
                            seen[index] = true;
                        }
                    }
                    let _=stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
                }
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10))
                }
                Err(err) => panic!("local bridge: {err}"),
            }
        }
        seen
    });
    let mut b = Browser::launch(
        Some(&bridge),
        1280,
        800,
        true,
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let result = b.trace();
    done.store(true, Ordering::Release);
    assert_eq!(proxy.join().unwrap(), [true, true]);
    assert_eq!(result.unwrap_err()["code"], "PROXY_CHECK_FAILED");
}
