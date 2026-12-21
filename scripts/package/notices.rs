use super::{capture, metadata, Result};
use serde_json::Value;
use std::{collections::BTreeMap, fmt::Write, fs, path::Path, process::Command};

fn field<'a>(pkg: &'a Value, key: &str) -> Result<&'a str> {
    pkg[key]
        .as_str()
        .ok_or_else(|| format!("Cargo 缺少依赖字段 {key}").into())
}

fn texts(pkg: &Value) -> Result<Vec<String>> {
    let root = Path::new(field(pkg, "manifest_path")?)
        .parent()
        .ok_or("依赖路径无效")?;
    let mut bodies = Vec::new();
    for item in fs::read_dir(root)? {
        let item = item?;
        let name = item.file_name().to_string_lossy().to_ascii_lowercase();
        if item.file_type()?.is_file()
            && matches!(
                name.split(['.', '-', '_']).next(),
                Some("license" | "licence" | "copyright" | "copying" | "notice")
            )
        {
            bodies.push(fs::read_to_string(item.path())?);
        }
    }
    // The published objc2 crates keep their MIT license at the workspace root.
    const OBJC: &str = "https://github.com/madsmtm/objc2";
    if bodies.is_empty()
        && pkg["repository"] == OBJC
        && field(pkg, "license")?.split(" OR ").any(|s| s == "MIT")
    {
        let vcs: Value = serde_json::from_slice(&fs::read(root.join(".cargo_vcs_info.json"))?)?;
        let revision = field(&vcs["git"], "sha1")?;
        if revision.len() != 40 || !revision.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("objc2 许可版本无效".into());
        }
        bodies.push(format!("{OBJC}/blob/{revision}/LICENSE.md"));
        bodies.push(fs::read_to_string("scripts/licenses/objc2-MIT.txt")?);
    }
    if bodies.is_empty() || bodies.iter().any(|s| s.trim().is_empty()) {
        return Err(format!("无法核对 {} 的许可文件", pkg["name"]).into());
    }
    Ok(bodies)
}

pub(super) fn generate(resources: &Path, target: &str) -> Result<()> {
    let info = metadata(&["--offline", "--filter-platform", target])?;
    let mut out=String::from("Rust dependencies and build tools for macOS\nOriginal license terms apply. The links provide unmodified crate sources, including MPL-2.0 components.\n\n");
    let mut licenses: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for pkg in info["packages"].as_array().ok_or("无法读取依赖列表")? {
        if pkg["source"].is_null() && pkg["name"] == "session-personal" {
            continue;
        }
        if pkg["source"] != "registry+https://github.com/rust-lang/crates.io-index" {
            return Err(format!("请核对 {} 的依赖来源", pkg["name"]).into());
        }
        let (name, version, license) = (
            field(pkg, "name")?,
            field(pkg, "version")?,
            field(pkg, "license")?,
        );
        let label = format!("{name} {version}");
        writeln!(
            out,
            "{label} | {license}\nhttps://crates.io/api/v1/crates/{name}/{version}/download"
        )?;
        for body in texts(pkg)? {
            licenses
                .entry(body.trim().into())
                .or_default()
                .push(label.clone());
        }
    }
    for (body, names) in licenses {
        writeln!(out, "\n---\n{}\n\n{body}", names.join(", "))?;
    }
    fs::write(resources.join("Rust-Notices.txt"), out)?;
    let sysroot = capture(Command::new("rustc").args(["--print", "sysroot"]))?;
    let library = Path::new(sysroot.trim()).join("share/doc/rust/COPYRIGHT-library.html");
    if library.is_file() {
        fs::copy(library, resources.join("Rust-Standard-Library.html"))?;
    }
    Ok(())
}
