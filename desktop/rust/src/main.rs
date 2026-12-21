#[cfg(not(feature = "smoke"))]
mod browser;
#[cfg_attr(feature = "smoke", allow(dead_code))]
mod cards;
#[cfg(not(feature = "smoke"))]
mod checkout;
mod export;
mod flow;
mod history;
#[cfg_attr(feature = "smoke", allow(dead_code, unused_imports))]
mod proxy;
mod vault;
#[cfg(not(feature = "smoke"))]
mod worker;
#[cfg(feature = "smoke")]
#[path = "fixture.rs"]
mod worker;

use flow::{issue, Flow, Reply};
use muda::{
    accelerator::{Accelerator, Code, Modifiers},
    Menu, MenuEvent, MenuItem, PredefinedMenuItem as StdItem, Submenu,
};
use objc2_app_kit::NSPasteboard;
use objc2_foundation::NSString;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    borrow::Cow,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use tao::{
    dpi::{LogicalPosition, LogicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::macos::WindowBuilderExtMacOS,
    window::WindowBuilder,
};
use wry::{
    http::{Request, Response},
    NewWindowResponse, WebViewBuilder,
};

const HOME: &str = "sessionapp://localhost/";
const POLICY: &str = "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'";

fn asset(request: Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let uri = request.uri();
    let name = if request.method() == "GET"
        && uri.scheme_str() == Some("sessionapp")
        && uri.authority().map(|a| a.as_str()) == Some("localhost")
        && uri.query().is_none()
    {
        uri.path()
    } else {
        ""
    };
    let (mime, bytes): (&str, &[u8]) = match name {
        "/" => ("text/html", include_bytes!("../ui/index.html")),
        "/style.css" => ("text/css", include_bytes!("../ui/style.css")),
        "/app.js" => ("text/javascript", include_bytes!("../ui/app.js")),
        "/model.js" => ("text/javascript", include_bytes!("../ui/model.js")),
        // Serve the shared offline data as a module without enabling WebView network requests.
        "/us-address-examples.js" => (
            "text/javascript",
            concat!(
                "export default ",
                include_str!("../../../public/us-address-examples.json"),
                ";"
            )
            .as_bytes(),
        ),
        "/us-billing-regions.js" => (
            "text/javascript",
            concat!(
                "export default ",
                include_str!("../../../public/us-billing-regions.json"),
                ";"
            )
            .as_bytes(),
        ),
        "/card-parser.js" => ("text/javascript", include_bytes!("../ui/card-parser.js")),
        "/session-input.js" => ("text/javascript", include_bytes!("../ui/session-input.js")),
        _ => {
            return Response::builder()
                .status(404)
                .body(Cow::Borrowed(&[][..]))
                .unwrap()
        }
    };
    Response::builder()
        .header("Content-Type", format!("{mime}; charset=utf-8"))
        .header("Content-Security-Policy", POLICY)
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .body(Cow::Borrowed(bytes))
        .unwrap()
}

#[derive(Deserialize)]
struct Action {
    id: u32,
    op: String,
    #[serde(default)]
    data: Value,
}
enum Ui {
    Action(Action),
    Result(u32, Reply),
    Export(u32, Vec<history::Record>),
    Close,
    Menu(String),
    Stopped(i32),
}

fn install_menu() -> Menu {
    let key = |code| Some(Accelerator::new(Some(Modifiers::SUPER), code));
    let app = Submenu::with_items(
        "Session",
        true,
        &[
            &MenuItem::with_id("settings", "设置…", true, key(Code::Comma)),
            &MenuItem::with_id("history", "账号关联记录", true, key(Code::KeyY)),
            &MenuItem::with_id("releases", "在 GitHub 查看新版本…", true, None),
            &StdItem::separator(),
            &StdItem::hide(Some("隐藏 Session")),
            &StdItem::hide_others(Some("隐藏其他应用")),
            &StdItem::separator(),
            &MenuItem::with_id("quit", "退出 Session", true, key(Code::KeyQ)),
        ],
    )
    .unwrap();
    let edit = Submenu::with_items(
        "编辑",
        true,
        &[
            &StdItem::undo(Some("撤销")),
            &StdItem::redo(Some("重做")),
            &StdItem::separator(),
            &StdItem::cut(Some("剪切")),
            &StdItem::copy(Some("复制")),
            &StdItem::paste(Some("粘贴")),
            &StdItem::select_all(Some("全选")),
        ],
    )
    .unwrap();
    let window = Submenu::with_items(
        "窗口",
        true,
        &[
            &StdItem::minimize(Some("最小化")),
            &StdItem::maximize(Some("缩放")),
            &StdItem::fullscreen(Some("全屏")),
            &StdItem::separator(),
            &MenuItem::with_id("quit-window", "关闭窗口", true, key(Code::KeyW)),
        ],
    )
    .unwrap();
    let menu = Menu::with_items(&[&app, &edit, &window]).unwrap();
    menu.init_for_nsapp();
    menu
}

// Clipboard access is initiated by explicit buttons in the packaged view.
// There is no clipboard watcher, background read or access from remote pages.
fn clipboard(op: &str, data: &Value) -> Reply {
    let board = NSPasteboard::generalPasteboard();
    let kind = NSString::from_str("public.utf8-plain-text");
    if op == "paste" {
        let s = board
            .stringForType(&kind)
            .ok_or_else(|| issue("EMPTY", "剪贴板中没有文字。"))?
            .to_string();
        if s.len() > 262144 {
            return Err(issue("SIZE", "剪贴板内容过长。"));
        }
        Ok(json!(s))
    } else {
        let s = data["text"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() < 4096)
            .ok_or_else(|| issue("EMPTY", "没有可复制的账单信息。"))?;
        board.clearContents();
        if board.setString_forType(&NSString::from_str(s), &kind) {
            Ok(json!(true))
        } else {
            Err(issue("COPY", "未能复制，请选中文字后按 ⌘C。"))
        }
    }
}

// With an empty cache, the user can install the pinned browser from step one.
// Explicit runtime checks must also confirm a complete installation.
fn install_check(info: &serde_json::Value, require_camoufox: bool) -> bool {
    let fox = &info["camoufox"];
    fox["version"].as_str().is_some_and(|v| !v.is_empty())
        && (fox["ready"] == true
            || (!require_camoufox
                && fox["ready"] == false
                && fox["error"]["code"] == "CAMOUFOX_MISSING"))
}

fn main() {
    // The installer check runs the shipped WebView and native service once.
    // Only the initial boot message is accepted. No user vault is opened.
    let check_install = std::env::args_os()
        .skip(1)
        .any(|arg| arg == "--check-install");
    let require_camoufox = std::env::args_os().skip(1).any(|arg| arg == "--camoufox");
    let events = EventLoopBuilder::<Ui>::with_user_event().build();
    let window = WindowBuilder::new()
        .with_visible(!check_install)
        .with_title(if cfg!(feature = "dev") {
            "Session · 开发预览"
        } else {
            "Session · 个人订阅"
        })
        .with_inner_size(LogicalSize::new(1040.0, 732.0))
        .with_min_inner_size(LogicalSize::new(800.0, 610.0))
        .with_title_hidden(true)
        .with_titlebar_transparent(true)
        .with_fullsize_content_view(true)
        .with_traffic_light_inset(LogicalPosition::new(18.0, 18.0))
        .with_automatic_window_tabbing(false)
        .build(&events)
        .expect("创建桌面窗口失败");
    if let Some(m) = window.current_monitor() {
        let scale = m.scale_factor();
        let screen = m.size().to_logical::<f64>(scale);
        let start = m.position().to_logical::<f64>(scale);
        let height = (screen.height - 96.0).clamp(610.0, 732.0);
        let width = (screen.width - 60.0).clamp(800.0, 1040.0);
        #[cfg(feature = "smoke")]
        let (width, height) = if std::env::var_os("SESSION_TEST_COMPACT").is_some() {
            (800.0, 610.0)
        } else {
            (width, height)
        };
        window.set_inner_size(LogicalSize::new(width, height));
        window.set_outer_position(LogicalPosition::new(
            start.x + (screen.width - width) / 2.0,
            start.y + (screen.height - height) / 2.0,
        ));
    }
    let menu = install_menu();
    let notify = events.create_proxy();
    MenuEvent::set_event_handler(Some(move |e: MenuEvent| {
        let _ = notify.send_event(match e.id().as_ref() {
            "quit" | "quit-window" => Ui::Close,
            id => Ui::Menu(id.to_string()),
        });
    }));
    let notify = events.create_proxy();
    let (tx, rx) = mpsc::sync_channel::<Action>(16);
    thread::spawn(move || {
        let service = worker::Service::default();
        if check_install {
            let mut worker = service;
            let result = rx
                .recv_timeout(Duration::from_secs(20))
                .ok()
                .filter(|action| action.op == "boot" && action.data == json!({}))
                .and_then(|_| flow::Worker::ask(&mut worker, "boot", json!({})).ok());
            drop(worker);
            let ready = result.is_some_and(|info| install_check(&info, require_camoufox));
            #[cfg(not(feature = "smoke"))]
            let ready = ready && (!require_camoufox || browser::check_camoufox());
            if ready {
                println!("SESSION_INSTALL_OK");
            } else if require_camoufox {
                eprintln!("未能确认 Camoufox 内核已就绪，请检查安装和核心文件。");
            } else {
                eprintln!("未能确认桌面界面、内置服务和浏览器安装状态。");
            }
            let _ = notify.send_event(Ui::Stopped(i32::from(!ready)));
            return;
        }
        #[cfg(feature = "smoke")]
        let storage = vault::Memory;
        #[cfg(not(feature = "smoke"))]
        let storage = vault::LocalJson::new(vault::data_root());
        #[cfg(not(feature = "smoke"))]
        browser::recover_profiles();
        let mut flow = Flow::new(service, storage);
        for message in rx {
            let event = if message.op == "exportHistory" && message.data == json!({}) {
                match flow.records() {
                    Ok(rows) => Ui::Export(message.id, rows),
                    Err(error) => Ui::Result(message.id, Err(error)),
                }
            } else {
                Ui::Result(message.id, flow.execute(&message.op, message.data))
            };
            if notify.send_event(event).is_err() {
                break;
            }
        }
        drop(flow);
        let _ = notify.send_event(Ui::Stopped(0));
    });

    let notify = events.create_proxy();
    let builder = WebViewBuilder::new()
        .with_incognito(true)
        .with_devtools(false)
        .with_back_forward_navigation_gestures(false)
        .with_navigation_handler(|url| url == HOME)
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_custom_protocol("sessionapp".into(), |_, request| asset(request))
        .with_ipc_handler(move |frame| {
            if *frame.uri() != HOME || frame.body().len() > 300000 {
                return;
            }
            if let Ok(action) = serde_json::from_str::<Action>(frame.body()) {
                if check_install && action.op != "boot" {
                    return;
                }
                let _ = notify.send_event(Ui::Action(action));
            }
        });
    #[cfg(feature = "smoke")]
    let builder = builder
        .with_background_throttling(wry::BackgroundThrottlingPolicy::Disabled)
        .with_initialization_script(concat!(
            "const expectedSessionVersion = '",
            env!("CARGO_PKG_VERSION"),
            "';\n",
            include_str!("../smoke.js")
        ));
    let web = builder
        .with_url(HOME)
        .build(&window)
        .expect("启动系统 WebKit 失败");
    let mut requests = Some(tx);
    let mut loaded = false;
    let mut stopping = None;
    events.run(move |event, _, control| {
        let _keep_menu = &menu;
        *control = ControlFlow::Wait;
        let answer = |id: u32, reply: Reply| {
            let payload = match reply {
                Ok(value) => json!({"result":value}),
                Err(error) => json!({"error":error}),
            };
            let _ = web.evaluate_script(&format!("window.sessionReceive({id},{payload})"));
        };
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            }
            | Event::UserEvent(Ui::Close) => {
                if loaded {
                    let _ = web.evaluate_script("window.sessionClose()");
                } else {
                    requests.take();
                    stopping = Some(Instant::now());
                }
            }
            Event::UserEvent(Ui::Menu(name)) if loaded => {
                let _ = web.evaluate_script(&format!("window.sessionMenu({})", json!(name)));
            }
            Event::UserEvent(Ui::Action(action)) if requests.is_some() => {
                match action.op.as_str() {
                    "close" => {
                        requests.take();
                        stopping = Some(Instant::now());
                    }
                    "drag" => {
                        let _ = window.drag_window();
                    }
                    "activate" => {
                        window.set_focus();
                    }
                    "copy" | "paste" => answer(action.id, clipboard(&action.op, &action.data)),
                    #[cfg(feature = "smoke")]
                    "smoke" => {
                        let ok = action.data["ok"] == true;
                        println!(
                            "SESSION_SMOKE {} {}",
                            if ok { "OK" } else { "FAILED" },
                            action.data["stage"]
                        );
                        requests.take();
                        stopping = Some(Instant::now());
                    }
                    _ => {
                        if action.op == "boot" {
                            loaded = true;
                        }
                        let id = action.id;
                        if requests.as_ref().unwrap().try_send(action).is_err() {
                            answer(id, Err(issue("BUSY", "当前操作尚未完成，请稍后重试。")));
                        }
                    }
                }
            }
            Event::UserEvent(Ui::Result(id, result)) => answer(id, result),
            Event::UserEvent(Ui::Export(id, rows)) => answer(id, export::save(&rows)),
            Event::UserEvent(Ui::Stopped(code)) => {
                *control = ControlFlow::ExitWithCode(code);
                return;
            }
            Event::WindowEvent {
                event: WindowEvent::Focused(false),
                ..
            } if loaded => {
                let _ = web.evaluate_script("window.sessionBlurred?.()");
            }
            Event::WindowEvent {
                event: WindowEvent::Focused(true),
                ..
            } if loaded => {
                let _ = web.evaluate_script("window.sessionFocused?.()");
            }
            Event::LoopDestroyed => {
                requests.take();
            }
            _ => {}
        }
        if let Some(start) = stopping {
            let deadline = start + Duration::from_secs(36);
            if Instant::now() >= deadline {
                *control = ControlFlow::Exit;
            } else {
                *control = ControlFlow::WaitUntil(deadline);
            }
        }
    });
}

#[cfg(test)]
mod assets {
    use super::*;
    #[test]
    fn fresh_install_can_boot_but_explicit_check_requires_camoufox() {
        let mut info = serde_json::json!({"camoufox":{"version":"test","ready":false,
            "error":{"code":"CAMOUFOX_MISSING"}}});
        assert!(install_check(&info, false));
        assert!(!install_check(&info, true));
        info["camoufox"]["error"]["code"] = serde_json::json!("CAMOUFOX_INCOMPLETE");
        assert!(!install_check(&info, false));
        info["camoufox"]["ready"] = serde_json::json!(true);
        assert!(install_check(&info, true));
        assert!(!install_check(&serde_json::json!({}), false));
    }

    #[test]
    fn address_references_are_local_unique_and_match_postal_places() {
        let examples: Value =
            serde_json::from_str(include_str!("../../../public/us-address-examples.json")).unwrap();
        let regions: Value =
            serde_json::from_str(include_str!("../../../public/us-billing-regions.json")).unwrap();
        let mut count = 0;
        for state in regions["states"].as_array().unwrap() {
            let code = state["code"].as_str().unwrap();
            let by_city = examples[code].as_object().unwrap();
            assert!(by_city.len() > 40);
            for (name, rows) in by_city {
                let city = state["cities"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|v| v["name"] == *name)
                    .unwrap();
                let mut seen = std::collections::HashSet::new();
                for row in rows.as_array().unwrap() {
                    assert!(city["postalCodes"]
                        .as_array()
                        .unwrap()
                        .contains(&row["postalCode"]));
                    let line = row["line1"].as_str().unwrap();
                    assert!(line.starts_with(|c: char| c.is_ascii_digit()));
                    assert!(seen.insert(line.to_lowercase()));
                    assert!(!row["place"].as_str().unwrap().is_empty());
                    assert!(!row["source"].as_str().unwrap().is_empty());
                    count += 1;
                }
            }
        }
        assert!(count >= 2500);
    }
}
