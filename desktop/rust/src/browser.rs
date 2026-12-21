//! Dedicated Camoufox process with a private, cancellable pipe.
//! All user-facing errors are fixed strings. Raw browser messages can contain
//! cookies, addresses or payment details and must never enter the UI or logs.
mod account;
mod camoufox;
mod install;
mod juggler;
mod navigation;
mod process;
#[cfg(test)]
mod tests;
use crate::flow::{issue, Reply};
pub use account::validate_token;
pub use install::{install_camoufox, install_progress};
pub use process::recover_profiles;
use serde_json::{json, Value};
#[cfg(test)]
use std::collections::HashMap;
use std::{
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

const COMMAND_TIMEOUT: Duration = Duration::from_secs(18);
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

pub fn require_installed() -> Result<(), Value> {
    camoufox::executable().map(|_| ())
}

pub fn availability() -> Value {
    let fox = camoufox::executable();
    json!({"camoufox":{
        "version":camoufox::VERSION,"arch":camoufox::PIN.arch,"ready":fox.is_ok(), "error":fox.err()
    }})
}

pub fn check_camoufox() -> bool {
    camoufox::executable()
        .and_then(|exe| camoufox::verify_runtime(&exe, &AtomicBool::new(false)))
        .is_ok()
}

#[derive(Clone)]
pub struct Page {
    pub id: String,
    pub url: String,
    pub opener: Option<String>,
}

#[derive(Clone, PartialEq, Eq)]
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
    // Drop after the browser process has released its lock.
    _profile: TempDir,
    cancel: Arc<AtomicBool>,
    next_id: u64,
    state: juggler::State,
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
        let exe = camoufox::executable()?;
        camoufox::verify_runtime(&exe, &cancel)?;
        if !(640..=3840).contains(&width) || !(480..=2160).contains(&height) {
            return Err(issue(
                "INVALID_ENVIRONMENT",
                "请检查浏览器窗口的宽度和高度。",
            ));
        }
        let (child, writer, reader, profile) = process::spawn(&exe, proxy, width, height, headless)
            .map_err(|_| {
                issue(
                    "CAMOUFOX_START_FAILED",
                    "无法启动 Camoufox，请检查内核版本与目录权限。",
                )
            })?;
        let mut browser = Self {
            child,
            writer,
            reader: BufReader::new(reader),
            partial: Vec::new(),
            _profile: profile,
            cancel,
            next_id: 0,
            state: juggler::State::default(),
            checkout: None,
            #[cfg(test)]
            fixtures: HashMap::new(),
        };
        // The first content process and font cache can take longer than a single command.
        let deadline = Instant::now() + Duration::from_secs(60);
        browser.start_driver(proxy, deadline).map_err(|e| {
            if e["code"] == "CANCELLED" {
                e
            } else {
                issue(
                    "CAMOUFOX_START_FAILED",
                    "Camoufox 内核未就绪，请关闭本次窗口后重试。",
                )
            }
        })?;
        Ok(browser)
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
        self.on_event(session, method, params)?;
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
                // Juggler omits the result property for void commands.
                return Ok(received
                    .get_mut("result")
                    .map(Value::take)
                    .unwrap_or(Value::Null));
            }
        }
    }
    fn command(&mut self, session: Option<&str>, method: &str, params: Value) -> Reply {
        self.until(session, method, params, Instant::now() + COMMAND_TIMEOUT)
    }
    pub fn alive(&mut self) -> bool {
        // macOS may keep the application process running after the last tab
        // closes. In that case release the isolated session too.
        matches!(self.child.try_wait(), Ok(None))
            && self.pages().is_ok_and(|pages| !pages.is_empty())
    }
    pub fn bring(&mut self, page: &Page) -> Reply {
        let session = self.session_for(&page.id)?;
        self.command(Some(&session), "Page.bringToFront", json!({}))?;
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
    pub fn frames_matching(
        &mut self,
        page: &Page,
        allow: impl Fn(&str) -> bool,
    ) -> Result<Vec<Frame>, Value> {
        let mut frames = self.frames(page)?;
        frames.retain(|f| f.ancestors.is_empty() || allow(&f.url));
        Ok(frames)
    }

    fn main_frame(&mut self, page: &Page) -> Result<Frame, Value> {
        self.frames(page)?
            .into_iter()
            .next()
            .ok_or_else(interrupted)
    }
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
