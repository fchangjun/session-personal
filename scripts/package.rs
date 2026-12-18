//! Build from the locked desktop manifest. Work in a private staging directory
//! and expose the versioned output only after checking the installed copy.
#[path = "package/notices.rs"]
mod notices;
#[path = "package/signing.rs"]
mod signing;
#[path = "package/verify.rs"]
mod verify;

use serde_json::Value;
use signing::Signing;
use std::{
    env, fs,
    os::unix::fs::{symlink, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, ExitCode},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const APP: &str = "Session 个人订阅.app";
const CRATE: &str = "desktop/rust";
const GUIDE: &str = "使用前请读.txt";
const TARGET: &str = "aarch64-apple-darwin";

fn run(cmd: &mut Command) -> Result<()> {
    let status = cmd.status()?;
    if !status.success() {
        return Err(format!(
            "{} 执行失败 ({status})",
            cmd.get_program().to_string_lossy()
        )
        .into());
    }
    Ok(())
}

fn capture(cmd: &mut Command) -> Result<String> {
    let output = cmd.output()?;
    if !output.status.success() {
        return Err(format!(
            "{} 执行失败 {}",
            cmd.get_program().to_string_lossy(),
            String::from_utf8_lossy(&output.stderr)
        )
        .into());
    }
    Ok(String::from_utf8(output.stdout)?)
}

fn plist(path: &Path) -> Result<Value> {
    Ok(serde_json::from_str(&capture(
        Command::new("/usr/bin/plutil")
            .args(["-convert", "json", "-o", "-"])
            .arg(path),
    )?)?)
}

fn metadata(args: &[&str]) -> Result<Value> {
    let text = capture(
        Command::new("cargo")
            .current_dir(CRATE)
            .args(["metadata", "--locked", "--format-version=1"])
            .args(args),
    )?;
    Ok(serde_json::from_str(&text)?)
}

struct Build {
    version: String,
    build: String,
    target: PathBuf,
    paths: Vec<PathBuf>,
    signing: Signing,
}
impl Build {
    fn new(signing: Signing) -> Result<Self> {
        if !cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            return Err("请使用 Apple 芯片 Mac 的原生 Rust 工具链构建。".into());
        }
        let meta = metadata(&["--no-deps"])?;
        let version = meta["packages"][0]["version"]
            .as_str()
            .ok_or("未找到 Cargo 版本号")?
            .to_owned();
        let target = PathBuf::from(
            meta["target_directory"]
                .as_str()
                .ok_or("未找到 Cargo 构建目录")?,
        );
        let info = plist(&Path::new(CRATE).join("Info.plist"))?;
        let build = info["CFBundleVersion"]
            .as_str()
            .filter(|v| v.parse::<u32>().is_ok())
            .ok_or("请检查 Info.plist 中的构建编号")?
            .to_owned();
        if info["CFBundleShortVersionString"] != version {
            return Err("Info.plist 与 Cargo.toml 的版本号不一致。".into());
        }
        let mut paths = vec![env::current_dir()?, target.clone()];
        for name in ["CARGO_HOME", "RUSTUP_HOME", "HOME"] {
            if let Some(p) = env::var_os(name)
                .map(PathBuf::from)
                .filter(|p| p.is_absolute() && p.parent().is_some())
            {
                if let Ok(real) = p.canonicalize() {
                    paths.push(real);
                }
                paths.push(p);
            }
        }
        paths.sort();
        paths.dedup();
        Ok(Self {
            version,
            build,
            target,
            paths,
            signing,
        })
    }

    fn compile(&self) -> Result<()> {
        let mut flags: Vec<String> = match env::var("CARGO_ENCODED_RUSTFLAGS") {
            Ok(v) => v
                .split('\x1f')
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect(),
            Err(_) => env::var("RUSTFLAGS")
                .unwrap_or_default()
                .split_ascii_whitespace()
                .map(String::from)
                .collect(),
        };
        for (i, p) in self.paths.iter().enumerate() {
            flags.push(format!(
                "--remap-path-prefix={}=/build/source/{i}",
                p.display()
            ));
        }
        run(Command::new("cargo")
            .current_dir(CRATE)
            .args(["build", "--release", "--locked"])
            .env("CARGO_ENCODED_RUSTFLAGS", flags.join("\x1f")))
    }

    fn bundle(&self, stage: &Path, app: &Path) -> Result<()> {
        let contents = app.join("Contents");
        let resources = contents.join("Resources");
        let native = contents.join("MacOS/Session");
        fs::create_dir_all(contents.join("MacOS"))?;
        fs::create_dir(&resources)?;
        fs::copy(
            Path::new(CRATE).join("Info.plist"),
            contents.join("Info.plist"),
        )?;
        fs::copy(self.target.join("release/session-personal"), &native)?;
        fs::set_permissions(&native, fs::Permissions::from_mode(0o755))?;
        // Pre-rendered 16–1024 px Retina sizes from scripts/mac-icon.swift.
        fs::copy(
            "scripts/package/Session.icns",
            resources.join("Session.icns"),
        )?;
        for file in ["LICENSE", "THIRD_PARTY_NOTICES.md"] {
            fs::copy(file, resources.join(file))?;
        }
        notices::generate(&resources)?;
        run(Command::new("/bin/chmod")
            .args(["-R", "a+rX,go-w"])
            .arg(app))?;
        self.signing.sign_app(app)?;
        verify::application(self, app)?;
        self.signing.notarize_app(stage, app)?;
        Ok(())
    }

    fn package(&self, output: &Path) -> Result<()> {
        let final_dir = output.join(format!("v{}", self.version));
        if fs::symlink_metadata(&final_dir).is_ok() {
            return Err(format!(
                "{} 已存在，未覆盖。可通过 --output 另选输出父目录。",
                final_dir.display()
            )
            .into());
        }
        self.compile()?;
        fs::create_dir_all(output)?;
        let output = fs::canonicalize(output)?;
        let stage = tempfile::Builder::new()
            .prefix(".session-build-")
            .tempdir_in(output)?;
        let volume = stage.path().join("install");
        let ready = stage.path().join("verified");
        let app = volume.join(APP);
        let name = format!("Session-{}-macOS-arm64.dmg", self.version);
        let image = ready.join(&name);
        let guide = self
            .signing
            .guide(&fs::read_to_string(Path::new(CRATE).join(GUIDE))?)?;
        if !guide.contains(&self.version) {
            return Err("请更新安装说明中的版本号。".into());
        }
        self.bundle(stage.path(), &app)?;
        fs::create_dir(&ready)?;
        fs::write(volume.join(GUIDE), &guide)?;
        symlink("/Applications", volume.join("Applications"))?;
        run(Command::new("/usr/bin/hdiutil")
            .args(["create", "-quiet", "-volname"])
            .arg(format!("Session {} arm64", self.version))
            .arg("-srcfolder")
            .arg(&volume)
            .args(["-fs", "HFS+", "-format", "UDZO"])
            .arg(&image))?;
        self.signing.sign_and_notarize_image(&image)?;
        let hash = verify::image(self, stage.path(), &image, &guide)?;
        fs::write(
            ready.join(format!("{name}.sha256")),
            format!("{hash}  {name}\n"),
        )?;
        fs::write(ready.join(GUIDE), guide)?;
        fs::rename(app, ready.join(APP))?;
        if final_dir.try_exists()? {
            return Err("输出目录已存在，未覆盖。".into());
        }
        fs::rename(ready, &final_dir)?;
        println!(
            "已核对安装副本和 SHA-256\n{}\n{hash}",
            final_dir.join(name).display()
        );
        Ok(())
    }
}

fn execute() -> Result<()> {
    let mut output = PathBuf::from("outputs");
    let mut release = false;
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--output" => {
                let base = env::var_os("SESSION_BUILD_CWD")
                    .map(PathBuf::from)
                    .unwrap_or(env::current_dir()?);
                output = base.join(
                    args.next()
                        .filter(|s| !s.is_empty() && !s.starts_with('-'))
                        .ok_or("--output 需要指定输出父目录")?,
                )
            }
            "--release" if !release => release = true,
            "--help" | "-h" => {
                println!("用法 ./build.command [--output 输出父目录] [--release]\n默认使用本机临时签名。--release 需要指定 Developer ID 并会向 Apple 提交公证。");
                return Ok(());
            }
            _ => return Err(format!("无法识别的参数 {arg}").into()),
        }
    }
    let signing = if release {
        Signing::developer()?
    } else {
        Signing::AdHoc
    };
    Build::new(signing)?.package(&std::path::absolute(output)?)
}

fn main() -> ExitCode {
    match execute() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("打包失败，{e}");
            ExitCode::FAILURE
        }
    }
}
