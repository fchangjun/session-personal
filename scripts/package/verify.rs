use super::{capture, plist, run, Build, Result, APP, GUIDE};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const HDI: &str = "/usr/bin/hdiutil";
const EXECUTABLE: &str = "Contents/MacOS/Session";

fn contains(binary: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && binary.windows(needle.len()).any(|w| w == needle)
}

// An allowlist also rejects profiles, hidden files, helper executables and
// symlinks. Only the native host and its declared resources are distributed.
fn inventory(root: &Path, sub: &Path) -> Result<()> {
    for item in fs::read_dir(root.join(sub))? {
        let item = item?;
        let path = sub.join(item.file_name());
        let kind = item.file_type()?;
        match path.to_str().unwrap_or("") {
            "Contents" | "Contents/MacOS" | "Contents/Resources" | "Contents/_CodeSignature"
                if kind.is_dir() =>
            {
                inventory(root, &path)?
            }
            EXECUTABLE
            | "Contents/Info.plist"
            | "Contents/_CodeSignature/CodeResources"
            | "Contents/Resources/Session.icns"
            | "Contents/Resources/LICENSE"
            | "Contents/Resources/THIRD_PARTY_NOTICES.md"
            | "Contents/Resources/Rust-Notices.txt"
            | "Contents/Resources/Rust-Standard-Library.html"
                if kind.is_file() => {}
            _ => return Err(format!("安装包有未声明的文件或链接 {}", path.display()).into()),
        }
    }
    Ok(())
}

pub(super) fn application(build: &Build, app: &Path) -> Result<()> {
    inventory(app, Path::new(""))?;
    build.signing.verify(app)?;
    let native = app.join(EXECUTABLE);
    let info = plist(&app.join("Contents/Info.plist"))?;
    if info["CFBundleIdentifier"] != "local.session.personal"
        || info["CFBundleExecutable"] != "Session"
        || info["LSMinimumSystemVersion"] != "14.0"
        || info["CFBundleShortVersionString"] != build.version
        || info["CFBundleVersion"] != build.build
    {
        return Err("应用信息与项目版本不符。".into());
    }
    let archs = capture(Command::new("/usr/bin/lipo").arg("-archs").arg(&native))?;
    if archs.trim() != build.arch.cpu() {
        return Err("应用架构与安装包不一致。".into());
    }
    let binary = fs::read(&native)?;
    let expected_asset = format!("-mac.{}.zip", build.arch.cpu());
    if !contains(&binary, expected_asset.as_bytes()) {
        return Err("内核下载架构与安装包不一致。".into());
    }
    let links = capture(Command::new("/usr/bin/otool").arg("-L").arg(&native))?;
    if links.contains("libnode")
        || [
            "Helpers/node",
            "Resources/launcher",
            "node_modules/",
            "personal-worker.js",
            "SESSION_DEV_NODE",
        ]
        .iter()
        .any(|s| contains(&binary, s.as_bytes()))
    {
        return Err("检测到 Node 运行时或旧服务引用。".into());
    }
    for path in &build.paths {
        if contains(&binary, format!("{}/", path.display()).as_bytes()) {
            return Err("程序含有本机构建路径，请检查 Rust 路径映射。".into());
        }
    }
    for file in [
        "desktop/rust/ui/index.html",
        "desktop/rust/ui/app.js",
        "desktop/rust/ui/style.css",
        "desktop/rust/ui/model.js",
        "desktop/rust/ui/card-parser.js",
        "desktop/rust/ui/session-input.js",
        "public/us-billing-regions.json",
        "public/us-address-examples.json",
    ] {
        if !contains(&binary, &fs::read(file)?) {
            return Err(format!("缺少当前版本的界面资源 {file}").into());
        }
    }
    if contains(&binary, b"SESSION_SMOKE OK") || !contains(&binary, b"SESSION_INSTALL_OK") {
        return Err("请检查安装自检功能和测试构建标记。".into());
    }
    let resources = app.join("Contents/Resources");
    for file in ["LICENSE", "THIRD_PARTY_NOTICES.md"] {
        if fs::read(resources.join(file))? != fs::read(file)? {
            return Err(format!("安装包内的 {file} 与项目不一致").into());
        }
    }
    if fs::read(resources.join("Session.icns"))? != fs::read("scripts/package/Session.icns")? {
        return Err("应用图标与项目不一致。".into());
    }
    let notices = fs::read_to_string(resources.join("Rust-Notices.txt"))?;
    for name in ["tao", "wry", "rustls", "tokio"] {
        if !notices.contains(&format!("/crates/{name}/")) {
            return Err(format!("缺少 {name} 的许可声明").into());
        }
    }
    Ok(())
}

fn boot(app: &Path, home: &Path) -> Result<()> {
    fs::create_dir(home)?;
    let mut child = Command::new(app.join(EXECUTABLE))
        .arg("--check-install")
        .current_dir(home)
        .env_clear()
        .env("HOME", home)
        .env("TMPDIR", home)
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env("LANG", "zh_CN.UTF-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(45);
    while child.try_wait()?.is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("安装副本启动自检超时。".into());
        }
        thread::sleep(Duration::from_millis(100));
    }
    let result = child.wait_with_output()?;
    if !result.status.success()
        || !String::from_utf8_lossy(&result.stdout)
            .lines()
            .any(|s| s == "SESSION_INSTALL_OK")
    {
        return Err("安装副本启动自检失败，请检查 WebKit 与浏览器内核。".into());
    }
    Ok(())
}

fn sha256(file: &Path) -> Result<String> {
    let output = capture(
        Command::new("/usr/bin/shasum")
            .args(["-a", "256"])
            .arg(file),
    )?;
    let hash = output
        .split_ascii_whitespace()
        .next()
        .ok_or("没有 SHA-256 输出")?;
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("SHA-256 输出无效".into());
    }
    Ok(hash.into())
}

struct Mounted {
    path: PathBuf,
    attached: bool,
}
impl Mounted {
    fn detach(&mut self) -> Result<()> {
        if self.attached {
            run(Command::new(HDI).args(["detach", "-quiet"]).arg(&self.path))?;
            self.attached = false;
        }
        Ok(())
    }
}
impl Drop for Mounted {
    fn drop(&mut self) {
        let _ = self.detach();
    }
}

pub(super) fn image(build: &Build, stage: &Path, image: &Path, guide: &str) -> Result<String> {
    let original = sha256(image)?;
    run(Command::new(HDI).args(["verify", "-quiet"]).arg(image))?;
    let details = stage.join("image.plist");
    run(Command::new(HDI)
        .args(["imageinfo", "-plist"])
        .arg(image)
        .stdout(fs::File::create(&details)?))?;
    let info = plist(&details)?;
    let hfs = info["partitions"]["partitions"]
        .as_array()
        .is_some_and(|rows| rows.iter().any(|p| p["partition-hint"] == "Apple_HFS"));
    if info["Format"] != "UDZO" || !hfs {
        return Err("安装镜像应为 HFS+ 和压缩只读格式。".into());
    }
    let mount = stage.join("mount");
    let app = stage.join("Applications").join(APP);
    fs::create_dir(&mount)?;
    fs::create_dir(stage.join("Applications"))?;
    run(Command::new(HDI)
        .args(["attach", "-readonly", "-quiet", "-nobrowse", "-mountpoint"])
        .arg(&mount)
        .arg(image))?;
    let mut volume = Mounted {
        path: mount,
        attached: true,
    };
    if fs::read_link(volume.path.join("Applications"))? != Path::new("/Applications")
        || fs::read_to_string(volume.path.join(GUIDE))? != guide
    {
        return Err("安装说明或 Applications 链接不正确。".into());
    }
    run(Command::new("/usr/bin/ditto")
        .arg(volume.path.join(APP))
        .arg(&app))?;
    volume.detach()?;
    application(build, &app)?;
    build.signing.check_distribution(&app, image)?;
    boot(&app, &stage.join("empty-home"))?;
    build.signing.verify(&app)?;
    if sha256(image)? != original {
        return Err("镜像在验收期间发生了变化。".into());
    }
    Ok(original)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_helper_directories_and_local_files() {
        for relative in [
            "Contents/Helpers/node",
            "Contents/Resources/launcher/index.js",
            "Contents/Resources/cards.json",
            "Contents/MacOS/.env",
        ] {
            let root = tempfile::tempdir().unwrap();
            let target = root.path().join(relative);
            fs::create_dir_all(target.parent().unwrap()).unwrap();
            fs::write(target, b"unexpected").unwrap();
            assert!(inventory(root.path(), Path::new("")).is_err());
        }
    }

    #[test]
    fn approved_resource_names_must_be_regular_files() {
        let root = tempfile::tempdir().unwrap();
        let resources = root.path().join("Contents/Resources");
        fs::create_dir_all(&resources).unwrap();
        fs::write(resources.join("LICENSE"), b"fixture").unwrap();
        assert!(inventory(root.path(), Path::new("")).is_ok());
        std::os::unix::fs::symlink("LICENSE", resources.join("Session.icns")).unwrap();
        assert!(inventory(root.path(), Path::new("")).is_err());
    }
}
