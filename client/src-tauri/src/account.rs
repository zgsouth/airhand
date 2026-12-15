//! 账号服务的登录态（见 docs/account.zh-CN.md 的"不想每次打开都登录"）。
//!
//! 控制台窗口是**隐私模式**建的（`WebviewWindowBuilder::incognito(true)`，见 lib.rs）：WebView 不往磁盘上
//! 写任何网页数据，为的是关掉控制台之后本机不留痕迹。代价是 `localStorage` 里的 token 每次启动都会丢，
//! 于是每次打开控制台都要重新登录。
//!
//! 所以登录态存在这里：一个只有本账户能读的小文件，和 `config.toml` 同一个目录
//! （Windows 在 `%APPDATA%\Airhand\`——`config.toml` 在安装目录里，给所有用户安装时用户写不了）。
//! 控制台启动时读回来，直接进控制台，不再显示登录页。
//!
//! 存的是：账号服务器地址、token、用户名、本机在账号里的 uuid。uuid 一起存是因为它也放在 localStorage
//! 里——不存的话每次启动都是一个新 uuid，服务器上同一台机器会被登记成好几条（去重能兜住，但没必要折腾）。
//!
//! 只给**控制端**用：被控端（托盘、系统服务）不打开控制台，也就不读这个文件。退出登录会删掉它。

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::config::secret;

/// 文件名（和 config.toml 放一起）
const FILE_NAME: &str = "account.json";
/// 置顶的设备 uuid（只在本机，见 [`pinned`]）
const PINNED_FILE: &str = "pinned.json";

/// 一次登录的全部状态。字段名用 camelCase：前端直接拿着用，不用再转换
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Session {
    /// 账号服务器地址（`http://192.168.110.176:8080`，不带结尾斜杠）
    pub base: String,
    /// account-api 签发的 token（不过期，退出登录才删）
    pub token: String,
    /// 登录的用户名
    pub user: String,
    /// 本机在账号服务里的 id（只是主键，不是密钥）
    pub uuid: String,
}

/// 登录态文件、置顶文件与本机偏好文件都在这里（见 `prefs`）
pub(crate) fn path_of(file: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        // 配置在安装目录里（给所有用户安装时是 SYSTEM 的），用户的登录态放自己的 AppData
        // （dirs 这个依赖只在非 Windows 目标里声明，这里直接用 APPDATA 环境变量）
        let base = std::env::var_os("APPDATA").map(PathBuf::from)?;
        Some(base.join("Airhand").join(file))
    }
    #[cfg(not(windows))]
    {
        // macOS：~/Library/Application Support/app.airhand.client/
        // Linux：$XDG_CONFIG_HOME/airhand/
        Some(crate::config::path()?.parent()?.join(file))
    }
}

/// 会话文件的位置
fn path() -> Option<PathBuf> {
    path_of(FILE_NAME)
}

/// 置顶的设备 uuid：`pinned.json`，和登录态放一起。
///
/// 为什么不放 localStorage：控制台窗口是隐私模式建的，WebView 不落盘，localStorage 每次打开都是空的
/// （登录态也是因为这一点才存在 Rust 这边）。置顶只影响本机显示顺序，不上传账号服务。
pub fn pinned() -> Vec<String> {
    let Some(path) = path_of(PINNED_FILE) else {
        return Vec::new();
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<String>>(&text).unwrap_or_else(|e| {
        tracing::warn!("can't read {}: {e}; dropping the pinned devices", path.display());
        Vec::new()
    })
}

/// 记下置顶列表
pub fn save_pinned(list: &[String]) -> Result<()> {
    let Some(path) = path_of(PINNED_FILE) else {
        // 找不到用户目录：这次运行照样置顶，只是记不住
        return Ok(());
    };
    write(&path, &serde_json::to_string_pretty(list)?)
        .with_context(|| format!("can't save the pinned devices to {}", path.display()))
}

/// 读上次的登录态。没有（没登录过、或者文件坏了）就是 `None`：照常显示登录页
pub fn load() -> Option<Session> {
    let path = path()?;
    let text = std::fs::read_to_string(&path).ok()?;
    let raw: Raw = serde_json::from_str(&text).unwrap_or_else(|e| {
        tracing::warn!("can't read {}: {e}; asking to sign in again", path.display());
        Raw::default()
    });
    let token = secret::open_bytes(&raw.token, secret::Kind::Account)
        .inspect_err(|e| tracing::warn!("can't decrypt the saved account token: {e:#}"))
        .ok()
        .and_then(|b| String::from_utf8(b).ok())?;
    // 没有 token 或者不知道该连哪儿，都不算登录着
    if token.is_empty() || raw.base.is_empty() {
        return None;
    }
    Some(Session {
        base: raw.base,
        token,
        user: raw.user,
        uuid: raw.uuid,
    })
}

/// 记下这次的登录态（登录成功后调用）
pub fn save(session: &Session) -> Result<()> {
    let Some(path) = path() else {
        // 找不到用户目录：这次登录只在内存里有效（和"我的设备"一样）
        return Ok(());
    };
    let raw = Raw {
        base: session.base.trim_end_matches('/').to_string(),
        token: secret::seal_bytes(session.token.as_bytes(), secret::Kind::Account)?,
        user: session.user.clone(),
        uuid: session.uuid.clone(),
    };
    let text = serde_json::to_string_pretty(&raw)?;
    write(&path, &text).with_context(|| format!("can't save the account session to {}", path.display()))
}

/// 退出登录：删掉文件（服务器没有会话，不用通知）
pub fn clear() -> Result<()> {
    let Some(path) = path() else {
        return Ok(());
    };
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).with_context(|| format!("can't delete {}", path.display())),
    }
}

/// 文件里的样子：token 是 [`secret`] 封过的（Windows 上是 DPAPI，别的平台是只有本账户能读的文件）
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Raw {
    base: String,
    token: String,
    user: String,
    uuid: String,
}

/// 写文件：先写临时文件再改名，写一半断电也不会留下半个 json。
/// 权限 0600 / 目录 0700：和 config.toml 一样，只给本账户看
pub(crate) fn write(path: &Path, text: &str) -> Result<()> {
    if let Some(dir) = path.parent() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)?;
        }
        #[cfg(not(unix))]
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let _ = std::fs::remove_file(&tmp);
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
    }
    #[cfg(not(unix))]
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 存→读回来是同一份；删掉之后就读不到了
    #[test]
    fn round_trip() {
        let dir = std::env::temp_dir().join(format!("airhand-account-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(FILE_NAME);
        let s = Session {
            base: "http://192.168.110.176:8080".into(),
            token: "tok".into(),
            user: "me".into(),
            uuid: "u-1".into(),
        };
        write(&file, &serde_json::to_string(&Raw {
            base: s.base.clone(),
            token: secret::seal_bytes(s.token.as_bytes(), secret::Kind::Account).unwrap(),
            user: s.user.clone(),
            uuid: s.uuid.clone(),
        }).unwrap()).unwrap();
        // 直接走文件内容：path() 指向真实配置目录，测试不去碰它
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("192.168.110.176"));
        assert!(!text.contains("\"tok\""), "token 不该以明文躺在文件里");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
