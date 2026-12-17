use crate::flow::{issue, Reply, Worker};
use serde_json::{json, Value};
use std::{
    env,
    io::{BufRead, BufReader, Read, Write},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub struct Pipe {
    process: Child,
    writer: Option<ChildStdin>,
    reader: BufReader<ChildStdout>,
}

fn offline() -> Value {
    issue(
        "WORKER_UNAVAILABLE",
        "订阅服务暂时不可用，请退出并重新打开应用。",
    )
}

impl Pipe {
    #[cfg(not(feature = "dev"))]
    fn command() -> std::io::Result<Command> {
        let exe = env::current_exe()?;
        let contents = exe
            .parent()
            .and_then(|p| p.parent())
            .ok_or(std::io::ErrorKind::NotFound)?;
        let mut command = Command::new(contents.join("Helpers/node"));
        command
            .current_dir(contents.join("Resources/launcher"))
            .arg("src/personal-worker.js");
        Ok(command)
    }
    // The preview runs from the checkout. Release builds only have the
    // bundle-relative code above and never accept a Node override.
    #[cfg(feature = "dev")]
    fn command() -> std::io::Result<Command> {
        let node = env::var_os("SESSION_DEV_NODE").ok_or(std::io::ErrorKind::NotFound)?;
        let mut command = Command::new(node);
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        command.current_dir(root).arg(if cfg!(feature = "smoke") {
            "test/personal-smoke.js"
        } else {
            "src/personal-worker.js"
        });
        Ok(command)
    }
    pub fn start() -> std::io::Result<Self> {
        let mut command = Self::command()?;
        command
            .env_clear()
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .env("LANG", "zh_CN.UTF-8")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for name in [
            "HOME",
            "USER",
            "LOGNAME",
            "TMPDIR",
            "TZ",
            "LC_CTYPE",
            "__CF_USER_TEXT_ENCODING",
        ] {
            if let Some(value) = env::var_os(name) {
                command.env(name, value);
            }
        }
        let mut process = command.spawn()?;
        let writer = process.stdin.take();
        let reader = BufReader::new(process.stdout.take().unwrap());
        Ok(Self {
            process,
            writer,
            reader,
        })
    }
    fn request(&mut self, op: &str, data: Value) -> std::io::Result<Value> {
        let mut bytes = serde_json::to_vec(&json!({"op":op, "data":data}))?;
        bytes.push(b'\n');
        self.writer
            .as_mut()
            .ok_or(std::io::ErrorKind::BrokenPipe)?
            .write_all(&bytes)?;
        let mut line = Vec::new();
        self.reader
            .by_ref()
            .take(2_000_000)
            .read_until(b'\n', &mut line)?;
        if line.last() != Some(&b'\n') {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        Ok(serde_json::from_slice(&line)?)
    }
}

impl Worker for Option<Pipe> {
    fn ask(&mut self, op: &str, data: Value) -> Reply {
        let Some(pipe) = self else {
            return Err(offline());
        };
        match pipe.request(op, data) {
            Ok(mut frame) if frame["error"].is_object() => Err(frame["error"].take()),
            Ok(mut frame) if frame.get("result").is_some() => Ok(frame["result"].take()),
            _ => {
                *self = None;
                Err(offline())
            }
        }
    }
}

impl Drop for Pipe {
    fn drop(&mut self) {
        // EOF lets the child close Chrome and remove the isolated profile first.
        drop(self.writer.take());
        let until = Instant::now() + Duration::from_secs(34);
        while let Ok(None) = self.process.try_wait() {
            if Instant::now() > until {
                let _ = self.process.kill();
                let _ = self.process.wait();
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
}
