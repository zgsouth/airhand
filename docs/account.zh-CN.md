# 账号与账号设备（account-api）

[← 回 README](../README.md)

Airhand 原本是**控制码驱动**的：被控端连上中转服务器后拿到 6 位控制码，控制端输码找设备；上游的“我的设备”只是本机 `config.toml` 里的一份本地记录。这个 fork 在主页只用账号设备列表，本地仍保存按设备区分的偏好。

这个版本加了一条**账号线**：登录一个账号之后，同账号下登记过的设备会直接列出来，点一下就连，配对码由服务器按需下发。
它和原来的控制码方式并存——不影响的，控制码照样能手输。

```
被控端 A ──┐                        ┌── 控制端 B（登录后看到 A、C）
被控端 C ──┴── account-api（自建）──┘
                    │
            中转服务器（UDP 4433，不参与账号）
```

账号服务只存**设备元数据 + 加密后的配对码**，不参与 Airhand 的 QUIC 传输和端到端加密：会话仍然只在两台设备之间
加密，服务器连字节都看不到。

## 服务器

用 `account-api/`（Node + MySQL，管理台为 Vue 3）自己部署，接口和部署方式见那里的 README。MySQL 表名默认全部以
`airhand_` 开头，安装包仍保存在 `/data/releases`、`/data/apps`。要点：

| 接口 | 用途 |
|---|---|
| `POST /auth/login` | 固定账号密码 → 永不过期的 token |
| `POST /device/register` | 被控端登记自己的控制码、配对码、平台和客户端版本（upsert） |
| `POST /device/heartbeat` | 心跳，90 秒没有就算离线 |
| `GET /device/list` | 同账号的设备（不含配对码） |
| `GET /device/credential` | 按需取某台的配对码 |

## 客户端

### 登录页

没登录时整个窗口就是登录页（`client/src/components/LoginView.tsx`）：账号、密码、服务器地址。
登录成功后 token 会交给 Rust 存一份（和 `config.toml` 同目录的 `account.json`，Windows 上是 `%APPDATA%\Airhand\`），
下次打开直接进控制台；**token 不会过期**，只有“退出登录”（设置菜单里）才删。

为什么不放在 localStorage：控制台窗口是隐私模式建的（`WebviewWindowBuilder::incognito(true)`，见
`client/src-tauri/src/lib.rs`），WebView 不往磁盘上写任何网页数据——这是“关掉控制台之后本机不留痕迹”的一部分，
代价是 localStorage 每次启动都是空的。所以登录态由 Rust 存（`client/src-tauri/src/account.rs`），
控制台启动时（`client/src/main.tsx`）先读回来再渲染界面，不会先闪一下登录页。

只给**控制端**用：被控端不打开控制台，也不读这个文件。文件里还有本机的 `uuid`——不存的话每次启动都是新的，
服务器上同一台机器会被登记成好几条（服务端能按控制码去重，但没必要折腾）。

服务器地址的来源，优先级从高到低：

1. 登录页里手填的（存 Rust 的 `prefs.json`）——内网换了 IP 不用重新打包
2. 构建时注入的 `VITE_AIRHAND_ACCOUNT_API`（见 `.github/workflows/build-airhand.yml` 的 `AIRHAND_ACCOUNT_API` secret）
3. 都没有：登录页会把地址栏摊开，逼你填一个

地址格式必须是 `http(s)://host:port`，不带路径。

### 账号设备

主页的设备栏显示**账号设备**（`client/src/components/AccountPanel.tsx`）：
同账号的设备、控制码。**点一下就是远程桌面**——配对码在这时候才从服务器取
（`GET /device/credential`），不存在本机。取不到（对方换过配对码、服务器上那份过期了）就退回原来的流程：
Airhand 要求配对码时界面会让你输。

要开别的会话，**右键设备（或按住不放约半秒）**弹出菜单：远程桌面、仅观看、扩展屏幕、远程应用、远程终端，
再选一种。被控端登记时会带上平台（`devices.os`，`windows` / `macos` / `linux`），菜单里把对方不支持的
灰掉并说明原因——远程应用只有 Windows 有，扩展屏幕要 Windows 或 macOS，远程终端三种桌面系统都行。
老版本登记的设备没有平台信息，菜单不限制，连了不合适会给出具体错误。键盘上是 **Shift+Enter** 或菜单键。

离线的设备也能点：服务器会让连接等着，对方一上线就接上。

### 本机登记

控制台每 45 秒做两件事（`client/src/lib/actions.ts` 的 `startAccountSync`）：把本机登记到账号、拉一次设备列表。
登记需要本机的**控制码和配对码**，这两个原本只有托盘知道，所以 Rust 端加了一个命令 `host_identity`
（`src-tauri/src/lib.rs`）把它们交给控制台。

**限制**：控制码和配对码只在被控端连着服务器时才有。macOS / Linux 上打开控制台时被控端会停下，
所以这两台上"本机登记"要等切回被控端模式之后才会成功；Windows 上被控端一直跑着（系统服务或本进程），没有这个问题。
界面上会显示"这台电脑还没登记到账号"，旁边有"重新登记"。

### iOS（原生界面）

iOS 是原生 SwiftUI，不加载 `client/` 那套 React 界面，所以账号是另写的一套：

| 文件 | 作用 |
|---|---|
| `ios/Airhand/Core/Account.swift` | account-api 客户端（`URLSession`）+ `@Observable` 的 `Account`：登录、token、设备列表、取配对码、登记本机、45 秒同步 |
| `ios/Airhand/UI/AccountSection.swift` | 首页里“账号”那一块：没登录是登录卡片，登录后是账号设备列表 |
| `ios/Shared/SharedStore.swift` | `BuildDefaults.accountAPI` 读 Info.plist 里的 `AirhandAccountAPI` |
| `ios/Airhand/Core/AppModel.swift`、`App.swift` | 启动时若已登录就开始同步；回前台拉一次，退后台停掉 |

登录状态存在 App Group 里的 `account.json`（服务器地址、token、用户名、本机 uuid），和本地设备偏好分开。

**本机登记**：控制码优先取正在共享时的实时值，没在共享就用上次存下的（`SavedHostCode`），
所以手机即使没在共享也能被别的设备看到，只是显示离线。配对码只在共享过之后才有
（广播扩展把 Rust 生成的配对码写进 `pairing.json`）——从没共享过的手机登记不上，
界面会提示"先到共享本机开始共享一次"。

地址来源和桌面端一样：先读 `account.json` 里手填过的，其次构建时写进 Info.plist 的 `AirhandAccountAPI`
（`scripts/build-ipa.sh` 从环境变量 `AIRHAND_ACCOUNT_API` 传进 xcodebuild）。

## 桌面端的 CSP（最容易漏的一条）

`client/src-tauri/tauri.conf.json` 里的 `connect-src` 原本只放行了自己、IPC 和 `ws://127.0.0.1:*`，
**没有任何 http 地址**。Tauri 的窗口加载了这份 CSP，所以请求在发出去之前就被 WebView 掐掉：

```
Refused to connect ... violates Content Security Policy directive "connect-src ..."
```

`fetch` 只会抛一个 `TypeError`，前端显示「连不上账号服务」，而服务端日志干干净净——
和第 3 条的样子一模一样，但原因完全不同。现在 `connect-src` 末尾加了 `http: https:`。

为什么是通配而不是写死地址：账号服务地址可以在登录页里手填（内网换 IP 不用重新打包），
构建期根本不知道最终会连哪个 host。代价是这个窗口可以请求任意 http/https 地址——
对一个自托管的远控工具来说可以接受，但别在里面加载第三方网页。


## 明文 HTTP 的三个坑

账号服务一般跑在内网，`http://` 就够了，但系统会拦：

- **Android 9+**：`AndroidManifest.xml` 的 `<application>` 上要 `android:usesCleartextTraffic="true"`
  （Android 端还没接账号，加的时候一并加）
- **iOS**：`Info.plist` 要 ATS 例外。`ios/project.yml` 里已经设了 `NSAppTransportSecurity →
  NSAllowsArbitraryLoads = true`——例外域名（`NSExceptionDomains`）填不了 IP，而账号服务就是
  `http://192.168.x.x:8080`，所以只能整体放开。想收紧就改成只走 https，或者给账号服务挂个域名
- **CORS**：客户端是从 `tauri://localhost` 发请求的，`account-api` 里已经放开了 `Access-Control-Allow-Origin`
  （只用 Bearer token、不用 cookie，所以放开 `*` 是安全的）

症状都是"网络错误"，而且服务端日志里什么都没有——先怀疑这三条。

## 自建更新（版本与安装包）

自动更新已经从客户端里整个删掉（不再连 GitHub），换成这套：**版本清单和安装包都放在自己的 account-api 上**，
客户端在「设置 → 更新」里手动检查。没有后台定时检查，也不会自己悄悄装。

```
客户端（Airhand / 其他应用）
   │  GET /release/latest?app=airhand&platform=windows&current=0.4.5
   ▼
account-api ── release_apps + releases 表（app / platform / channel / version / build / sha256 / notes / published）
   │  GET /release/:id/download（支持 Range）
   ▼
/data/releases/12-Airhand_0.4.6_windows-x64-setup.exe
```

管理台（连 NAS 的局域网里打开 `http://<NAS>:<端口>/` 或 `/admin`）：

- **一个登录入口**，用户名 / 密码就是 account-api 的 `AUTH_USERNAME` / `AUTH_PASSWORD`（在 docker-compose 里配）；
- 登录后顶部五个标签页：
  - **设备管理**：同账号登记过的设备（名字、备注名、平台、软件版本、控制码、最后登记时间），可以改备注名、复制控制码、删除记录
    （那台电脑还活着的话，下一次 45 秒心跳会把它重新登记回来）；
  - **通知下发**：填写标题和正文，发给全部桌面设备或指定桌面设备，并查看待接收 / 已送达 / 已确认数量；
  - **发布管理**：每个软件一个 tab（内置 Airhand、CutUtils 和右键助手），再上传当前应用的安装包 → 填版本和说明 → 发布 / 撤回 / 删除；各应用的版本、上传凭证互相隔离；
  - **更新策略**：每个软件一个 tab，再按当前应用和平台分别配置自动检查与最低可用版本（见下文）；
  - **软件管理**：托管自研 macOS 小工具，上传安装包自动生成下载页和下载直链（见下文）。

### 桌面通知

通知由管理台手动下发，只面向 Windows / macOS / Linux 桌面客户端，不涉及 APNs 或 FCM：

- 管理台登录申请 `admin` 作用域的 token；普通客户端登录默认得到 `client` 作用域，能接收和确认，
  但调用下发接口会返回 403；
- account-api 把内容和每台设备的接收记录分别存入 `notifications` / `notification_deliveries`，
  离线设备下次上线仍能收到，默认 7 天过期；
- 桌面端在 Rust 常驻进程里复用 `account.json` 的地址、token 和本机 UUID，每 20 秒拉取一次，
  因此关掉主窗口、只留托盘也能收通知；
- 通知弹出后服务端记为“已送达”；用户点击系统通知时客户端只回传 ack，不打开 Airhand 主窗口。
  ack 发送失败会留在内存队列里，随下一次轮询重试。

轮询是增量旁路功能，不会改动现有的远程控制、设备心跳或托盘状态逻辑。

发布一个版本：

1. 进「发布管理」，先选发布应用（默认 Airhand，也可以新增其他软件），再选平台、通道，填版本号（`0.4.6` 或 `0.4.6-rc.1`），写更新说明，选安装包，上传
2. 列表里点「发布」；发错了点「撤回」

macOS 可以直接用构建脚本发布：`./scripts/build-macos.sh` 打完 dmg 后会调用
`POST /release/publish/macos` 上传并立即发布（版本号取 `tauri.conf.json`；同一版本重传会覆盖旧包）。
这个接口不需要登录，不限制来源地址，但必须带绑定 Airhand + macOS 的上传凭证；任何来源缺少凭证都返回 401。

所有应用都使用通用发布接口 `POST /release/publish/<app>/<platform>`。发布平台不再限制在应用预置列表里，
只要平台标识合法、并且创建了绑定到当前「应用 + 平台」的 `ahr_` 发布凭证即可上传发布；首次发布新平台时
会自动把它加入应用平台列表和策略表。跨应用或跨平台使用凭证都会返回 403。不同应用可以有相同的平台、
通道和版本号，互不覆盖。

自动发布需要配置的东西：

1. **account-api 要升级到 0.5.3 或更新的镜像**（MySQL 存储 + Vue 3 管理台 + 设备软件版本展示 + 同版本构建更新；旧 SQLite 数据可用 `node migrate-sqlite.js /data/account.db` 导入）；
2. **在管理台「发布管理」选中对应应用，再在对应平台创建上传凭证**，选好有效期（1 / 7 / 30 / 90 / 365 天），复制凭证（`ahr_` 开头）；
   凭证绑定当前应用和平台：过期或删掉后上传立即被拒绝（401），拿去发布其他应用或其他平台也会被拒绝（403）；发布凭证不能拿去传软件；
   如果还要把同一个 dmg 同步到「软件管理」，再到「软件管理 → 上传凭证」创建一个 `aha_` 开头的凭证；
3. **运行构建脚本的机器能访问 `AIRHAND_ACCOUNT_API` 即可**，不再要求和 NAS 在同一局域网；
   公网访问时建议只开放 HTTPS 反向代理，并给上传凭证设置较短有效期，避免明文传输；
4. **仓库根目录的 `.build-env` 里配好账号服务地址和上传凭证**（发布和客户端预填登录地址共用地址这一项）：

   ```bash
   AIRHAND_SERVER=192.168.110.176:4433
   AIRHAND_SERVER_FP=<64 位证书指纹>
   AIRHAND_ACCOUNT_API=http://192.168.110.176:8080
   # 以下可选
   AIRHAND_RELEASE_CHANNEL=stable   # stable（默认）/ beta
   AIRHAND_RELEASE_NOTES=修复了...  # 更新说明
   AIRHAND_RELEASE_MANDATORY=0      # 1 = 强制更新
   AIRHAND_RELEASE_TOKEN=ahr_xxxxxxxx  # 发布管理 → Airhand + macOS 平台的上传凭证
   AIRHAND_APPS_TOKEN=aha_xxxxxxxx     # 软件管理 → 上传凭证里创建的凭证（可选）
   ```

5. **发新版本前先把版本号改大**（`client/src-tauri/tauri.conf.json`、`client/package.json`、
   `client/src-tauri/Cargo.toml`、根 `Cargo.toml` 保持同一版本，例如 `0.4.7`）。客户端只会把
   build 号更大的包当成更新；同版本重传只是替换安装包文件，已经装着该版本的客户端不会收到提示。

配置好后直接 `./scripts/build-macos.sh` 即可；日志里出现
`已发布 macOS <版本> 并设为可更新` 和 `已同步 macOS <版本> 到软件管理` 就表示两处都上传成功，同时会打印下载地址。
不想自动传就加 `--no-upload`。没设 `AIRHAND_ACCOUNT_API`、`AIRHAND_RELEASE_TOKEN` 或 `AIRHAND_APPS_TOKEN`
时会跳过对应上传并给出提示（构建本身照常完成）。

也可以不用脚本，直接 curl 调接口（同样要带凭证）：

```bash
curl -X POST http://192.168.110.176:8080/release/publish/macos \
  -H 'Authorization: Bearer ahr_xxxxxxxx' \
  -F file=@Airhand_0.4.7_macos-universal.dmg \
  -F version=0.4.7 \
  -F channel=stable \
  -F notes='这一版改了什么' \
  -F mandatory=0
```

### GitHub Actions 构建后本地发布（Windows / Android）

Windows / Android 发布仍由本地脚本拉取构建产物完成，避免把长期发布凭证放进 GitHub Secrets：
GitHub Actions 只构建并上传 Artifact，本地脚本选择 `main` 上最近一次成功的
`build-airhand`，按平台查询 `account-api` 已发布版本；语义版本更大，或版本相同但构建 ID 不同，才下载产物并上传，
上传完成后会立即删除下载的安装包，失败或中断时也会清理临时目录。

```bash
./scripts/publish-ci-build.sh --dry-run                  # 只比较版本，不下载、不上传
./scripts/publish-ci-build.sh                            # 比较并发布 Windows / Android
./scripts/publish-ci-build.sh --platform android         # 只处理 Android
./scripts/publish-ci-build.sh --run 123456789            # 指定某次 Actions run
```

脚本仍读取仓库根目录的 `.build-env`（至少需要 `AIRHAND_ACCOUNT_API` 和 `AIRHAND_RELEASE_TOKEN`），
只要能访问 `AIRHAND_ACCOUNT_API` 就能运行。默认发布到 `airhand` 的 `stable` 通道；
可用 `--channel beta` 切换通道，也可沿用 `.build-env` 里的 `AIRHAND_RELEASE_CHANNEL`、
`AIRHAND_RELEASE_NOTES` 和 `AIRHAND_RELEASE_MANDATORY`。

### 更新策略（后台配，客户端照着执行）

管理台第四个标签「更新策略」，每个软件一个 tab，每个应用、每个平台一行：

| 字段 | 作用 |
|---|---|
| 自动检查 | 开着：客户端**每次启动查一次**，发现新版弹一次窗，可以「稍后」或「忽略此版本」；关掉：只能手动查 |
| 最低可用版本 | 低于它的客户端被**完全挡住**，只能「立即更新」或「退出」；留空 = 不强制 |

**只在启动时检查**：客户端启动后（约 6 秒）查一次，运行期间不再定时查，所以没有「检查间隔」这个配置。

两条兜底规则：

- **忽略只对「同一个版本 + 构建 ID」生效**：点过「忽略此版本」后，这一份包不再弹窗、标题栏也不亮小点，但「设置 → 更新」里照样能手动装；版本或构建 ID 变了会重新弹。
- **强制必须有包可装**：如果最低版本设得比已发布的最新包还高（比如最低 0.4.9 但只发布了 0.4.6），服务端不会判定强制，免得把人锁在门外——`force` 只在「当前版本 < 最低版本」且「存在 build ≥ 最低版本的已发布包」时才为 true。

几个约定：

- **版本号必须是 `X.Y.Z` 或 `X.Y.Z-rc.N`**：服务端按 `主*1000000 + 次*10000 + 修订*100 + 后缀（rc.N→N，正式版→99）`
  算 build 号，和 Android 的 `versionCode` 一套规则，所以别用 `0.4`、`v0.4.5.1` 这种写法；
- **同一应用 + 同一平台 + 同一通道 + 同一版本号只能有一条**：`POST /release/publish/macos`、通用发布接口和 `scripts/publish-ci-build.sh` 会用新包覆盖旧记录。发布时可带 `build_id`；客户端上报自己的构建 ID，因此语义版本没升级但包内容变了也会提示更新。GitHub Actions 使用 `run_id-提交 SHA` 作为构建 ID；
- 客户端下完会校验 `sha256` 和大小，不对就删掉重来；
- 包放在 `/data/releases`（`account-data/` 卷），**备份安装包目录和 MySQL 数据库要分别做**；
- 三个平台的行为不一样：
  - **Windows**：下载 `.exe` 后直接拉起 NSIS 安装程序，按提示装完即可（覆盖安装，TCC/权限不受影响）；
  - **Android**：下载 `.apk` 后拉起系统安装器，第一次要先允许「安装未知来源的应用」；
  - **macOS**：下载 `.dmg` 后**自动替换**：点「安装」后由 Rust 侧安排 Airhand 自己退出（不依赖界面），
    独立脚本再兜一层「等 5 秒 → SIGTERM → SIGKILL」，确认进程真的没了才动手；然后用
    `hdiutil attach -mountpoint` 挂到临时目录（不靠解析 `/Volumes` 文本，卷名重复也不会抓错），
    `ditto` 把新的 `.app` 拷到同目录的 `.airhand-new.app`，再「旧的重命名 → 新的换名进来」做**原子替换**
    （失败自动回滚并打开旧版），去掉隔离属性后重新打开。
    脚本日志在 `$TMPDIR/airhand-update.log`（`tail -40 $TMPDIR/airhand-update.log`）；
    没有写权限时退化成打开 dmg 让你手动拖；
  - **iOS**：不做（未签名 IPA 必须重签，客户端装不了自己）。

### 软件管理（自研软件托管）

和 Airhand 自身的更新机制无关，专门托管自己开发的 macOS 小工具。管理台「软件管理」里上传
名称、slug、版本、官网、一句话简介、详细介绍、版本说明和安装包，服务端自动生成：

- **详细介绍是 Markdown**：下载页会渲染成 HTML（标题、列表、表格、代码块、引用、链接、图片），
  图片可以直接用 base64：`![说明](data:image/png;base64,...)`（支持 png / jpeg / gif / webp）。
  原始 HTML 会被转义，`javascript:` 链接会被过滤；管理台里也直接展示渲染后的完整预览（不省略、不折叠）；管理台不提供编辑，信息以重新上传为准（相同 slug 上传会更新简介/介绍/官网并追加版本）。

- 公开下载页：`http://<NAS>:<端口>/app/<slug>`（简介、详细介绍、版本列表、每个版本的下载链接）
- 最新版直链：`http://<NAS>:<端口>/app/<slug>/download`（支持 Range）
- 软件列表 JSON：`http://<NAS>:<端口>/apps`

脚本可以先在管理台「软件管理 → 上传凭证」创建一个软件上传凭证（`aha_` 开头，可设有效期），然后调用
`POST /apps/upload` 一次传完所有信息（不需要登录，不限制来源地址，但必须带凭证；
凭证过期/删除返回 401，拿发布凭证来传软件返回 403）：

```bash
curl -X POST http://192.168.110.176:8080/apps/upload \
  -H 'Authorization: Bearer aha_xxxxxxxx' \
  -F file=@MyTool-1.0.0.dmg -F name='MyTool' -F slug=mytool -F version=1.0.0 \
  -F homepage='https://example.com/mytool' -F summary='一句话简介' \
  -F description='## 功能介绍（Markdown，可嵌 base64 图片）' -F notes='1.0.0 更新说明'
```

规则：`slug` 不填按名字自动生成；同名再次上传复用同一个软件记录；同一版本号重传替换旧文件；
文件存在 `/data/apps`（`APPS_DIR`），下载链接默认按请求的 Host 生成，反代/域名访问时配 `PUBLIC_BASE_URL`。
管理台可以对软件改信息、删某个版本、删整个软件。

### 设备备注名

管理台「设备管理」里每台设备可以填一个备注名（最多 40 字）。客户端列表的显示规则：

- 有备注：主标题是**备注名**，设备名用副标题（小字）显示；
- 没备注：主标题就是设备名，副标题显示控制码。

备注名只存在 account-api 的 `devices.remark` 里，不影响控制码、配对码，也不影响设备去重（去重只看控制码和「名字+配对码」）。

客户端代码位置：桌面 `client/src-tauri/src/update.rs` + `client/src/components/SettingsView.tsx`（更新分区）、
Android `core/Updates.kt` + `ui/phone/SettingsTab.kt`。更新源地址就是登录页填的那个 account-api 地址。

## 安全

- 密码只在登录那一次发给服务器，客户端不存
- token 是 HMAC-SHA256 自签的，没有过期时间：换服务器上的 `TOKEN_SECRET` 会让所有客户端立刻失效（要重新登录）
- 配对码在服务器上用 AES-256-GCM 加密存，列表接口永远不返回它；换 `DEVICE_SECRET` 会让已存的配对码全部解不开
  （所有设备要重新配对），两个密钥都别乱换，并和 MySQL 数据、安装包目录一起备份
- `POST /release/publish/*` 和 `POST /apps/upload` 不验登录 token、不限制来源地址，但必须带有效上传凭证：
  发布凭证绑定应用和平台，软件凭证只用于 `/apps/upload`。公网部署必须使用 HTTPS，并把凭证有效期设短；
  凭证一旦泄露，立即在管理台删除并重新创建

## 设备什么时候出现在列表里

列表里放的是"能连的机器"，不是"登录过的机器"——一台设备要能被连上，得先有控制码和配对码。

- **桌面端**：控制码和配对码都是固定的，存在 `config.toml`（`[code]`、`[host]` 的 `pairing`）。
  登录账号后每 45 秒拿它们登记一次。macOS / Linux 上打开控制台时被控端会暂停（见
  `client/src-tauri/src/status.rs` 的 `HOST_WITH_CONSOLE`），这时用的是配置里存下来的那一份，
  所以这台电脑照样出现在列表里、只是显示离线：关掉控制台、被控端起来就能连上（点它会等着，不报错）。
  没在共享时只登记一次——登记会刷新 `last_seen`；列表里不显示在线状态，因为只有控制台活着的时候
  这份记录才更新得动，拿它推在线必然失真（关掉窗口是"离线"，可被控端还在跑、照样连得上）。
- **iOS**：手机要有控制码，得先在"共享本机"里开过一次投屏广播。从没共享过的手机没有身份可登记，
  界面上会写明原因。

以后改这块要注意：桌面端的登记循环跑在控制台的网页里，而 macOS / Linux 上控制台一关窗口就销毁了，
循环也跟着没了——所以不能指望"被控端跑起来之后再登记"，只能在控制台活着的时候把固定身份报上去。
