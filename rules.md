# Airhand 规则与项目约定

> 汇总自 `.workbuddy/原则.md` 与 `.workbuddy/memory/MEMORY.md`，以及此前与用户确认过的做法。
> 更新日期：2026-12-18

## 一、必须遵守的原则

### 1. 本地状态固定

- 登录态、置顶、软件升级的忽略版本，以及其他需要保存在本地的状态，必须存到 Rust（`account.json`、`pinned.json`、`config.toml` 或 `prefs.json` 等），不能只放 `localStorage`，避免失效。
- 原因：控制台窗口是 `incognito(true)`，WebView 不会把 `localStorage` 写入磁盘；此外，前端业务代码不应依赖 `localStorage` 保存持久化状态。
- 涉及文件：`client/src-tauri/src/account.rs`、`prefs.rs`、`config.rs`；前端通过 Rust 注入（如 `__AIRHAND_PREFS__`）或命令读写。

### 2. 本地 HTTP 请求不允许拦截

- 因为部署在本地，客户端请求的是 `http://192.168.x.x` 这类地址，必须允许，不要添加 HTTPS 强制校验。
- 具体要求：
  - Tauri CSP 的 `connect-src` 包含 `http:`、`https:`；
  - iOS ATS 放开（`NSAllowsArbitraryLoads: true`）；
  - Android `usesCleartextTraffic="true"`。

### 3. 去除 web 登录及 web 控制，只保留客户端

- 去除所有 web 登录及 web 控制入口，只保留客户端。
- `web/` 目录保持删除；合并上游时不要重新引入网页控制台代码、文档或镜像。
- 前端在非 Tauri 环境下不应回退到网页控制后端（`client/src/lib/backend/web.ts`、`locales/en.ts`、`web.test.ts` 保持删除）。
- 注意：`account-api/admin.html` 是账号服务的后台管理页，不属于远程控制网页端，保留。

### 4. 代码合并原则

- 合并上游时必须保留已自定义并实现的功能：登录及登录态、软件更新、设备列表及置顶。
- 合并并修改后，推送前需要自查是否满足全部规则。

### 5. 保留通知功能

- 必须保留目前已实现的通知功能，合并上游或修改代码时不能删掉或破坏。

## 二、项目约定

### 更新机制

- 使用自建的一套更新：`client/src-tauri/src/update.rs` + `client/src/lib/update.ts` + account-api 的 `/release/*`。
- 上游官方 updater（`update_channel`、`check_updates`、`UpdateStatus`、`update/` 目录及相关命令）已移除，合并上游时不要带回。

### 账号服务 account-api

- 自写服务，当前版本 0.4.2。
- 镜像打包使用 `account-api/build-image.sh`（构建 → 导出 legacy 布局 → gzip → 清理临时文件与旧版本）。
- 已实现：登录、设备管理、软件管理（Markdown 预览）、上传凭证、按应用隔离的发布管理（默认 Airhand，通用接口 `/release/publish/:app/:platform`）等。

### macOS / iOS 打包

- `scripts/build-macos.sh`：
  - 读取仓库根目录 `.build-env`（自动处理 CRLF、去首尾空白）；
  - 自动导入 `signing/*.p12` 并设置信任，使用固定签名身份保证 TCC 权限连续；
  - 三种模式：默认只打 macOS（app + dmg）；`--ios` 只打 iOS（ipa）；`--all` 同时打两个；
  - 打包完成后只打印 app/dmg/ipa 路径，不自动打开或安装；每次 iOS 打包成功后将最终 IPA 复制到 `~/Downloads/Airhand.ipa` 并覆盖同名文件；
  - 默认自动上传 dmg 到 `AIRHAND_ACCOUNT_API/release/publish/macos`，使用 `Authorization: Bearer $AIRHAND_RELEASE_TOKEN`，`--no-upload` 可跳过；
  - 上传凭证来自管理台「发布管理 → 上传凭证」，有效期可配置，前缀应为 `ahr_`。
- iOS 兼容性修复保留：
  - `ios/Airhand/Controller/Audio.swift`：`allowBluetoothHFP` 按 `#if compiler(>=6.2)` 回退到 `allowBluetooth`；
  - `ios/Airhand/Controller/VideoDecoder.swift`：AV1 `configRecord` 位打包拆成逐位 `|=`，避免旧版 Xcode 类型检查超时。

### 中转服务器 server

- 按用户要求默认仅监听 IPv4：`AIRHAND_LISTEN=0.0.0.0:4433`。
  - `server/Dockerfile` 中已设置该 `ENV`；
  - `docker-compose.yml` 中显式写 `AIRHAND_LISTEN: "0.0.0.0:4433"`；若要双栈需改为 `[::]:4433`，默认不使用上游 0.4.7 的双栈默认值。
- 当前镜像版本与工作区版本一致（0.4.7）；构建后导出 legacy tar 并 gzip 为 `server/airhand-server-amd64-<version>.tar.gz`。
- NAS 部署：`image: airhand-server:<version>`，保留 `./data:/data` 挂载（自签证书 + SQLite 控制码库），保留 `AIRHAND_CERT_NAMES`、`AIRHAND_MAX_SESSIONS` 等原配置；变更镜像后 `docker compose up -d` 重建容器。

### 版本号一致性

以下位置的版本号必须一致：

- `client/src-tauri/tauri.conf.json`
- `client/package.json`
- `client/src-tauri/Cargo.toml`
- 根 `Cargo.toml`
- `ios/project.yml`
- `android/app/build.gradle.kts`
- `.github/workflows` 相关配置

### Git 约定

- 远端：`upstream` = sqlpxc/airhand，`origin` = zgsouth/airhand。
- 推送/拉取走代理：`http://127.0.0.1:9890`（例如 `git -c http.proxy=http://127.0.0.1:9890 -c https.proxy=http://127.0.0.1:9890 push origin main`）。
- 同步上游使用 merge（如 `merge/upstream-0.4.x`），冲突时保留 fork 的账号、更新、通知、去 web 等自定义改动。
- 合并或修改后、推送前，按本文件自查是否满足规则。

### 交互与其它约定

- 账号设备交互：单击 = 远程桌面，右键/长按 = 选其他模式。
- 用户偏好不主动改变：例如中转服务器坚持只用 IPv4，不跟随上游默认双栈。

