//! 自建更新：版本清单和安装包都在自己的 account-api 上（不是 GitHub）。
//!
//! 分工：
//! * 检查、下载都在 Rust 里做——安装包几十 MB，走 WebView 的 fetch 再交给前端等于把整个包搬一遍内存；
//! * 安装只负责把安装程序拉起来，具体怎么装由系统和安装包自己决定；
//! * 版本比较在服务器做（见 account-api/releases.js），这边只把当前版本号传上去。
//!
//! 只在「设置 → 更新」里手动触发，没有后台定时检查。

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
#[cfg(target_os = "macos")]
use anyhow::anyhow;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

/// 服务端 `GET /release/latest` 返回的一条发布
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Release {
    pub id: u64,
    pub version: String,
    pub build: u64,
    pub filename: String,
    pub size: u64,
    pub sha256: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub mandatory: bool,
    /// 相对路径（`/release/12/download`）：换 base 地址（NAS 换 IP）时不用改库
    pub path: String,
}

#[derive(Clone, Serialize)]
struct Progress {
    received: u64,
    total: u64,
}

/// 后台配的更新策略（每个平台一行，管理台「更新策略」里改）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Policy {
    /// 启动时自动检查（关掉就只能手动点）
    pub auto_check: bool,
    /// 最低可用版本：低于它必须更新，留空表示不强制
    #[serde(default)]
    pub min_version: String,
}

/// `/release/check` 的返回：策略 + 是否强制 + 有没有新版
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckResult {
    pub policy: Policy,
    pub force: bool,
    #[serde(default)]
    pub release: Option<Release>,
}

/// 本机平台名，和 account-api 的 `PLATFORMS` 对上
pub fn platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

fn join(base: &str, path: &str) -> String {
    format!("{}{}", base.trim_end_matches('/'), path)
}

fn client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        // 内网是明文 HTTP，超时要给足（NAS 慢的时候几十 MB 要一会儿）
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(30 * 60))
        .build()
        .context("can't create the HTTP client")
}

/// 查策略和新版：一次请求拿全（服务端 `/release/check`，永远 200）
#[tauri::command]
pub async fn update_check(base: String, current: String) -> Result<CheckResult, String> {
    check(&base, platform(), &current).await.map_err(|e| format!("{e:#}"))
}

async fn check(base: &str, platform: &str, current: &str) -> Result<CheckResult> {
    let url = format!(
        "{}/release/check?platform={}&channel=stable&current={}",
        base.trim_end_matches('/'),
        urlencode(platform),
        urlencode(current),
    );
    let res = client()?
        .get(&url)
        .send()
        .await
        .with_context(|| format!("连不上更新服务器（{url}）"))?;
    if !res.status().is_success() {
        let code = res.status().as_u16();
        let body = res.text().await.unwrap_or_default();
        bail!("更新服务器返回 {code}：{}", body.trim());
    }
    let result: CheckResult = res.json().await.context("看不懂更新服务器的返回")?;
    Ok(result)
}

/// 下载安装包到临时目录，边下边算 sha256，下完校验。返回本地文件路径
#[tauri::command]
pub async fn update_download(
    app: AppHandle,
    base: String,
    release: Release,
) -> Result<String, String> {
    download(&app, &base, &release).await.map(|p| p.display().to_string()).map_err(|e| format!("{e:#}"))
}

async fn download(app: &AppHandle, base: &str, release: &Release) -> Result<PathBuf> {
    let url = join(base, &release.path);
    let res = client()?
        .get(&url)
        .send()
        .await
        .with_context(|| format!("连不上下载地址（{url}）"))?;
    if !res.status().is_success() {
        bail!("下载失败：HTTP {}", res.status().as_u16());
    }
    let total = res.content_length().unwrap_or(release.size);

    let dir = updates_dir();
    std::fs::create_dir_all(&dir)?;
    let file = dir.join(safe_name(&release.filename));
    // 先写 .part，校验通过再改名：中途断了不会留下一个看起来正常的坏包
    let part = file.with_extension("part");
    let mut out = tokio::fs::File::create(&part).await?;

    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut last_emit: u64 = 0;
    let mut stream = res.bytes_stream();
    use futures_util::StreamExt;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.context("下载中断")?;
        hasher.update(&chunk);
        out.write_all(&chunk).await?;
        received += chunk.len() as u64;
        // 每 256 KB 报一次进度，别把 IPC 塞满
        if received - last_emit >= 256 * 1024 || received == total {
            last_emit = received;
            let _ = app.emit("update:progress", Progress { received, total });
        }
    }
    out.flush().await?;
    drop(out);
    let _ = app.emit("update:progress", Progress { received, total });

    let digest = hasher.finalize();
    let hex = digest.iter().map(|b| format!("{b:02x}")).collect::<String>();
    if !release.sha256.is_empty() && hex != release.sha256.to_lowercase() {
        let _ = tokio::fs::remove_file(&part).await;
        bail!("下载的文件校验不对（sha256 不匹配），已删除，请重试");
    }
    if release.size > 0 && received != release.size {
        let _ = tokio::fs::remove_file(&part).await;
        bail!("下载不完整（{received}/{size} 字节），请重试", size = release.size);
    }
    tokio::fs::rename(&part, &file).await?;
    Ok(file)
}

/// 把安装包交给系统：Windows 拉起安装程序，macOS 挂载 dmg
#[tauri::command]
pub fn update_install(path: String) -> Result<(), String> {
    install(Path::new(&path)).map_err(|e| format!("{e:#}"))
}

fn install(path: &Path) -> Result<()> {
    if !path.exists() {
        bail!("安装包不见了：{}", path.display());
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new(path)
            .spawn()
            .with_context(|| format!("启动安装程序失败：{}", path.display()))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        install_macos(path)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = path;
        bail!("这个平台暂不支持自动安装，请手动安装")
    }
}

/**
 * macOS 的自动安装：macOS 不允许覆盖正在运行的 .app（Finder 会报「正在使用」），
 * 系统也不会替你杀掉进程，所以顺序必须是「先退出，再替换，再重新打开」。
 *
 * 做法：写一个独立脚本，等本进程退出后挂载 dmg、把 .app 拷回原位、卸载、去掉隔离属性、重新打开。
 * 拷贝失败（没有写权限）就退化成打开 dmg，让用户手动拖——不静默失败。
 */
#[cfg(target_os = "macos")]
fn install_macos(dmg: &Path) -> Result<()> {
    use std::os::unix::process::CommandExt;

    let exe = std::env::current_exe().context("找不到自己的路径")?;
    // .../Airhand.app/Contents/MacOS/airhand → 往上找 .app
    let app = exe
        .ancestors()
        .find(|p| p.extension().is_some_and(|e| e == "app"))
        .ok_or_else(|| anyhow!("不是从 .app 里运行的，没法自动替换，请手动安装"))?
        .to_path_buf();
    let dir = app.parent().ok_or_else(|| anyhow!("找不到 .app 所在的目录"))?.to_path_buf();
    let target = app.clone();
    let pid = std::process::id();
    let log = std::env::temp_dir().join("airhand-update.log");
    let script_path = std::env::temp_dir().join("airhand-update.sh");

    let script = r#"#!/bin/sh
exec >>"@LOG@" 2>&1
echo "===== $(date) 开始更新 ====="
# 等主程序退出（最多 60 秒）
i=0
while kill -0 @PID@ 2>/dev/null; do
  i=$((i+1))
  if [ "$i" -gt 120 ]; then echo "等主程序退出超时"; break; fi
  sleep 0.5
done

MNT=$(hdiutil attach -nobrowse -readonly "@DMG@" | sed -n 's|.*\(/Volumes/.*\)|\1|p' | tail -1)
if [ -z "$MNT" ]; then
  echo "挂载失败，改为手动安装"
  open "@DMG@"
  exit 1
fi
SRC=$(find "$MNT" -maxdepth 1 -name "*.app" -print -quit)
if [ -z "$SRC" ]; then
  echo "dmg 里没有 .app"
  open "$MNT"
  exit 1
fi

NEW="@DIR@/.airhand-new.app"
OLD="@DIR@/.airhand-old.app"
rm -rf "$NEW" "$OLD"
echo "拷贝 $SRC → $NEW"
if ! ditto "$SRC" "$NEW"; then
  echo "拷贝失败（可能没有写权限），打开 dmg 让用户手动拖"
  rm -rf "$NEW"
  open "$MNT"
  exit 1
fi
hdiutil detach "$MNT" -quiet
xattr -dr com.apple.quarantine "$NEW" 2>/dev/null

# 原子替换：旧的先挪开，新的再挪进来；失败就还原，绝不出现「旧的删了、新的没进来」
if mv "@TARGET@" "$OLD" 2>/dev/null; then
  if mv "$NEW" "@TARGET@"; then
    echo "替换完成，重新打开"
    open "@TARGET@"
    sleep 3
    rm -rf "$OLD"
  else
    echo "换名失败，回滚"
    mv "$OLD" "@TARGET@"
    open "@DMG@"
    exit 1
  fi
else
  echo "旧版本挪不动（权限？），尝试直接覆盖"
  rm -rf "$NEW"
  open "@DMG@"
  exit 1
fi
"#
    .replace("@LOG@", &log.display().to_string())
    .replace("@PID@", &pid.to_string())
    .replace("@DMG@", &dmg.display().to_string())
    .replace("@TARGET@", &target.display().to_string())
    .replace("@DIR@", &dir.display().to_string());

    std::fs::write(&script_path, script).context("写更新脚本失败")?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755))?;
    }
    std::process::Command::new("/bin/sh")
        .arg(&script_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        // 独立进程组：主程序退出后脚本继续跑
        .process_group(0)
        .spawn()
        .context("启动更新脚本失败")?;
    Ok(())
}

fn updates_dir() -> PathBuf {
    std::env::temp_dir().join("airhand-updates")
}

/// 文件名只留下安全的字符，避免服务端给个带路径的名字写到别处
fn safe_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+') { c } else { '_' })
        .collect();
    let cleaned = cleaned.trim_matches('.').to_string();
    if cleaned.is_empty() { "airhand-update".into() } else { cleaned }
}

/// 只对 query 里的几个已知字符编码，够用（平台名和版本号都是 ASCII）
fn urlencode(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '.' | '-' | '_' | '~' => c.to_string(),
            other => other.to_string().bytes().map(|b| format!("%{b:02X}")).collect(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_paths_and_names_are_sanitised() {
        assert_eq!(safe_name("Airhand_0.4.6_windows-x64-setup.exe"), "Airhand_0.4.6_windows-x64-setup.exe");
        assert_eq!(safe_name("../../etc/passwd"), "_.._etc_passwd");
        assert_eq!(safe_name(""), "airhand-update");
        assert_eq!(join("http://a:8080/", "/release/1/download"), "http://a:8080/release/1/download");
        assert_eq!(urlencode("0.4.6-rc.1"), "0.4.6-rc.1");
    }
}
