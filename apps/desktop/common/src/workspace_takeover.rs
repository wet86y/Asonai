//! 仅供安装事务接管旧版工作区。所有文件更换沿用本体的准备、提交和恢复日志。
use crate::{
    credentials,
    resources::load,
    workspace::{atomic_json, safe_path},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

const CLIENT: &str = "data/config/device-runtime.json";
const TRUST: &str = "data/state/device-trust.json";
const HOSTS: &str = "data/dsh/storages/voice-execution-hosts";
const HOST_FILES: &[&str] = &[
    "identity",
    "identity.pub",
    "known_hosts",
    "config",
    "registration.json",
];
const OLD_ENTRY: &str = "VoiceTerminal.exe";
const OLD_MAINTENANCE: &str = "maintenance/VoiceTerminalSetup.exe";
const DEVICE_KEYS: &str = "data/state/device-keys/";

fn digest(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}
fn digest_name(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn host_id(name: &str) -> bool {
    uuid::Uuid::parse_str(name).is_ok_and(|id| id.hyphenated().to_string() == name)
}

// 恢复日志只能处理确实存在的旧文件，不能据此构造任意删除路径。
pub(crate) fn owns_row(path: &str, row: &Value) -> bool {
    if row["original"] != true {
        return false;
    }
    if row["delete_only"] != true {
        return matches!(path, CLIENT | TRUST);
    }
    if matches!(
        path,
        OLD_ENTRY | OLD_MAINTENANCE | "maintenance/installer.json" | "VoiceTerminalUIDemo.exe"
    ) {
        return true;
    }
    if let Some(s) = path
        .strip_prefix(DEVICE_KEYS)
        .and_then(|v| v.strip_suffix(".json"))
    {
        return digest_name(s);
    }
    path.strip_prefix(HOSTS)
        .and_then(|s| s.strip_prefix('/'))
        .and_then(|s| s.split_once('/'))
        .is_some_and(|(id, file)| host_id(id) && HOST_FILES.contains(&file))
}

fn retire(root: &Path, rows: &mut Vec<Value>, path: &str) -> Result<(), String> {
    if safe_path(root, path)?.is_file() {
        rows.push(json!({"path":path,"original":true,"delete_only":true}));
    }
    Ok(())
}

fn references(value: &Value) -> Vec<String> {
    let mut refs = Vec::new();
    let Some(device) = value["device_id"].as_str() else {
        return refs;
    };
    let hosts = value
        .get("paired_host")
        .or_else(|| value.get("host"))
        .into_iter()
        .chain(
            value["other_paired_hosts"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|s| &s["host"]),
        );
    for host in hosts {
        if let Some(key) = host["credential_ref"].as_str() {
            let device_ref = format!("VoiceTerminal/device/{}", digest(device));
            let paired = host["host_id"].as_str().is_some_and(|id| {
                key == format!(
                    "VoiceTerminal/device/{}",
                    digest(&format!("VoiceTerminal/pair\0{device}\0{id}"))
                )
            });
            if key != device_ref && !paired {
                continue;
            }
            refs.push(key.to_owned());
            if let Some(transport) = host["transport_credential_ref"].as_str() {
                if transport
                    .strip_prefix("VoiceTerminal/ssh-transport/")
                    .is_some_and(digest_name)
                {
                    refs.push(transport.to_owned());
                }
            }
        }
    }
    refs
}

fn replace(stage: &Path, rows: &mut Vec<Value>, path: &str, value: &Value) -> Result<(), String> {
    atomic_json(&safe_path(stage, path)?, value)?;
    rows.push(json!({"path":path,"original":true}));
    Ok(())
}

pub(crate) fn prepare(root: &Path, stage: &Path, rows: &mut Vec<Value>) -> Result<(), String> {
    // 已安装新入口的工作区不再处理，重装不能抹掉新配对。
    if root.join("Asonai.exe").exists() || !safe_path(root, "app/release.json")?.is_file() {
        return Ok(());
    }
    let old = load(&safe_path(root, "app/release.json")?)?;
    let registered = old["root_files"]
        .as_array()
        .is_some_and(|files| files.iter().any(|f| f["path"] == OLD_ENTRY));
    if !registered
        && !(safe_path(root, OLD_ENTRY)?.is_file()
            && safe_path(root, "app/VoiceTerminalDesktop.exe")?.is_file())
    {
        return Ok(());
    }
    credentials::import_model_keys(&safe_path(root, "data")?)?;
    retire(root, rows, OLD_ENTRY)?;
    if old["root_files"]
        .as_array()
        .is_some_and(|files| files.iter().any(|f| f["path"] == "VoiceTerminalUIDemo.exe"))
    {
        retire(root, rows, "VoiceTerminalUIDemo.exe")?;
    }
    let maintenance = "maintenance/installer.json";
    if safe_path(root, maintenance)?.is_file()
        && load(&root.join(maintenance))?["entry"] == "VoiceTerminalSetup.exe"
    {
        retire(root, rows, OLD_MAINTENANCE)?;
        retire(root, rows, maintenance)?;
    }
    if safe_path(root, CLIENT)?.is_file() {
        let mut value = load(&root.join(CLIENT))?;
        if matches!(value["schema_version"].as_u64(), Some(2..=4)) {
            for key in references(&value) {
                retire(root, rows, &format!("{DEVICE_KEYS}{}.json", digest(&key)))?;
            }
            if let Some(raw) = value.as_object_mut() {
                for k in [
                    "paired_host",
                    "host",
                    "other_paired_hosts",
                    "reconnect_suspended_reason",
                ] {
                    raw.remove(k);
                }
                raw.insert("desired_role".into(), json!("standalone"));
                raw.insert("mode".into(), json!("local"));
                raw.insert("broadcast_enabled".into(), json!(false));
            }
            replace(stage, rows, CLIENT, &value)?;
        }
    }
    // 撤销应用信任。系统授权保留为已撤销待清理条目，复用设备页原有的受控清理入口。
    if safe_path(root, TRUST)?.is_file() {
        let mut value = load(&root.join(TRUST))?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis() as u64;
        let mut changed = false;
        for device in value["devices"].as_array_mut().into_iter().flatten() {
            if device["state"] == "trusted" {
                device["state"] = json!("revoked");
                device["revoked_at_ms"] = json!(now.max(device["trusted_at_ms"].as_u64().unwrap_or(0)));
                changed = true;
            }
        }
        if changed {
            replace(stage, rows, TRUST, &value)?;
        }
    }
    let hosts = safe_path(root, HOSTS)?;
    if hosts.is_dir() {
        for item in fs::read_dir(hosts).map_err(|e| e.to_string())? {
            let id = item
                .map_err(|e| e.to_string())?
                .file_name()
                .to_string_lossy()
                .into_owned();
            if !host_id(&id) {
                continue;
            }
            let dir = format!("{HOSTS}/{id}");
            let file = safe_path(root, &format!("{dir}/registration.json"))?;
            if !file.is_file() {
                continue;
            }
            let record = load(&file)?;
            if record["host_id"] != id || record["credential_ref"] != id {
                continue;
            }
            for name in HOST_FILES {
                retire(root, rows, &format!("{dir}/{name}"))?;
            }
        }
    }
    Ok(())
}

// 仅在本体提交后删除旧凭据。中断重试仍从原配对文件获取引用。
pub(crate) fn finish(root: &Path, rows: &[Value]) -> Result<(), String> {
    if !rows
        .iter()
        .any(|row| row["path"] == CLIENT && row["original"] == true)
    {
        return Ok(());
    }
    let original = safe_path(root, &format!("tmp/publish/old/{CLIENT}"))?;
    if original.is_file() {
        for key in references(&load(&original)?) {
            credentials::retire_device_key(&key)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn staged_takeover_preserves_local_state_and_reinstall_skips_new_connections() {
        let tmp = std::env::temp_dir().join(format!("asonai-takeover-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&tmp).unwrap();
        let root = tmp.as_path();
        let stage = root.join("tmp/publish/new");
        let id = uuid::Uuid::new_v4().to_string();
        let host = format!("{HOSTS}/{id}");
        let key = format!("VoiceTerminal/device/{}", digest("client"));
        let secret = format!("{DEVICE_KEYS}{}.json", digest(&key));
        atomic_json(
            &root.join("app/release.json"),
            &json!({"root_files":[{"path":OLD_ENTRY}]}),
        )
        .unwrap();
        fs::write(root.join(OLD_ENTRY), b"old").unwrap();
        atomic_json(&root.join(CLIENT),&json!({"schema_version":4,"device_id":"client","mode":"remote","server_name":"my-pc","paired_host":{"credential_ref":key},"other_paired_hosts":[],"broadcast_enabled":true})).unwrap();
        atomic_json(
            &root.join(TRUST),
            &json!({"devices":[{"device_id":"peer","state":"trusted"}]}),
        )
        .unwrap();
        atomic_json(&root.join(&secret), &json!({})).unwrap();
        atomic_json(
            &root.join(format!("{host}/registration.json")),
            &json!({"host_id":id,"credential_ref":id}),
        )
        .unwrap();
        fs::write(root.join(format!("{host}/identity")), b"fixture").unwrap();
        fs::write(root.join(format!("{host}/personal")), b"keep").unwrap();
        let mut rows = vec![];
        prepare(root, &stage, &mut rows).unwrap();
        assert!(rows
            .iter()
            .all(|r| owns_row(r["path"].as_str().unwrap(), r)));
        assert!(rows.iter().any(|r| r["path"] == secret));
        assert!(rows.iter().any(|r| r["path"] == format!("{host}/identity")));
        assert!(!rows.iter().any(|r| r["path"] == format!("{host}/personal")));
        let client = load(&stage.join(CLIENT)).unwrap();
        assert_eq!(client["server_name"], "my-pc");
        assert_eq!(client["mode"], "local");
        assert!(client["paired_host"].is_null());
        assert_eq!(
            load(&root.join(TRUST)).unwrap()["devices"][0]["state"],
            "trusted"
        );
        assert_eq!(
            load(&stage.join(TRUST)).unwrap()["devices"][0]["state"],
            "revoked"
        );
        fs::write(root.join("Asonai.exe"), b"new").unwrap();
        let mut next = vec![];
        prepare(root, &stage, &mut next).unwrap();
        assert!(next.is_empty());
        fs::remove_dir_all(root).unwrap();
        assert!(!owns_row(
            "data/config/model-registry.json",
            &json!({"original":true,"delete_only":true})
        ));
    }
}
