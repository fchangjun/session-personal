//! Dedicated Chrome process and synchronous, cancellable CDP transport.
//! All user-facing errors are fixed strings. Raw browser messages can contain
//! cookies, addresses or payment details and must never enter the UI or logs.
mod account;
mod navigation;
mod process;
#[cfg(test)]
mod tests;
use crate::flow::{issue, Reply};
pub use account::validate_token;
pub use process::recover_profiles;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, BufRead, BufReader, Write},
    os::unix::{fs::PermissionsExt, net::UnixStream},
    process::Child,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};
use tempfile::TempDir;

const CDP_TIMEOUT: Duration = Duration::from_secs(18);
const WORLD: &str = "session-private";
const MAX_MESSAGE: usize = 8 * 1024 * 1024;
fn closed() -> Value {
    issue("BROWSER_CLOSED", "本次浏览器窗口已关闭，请重新验证账号。")
}
fn interrupted() -> Value {
    issue(
        "VERIFICATION_FAILED",
        "浏览器可能已关闭或页面正在跳转，请重新检查。",
    )
}
fn cancelled() -> Value {
    issue("CANCELLED", "会话已取消。")
}
fn timed_out() -> Value {
    issue("BROWSER_TIMEOUT", "等待浏览器响应超时，请检查网络后重试。")
}

pub fn installed() -> bool {
    std::fs::metadata(process::CHROME)
        .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[derive(Clone)]
pub struct Page {
    pub id: String,
    pub url: String,
    pub opener: Option<String>,
}

#[derive(Clone)]
pub struct Frame {
    pub id: String,
    pub url: String,
    pub session: String,
    pub ancestors: Vec<String>,
    loader: String,
}

pub struct Browser {
    child: Child,
    writer: UnixStream,
    reader: BufReader<UnixStream>,
    partial: Vec<u8>,
    // Drop after Chrome has exited and released its lock.
    _profile: TempDir,
    cancel: Arc<AtomicBool>,
    next_id: u64,
    sessions: HashMap<String, String>,
    navigation: Option<navigation::Navigation>,
    pub checkout: Option<(String, String, String)>,
    #[cfg(test)]
    fixtures: HashMap<String, Value>,
}

impl Browser {
    pub fn launch(
        proxy: Option<&str>,
        width: u16,
        height: u16,
        headless: bool,
        cancel: Arc<AtomicBool>,
    ) -> Result<Self, Value> {
        if cancel.load(Ordering::Acquire) {
            return Err(cancelled());
        }
        if !installed() {
            return Err(issue(
                "CHROME_MISSING",
                "未找到 Google Chrome，请安装到“应用程序”后重新检测。",
            ));
        }
        if !(640..=3840).contains(&width) || !(480..=2160).contains(&height) {
            return Err(issue(
                "INVALID_ENVIRONMENT",
                "请检查浏览器窗口的宽度和高度。",
            ));
        }
        let start_issue = || {
            issue(
                "BROWSER_START_FAILED",
                "无法启动独立 Chrome，请检查浏览器与本机目录权限。",
            )
        };
        let (child, writer, reader, profile) =
            process::spawn(proxy, width, height, headless).map_err(|_| start_issue())?;
        let mut browser = Self {
            child,
            writer,
            reader: BufReader::new(reader),
            partial: Vec::new(),
            _profile: profile,
            cancel,
            next_id: 0,
            sessions: HashMap::new(),
            navigation: None,
            checkout: None,
            #[cfg(test)]
            fixtures: HashMap::new(),
        };
        let deadline = Instant::now() + CDP_TIMEOUT;
        while Instant::now() < deadline {
            match browser.pages() {
                Ok(pages) if pages.iter().any(|p| p.url == "about:blank") => return Ok(browser),
                Ok(_) => thread::sleep(Duration::from_millis(40)),
                Err(e) if e["code"] == "CANCELLED" => return Err(e),
                Err(_) => break,
            }
        }
        Err(start_issue())
    }

    fn guard(&self, deadline: Instant) -> Result<(), Value> {
        if self.cancel.load(Ordering::Acquire) {
            Err(cancelled())
        } else if Instant::now() >= deadline {
            Err(timed_out())
        } else {
            Ok(())
        }
    }
    fn send(&mut self, session: Option<&str>, method: &str, params: Value) -> Result<u64, Value> {
        self.next_id += 1;
        let mut request = json!({"id":self.next_id,"method":method,"params":params});
        if let Some(session) = session {
            request["sessionId"] = json!(session);
        }
        let mut bytes = serde_json::to_vec(&request).map_err(|_| interrupted())?;
        bytes.push(0);
        self.writer.write_all(&bytes).map_err(|_| closed())?;
        Ok(self.next_id)
    }
    fn read(&mut self, deadline: Instant) -> Reply {
        // A command deadline can interrupt an event in the middle of its
        // payload. Preserve that prefix until the next read reaches NUL.
        loop {
            self.guard(deadline)?;
            let buf = match self.reader.fill_buf() {
                Ok([]) => return Err(closed()),
                Ok(buf) => buf,
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::TimedOut
                            | io::ErrorKind::WouldBlock
                            | io::ErrorKind::Interrupted
                    ) =>
                {
                    continue
                }
                Err(_) => return Err(closed()),
            };
            let stop = buf.iter().position(|b| *b == 0);
            let count = stop.unwrap_or(buf.len());
            if self.partial.len() + count > MAX_MESSAGE {
                // Do not process a suffix of an oversized message as a
                // subsequent reply. Retire this dedicated pipe instead.
                let _ = self.reader.get_ref().shutdown(std::net::Shutdown::Read);
                return Err(closed());
            }
            self.partial.extend_from_slice(&buf[..count]);
            self.reader.consume(count + usize::from(stop.is_some()));
            if stop.is_some() {
                return serde_json::from_slice(&std::mem::take(&mut self.partial))
                    .map_err(|_| interrupted());
            }
        }
    }

    fn receive(&mut self, deadline: Instant) -> Reply {
        let message = self.read(deadline)?;
        let session = message["sessionId"].as_str().unwrap_or_default();
        let params = &message["params"];
        let method = message["method"].as_str().unwrap_or_default();
        if let Some(nav) = self.navigation.as_mut() {
            nav.update(session, method, params);
        }
        match method {
            "Target.detachedFromTarget" => {
                if let Some(id) = params["sessionId"].as_str() {
                    self.sessions.retain(|_, s| s != id);
                }
            }
            #[cfg(test)]
            "Fetch.requestPaused" => {
                let url = params["request"]["url"].as_str().unwrap_or_default();
                let mut body = self
                    .fixtures
                    .get(url)
                    .cloned()
                    .unwrap_or_else(|| json!({"responseCode":404,"body":""}));
                body["requestId"] = params["requestId"].clone();
                self.send(Some(session), "Fetch.fulfillRequest", body)?;
            }
            _ => {}
        }
        Ok(message)
    }
    fn until(
        &mut self,
        session: Option<&str>,
        method: &str,
        params: Value,
        deadline: Instant,
    ) -> Reply {
        self.guard(deadline)?;
        let id = self.send(session, method, params)?;
        loop {
            let mut received = self.receive(deadline)?;
            if received["id"] == id {
                if received.get("error").is_some() {
                    return Err(interrupted());
                }
                return received
                    .get_mut("result")
                    .map(Value::take)
                    .ok_or_else(interrupted);
            }
        }
    }
    pub fn cdp(&mut self, session: Option<&str>, method: &str, params: Value) -> Reply {
        self.until(session, method, params, Instant::now() + CDP_TIMEOUT)
    }
    pub fn alive(&mut self) -> bool {
        // Chrome may keep the application process running after the last tab
        // closes on macOS. In that case release the isolated session too.
        matches!(self.child.try_wait(), Ok(None))
            && self.pages().is_ok_and(|pages| !pages.is_empty())
    }
    fn targets(&mut self) -> Result<Vec<Value>, Value> {
        let mut result = self.cdp(None, "Target.getTargets", json!({}))?;
        result["targetInfos"]
            .as_array_mut()
            .map(std::mem::take)
            .ok_or_else(interrupted)
    }
    pub fn pages(&mut self) -> Result<Vec<Page>, Value> {
        Ok(self
            .targets()?
            .into_iter()
            .filter(|t| t["type"] == "page" && t.get("subtype").is_none())
            .filter_map(|t| {
                Some(Page {
                    id: t["targetId"].as_str()?.to_owned(),
                    url: t["url"].as_str()?.to_owned(),
                    opener: t["openerId"].as_str().map(str::to_owned),
                })
            })
            .collect())
    }
    pub fn new_page(&mut self) -> Result<Page, Value> {
        let result = self.cdp(None, "Target.createTarget", json!({"url":"about:blank"}))?;
        Ok(Page {
            id: result["targetId"]
                .as_str()
                .ok_or_else(interrupted)?
                .to_owned(),
            url: "about:blank".into(),
            opener: None,
        })
    }
    pub fn close_page(&mut self, page: &Page) -> Reply {
        let result = self.cdp(None, "Target.closeTarget", json!({"targetId":page.id}))?;
        // closeTarget only acknowledges the request. A following account
        // check must not select a temporary tab that is still being removed.
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let targets = self.until(None, "Target.getTargets", json!({}), deadline)?;
            if !targets["targetInfos"]
                .as_array()
                .is_some_and(|tabs| tabs.iter().any(|target| target["targetId"] == page.id))
            {
                return Ok(result);
            }
            thread::sleep(Duration::from_millis(30));
        }
    }
    pub fn bring(&mut self, page: &Page) -> Reply {
        self.cdp(None, "Target.activateTarget", json!({"targetId":page.id}))?;
        let session = self.attach(&page.id)?;
        self.cdp(Some(&session), "Page.bringToFront", json!({}))?;
        Ok(json!({"focused":true}))
    }
    pub fn focus(&mut self) -> Reply {
        let pages = self.pages()?;
        let checkout = self
            .checkout
            .as_ref()
            .and_then(|(id, _, _)| pages.iter().find(|p| p.id == *id));
        self.bring(checkout.or_else(|| pages.first()).ok_or_else(closed)?)
    }
    fn attach(&mut self, target: &str) -> Result<String, Value> {
        if let Some(session) = self.sessions.get(target) {
            return Ok(session.clone());
        }
        let response = self.cdp(
            None,
            "Target.attachToTarget",
            json!({"targetId":target,"flatten":true}),
        )?;
        let session = response["sessionId"]
            .as_str()
            .ok_or_else(interrupted)?
            .to_owned();
        #[cfg(test)]
        if !self.fixtures.is_empty() {
            self.cdp(Some(&session), "Fetch.enable", json!({}))?;
        }
        self.sessions.insert(target.to_owned(), session.clone());
        Ok(session)
    }
    fn tree(&mut self, target: &str) -> Result<(String, Value), Value> {
        let session = self.attach(target)?;
        let mut response = self.cdp(Some(&session), "Page.getFrameTree", json!({}))?;
        Ok((session, response["frameTree"].take()))
    }
    #[cfg(test)]
    pub fn frames(&mut self, page: &Page) -> Result<Vec<Frame>, Value> {
        self.frames_matching(page, |_| true)
    }
    pub fn frames_matching(
        &mut self,
        page: &Page,
        allow: impl Fn(&str) -> bool,
    ) -> Result<Vec<Frame>, Value> {
        let (session, tree) = self.tree(&page.id)?;
        let mut frames = vec![];
        add_tree(&mut frames, &session, &tree, &[])?;
        // Site isolation places third-party fields in separate renderer
        // targets. Only attach to allowed origins linked by parentId.
        let mut candidates: Vec<_> = self
            .targets()?
            .into_iter()
            .filter(|t| t["type"] == "iframe" && t["url"].as_str().is_some_and(&allow))
            .filter_map(|t| self.tree(t["targetId"].as_str()?).ok())
            .collect();
        loop {
            let n = frames.len();
            candidates.retain(|(session, tree)| {
                let Some(parent) = frames.iter().find(|f| tree["frame"]["parentId"] == f.id) else {
                    return true;
                };
                let mut parents = parent.ancestors.clone();
                parents.insert(0, parent.url.clone());
                let _ = add_tree(&mut frames, session, tree, &parents);
                false
            });
            if frames.len() == n {
                break;
            }
        }
        Ok(frames)
    }
    fn main_frame(&mut self, page: &Page) -> Result<Frame, Value> {
        let (session, tree) = self.tree(&page.id)?;
        frame_info(&session, &tree["frame"], &[])
    }
    pub fn evaluate(&mut self, frame: &Frame, expression: &str) -> Reply {
        self.evaluate_with_gesture(frame, expression, false)
    }
    pub fn evaluate_with_gesture(
        &mut self,
        frame: &Frame,
        expression: &str,
        user_gesture: bool,
    ) -> Reply {
        let session = Some(frame.session.as_str());
        let world = self.cdp(
            session,
            "Page.createIsolatedWorld",
            json!({"frameId":frame.id,"worldName":WORLD}),
        )?;
        let id = world["executionContextId"]
            .as_u64()
            .ok_or_else(interrupted)?;
        // The checks are intentionally separate. A loader can change without
        // a URL change; a history change can occur without a new loader.
        let tree = self.cdp(session, "Page.getFrameTree", json!({}))?;
        if !same_document(&tree["frameTree"], frame) {
            return Err(interrupted());
        }
        let expression = format!(
            "(()=>{{if(location.href!=={})throw Error();return (\n{}\n);}})()",
            json!(frame.url),
            expression
        );
        let mut result = self.cdp(
            session,
            "Runtime.evaluate",
            json!({"contextId":id,"expression":expression,
            "userGesture":user_gesture,"returnByValue":true,"awaitPromise":true,"timeout":16500,"silent":true}),
        )?;
        if result.get("exceptionDetails").is_some() {
            return Err(interrupted());
        }
        Ok(result["result"]["value"].take())
    }
    pub fn replace_focused_text(&mut self, frame: &Frame, text: &str) -> Reply {
        let session = Some(frame.session.as_str());
        let tree = self.cdp(session, "Page.getFrameTree", json!({}))?;
        if !same_document(&tree["frameTree"], frame) {
            return Err(interrupted());
        }
        // The caller has selected the previous value. A separate deletion
        // could move focus before the replacement reaches the form.
        if text.is_empty() {
            for kind in ["keyDown", "keyUp"] {
                self.cdp(
                    session,
                    "Input.dispatchKeyEvent",
                    json!({"type":kind,"key":"Backspace","code":"Backspace","windowsVirtualKeyCode":8}),
                )?;
            }
        } else {
            self.cdp(session, "Input.insertText", json!({"text":text}))?;
        }
        let after = self.cdp(session, "Page.getFrameTree", json!({}))?;
        if !same_document(&after["frameTree"], frame) {
            return Err(interrupted());
        }
        Ok(json!(true))
    }
}

fn frame_url(frame: &Value) -> Option<String> {
    let mut url = frame["url"].as_str()?.to_owned();
    if let Some(hash) = frame["urlFragment"].as_str() {
        url.push_str(hash);
    }
    Some(url)
}
fn frame_info(session: &str, frame: &Value, parents: &[String]) -> Result<Frame, Value> {
    Ok(Frame {
        session: session.to_owned(),
        id: frame["id"].as_str().ok_or_else(interrupted)?.to_owned(),
        url: frame_url(frame).ok_or_else(interrupted)?,
        loader: frame["loaderId"]
            .as_str()
            .ok_or_else(interrupted)?
            .to_owned(),
        ancestors: parents.to_vec(),
    })
}
fn add_tree(
    frames: &mut Vec<Frame>,
    session: &str,
    tree: &Value,
    parents: &[String],
) -> Result<(), Value> {
    let frame = frame_info(session, &tree["frame"], parents)?;
    if frames.iter().any(|f| f.id == frame.id) {
        return Ok(());
    }
    let mut ancestors = parents.to_vec();
    ancestors.insert(0, frame.url.clone());
    frames.push(frame);
    if let Some(children) = tree["childFrames"].as_array() {
        for child in children {
            add_tree(frames, session, child, &ancestors)?;
        }
    }
    Ok(())
}
fn same_document(tree: &Value, frame: &Frame) -> bool {
    let f = &tree["frame"];
    (f["id"] == frame.id
        && f["loaderId"] == frame.loader
        && frame_url(f).as_ref() == Some(&frame.url))
        || tree["childFrames"]
            .as_array()
            .is_some_and(|children| children.iter().any(|c| same_document(c, frame)))
}

impl Drop for Browser {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(Some(_))) {
            return;
        }
        let _ = self.send(None, "Browser.close", json!({}));
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(30));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
