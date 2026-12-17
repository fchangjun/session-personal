use crate::{
    flow::{issue, Reply},
    history::{document, Record},
};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

fn save_error() -> Value {
    issue(
        "EXPORT_FAILED",
        "无法保存关联记录，请选择可写入的文件夹和 .json 文件名。",
    )
}

// The web view cannot specify a path or supply content. Replacing a file is
// possible only after the native panel's built-in overwrite confirmation.
#[cfg(not(feature = "smoke"))]
fn destination() -> Result<Option<PathBuf>, Value> {
    use objc2_app_kit::{NSModalResponseOK, NSSavePanel};
    use objc2_foundation::{MainThreadMarker, NSArray, NSString};

    let panel = NSSavePanel::savePanel(MainThreadMarker::new().ok_or_else(save_error)?);
    panel.setNameFieldStringValue(&NSString::from_str("Session-关联记录.json"));
    panel.setMessage(Some(&NSString::from_str(
        "包含账号邮箱、卡片尾号、持卡人和账单地址，请妥善保管。",
    )));
    panel.setCanCreateDirectories(true);
    #[allow(deprecated)]
    panel.setAllowedFileTypes(Some(&NSArray::from_retained_slice(&[NSString::from_str(
        "json",
    )])));
    if panel.runModal() != NSModalResponseOK {
        return Ok(None);
    }
    panel
        .URL()
        .and_then(|url| url.to_file_path())
        .map(Some)
        .ok_or_else(save_error)
}

#[cfg(feature = "smoke")]
fn destination() -> Result<Option<PathBuf>, Value> {
    Ok(Some(
        std::env::temp_dir().join(format!("session-test-{}.json", std::process::id())),
    ))
}

fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let temp = path.with_file_name(format!(".session-{}-{nonce}.tmp", std::process::id()));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&temp)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

pub fn save(rows: &[Record]) -> Reply {
    if rows.is_empty() {
        return Err(issue("NO_RECORDS", "暂无可导出的记录。"));
    }
    let Some(path) = destination()? else {
        return Ok(json!({"cancelled":true}));
    };
    let doc = document(rows);
    let bytes = serde_json::to_vec(&doc).map_err(|_| save_error())?;
    write_private(&path, &bytes).map_err(|_| save_error())?;
    #[cfg(feature = "smoke")]
    {
        let saved = fs::read(&path);
        let _ = fs::remove_file(&path);
        if saved.map_err(|_| save_error())? != bytes {
            return Err(save_error());
        }
    }
    Ok(json!({"count": rows.len(), "profiles": doc["profiles"].as_array().map_or(0, Vec::len)}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn json_is_saved_privately_and_replaces_only_the_selected_file() {
        let dir = std::env::temp_dir().join(format!("session-export-test-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("账号关联.json");
        let sample = json!({"profiles":[{"billing":{"postalCode":"03301"}}]});
        write_private(&path, b"{}").unwrap();
        write_private(&path, &serde_json::to_vec(&sample).unwrap()).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap(),
            sample
        );
        assert!(write_private(&dir.join("not-a-profile.txt"), b"{}").is_err());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
