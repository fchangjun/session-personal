//! Pinned macOS builds for Apple silicon and Intel. Keep the driver and
//! build paired. Never resolve an arbitrary binary from PATH or the WebView.
use super::*;
use std::{
    fs,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::Command,
};

pub(super) const VERSION: &str = "156.0.1-beta.36";

// Select all metadata together at compile time. A translated Intel app also
// uses the Intel browser. Never probe the host CPU to override this pairing.
pub(super) struct Distribution {
    pub arch: &'static str,
    pub url: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
    pub directory: &'static str,
    manifest: &'static str,
}

#[cfg(target_arch = "aarch64")]
pub(super) const PIN: Distribution = Distribution {
    arch: "arm64",
    url: "https://github.com/daijro/camoucat/releases/download/v156.0.1-beta.36/camoufox-156.0.1-beta.36-mac.arm64.zip",
    bytes: 1_289_762_241,
    sha256: "0ad5663e40f4a2a836e28747256b79f39a5105905f1b244139a7a391f85fda32",
    directory: "156.0.1-beta.36-0ad5663e",
    manifest: include_str!("camoufox-mac-arm64.manifest"),
};

#[cfg(target_arch = "x86_64")]
pub(super) const PIN: Distribution = Distribution {
    arch: "x86_64",
    url: "https://github.com/daijro/camoucat/releases/download/v156.0.1-beta.36/camoufox-156.0.1-beta.36-mac.x86_64.zip",
    bytes: 1_297_187_860,
    sha256: "abe133d2b1c7a8afe5a6af5f44adfd3169b16d4cc2268e99a81a41a6853f5782",
    directory: "156.0.1-beta.36-abe133d2",
    manifest: include_str!("camoufox-mac-x86_64.manifest"),
};

const CONTENTS: &str = "Camoufox.app/Contents";

pub(super) fn root() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(dir) = std::env::var_os("SESSION_TEST_CAMOUFOX_ROOT") {
        return Some(PathBuf::from(dir));
    }
    std::env::home_dir()
        .filter(|p| p.is_absolute())
        .map(|p| p.join("Library/Caches/camoufox/browsers/official"))
}

fn safe_file(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() > 0 && m.mode() & 0o022 == 0)
}

pub(super) fn executable_in(base: &Path) -> Option<PathBuf> {
    if !base
        .symlink_metadata()
        .is_ok_and(|meta| meta.is_dir() && meta.mode() & 0o022 == 0)
    {
        return None;
    }
    let file = base.join("version.json");
    if !safe_file(&file) || file.metadata().ok()?.len() > 16_384 {
        return None;
    }
    let v: Value = serde_json::from_slice(&fs::read(&file).ok()?).ok()?;
    if v["version"] != "156.0.1" || v["build"] != "beta.36" || v["sha256"] != PIN.sha256 {
        return None;
    }
    let contents = base.join(CONTENTS);
    for p in [
        base.join("Camoufox.app"),
        contents.clone(),
        contents.join("MacOS"),
        contents.join("Resources"),
        contents.join("Resources/browser"),
    ] {
        if !p
            .symlink_metadata()
            .is_ok_and(|m| m.is_dir() && m.mode() & 0o022 == 0)
        {
            return None;
        }
    }
    for p in [
        "MacOS/camoufox",
        "MacOS/XUL",
        "Resources/omni.ja",
        "Resources/browser/omni.ja",
        "Resources/camoufox.cfg",
        "Resources/properties.json",
        "Resources/application.ini",
    ] {
        if !safe_file(&contents.join(p)) {
            return None;
        }
    }
    let ini = contents.join("Resources/application.ini");
    if ini.metadata().ok()?.len() > 16384
        || !fs::read_to_string(ini)
            .ok()?
            .lines()
            .any(|line| line.strip_prefix("Version=") == Some(VERSION))
    {
        return None;
    }
    let bin = contents.join("MacOS/camoufox");
    (bin.metadata().ok()?.mode() & 0o111 != 0).then_some(bin)
}

pub(super) fn find(root: &Path) -> Result<PathBuf, Value> {
    let mut incomplete = false;
    for dir in [PIN.directory, VERSION] {
        let path = root.join(dir);
        if let Some(exe) = executable_in(&path) {
            return Ok(exe);
        }
        incomplete |= path.symlink_metadata().is_ok();
    }
    if incomplete {
        Err(issue(
            "CAMOUFOX_INCOMPLETE",
            "Camoufox 版本不匹配或安装不完整，请检查组件后重新检测。",
        ))
    } else {
        Err(issue("CAMOUFOX_MISSING", "尚未安装匹配的 Camoufox 内核。"))
    }
}

pub(super) fn executable() -> Result<PathBuf, Value> {
    let root = root().ok_or_else(|| issue("CAMOUFOX_MISSING", "无法定位本机的 Camoufox 目录。"))?;
    find(&root)
}

// The cache can be shared with another launcher. Its version.json is a
// discovery hint, not proof of the executable that is about to run. Hash the
// native code, browser archives and startup configuration on the worker.
pub(super) fn verify_runtime(exe: &Path, cancel: &AtomicBool) -> Result<(), Value> {
    let damaged = || {
        issue(
            "CAMOUFOX_INCOMPLETE",
            "Camoufox 核心文件校验未通过，请按安装说明移走该版本目录后重新安装。",
        )
    };
    let contents = exe.parent().and_then(Path::parent).ok_or_else(damaged)?;
    if PIN.manifest.is_empty() {
        return Err(damaged());
    }
    for line in PIN.manifest.lines() {
        let mut fields = line.splitn(3, ' ');
        let hash = fields.next().ok_or_else(damaged)?;
        let bytes = fields
            .next()
            .and_then(|s| s.parse().ok())
            .ok_or_else(damaged)?;
        let path = contents.join(fields.next().ok_or_else(damaged)?);
        if !safe_file(&path) {
            return Err(damaged());
        }
        if let Err(error) = install::verify(&path, bytes, hash, cancel) {
            return Err(if error["code"] == "CANCELLED" {
                error
            } else {
                damaged()
            });
        }
    }
    Ok(())
}

// Apply privacy and routing preferences before Gecko starts. No extension,
// proxy credentials, cookie or site-specific script is supplied at startup.
pub(super) fn command(
    exe: &Path,
    dir: &Path,
    proxy: Option<u16>,
    width: u16,
    height: u16,
    headless: bool,
) -> io::Result<Command> {
    let mut prefs = json!({
        // Prefer native macOS CJK fallback. The bundled cross-platform font
        // collection has duplicate family names and is expensive to index.
        "gfx.bundled-fonts.activate":0,
        "intl.accept_languages":"zh-CN, zh, en-US, en",
        "privacy.resistFingerprinting":true,
        "privacy.spoof_english":1,
        "media.peerconnection.enabled":false,
        "signon.rememberSignons":false,
        "browser.formfill.enable":false,
        "browser.shell.checkDefaultBrowser":false,
        "browser.startup.page":0,
        "browser.sessionstore.resume_from_crash":false,
        "browser.sessionstore.max_tabs_undo":0,
        "browser.sessionstore.max_windows_undo":0,
        "network.prefetch-next":false,
        "network.dns.disablePrefetch":true,
        "network.http.speculative-parallel-limit":0,
        "network.proxy.type":5,
        "datareporting.healthreport.uploadEnabled":false,
        "toolkit.telemetry.enabled":false,
    });
    // The test-only route blocks outgoing traffic even before interception.
    #[cfg(test)]
    let proxy = proxy.or(Some(1));
    if let Some(port) = proxy {
        for protocol in ["http", "ssl"] {
            prefs[format!("network.proxy.{protocol}")] = json!("127.0.0.1");
            prefs[format!("network.proxy.{protocol}_port")] = json!(port);
        }
        prefs["network.proxy.type"] = json!(1);
        prefs["network.proxy.no_proxies_on"] = json!("");
        prefs["network.proxy.failover_direct"] = json!(false);
        prefs["network.http.http3.enable"] = json!(false);
        prefs["network.trr.mode"] = json!(5);
    }
    let mut startup = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(dir.join("user.js"))?;
    for (name, val) in prefs.as_object().unwrap() {
        writeln!(startup, "user_pref({}, {});", json!(name), val)?;
    }
    let mut cmd = Command::new(exe);
    // Do not inherit third-party launch overrides, proxy secrets, app
    // configuration variables or environment-driven tracing.
    cmd.env_clear().env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
    for name in [
        "HOME",
        "TMPDIR",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "__CF_USER_TEXT_ENCODING",
    ] {
        if let Some(value) = std::env::var_os(name) {
            cmd.env(name, value);
        }
    }
    cmd.env("CAMOU_PREFS_1", prefs.to_string())
        .arg("-no-remote");
    if headless {
        cmd.arg("-headless");
    } else {
        cmd.args(["-wait-for-browser", "-foreground"]);
    }
    cmd.arg("-profile").arg(dir).arg("-juggler-pipe").args([
        "-width",
        &width.to_string(),
        "-height",
        &height.to_string(),
        "about:blank",
    ]);
    Ok(cmd)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distribution_binds_the_native_asset_cache_and_file_manifest() {
        let (expected, expected_bytes) = if cfg!(target_arch = "x86_64") {
            ("x86_64", 1_297_187_860)
        } else {
            ("arm64", 1_289_762_241)
        };
        assert_eq!(PIN.arch, expected);
        assert!(PIN.url.ends_with(&format!(
            "/v{VERSION}/camoufox-{VERSION}-mac.{expected}.zip"
        )));
        assert_eq!(PIN.directory, format!("{VERSION}-{}", &PIN.sha256[..8]));
        assert_eq!(PIN.sha256.len(), 64);
        assert!(PIN.sha256.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(PIN.bytes, expected_bytes);
        let mut seen = std::collections::BTreeSet::new();
        for row in PIN.manifest.lines() {
            let mut cols = row.splitn(3, ' ');
            let hash = cols.next().unwrap();
            assert_eq!(hash.len(), 64);
            assert!(hash.bytes().all(|b| b.is_ascii_hexdigit()));
            assert!(cols.next().unwrap().parse::<u64>().unwrap() > 0);
            let relative = cols.next().unwrap();
            assert!(Path::new(relative)
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_))));
            assert!(seen.insert(relative));
        }
        for file in [
            "MacOS/camoufox",
            "MacOS/XUL",
            "Resources/omni.ja",
            "Resources/browser/omni.ja",
            "Resources/camoufox.cfg",
            "Resources/application.ini",
        ] {
            assert!(seen.contains(file), "{file}");
        }
    }

    #[test]
    fn browser_preferences_are_private_and_only_use_validated_local_routes() {
        let dir = tempfile::tempdir().unwrap();
        let cmd = command(
            Path::new("unused"),
            dir.path(),
            Some(12345),
            1440,
            900,
            false,
        )
        .unwrap();
        let prefs = fs::read_to_string(dir.path().join("user.js")).unwrap();
        assert!(prefs.contains(r#""network.proxy.ssl_port", 12345"#));
        assert!(prefs.contains(r#""network.proxy.failover_direct", false"#));
        assert!(prefs.contains(r#""privacy.resistFingerprinting", true"#));
        assert!(prefs.contains(r#""media.peerconnection.enabled", false"#));
        assert!(prefs.contains(r#""gfx.bundled-fonts.activate", 0"#));
        assert!(prefs.contains(r#""intl.accept_languages", "zh-CN, zh, en-US, en""#));
        let args = cmd
            .get_args()
            .map(|v| v.to_string_lossy())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(args.contains("-juggler-pipe") && args.contains("-width 1440 -height 900"));
        assert!(!args.contains("remote-debugging-port") && !args.contains("12345"));
        assert_eq!(
            dir.path().join("user.js").metadata().unwrap().mode() & 0o777,
            0o600
        );
    }
}
