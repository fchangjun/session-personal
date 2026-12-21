//! Per-session HTTP CONNECT bridge. Only a random loopback address is handed
//! to Camoufox. The credentials stay in this process and the chosen upstream is
//! mandatory for every connection.
mod config;
mod system;
mod transport;

use crate::{
    flow::{issue, Reply},
    vault::Node,
};
pub use config::{parse, validate};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::Duration,
};
use tokio::{
    io::{copy_bidirectional, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::{oneshot, Semaphore},
    time::{sleep, timeout},
};
use transport::Upstream;

type Result<T> = std::result::Result<T, Value>;
type LastFailure = Arc<Mutex<Option<Value>>>;

fn cancelled() -> Value {
    issue("CANCELLED", "连接测试已取消。")
}
fn unavailable() -> Value {
    issue("PROXY_START_FAILED", "无法启动本次代理，请稍后重试。")
}

pub struct Bridge {
    url: String,
    route: Value,
    failure: LastFailure,
    stop: Option<oneshot::Sender<()>>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Bridge {
    pub fn url(&self) -> String {
        self.url.clone()
    }
    pub fn route(&self) -> Value {
        self.route.clone()
    }
    pub fn failure(&self) -> Option<Value> {
        self.failure.lock().unwrap().clone()
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

async fn serve_one(socket: TcpStream, upstream: Arc<Upstream>, failure: LastFailure) {
    let _ = socket.set_nodelay(true);
    let mut client = BufReader::new(socket);
    let Ok(Ok(headers)) = timeout(Duration::from_secs(8), transport::headers(&mut client)).await
    else {
        return;
    };
    let mut parts = headers
        .lines()
        .next()
        .unwrap_or_default()
        .split_ascii_whitespace();
    let target = match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some("CONNECT"), Some(target), Some("HTTP/1.0" | "HTTP/1.1"), None) => {
            config::authority(target)
        }
        _ => None,
    };
    // The subscription flow only needs HTTPS. Do not forward plain HTTP,
    // caller-supplied proxy headers or arbitrary port requests.
    let Some((host, 443)) = target else {
        let _ = client
            .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
            .await;
        return;
    };
    let result = timeout(Duration::from_secs(12), upstream.tunnel(host, 443))
        .await
        .unwrap_or_else(|_| Err(transport::disconnected()));
    match result {
        Ok(mut remote) => {
            if client
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await
                .is_ok()
            {
                let _ = copy_bidirectional(&mut client, &mut remote).await;
            }
        }
        Err(e) => {
            // Camoufox also connects to background origins while testing. A
            // rejection of those requests says nothing about the trace.
            if matches!(host, "www.cloudflare.com" | "chatgpt.com") {
                *failure.lock().unwrap() = Some(e);
            }
            let _ = client
                .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                .await;
        }
    }
}

async fn prepare(node: Node) -> Result<(TcpListener, Upstream)> {
    let relay = if node.relay_mode == "system" {
        Some(system::relay().await?)
    } else {
        None
    };
    let mut upstream = Upstream { node, relay };
    upstream.detect().await?;
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| unavailable())?;
    Ok((listener, upstream))
}

async fn serve(node: Node, failure: LastFailure, ready: mpsc::Sender<Result<(String, Value)>>) {
    let (listener, upstream) = match prepare(node).await {
        Ok(result) => result,
        Err(e) => {
            let _ = ready.send(Err(e));
            return;
        }
    };
    let Ok(local) = listener.local_addr() else {
        return;
    };
    let route = json!({"protocol":upstream.node.protocol,"relayMode":upstream.node.relay_mode,
        "dnsMode":upstream.node.dns_mode});
    if ready.send(Ok((format!("http://{local}"), route))).is_err() {
        return;
    }
    let upstream = Arc::new(upstream);
    let limit = Arc::new(Semaphore::new(128));
    while let Ok((socket, _)) = listener.accept().await {
        let Ok(permit) = limit.clone().try_acquire_owned() else {
            continue;
        };
        let future = serve_one(socket, upstream.clone(), failure.clone());
        tokio::spawn(async move {
            let _permit = permit;
            future.await;
        });
    }
}

pub fn start(node: &Node, cancel: Arc<AtomicBool>) -> Result<Bridge> {
    validate(node)?;
    if cancel.load(Ordering::Acquire) {
        return Err(cancelled());
    }
    let mut node = node.clone();
    // The caller handles retries and starts a fresh bridge for each route.
    if node.relay_mode == "auto" {
        node.relay_mode = "direct".into();
    }
    if node.dns_mode == "auto" {
        node.dns_mode = "proxy".into();
    }
    let (sender, receiver) = mpsc::channel();
    let (stop, shutdown) = oneshot::channel();
    let failure = LastFailure::default();
    let failures = failure.clone();
    let flag = cancel.clone();
    let thread = thread::Builder::new().name("session-proxy".into()).spawn(move || {
        let Ok(runtime) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return; };
        runtime.block_on(async move {
            tokio::select! {
                _ = serve(node,failures,sender) => {},
                _ = shutdown => {},
                _ = async { while !flag.load(Ordering::Acquire) { sleep(Duration::from_millis(50)).await; } } => {},
            }
        });
        // All tunnels are owned by this runtime. Outstanding resolver calls
        // must not block closing Camoufox or cancelling a pending test.
        runtime.shutdown_background();
    }).map_err(|_|unavailable())?;
    let (url, route) = receiver.recv().map_err(|_| {
        if cancel.load(Ordering::Acquire) {
            cancelled()
        } else {
            unavailable()
        }
    })??;
    Ok(Bridge {
        url,
        route,
        failure,
        stop: Some(stop),
        thread: Some(thread),
    })
}

#[cfg(test)]
mod tests;
