// Chrome reads and writes NUL-delimited CDP messages on child fds 3 and 4.
// No debugger port is open and no credentials are supplied on the command line.
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
        unix::{fs::OpenOptionsExt, net::UnixStream, process::CommandExt},
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};
use tempfile::TempDir;

pub(super) const CHROME: &str = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PREFIX: &str = "session-rust-";
const SUFFIX_BYTES: usize = 16;

#[cfg(not(any(test, feature = "smoke")))]
fn sessions() -> io::Result<PathBuf> {
    use std::os::unix::fs::DirBuilderExt;
    let store = crate::vault::data_root()
        .ok_or(io::ErrorKind::NotFound)?
        .join("personal-v2");
    let dir = store.join("sessions");
    for path in [&store, &dir] {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)?;
        if !path.symlink_metadata()?.is_dir() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
    }
    Ok(dir)
}

pub fn recover_profiles() {
    #[cfg(not(any(test, feature = "smoke")))]
    if let Ok(root) = sessions() {
        recover(&root);
    }
}

#[cfg(any(test, not(feature = "smoke")))]
fn recover(root: &Path) {
    // Only remove our own stale profiles. A malformed owner file, live PID,
    // symlinked directory or unfamiliar Chrome lock is reason to leave it alone.
    fn gone(pid: i32) -> bool {
        pid > 0
            // SAFETY: signal zero only checks whether this specific PID exists.
            && unsafe { libc::kill(pid, 0) } < 0
            && io::Error::last_os_error().raw_os_error()==Some(libc::ESRCH)
    }
    fn stale(path: &Path) -> Option<bool> {
        let mut owner = fs::File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path.join("owner.json"))
            .ok()?;
        let meta = owner.metadata().ok()?;
        if !meta.is_file() || meta.len() > 128 {
            return None;
        }
        let json: serde_json::Value = serde_json::from_reader(&mut owner).ok()?;
        if json["engine"] != "session-rust-chrome" || !gone(json["pid"].as_i64()?.try_into().ok()?)
        {
            return None;
        }
        match fs::read_link(path.join("SingletonLock")) {
            Ok(link) => Some(gone(link.to_str()?.rsplit_once('-')?.1.parse().ok()?)),
            Err(err) => Some(err.kind() == io::ErrorKind::NotFound),
        }
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|ty| ty.is_dir())
            && entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_prefix(PREFIX))
                .is_some_and(|suffix| {
                    suffix.len() == SUFFIX_BYTES
                        && suffix.bytes().all(|b| b.is_ascii_alphanumeric())
                })
            && stale(&entry.path()) == Some(true)
        {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

fn profile_at(base: &Path) -> io::Result<TempDir> {
    let dir = tempfile::Builder::new()
        .prefix(PREFIX)
        .rand_bytes(SUFFIX_BYTES)
        .permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700))
        .tempdir_in(base)?;
    let mut owner = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(dir.path().join("owner.json"))?;
    write!(
        owner,
        r#"{{"engine":"session-rust-chrome","pid":{}}}"#,
        std::process::id()
    )?;
    Ok(dir)
}

fn profile() -> io::Result<TempDir> {
    #[cfg(any(test, feature = "smoke"))]
    let base: PathBuf = std::env::temp_dir();
    #[cfg(not(any(test, feature = "smoke")))]
    let base = sessions()?;
    profile_at(&base)
}

fn duplicate(fd: RawFd) -> io::Result<OwnedFd> {
    // SAFETY: fcntl allocates an independent descriptor above both CDP slots.
    let fd = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 5) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: this fresh descriptor has a single owner.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

pub(super) fn spawn(
    proxy: Option<&str>,
    width: u16,
    height: u16,
    headless: bool,
) -> io::Result<(Child, UnixStream, UnixStream, TempDir)> {
    let profile = profile()?;
    let mut profile_arg = std::ffi::OsString::from("--user-data-dir=");
    profile_arg.push(profile.path());
    let mut cmd = Command::new(CHROME);
    cmd.args([
        "--remote-debugging-pipe",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-sync",
        "--disable-extensions",
        "--disable-popup-blocking",
        "--password-store=basic",
        "--use-mock-keychain",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ])
    .arg(format!("--window-size={width},{height}"))
    .arg(profile_arg)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());
    if headless {
        cmd.arg("--headless=new");
    }
    if let Some(url) = proxy {
        // This address must belong to a bridge created in this process.
        if url
            .strip_prefix("http://127.0.0.1:")
            .and_then(|s| s.parse::<std::num::NonZeroU16>().ok())
            .is_none()
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        cmd.arg("--disable-quic")
            .arg(format!("--proxy-server={url}"))
            .arg("--proxy-bypass-list=<-loopback>");
    }
    #[cfg(test)]
    if proxy.is_none() {
        // Offline fixtures use Fetch.fulfillRequest, never the real service.
        cmd.args([
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost",
            "--no-proxy-server",
            "--site-per-process",
        ]);
    }
    cmd.arg("about:blank");
    let (writer, child_in) = UnixStream::pair()?;
    let (reader, child_out) = UnixStream::pair()?;
    writer.set_write_timeout(Some(Duration::from_millis(600)))?;
    reader.set_read_timeout(Some(Duration::from_millis(100)))?;
    let input = duplicate(child_in.as_raw_fd())?;
    let output = duplicate(child_out.as_raw_fd())?;
    // SAFETY: only dup2 and errno access run between fork and exec. The
    // duplicated endpoints are >=5, remain owned until spawn returns, and
    // automatically close on exec. dup2 clears CLOEXEC on the two CDP fds.
    unsafe {
        cmd.pre_exec(move || {
            if libc::dup2(input.as_raw_fd(), 3) < 0 || libc::dup2(output.as_raw_fd(), 4) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok((cmd.spawn()?, writer, reader, profile))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovers_only_confirmed_stale_profiles() {
        let root = tempfile::tempdir().unwrap();
        let current = profile_at(root.path()).unwrap();
        let owned = profile_at(root.path()).unwrap();
        let unrelated = root.path().join("session-legacy");
        fs::create_dir(&unrelated).unwrap();
        let owner = r#"{"engine":"session-rust-chrome","pid":2147483647}"#;
        fs::write(unrelated.join("owner.json"), owner).unwrap();
        fs::write(owned.path().join("owner.json"), owner).unwrap();
        std::os::unix::fs::symlink(
            format!("host-{}", std::process::id()),
            owned.path().join("SingletonLock"),
        )
        .unwrap();
        recover(root.path());
        assert!(owned.path().exists());
        fs::remove_file(owned.path().join("SingletonLock")).unwrap();
        recover(root.path());
        assert!(current.path().exists());
        assert!(unrelated.exists());
        assert!(!owned.path().exists());
    }
}
