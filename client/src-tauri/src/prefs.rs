//! 控制台的本机偏好设置：悬浮条位置、画面增强、本地光标、滚屏方式、终端字号、忽略的更新版本、
//! 账号服务器地址等。都存在 `prefs.json` 里，和登录态、置顶放一起。
//!
//! 为什么不用 localStorage：控制台窗口是隐私模式建的（见 [`crate::account`]），WebView 不落盘，
//! localStorage 每次启动都是空的。所以这些需要记住的设置都由 Rust 存着，启动时注入窗口
//! （`window.__AIRHAND_PREFS__`，见 `lib.rs` 的 `show_console_window`），前端改动时通过
//! `prefs_set` / `prefs_remove` 写回来。

use anyhow::{Context, Result};
use std::collections::BTreeMap;
use std::sync::Mutex;

/// 文件名（和 config.toml / account.json 放一起）
const FILE_NAME: &str = "prefs.json";

/// 串行化读-改-写：连续改两项时不能互相覆盖
static LOCK: Mutex<()> = Mutex::new(());

/// 读出全部偏好（键值都是字符串）。文件不存在或坏了就是空的
pub fn load() -> BTreeMap<String, String> {
    let Some(path) = crate::account::path_of(FILE_NAME) else {
        return BTreeMap::new();
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return BTreeMap::new();
    };
    serde_json::from_str(&text).unwrap_or_else(|e| {
        tracing::warn!("can't read {}: {e}; dropping the saved preferences", path.display());
        BTreeMap::new()
    })
}

fn save(values: &BTreeMap<String, String>) -> Result<()> {
    let Some(path) = crate::account::path_of(FILE_NAME) else {
        // 找不到用户目录：这次运行照样有效，只是记不住
        return Ok(());
    };
    crate::account::write(&path, &serde_json::to_string_pretty(values)?)
        .with_context(|| format!("can't save the preferences to {}", path.display()))
}

/// 记下一项
pub fn set(key: &str, value: &str) -> Result<()> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut values = load();
    if values.get(key).is_some_and(|v| v == value) {
        return Ok(());
    }
    values.insert(key.to_string(), value.to_string());
    save(&values)
}

/// 删掉一项（例如取消忽略版本、恢复默认账号服务器地址）
pub fn remove(key: &str) -> Result<()> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut values = load();
    if values.remove(key).is_none() {
        return Ok(());
    }
    save(&values)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_keeps_other_keys() {
        let dir = std::env::temp_dir().join(format!("airhand-prefs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(FILE_NAME);
        crate::account::write(&file, &serde_json::to_string(&BTreeMap::from([
            ("airhand.enhance".to_string(), "high".to_string()),
            ("airhand.termFontSize".to_string(), "16".to_string()),
        ])).unwrap()).unwrap();
        let values: BTreeMap<String, String> = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(values.get("airhand.enhance").map(String::as_str), Some("high"));
        assert_eq!(values.get("airhand.termFontSize").map(String::as_str), Some("16"));
        assert!(!std::fs::read_to_string(&file).unwrap().contains("localStorage"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
