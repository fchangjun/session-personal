//! Optional, explicit component installation. Stage beside the final folder
//! and publish only after both the archive and the extracted build check out.
use super::camoufox::PIN;
use super::*;
use ring::digest::{Context, SHA256};
use std::{
    ffi::CString,
    fs::{self, DirBuilder, File},
    io::Read,
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, OpenOptionsExt},
    },
    path::Path,
    process::{Command, Stdio},
    sync::atomic::AtomicU8,
};

const SPACE: u64 = 4_500_000_000;

pub fn install_progress(phase: u8) -> String {
    match phase {
        100 => "正在校验 Camoufox 下载文件…".into(),
        101 => "校验通过，正在解压 Camoufox…".into(),
        _ => format!("正在下载 Camoufox　{}% / 1.3 GB", phase.min(99)),
    }
}

fn check(cancel: &AtomicBool) -> Result<(), Value> {
    if cancel.load(Ordering::Acquire) {
        Err(cancelled())
    } else {
        Ok(())
    }
}

fn fail() -> Value {
    issue(
        "CAMOUFOX_INSTALL_FAILED",
        "无法安装 Camoufox，请检查缓存目录权限和可用空间后重试。",
    )
}

fn free_space(path: &Path) -> io::Result<u64> {
    let path = CString::new(path.as_os_str().as_bytes())?;
    let mut info = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: the C string and output buffer stay valid for the call; the
    // structure is read only after statvfs initialized it successfully.
    let v = unsafe {
        if libc::statvfs(path.as_ptr(), info.as_mut_ptr()) != 0 {
            return Err(io::Error::last_os_error());
        }
        info.assume_init()
    };
    Ok(u64::from(v.f_bavail).saturating_mul(v.f_frsize))
}

fn run(
    command: &mut Command,
    cancel: &AtomicBool,
    mut tick: impl FnMut(),
    error: fn() -> Value,
) -> Result<(), Value> {
    check(cancel)?;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| error())?;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return if status.success() {
                    check(cancel)
                } else {
                    Err(error())
                }
            }
            Ok(None) if !cancel.load(Ordering::Acquire) => {
                tick();
                thread::sleep(Duration::from_millis(120));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                check(cancel)?;
                return Err(error());
            }
        }
    }
}

pub(super) fn verify(
    path: &Path,
    bytes: u64,
    digest: &str,
    cancel: &AtomicBool,
) -> Result<(), Value> {
    let mismatch = || {
        issue(
            "CAMOUFOX_CHECKSUM",
            "Camoufox 下载文件不完整或校验不通过，已停止安装。",
        )
    };
    let mut file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| fail())?;
    let meta = file.metadata().map_err(|_| fail())?;
    if !meta.is_file() || meta.len() != bytes {
        return Err(mismatch());
    }
    let mut hash = Context::new(&SHA256);
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        check(cancel)?;
        let len = file.read(&mut buf).map_err(|_| fail())?;
        if len == 0 {
            break;
        }
        hash.update(&buf[..len]);
    }
    let actual = hash
        .finish()
        .as_ref()
        .iter()
        .map(|x| format!("{x:02x}"))
        .collect::<String>();
    if actual != digest {
        return Err(mismatch());
    }
    Ok(())
}

fn publish(stage: &Path, root: &Path, cancel: &AtomicBool) -> Reply {
    check(cancel)?;
    let metadata = json!({"version":"156.0.1","build":"beta.36","sha256":PIN.sha256,
        "asset_size":PIN.bytes,"prerelease":true});
    fs::set_permissions(stage, fs::Permissions::from_mode(0o700)).map_err(|_| fail())?;
    let mut file = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(stage.join("version.json"))
        .map_err(|_| fail())?;
    file.write_all(metadata.to_string().as_bytes())
        .map_err(|_| fail())?;
    drop(file);
    camoufox::executable_in(stage).ok_or_else(fail)?;
    check(cancel)?;
    let dest = root.join(PIN.directory);
    if dest.symlink_metadata().is_err() {
        if let Err(error) = fs::rename(stage, &dest) {
            if dest.symlink_metadata().is_err() {
                return Err(if error.kind() == io::ErrorKind::PermissionDenied {
                    issue(
                        "CAMOUFOX_INSTALL_FAILED",
                        "无法写入 Camoufox 目录，请检查本机缓存目录权限。",
                    )
                } else {
                    fail()
                });
            }
        }
    }
    // A concurrent installation is acceptable only when complete.
    camoufox::find(root)?;
    Ok(json!({"status":"installed"}))
}

pub fn install_camoufox(cancel: &AtomicBool, progress: &AtomicU8) -> Reply {
    check(cancel)?;
    let root = camoufox::root().ok_or_else(fail)?;
    if let Ok(existing) = camoufox::find(&root) {
        camoufox::verify_runtime(&existing, cancel)?;
        return Ok(json!({"status":"installed"}));
    }
    if root.join(PIN.directory).symlink_metadata().is_ok() {
        return Err(issue(
            "CAMOUFOX_INCOMPLETE",
            "内核目录已有不完整的同版本文件，请先移走该目录，或在安装说明中查看处理方法。",
        ));
    }
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)
        .map_err(|_| fail())?;
    if !root.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return Err(fail());
    }
    if free_space(&root).map_err(|_| fail())? < SPACE {
        return Err(issue(
            "CAMOUFOX_SPACE",
            "安装期间需要至少 4.5 GB 可用空间。请先释放空间，再重新安装。",
        ));
    }
    let temp = tempfile::Builder::new()
        .prefix(".session-install-")
        .tempdir_in(&root)
        .map_err(|_| fail())?;
    let archive = temp.path().join("browser.zip");
    let stage = temp.path().join("browser");
    let mut download = Command::new("/usr/bin/curl");
    download
        .args([
            "-q",
            "--fail",
            "--silent",
            "--location",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
            "--retry",
            "2",
            "--connect-timeout",
            "25",
            "--max-time",
            "2700",
            "--speed-limit",
            "1024",
            "--speed-time",
            "60",
            "--max-filesize",
            &PIN.bytes.to_string(),
            "--output",
        ])
        .arg(&archive)
        .arg(PIN.url);
    run(
        &mut download,
        cancel,
        || {
            let size = archive.metadata().map_or(0, |m| m.len());
            progress.store(
                (size.saturating_mul(100) / PIN.bytes).min(99) as u8,
                Ordering::Release,
            );
        },
        || {
            issue(
                "CAMOUFOX_DOWNLOAD",
                "下载 Camoufox 失败，请检查系统网络能否访问 GitHub，再重新安装。",
            )
        },
    )?;
    progress.store(100, Ordering::Release);
    verify(&archive, PIN.bytes, PIN.sha256, cancel)?;
    progress.store(101, Ordering::Release);
    let mut extract = Command::new("/usr/bin/ditto");
    extract.args(["-x", "-k"]).arg(&archive).arg(&stage);
    run(&mut extract, cancel, || {}, fail)?;
    camoufox::verify_runtime(&stage.join("Camoufox.app/Contents/MacOS/camoufox"), cancel)?;
    publish(&stage, &root, cancel)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn stage(root: &Path) -> PathBuf {
        let dir = root.join("staged");
        let contents = dir.join("Camoufox.app/Contents");
        fs::create_dir_all(contents.join("MacOS")).unwrap();
        fs::create_dir_all(contents.join("Resources/browser")).unwrap();
        for fixture in [
            "MacOS/camoufox",
            "MacOS/XUL",
            "Resources/omni.ja",
            "Resources/browser/omni.ja",
            "Resources/camoufox.cfg",
            "Resources/properties.json",
        ] {
            fs::write(contents.join(fixture), "fixture").unwrap();
        }
        fs::write(
            contents.join("Resources/application.ini"),
            format!("[App]\nVersion={}\n", camoufox::VERSION),
        )
        .unwrap();
        fs::set_permissions(
            contents.join("MacOS/camoufox"),
            fs::Permissions::from_mode(0o700),
        )
        .unwrap();
        dir
    }

    #[test]
    fn recognizes_the_paired_build_only_and_preserves_broken_installs() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        assert_eq!(camoufox::find(dir).unwrap_err()["code"], "CAMOUFOX_MISSING");
        let path = stage(dir);
        let cancel = AtomicBool::new(true);
        assert_eq!(
            publish(&path, dir, &cancel).unwrap_err()["code"],
            "CANCELLED"
        );
        assert!(!dir.join(PIN.directory).exists());
        cancel.store(false, Ordering::Release);
        publish(&path, dir, &cancel).unwrap();
        let exe = camoufox::find(dir).unwrap();
        assert!(exe.starts_with(dir.join(PIN.directory)));
        // Valid-looking metadata alone never authorizes the fixture binary.
        assert_eq!(
            camoufox::verify_runtime(&exe, &cancel).unwrap_err()["code"],
            "CAMOUFOX_INCOMPLETE"
        );
        let meta = dir.join(PIN.directory).join("version.json");
        assert_eq!(meta.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(
            meta.parent()
                .unwrap()
                .metadata()
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        let contents = fs::read(&meta).unwrap();
        let mut wrong_arch: Value = serde_json::from_slice(&contents).unwrap();
        wrong_arch["sha256"] = json!(if cfg!(target_arch = "x86_64") {
            "0ad5663e40f4a2a836e28747256b79f39a5105905f1b244139a7a391f85fda32"
        } else {
            "abe133d2b1c7a8afe5a6af5f44adfd3169b16d4cc2268e99a81a41a6853f5782"
        });
        fs::write(&meta, wrong_arch.to_string()).unwrap();
        assert_eq!(
            camoufox::find(dir).unwrap_err()["code"],
            "CAMOUFOX_INCOMPLETE"
        );
        fs::write(&meta, b"{}").unwrap();
        assert_eq!(
            camoufox::find(dir).unwrap_err()["code"],
            "CAMOUFOX_INCOMPLETE"
        );
        assert!(publish(&stage(dir), dir, &cancel).is_err());
        assert_eq!(fs::read(&meta).unwrap(), b"{}");
        fs::write(meta, contents).unwrap();
        fs::rename(dir.join(PIN.directory), dir.join(camoufox::VERSION)).unwrap();
        let exe = camoufox::find(dir).unwrap();
        fs::remove_file(&exe).unwrap();
        std::os::unix::fs::symlink("/usr/bin/true", exe).unwrap();
        assert!(camoufox::find(dir).is_err());
    }

    #[test]
    fn cancellation_terminates_component_process() {
        let cancel = AtomicBool::new(false);
        let mut command = Command::new("/bin/sleep");
        command.arg("10");
        let start = Instant::now();
        let result = run(
            &mut command,
            &cancel,
            || cancel.store(true, Ordering::Release),
            fail,
        );
        assert_eq!(result.unwrap_err()["code"], "CANCELLED");
        assert!(start.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn fails_closed_on_short_corrupt_or_cancelled_downloads() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("fixture");
        fs::write(&file, b"abc").unwrap();
        let cancel = AtomicBool::new(false);
        let digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        verify(&file, 3, digest, &cancel).unwrap();
        assert!(verify(&file, 4, digest, &cancel).is_err());
        fs::write(&file, b"abd").unwrap();
        assert_eq!(
            verify(&file, 3, digest, &cancel).unwrap_err()["code"],
            "CAMOUFOX_CHECKSUM"
        );
        cancel.store(true, Ordering::Release);
        assert_eq!(
            verify(&file, 3, digest, &cancel).unwrap_err()["code"],
            "CANCELLED"
        );
        assert!(install_camoufox(&cancel, &AtomicU8::new(0)).is_err());
        assert!(install_progress(100).contains("校验"));
        assert!(install_progress(101).contains("解压"));
    }
}
