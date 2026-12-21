// Camoufox Juggler uses NUL-delimited JSON on fds 3/4.
// No debugger port is open and no credentials are supplied on the command line.
use super::camoufox;
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
        unix::{fs::OpenOptionsExt, net::UnixStream, process::CommandExt},
    },
    path::{Path, PathBuf},
    process::{Child, Stdio},
    time::Duration,
};
use tempfile::TempDir;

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
    // symlinked directory or unfamiliar browser lock is reason to leave it alone.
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
        if !gone(json["pid"].as_i64()?.try_into().ok()?) {
            return None;
        }
        if json["engine"] == "session-rust-camoufox" {
            // Firefox does not use SingletonLock. Never guess from
            // the absence of one. The owner and the specific child must both
            // be gone, and no profile lock may still be held.
            if !gone(json["browserPid"].as_i64()?.try_into().ok()?) {
                return None;
            }
            for name in ["lock", "parent.lock", ".parentlock"] {
                let lock = match fs::File::options()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                    .open(path.join(name))
                {
                    Ok(f) if f.metadata().ok()?.is_file() => f,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                    _ => return None,
                };
                let mut info = libc::flock {
                    l_start: 0,
                    l_len: 0,
                    l_pid: 0,
                    l_type: libc::F_WRLCK,
                    l_whence: libc::SEEK_SET as _,
                };
                // SAFETY: live descriptor and initialized record, read-only lock query.
                if unsafe { libc::fcntl(lock.as_raw_fd(), libc::F_GETLK, &mut info) } < 0
                    || info.l_type != libc::F_UNLCK
                {
                    return None;
                }
            }
            return Some(true);
        }
        // Only for cleaning up stale profiles from releases through 1.2.0.
        if json["engine"] != "session-rust-chrome" {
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
    tempfile::Builder::new()
        .prefix(PREFIX)
        .rand_bytes(SUFFIX_BYTES)
        .permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700))
        .tempdir_in(base)
}

fn mark(dir: &TempDir, browser_pid: u32) -> io::Result<()> {
    let mut owner = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(dir.path().join("owner.json"))?;
    let info = serde_json::json!({"engine":"session-rust-camoufox","pid":std::process::id(),"browserPid":browser_pid});
    write!(owner, "{info}")
}

fn profile() -> io::Result<TempDir> {
    #[cfg(any(test, feature = "smoke"))]
    let base: PathBuf = std::env::temp_dir();
    #[cfg(not(any(test, feature = "smoke")))]
    let base = sessions()?;
    profile_at(&base)
}

fn duplicate(fd: RawFd) -> io::Result<OwnedFd> {
    // SAFETY: fcntl allocates an independent descriptor above both pipe slots.
    let fd = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 5) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: this fresh descriptor has a single owner.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

pub(super) fn proxy_port(address: &str) -> io::Result<u16> {
    address
        .strip_prefix("http://127.0.0.1:")
        .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse::<std::num::NonZeroU16>().ok())
        .map(std::num::NonZeroU16::get)
        .ok_or_else(|| io::ErrorKind::InvalidInput.into())
}

pub(super) fn spawn(
    exe: &Path,
    proxy: Option<&str>,
    width: u16,
    height: u16,
    headless: bool,
) -> io::Result<(Child, UnixStream, UnixStream, TempDir)> {
    let port = proxy.map(proxy_port).transpose()?;
    let profile = profile()?;
    let mut cmd = camoufox::command(exe, profile.path(), port, width, height, headless)?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let (writer, child_in) = UnixStream::pair()?;
    let (reader, child_out) = UnixStream::pair()?;
    writer.set_write_timeout(Some(Duration::from_millis(600)))?;
    reader.set_read_timeout(Some(Duration::from_millis(100)))?;
    let input = duplicate(child_in.as_raw_fd())?;
    let output = duplicate(child_out.as_raw_fd())?;
    // SAFETY: only dup2 and errno access run between fork and exec. The
    // duplicated endpoints are >=5, remain owned until spawn returns, and
    // automatically close on exec. dup2 clears CLOEXEC on the two pipe fds.
    unsafe {
        cmd.pre_exec(move || {
            if libc::dup2(input.as_raw_fd(), 3) < 0 || libc::dup2(output.as_raw_fd(), 4) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn()?;
    if let Err(error) = mark(&profile, child.id()) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok((child, writer, reader, profile))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn camoufox_only_accepts_the_private_bridge() {
        assert_eq!(proxy_port("http://127.0.0.1:6543").unwrap(), 6543);
        for bad in [
            "https://127.0.0.1:80",
            "http://127.0.0.1:0",
            "http://127.0.0.1:+1",
            "http://127.0.0.1:99/",
            "http://localhost:1234",
            "http://user:pw@127.0.0.1:99",
        ] {
            assert!(proxy_port(bad).is_err());
        }
    }

    #[test]
    fn firefox_recovery_requires_dead_owner_and_browser_and_no_lock() {
        let root = tempfile::tempdir().unwrap();
        let dir = profile_at(root.path()).unwrap();
        recover(root.path());
        assert!(dir.path().exists());
        let owner = dir.path().join("owner.json");
        let record = |pid| {
            serde_json::json!({"engine":"session-rust-camoufox","pid":2147483647,"browserPid":pid})
                .to_string()
        };
        fs::write(&owner, record(std::process::id())).unwrap();
        recover(root.path());
        assert!(dir.path().exists());
        fs::write(&owner, record(2147483647)).unwrap();
        let lock = dir.path().join(".parentlock");
        std::os::unix::fs::symlink("unknown", &lock).unwrap();
        recover(root.path());
        assert!(dir.path().exists());
        fs::remove_file(&lock).unwrap();
        fs::File::create(&lock).unwrap();
        recover(root.path());
        assert!(!dir.path().exists());
    }
    #[test]
    fn recovers_only_confirmed_stale_profiles() {
        let root = tempfile::tempdir().unwrap();
        let current = profile_at(root.path()).unwrap();
        mark(&current, std::process::id()).unwrap();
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
