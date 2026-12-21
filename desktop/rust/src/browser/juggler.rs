//! Camoufox's Juggler protocol announces tabs,
//! documents and isolated worlds through events. Keep only the current frame
//! tree and the metadata for the one navigation the caller is waiting for.
use super::*;
use navigation::{navigation_error, Navigation};

#[derive(Default)]
pub(super) struct State {
    tabs: Vec<Tab>,
    load: Option<Load>,
}

#[derive(Default)]
struct Tab {
    target: String,
    session: String,
    opener: Option<String>,
    documents: Vec<Document>,
    ready: bool,
}

#[derive(Default)]
struct Document {
    id: String,
    parent: Option<String>,
    url: String,
    loader: String,
    world: Option<Value>,
}

impl Tab {
    fn main(&self) -> Option<&Document> {
        self.documents.iter().find(|d| d.parent.is_none())
    }
    fn page(&self) -> Option<Page> {
        let doc = self.main()?;
        if doc.url.is_empty() {
            return None;
        }
        Some(Page {
            id: self.target.clone(),
            url: doc.url.clone(),
            opener: self.opener.clone(),
        })
    }
    fn frame(&self, doc: &Document) -> Option<Frame> {
        let mut ancestors = vec![];
        let mut parent = doc.parent.as_deref();
        while let Some(id) = parent {
            if ancestors.len() >= self.documents.len() {
                return None;
            }
            let current = self.documents.iter().find(|ancestor| ancestor.id == id)?;
            ancestors.push(current.url.clone());
            parent = current.parent.as_deref();
        }
        Some(Frame {
            id: doc.id.clone(),
            session: self.session.clone(),
            url: doc.url.clone(),
            loader: doc.loader.clone(),
            ancestors,
        })
    }
    fn update(&mut self, method: &str, p: &Value) {
        let frame = p["frameId"].as_str().unwrap_or_default();
        match method {
            "Page.ready" => self.ready = true,
            "Page.frameAttached" => {
                if !frame.is_empty() && !self.documents.iter().any(|d| d.id == frame) {
                    self.documents.push(Document {
                        id: frame.into(),
                        parent: p["parentFrameId"].as_str().map(str::to_owned),
                        ..Default::default()
                    });
                }
            }
            "Page.frameDetached" => self.documents.retain(|d| d.id != frame),
            "Page.navigationCommitted" | "Page.sameDocumentNavigation" => {
                if let Some(d) = self.documents.iter_mut().find(|d| d.id == frame) {
                    d.url = p["url"].as_str().unwrap_or_default().to_owned();
                    if method == "Page.navigationCommitted" {
                        d.loader = p["navigationId"]
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                        // Gecko creates the new world's context *before* the
                        // commit event. Destruction and clear events retire
                        // obsolete contexts, while loader IDs reject stale frames.
                    }
                }
            }
            "Runtime.executionContextCreated" if p["auxData"]["name"] == WORLD => {
                if let Some(d) = self
                    .documents
                    .iter_mut()
                    .find(|d| p["auxData"]["frameId"] == d.id)
                {
                    d.world = p
                        .get("executionContextId")
                        .filter(|id| id.is_string() || id.is_number())
                        .cloned();
                }
            }
            "Runtime.executionContextsCleared" | "Runtime.executionContextDestroyed" => {
                for d in &mut self.documents {
                    if method == "Runtime.executionContextsCleared"
                        || d.world.as_ref() == p.get("executionContextId")
                    {
                        d.world = None;
                    }
                }
            }
            _ => {}
        }
    }
}

struct Load {
    session: String,
    frame: String,
    request: Option<String>,
    response: Navigation,
    committed: bool,
    ready: bool,
    failure: Option<Value>,
}
impl Load {
    fn update(&mut self, session: &str, method: &str, p: &Value) {
        if self.session != session {
            return;
        }
        let main = p["frameId"] == self.frame;
        match method {
            "Network.requestWillBeSent"
                if main && (p["cause"] == "TYPE_DOCUMENT" || p["navigationId"].is_string()) =>
            {
                self.response.redirected |= p["redirectedFrom"].is_string();
                self.response.url = p["url"].as_str().unwrap_or_default().into();
                self.request = p["requestId"].as_str().map(str::to_owned);
            }
            "Network.responseReceived"
                if self
                    .request
                    .as_ref()
                    .is_some_and(|id| p["requestId"] == *id) =>
            {
                self.response.status = p["status"].as_u64().unwrap_or_default() as u16;
                self.response.mime.clear();
                if let Some(headers) = p["headers"].as_array() {
                    for header in headers {
                        let name = header["name"].as_str().unwrap_or_default();
                        let value = header["value"].as_str().unwrap_or_default();
                        if name.eq_ignore_ascii_case("content-type") {
                            self.response.mime = value
                                .split(';')
                                .next()
                                .unwrap_or_default()
                                .trim()
                                .to_ascii_lowercase();
                        }
                        if name.eq_ignore_ascii_case("cf-mitigated") && value == "challenge" {
                            self.response.challenged = true;
                        }
                    }
                }
            }
            "Page.navigationCommitted" if main => {
                if self.committed {
                    self.failure = Some(interrupted());
                }
                self.committed = true;
                self.response.loader = p["navigationId"].as_str().unwrap_or_default().into();
            }
            "Page.sameDocumentNavigation" if main => {
                self.ready = true;
            }
            "Page.eventFired" if main && self.committed && p["name"] == "DOMContentLoaded" => {
                self.ready = true
            }
            "Page.navigationAborted" if main => {
                let error = p["errorText"].as_str().unwrap_or_default();
                self.failure = Some(
                    if error.contains("CERT")
                        || error.starts_with("SEC_ERROR_")
                        || error.starts_with("SSL_ERROR_")
                    {
                        issue(
                            "PROXY_CERTIFICATE",
                            "网站证书验证失败，连接已停止。请检查网络环境。",
                        )
                    } else {
                        navigation_error()
                    },
                );
            }
            _ => {}
        }
    }
}

impl Browser {
    pub(super) fn session_for(&self, target: &str) -> Result<String, Value> {
        self.state
            .tabs
            .iter()
            .find(|tab| tab.target == target)
            .map(|t| t.session.clone())
            .ok_or_else(closed)
    }
    pub(super) fn on_event(&mut self, session: &str, method: &str, p: &Value) -> Result<(), Value> {
        let state = &mut self.state;
        match method {
            "Browser.attachedToTarget" if p["targetInfo"]["type"] == "page" => {
                let target = &p["targetInfo"];
                let session = p["sessionId"].as_str().ok_or_else(interrupted)?;
                state.tabs.push(Tab {
                    target: target["targetId"].as_str().ok_or_else(interrupted)?.into(),
                    session: session.into(),
                    opener: target["openerId"].as_str().map(str::to_owned),
                    ..Tab::default()
                });
                // Register an empty named world. Never run app expressions in
                // the site's own JS context, even while a tab is loading.
                self.send(
                    Some(session),
                    "Page.setInitScripts",
                    json!({"scripts":[{"worldName":WORLD,"script":""}]}),
                )?;
                return Ok(());
            }
            "Browser.detachedFromTarget" => {
                state.tabs.retain(|t| p["targetId"] != t.target);
            }
            "Page.crashed" => state.tabs.retain(|t| t.session != session),
            _ => {
                if let Some(tab) = state.tabs.iter_mut().find(|tab| tab.session == session) {
                    tab.update(method, p);
                }
                if let Some(load) = state.load.as_mut() {
                    load.update(session, method, p);
                }
            }
        }
        #[cfg(test)]
        if method == "Network.requestWillBeSent" && p["isIntercepted"] == true {
            // Gecko may report the fragment on a document request. It is
            // never part of the HTTP request or the fixture's lookup key.
            let url = p["url"].as_str().unwrap_or_default();
            let key = url.split('#').next().unwrap_or_default();
            let fixture = self.fixtures.get(key);
            let (code, headers, body) = match fixture {
                Some(v) => (
                    v["responseCode"].clone(),
                    v["responseHeaders"].clone(),
                    v["body"].clone(),
                ),
                None => (json!(404), json!([]), json!("")),
            };
            self.send(Some(session),"Network.fulfillInterceptedRequest",json!({
                "requestId":p["requestId"],"status":code,"statusText":"Fixture","headers":headers,"base64body":body
            }))?;
        }
        Ok(())
    }

    pub(super) fn start_driver(
        &mut self,
        proxy: Option<&str>,
        deadline: Instant,
    ) -> Result<(), Value> {
        self.until(
            None,
            "Browser.enable",
            json!({"attachToDefaultContext":true,"userPrefs":[]}),
            deadline,
        )?;
        if let Some(address) = proxy {
            let port = process::proxy_port(address).map_err(|_| interrupted())?;
            self.until(
                None,
                "Browser.setBrowserProxy",
                json!({"type":"http","host":"127.0.0.1","port":port,"bypass":[]}),
                deadline,
            )?;
        }
        #[cfg(test)]
        if proxy.is_none() {
            self.until(
                None,
                "Browser.setRequestInterception",
                json!({"enabled":true}),
                deadline,
            )?;
            self.until(
                None,
                "Browser.setCacheDisabled",
                json!({"cacheDisabled":true}),
                deadline,
            )?;
        }
        while !self.state.tabs.iter().any(|tab| {
            tab.ready
                && tab
                    .main()
                    .is_some_and(|d| d.url == "about:blank" && d.world.is_some())
        }) {
            self.receive(deadline)?;
        }
        Ok(())
    }

    fn sync_pages(&mut self) -> Result<(), Value> {
        // A round trip drains pending tab/frame changes before a snapshot.
        self.until(
            None,
            "Browser.getInfo",
            json!({}),
            Instant::now() + COMMAND_TIMEOUT,
        )?;
        Ok(())
    }
    pub fn pages(&mut self) -> Result<Vec<Page>, Value> {
        self.sync_pages()?;
        Ok(self.state.tabs.iter().filter_map(Tab::page).collect())
    }
    pub fn new_page(&mut self) -> Result<Page, Value> {
        let deadline = Instant::now() + COMMAND_TIMEOUT;
        let response = self.until(None, "Browser.newPage", json!({}), deadline)?;
        loop {
            if let Some(page) = self
                .state
                .tabs
                .iter()
                .find(|t| {
                    t.ready
                        && t.target == response["targetId"]
                        && t.main().is_some_and(|d| d.world.is_some())
                })
                .and_then(Tab::page)
            {
                return Ok(page);
            }
            self.receive(deadline)?;
        }
    }
    pub fn close_page(&mut self, page: &Page) -> Reply {
        let session = self.session_for(&page.id)?;
        self.send(
            Some(&session),
            "Page.close",
            json!({"runBeforeUnload":false}),
        )?;
        let deadline = Instant::now() + Duration::from_secs(3);
        while self.session_for(&page.id).is_ok() {
            self.receive(deadline)?;
        }
        Ok(json!(true))
    }

    pub fn frames(&mut self, page: &Page) -> Result<Vec<Frame>, Value> {
        self.sync_pages()?;
        let tab = self
            .state
            .tabs
            .iter()
            .find(|t| t.target == page.id)
            .ok_or_else(closed)?;
        let main = tab.main().ok_or_else(interrupted)?;
        let mut frames = vec![tab.frame(main).ok_or_else(interrupted)?];
        frames.extend(
            tab.documents
                .iter()
                .filter(|d| d.parent.is_some())
                .filter_map(|d| tab.frame(d)),
        );
        Ok(frames)
    }
    fn world(&mut self, frame: &Frame) -> Result<Value, Value> {
        self.sync_pages()?;
        let tab = self
            .state
            .tabs
            .iter()
            .find(|t| t.session == frame.session)
            .ok_or_else(closed)?;
        let doc = tab
            .documents
            .iter()
            .find(|d| d.id == frame.id && d.url == frame.url && d.loader == frame.loader)
            .ok_or_else(interrupted)?;
        if tab
            .frame(doc)
            .is_none_or(|current| current.ancestors != frame.ancestors)
        {
            return Err(interrupted());
        }
        doc.world.clone().ok_or_else(interrupted)
    }

    pub fn evaluate(&mut self, frame: &Frame, expression: &str) -> Reply {
        let world = self.world(frame)?;
        let guarded = format!(
            "(()=>{{if(location.href!=={})throw Error();return (\n{}\n);}})()",
            json!(frame.url),
            expression
        );
        let mut response = self.until(
            Some(&frame.session),
            "Runtime.evaluate",
            json!({"executionContextId":world,"expression":guarded,"returnByValue":true}),
            Instant::now() + COMMAND_TIMEOUT,
        )?;
        if response.get("exceptionDetails").is_some() {
            return Err(interrupted());
        }
        Ok(response["result"]["value"].take())
    }

    pub fn replace_focused_text(&mut self, frame: &Frame, text: &str) -> Reply {
        let context = self.world(frame)?;
        if self.evaluate(
            frame,
            "document.hasFocus() && document.activeElement instanceof HTMLInputElement",
        )? != true
        {
            return Err(interrupted());
        }
        let deadline = Instant::now() + COMMAND_TIMEOUT;
        if text.is_empty() {
            for kind in ["keydown", "keyup"] {
                self.until(Some(&frame.session),"Page.dispatchKeyEvent",
                    json!({"type":kind,"key":"Backspace","keyCode":8,"code":"Backspace","location":0,"repeat":false}),deadline)?;
            }
        } else {
            self.until(
                Some(&frame.session),
                "Page.insertText",
                json!({"text":text}),
                deadline,
            )?;
        }
        if self.world(frame)? != context {
            return Err(interrupted());
        }
        Ok(json!(true))
    }

    pub(super) fn load_document(
        &mut self,
        page: &Page,
        url: Option<&str>,
        timeout: Duration,
    ) -> Result<Navigation, Value> {
        let frame = self.main_frame(page)?;
        let session = frame.session.clone();
        let deadline = Instant::now() + timeout;
        self.state.load = Some(Load {
            session: session.clone(),
            frame: frame.id.clone(),
            request: None,
            response: Navigation::default(),
            committed: false,
            ready: false,
            failure: None,
        });
        let result = (|| {
            let response = if let Some(url) = url {
                self.until(
                    Some(&session),
                    "Page.navigate",
                    json!({"frameId":frame.id,"url":url}),
                    deadline,
                )?
            } else {
                self.until(Some(&session), "Page.reload", json!({}), deadline)?
            };
            loop {
                let load = self.state.load.as_ref().ok_or_else(interrupted)?;
                if let Some(error) = &load.failure {
                    return Err(error.clone());
                }
                if load.ready {
                    if response["navigationId"]
                        .as_str()
                        .is_some_and(|id| id != load.response.loader)
                    {
                        return Err(interrupted());
                    }
                    return Ok(());
                }
                self.session_for(&page.id)?;
                self.receive(deadline)?;
            }
        })();
        let load = self.state.load.take().ok_or_else(interrupted)?;
        result?;
        Ok(load.response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn committed_document_retains_its_own_isolated_world() {
        let mut tab = Tab::default();
        tab.update("Page.frameAttached", &json!({"frameId":"main"}));
        for id in ["one", "two"] {
            tab.update(
                "Runtime.executionContextCreated",
                &json!({
                    "executionContextId":id,"auxData":{"name":WORLD,"frameId":"main"}
                }),
            );
            tab.update(
                "Page.navigationCommitted",
                &json!({
                    "frameId":"main","url":"https://example.test/","navigationId":id
                }),
            );
            let doc = tab.main().unwrap();
            assert_eq!(doc.loader, id);
            assert_eq!(doc.world.as_ref(), Some(&json!(id)));
            tab.update(
                "Runtime.executionContextDestroyed",
                &json!({"executionContextId":id}),
            );
            assert!(tab.main().unwrap().world.is_none());
        }
    }
}
