use super::{capture, run, Result};
use serde_json::Value;
use std::{env, path::Path, process::Command};

const CODESIGN: &str = "/usr/bin/codesign";
const XCRUN: &str = "/usr/bin/xcrun";
const NOTICE: &str = "此版本仅有本机临时签名，尚未通过 Apple 公证。其他 Mac 可能阻止首次启动。";

pub(super) enum Signing {
    AdHoc,
    Developer { identity: String, profile: String },
}

impl Signing {
    // Only an explicit --release may access a signing identity or submit files.
    pub fn developer() -> Result<Self> {
        let identity = env::var("SESSION_DEVELOPER_ID")
            .unwrap_or_default()
            .trim()
            .to_ascii_uppercase();
        let profile = env::var("SESSION_NOTARY_PROFILE")
            .unwrap_or_default()
            .trim()
            .to_owned();
        if identity.len() != 40
            || !identity.bytes().all(|b| b.is_ascii_hexdigit())
            || profile.is_empty()
            || profile.starts_with('-')
            || profile.contains(char::is_control)
        {
            return Err(
                "正式版需指定 SESSION_DEVELOPER_ID 证书指纹和 SESSION_NOTARY_PROFILE 公证配置名。"
                    .into(),
            );
        }
        let identities = capture(Command::new("/usr/bin/security").args([
            "find-identity",
            "-v",
            "-p",
            "codesigning",
        ]))?;
        if !identities.lines().any(|s| {
            s.contains("\"Developer ID Application: ")
                && s.split_ascii_whitespace()
                    .nth(1)
                    .is_some_and(|id| id.eq_ignore_ascii_case(&identity))
        }) {
            return Err("未找到指定的 Developer ID Application 签名身份。".into());
        }
        Ok(Self::Developer { identity, profile })
    }

    pub fn guide(&self, guide: &str) -> Result<String> {
        if !guide.contains(NOTICE) || !guide.contains(" · Mac 试用版") {
            return Err("请核对试用版安装说明中的签名提示。".into());
        }
        Ok(match self {
            Self::AdHoc => guide.to_owned(),
            Self::Developer { .. } => guide
                .replace(" · Mac 试用版", " · Mac 版")
                .replace(NOTICE, "本版本已经 Developer ID 签名并完成 Apple 公证。"),
        })
    }

    pub fn sign_app(&self, app: &Path) -> Result<()> {
        let mut cmd = Command::new(CODESIGN);
        cmd.args(["--force", "--sign"]);
        match self {
            Self::AdHoc => cmd.args(["-", "--timestamp=none"]),
            Self::Developer { identity, .. } => {
                cmd.args([identity, "--timestamp", "--options", "runtime"])
            }
        };
        run(cmd.arg(app))
    }

    pub fn verify(&self, app: &Path) -> Result<()> {
        run(Command::new(CODESIGN)
            .args(["--verify", "--strict", "--deep"])
            .arg(app))?;
        let output = Command::new(CODESIGN)
            .args(["--display", "--verbose=4"])
            .arg(app)
            .output()?;
        let details = String::from_utf8_lossy(&output.stderr);
        let flag = details
            .lines()
            .find(|s| s.contains("flags=0x"))
            .ok_or("未能读取代码签名")?;
        let valid = match self {
            Self::AdHoc => {
                details.lines().any(|s| s == "Signature=adhoc")
                    && flag.contains("adhoc")
                    && !flag.contains("runtime")
            }
            Self::Developer { .. } => {
                details
                    .lines()
                    .any(|s| s.starts_with("Authority=Developer ID Application: "))
                    && flag.contains("runtime")
            }
        };
        if !output.status.success() || !valid {
            return Err("应用签名与指定渠道不一致。".into());
        }
        Ok(())
    }

    fn notarize(&self, upload: &Path, target: &Path) -> Result<()> {
        let Self::Developer { profile, .. } = self else {
            return Ok(());
        };
        let reply = capture(
            Command::new(XCRUN)
                .args(["notarytool", "submit"])
                .arg(upload)
                .args([
                    "--keychain-profile",
                    profile,
                    "--wait",
                    "--timeout",
                    "30m",
                    "--output-format",
                    "json",
                ]),
        )?;
        let result: Value = serde_json::from_str(&reply)?;
        if result["status"] != "Accepted" {
            return Err(format!("Apple 未接受本次公证，提交编号 {}", result["id"]).into());
        }
        run(Command::new(XCRUN).args(["stapler", "staple"]).arg(target))?;
        run(Command::new(XCRUN)
            .args(["stapler", "validate"])
            .arg(target))
    }

    pub fn notarize_app(&self, stage: &Path, app: &Path) -> Result<()> {
        if matches!(self, Self::AdHoc) {
            return Ok(());
        }
        let archive = stage.join("Session.zip");
        run(Command::new("/usr/bin/ditto")
            .args(["-c", "-k", "--keepParent"])
            .arg(app)
            .arg(&archive))?;
        self.notarize(&archive, app)?;
        self.verify(app)
    }

    pub fn sign_and_notarize_image(&self, image: &Path) -> Result<()> {
        let Self::Developer { identity, .. } = self else {
            return Ok(());
        };
        run(Command::new(CODESIGN)
            .args(["--force", "--sign", identity, "--timestamp"])
            .arg(image))?;
        self.notarize(image, image)
    }

    pub fn check_distribution(&self, app: &Path, image: &Path) -> Result<()> {
        if matches!(self, Self::AdHoc) {
            println!("本机临时签名完整，未使用 Developer ID，未向 Apple 提交公证。");
            return Ok(());
        }
        run(Command::new(CODESIGN).args(["--verify","--strict","--deep","-R=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"]).arg(app))?;
        for path in [app, image] {
            run(Command::new(XCRUN).args(["stapler", "validate"]).arg(path))?;
        }
        run(Command::new("/usr/bin/syspolicy_check")
            .arg("distribution")
            .arg(app))?;
        run(Command::new("/usr/sbin/spctl")
            .args(["--assess", "--type", "execute"])
            .arg(app))?;
        run(Command::new(CODESIGN)
            .args(["--verify", "--strict"])
            .arg(image))?;
        run(Command::new("/usr/sbin/spctl")
            .args([
                "--assess",
                "--type",
                "open",
                "--context",
                "context:primary-signature",
            ])
            .arg(image))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_explicit_release_guide_mentions_notarization() {
        let text = format!("Session · Mac 试用版\n{NOTICE}");
        assert_eq!(Signing::AdHoc.guide(&text).unwrap(), text);
        let release = Signing::Developer {
            identity: String::new(),
            profile: String::new(),
        };
        let result = release.guide(&text).unwrap();
        assert!(!result.contains(NOTICE));
        assert!(result.contains("完成 Apple 公证"));
        assert!(release.guide("缺少签名提示").is_err());
    }
}
