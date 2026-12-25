# account-api

AirHand 的账号 + 设备目录服务（内网自用版）：固定账号密码登录、设备注册、心跳、设备列表、配对码按需下发。

- 业务元数据存 MySQL（表名默认全部以 `airhand_` 开头），安装包仍放 `/data/releases`、`/data/apps`；
  服务端不参与 AirHand 的 QUIC 传输和端到端加密。
- 配对码用 AES-256-GCM 静态加密落库，列表接口永远不返回配对码，只有 `/device/credential` 按需解密一次。
- token 用 HMAC-SHA256 自签，无 `exp`，永不过期；换 `TOKEN_SECRET` 即可让所有旧 token 失效。
  新签发的 token 带 `client` / `admin` 作用域：客户端登录默认得到 `client`，它仍然能读写设备接口，
  但不能创建或查看手动通知；管理台登录会申请 `admin` 作用域。没有 `scope` 的老 token 按 `client` 处理。
- **带 CORS 头**：客户端是 Tauri 窗口（`tauri://localhost`），是跨源请求。只用 Bearer token、
  不用 cookie，所以 `Access-Control-Allow-Origin: *` 是安全的。少了这几个头，浏览器会直接拦掉请求，
  表现是客户端报“网络错误”而服务端日志干干净净。
- **按“控制码 + 配对码”去重**：`device_uuid` 是客户端自己生成的（桌面端和 iOS 都保存在
  `account.json`），重装、清了应用数据都会换一个新的 uuid，同一台机器就会登记出好几行。
  判“同一台设备”看两条，命中一条就算：
  1. **控制码相同**——服务器分配的，跟着这台机器不变（被控端重启、升级都不变）；
  2. **设备名相同且配对码相同**——兜住“删了 `[code]` 让服务器重新分配、控制码变了”的情况。
     两条要同时满足：6 位配对码是随机的，单看它会撞车（1/10^6），撞了两台机器会互相删记录。
  配对码本身不能当唯一键（用户可以随时更换配对码，换完还是同一台设备）。注册时先删掉重复行再写自己
  这一条（响应里带 `deduped` 条数），启动时也把整张表收一遍（日志打印 `[device] 去重：…`）。
  全是服务端的事，客户端不用改。

## 接口

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| POST | `/auth/login` | 否 | `{username,password,scope?}` → `{token}`；`scope` 默认 `client`，管理台传 `admin` |
| POST | `/device/register` | Bearer | `{device_uuid,device_name,control_code,pairing_code,os,app_version?}`，按 uuid upsert，并按控制码删掉同码的其它 uuid（返回 `deduped` 条数）。`os` 是被控端平台（`windows` / `macos` / `linux` / `android` / `ios`）；`app_version` 是客户端软件版本，只作展示，最多 64 字符 |
| POST | `/device/heartbeat` | Bearer | `{device_uuid}`，更新 last_seen |
| GET | `/device/list` | Bearer | 设备列表（uuid / 名字 / 控制码 / last_seen / remark / os / app_version），不含配对码；管理台「设备管理」同时展示软件版本 |
| GET | `/device/credential?device_uuid=` | Bearer | 按需返回明文 `pairing_code` |
| PUT | `/device/remark` | Bearer | `{device_uuid, remark}`：给设备起备注名（最多 40 字，空字符串 = 清空） |
| DELETE | `/device?device_uuid=` | Bearer | 删除设备（可选，清理脏数据用） |
| GET | `/healthz` | 否 | 健康检查，返回 `{ok,version}` |
| GET | `/release/apps` | 否 | 发布应用列表：`id/slug/name/summary/platforms/default_platform` 等；默认应用是 `airhand`，另内置 CutUtils `cututils` 和右键助手 `rightmate` |
| GET | `/release/latest?app=&platform=&channel=&current=&build_id=` | 否 | 有没有新版：返回该应用的发布（含 `app_slug/version/build_id/size/sha256/notes/path`），已是最新返回 204。语义版本相同但 `build_id` 不同也返回新包；`app` 省略时默认 `airhand` |
| GET | `/release/check?app=&platform=&channel=&current=&build_id=` | 否 | 一次拿全该应用的 `{policy, force, release}`。policy = `auto_check / min_version`；版本号相同时按 `build_id` 判断包内容是否变化。`app` 省略时默认 `airhand` |
| GET | `/release/:id/download` | 否 | 下载安装包，支持 Range（断点续传）；可附 `?app=` 校验应用归属 |
| POST | `/release/publish/macos` | 上传凭证 | Airhand 兼容接口：上传 macOS `.dmg` 并立即发布。multipart `file`、`version`，可选 `build_id/channel/notes/mandatory`。同一版本重传覆盖旧记录，供 `scripts/build-macos.sh` 自动发布 |
| POST | `/release/publish/:app/:platform` | 绑定该应用和平台的上传凭证 | 通用脚本发布：multipart `file`、`version`，可选 `build_id/channel/notes/mandatory`；立即发布并覆盖同一应用+平台+通道+版本号的旧记录。平台不限于预置列表，来源地址不限制 |
| GET | `/admin` | 登录后 | Vue 3 管理台：登录后顶部切「设备管理 / 通知下发 / 发布管理 / 更新策略 / 软件管理」，`/` 会跳到它 |
| GET | `/admin/release-apps` | Bearer | 发布应用列表及版本统计 |
| POST | `/admin/release-apps` | Bearer | 新增发布应用：`{name, slug?}`；slug 留空按名称生成，重复返回 409 |
| DELETE | `/admin/release-apps/:id` | Bearer | 删除非默认应用及其版本、文件、策略和发布凭证；Airhand 不可删除 |
| GET | `/admin/policy?app=` | Bearer | 当前应用各平台的更新策略；`app` 省略时默认 `airhand` |
| PUT | `/admin/policy/:platform?app=` | Bearer | `{auto_check, min_version}`，只更新该应用+平台 |
| GET | `/admin/releases?app=` | Bearer | 当前应用的发布列表；`app` 省略时默认 `airhand` |
| POST | `/admin/releases` | Bearer | multipart 上传：`app`（可选，默认 `airhand`）、`platform`、`channel`、`version`、`notes`、`mandatory`、`file` |
| POST | `/admin/releases/:id/publish?app=` | Bearer | `{published:true|false}` 发布或撤回；带 `app` 时必须是该应用的版本 |
| DELETE | `/admin/releases/:id?app=` | Bearer | 删除记录和文件；带 `app` 时必须是该应用的版本 |
| GET | `/apps` | 否 | 自研软件列表（JSON）：含 `slug/name/summary/description/homepage/latest/files`，以及 `page_path/page_url/download_path/download_url` |
| GET | `/apps/:slug` | 否 | 单个软件 JSON |
| GET | `/app/:slug` | 否 | 公开下载页（HTML）：简介、Markdown 渲染的详细介绍（支持 base64 图片）、版本列表、下载按钮 |
| GET | `/app/:slug/download` | 否 | 下载最新版本（支持 Range，带 `Content-Disposition`） |
| GET | `/app/:slug/download/:fileId` | 否 | 下载指定版本；同一版本号重传会替换旧文件 |
| POST | `/apps/upload` | 上传凭证 | 一次上传软件全部信息：请求头 `Authorization: Bearer <软件凭证>`，来源地址不限制；multipart `file`（必填）、`name`、`slug`、`version`、`summary`、`description`、`homepage`、`notes`。同名复用同一 slug；slug 相同则更新信息并追加版本；同版本重传覆盖旧文件。返回软件 JSON（含下载链接） |
| GET | `/admin/apps` | Bearer | 软件列表（管理用） |
| POST | `/admin/apps` | Bearer | 管理台上传：字段同 `/apps/upload`，不限制来源（已鉴权） |
| DELETE | `/admin/apps/:id` | Bearer | 删除软件及其全部文件 |
| DELETE | `/admin/apps/:id/files/:fileId` | Bearer | 删除某个版本的文件 |
| GET | `/admin/upload-tokens?scope=&app=&platform=` | Bearer | 上传凭证列表；`scope` = `release`（应用版本发布）/ `apps`（软件上传）。`release` 可再按 `app` / `platform` 过滤 |
| POST | `/admin/upload-tokens` | Bearer | 创建凭证：`{name?, scope, app?, platform?, days?}`（默认 30 天，最长 3650 天）或 `{name?, scope, app?, platform?, expires_at}`（毫秒时间戳）。`release` 凭证必须指定 `platform`，同时绑定应用和平台，返回含明文 `token` |
| DELETE | `/admin/upload-tokens/:id` | Bearer | 删除凭证，立即失效 |
| GET | `/notification/pending?device_uuid=` | 客户端 Bearer | 取本机待展示的桌面通知；返回后服务端记为已送达，重复轮询不会重复返回 |
| POST | `/notification/ack` | 客户端 Bearer | `{device_uuid,ids:[通知 ID]}`：用户点击系统通知后确认；重复调用幂等 |
| GET | `/admin/notifications` | Admin Bearer | 最近 200 条通知及目标数 / 已送达数 / 已确认数 |
| POST | `/admin/notifications` | Admin Bearer | `{title,body,device_uuids?,expires_in_seconds?}`；不传 `device_uuids` 表示全部桌面设备，移动端会被排除 |
| DELETE | `/admin/notifications/:id` | Admin Bearer | 删除通知及其全部接收记录 |

## 发布管理（多应用隔离）

管理台「发布管理」不再只服务 Airhand，而是按**发布应用**隔离：

- 默认应用是 `airhand`（兼容旧客户端）；可在页面里新增别的应用，例如 `my-tool`。
- 另内置 **右键助手**（`rightmate`）并预置了名称、简介、Bundle ID `com.rightmate.app`、macOS 平台和建议版本 `1.1.0`；管理台直接以软件 tab 展示。
- 另内置 **CutUtils**（`cututils`）并预置了名称、简介、Bundle ID `com.zgsouth.cututils`、macOS 平台和建议版本 `1.0.0`；管理台直接以软件 tab 展示。
- 每个应用独立维护版本、通道（`stable/beta`）、平台、
  自动检查/最低版本策略以及发布上传凭证。
- 平台不再限制在预置的 `windows/macos/linux/android/ios`；上传新平台时会自动加入应用平台列表。
  发布凭证按「应用 + 平台」绑定，创建对应平台凭证后即可发布该平台安装包；迁移前的旧凭证
  `platform` 为空，继续作为“全部平台”兼容凭证。
- 管理台「更新策略」同样按应用 tab 切换，每个 tab 只展示并修改当前应用各平台的策略。
- 版本唯一键是 `(app, platform, channel, version)`：不同应用可以发布同一个平台、通道和版本号，互不覆盖；
  查询、发布、撤回、删除和下载校验都带应用作用域。
- `POST /release/publish/:app/:platform` 必须使用绑定该应用和平台的上传凭证；旧 `/release/publish/macos`
  固定发布到 Airhand 的 macOS，现有 `scripts/build-macos.sh` 无需修改。
- 旧 SQLite 数据可用 `node migrate-sqlite.js /data/account.db` 导入 MySQL，保留原 ID、时间戳和配对码；
  已有目标表数据时需要显式加 `--replace`。

通用脚本发布示例（先登录管理台，把发布凭证写进请求头）：

```bash
curl -X POST http://192.168.110.176:8080/release/publish/my-tool/macos \
  -H 'Authorization: Bearer ahr_xxxxxxxx' \
  -F file=@MyTool-1.0.0.dmg \
  -F version=1.0.0 \
  -F channel=stable \
  -F notes='第一版' \
  -F mandatory=0
```

脚本上传接口不再限制来源 IP；只要请求带有效的应用 + 平台上传凭证即可调用。对公网开放时请使用
HTTPS 反向代理，上传凭证按应用和平台分别创建并设置较短有效期；凭证泄露后立即在管理台删除。

## 手动桌面通知

管理台「通知下发」页可以给全部桌面设备或指定桌面设备创建通知。服务端用
`notifications` / `notification_deliveries` 两张表保存内容和每台设备的待接收、已送达、已确认状态；
离线设备会在过期前、下一次上线轮询时收到，默认 7 天过期。

桌面客户端只要还登录着账号并常驻托盘（主窗口关闭也可以），就会每 20 秒向 account-api 拉取一次：

- 只调用 `/notification/pending` 和 `/notification/ack`，客户端 token 调下发接口会返回 403；
- 收到后显示系统通知；用户点击通知只回传 ack，不打开 Airhand 主窗口；
- 确认请求失败会进入内存队列，随后续轮询重试；
- 移动端不登记桌面通知，管理台也不能把它们选作目标。

也可以直接 curl 下发。先用管理台登录拿到 `admin` 作用域的 token，再调用：

```bash
ADMIN_TOKEN=$(curl -s -X POST http://127.0.0.1:8080/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"myuser","password":"你的密码","scope":"admin"}' \
  | sed 's/.*"token":"\([^"]*\)".*/\1/')

# 发给全部桌面设备；加 "device_uuids":["uuid"] 可以只发指定设备
curl -s -X POST http://127.0.0.1:8080/admin/notifications \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"title":"系统维护提醒","body":"今晚 23:00 将短暂维护中转服务器。","expires_in_seconds":86400}'
```

## 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `AUTH_USERNAME` / `AUTH_PASSWORD` | 是 | 固定账号密码，明文比较 |
| `TOKEN_SECRET` | 是 | 签发 token 的密钥，随机长字符串 |
| `DEVICE_SECRET` | 是 | 配对码加密密钥，**32 字节 base64**（`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`） |
| `DB_HOST` | 否 | MySQL 地址，默认 `127.0.0.1` |
| `DB_PORT` | 否 | MySQL 端口，默认 `3306` |
| `DB_USER` | 是 | MySQL 用户名 |
| `DB_PASSWORD` | 否 | MySQL 密码（建议通过 `.env` / Secret 注入） |
| `DB_NAME` | 否 | 数据库名，默认 `unified_myapps` |
| `DB_TABLE_PREFIX` | 否 | 表名前缀，默认 `airhand_`，只允许字母、数字、下划线 |
| `DB_CONNECTION_LIMIT` | 否 | MySQL 连接池大小，默认 `10` |
| `RELEASES_DIR` | 否 | 安装包目录，默认 `/data/releases` |
| `APPS_DIR` | 否 | 自研软件包目录，默认 `/data/apps` |
| `PUBLIC_BASE_URL` | 否 | 反代/域名访问时填完整地址，下载链接会带上它 |
| `PORT` | 否 | 默认 `8080` |

`TOKEN_SECRET` 和 `DEVICE_SECRET` 必须不同。

## 构建（M1/M2 Mac 上打 x86 镜像）

一条龙脚本（构建 → 转 legacy 布局 → 压缩 → 清理临时文件和旧版本）：

```bash
cd account-api
./build-image.sh                 # 用 package.json 里的版本
./build-image.sh --bump 0.5.3    # 先把版本号改成 0.5.3（package.json / lock / server.js 三处）再构建
./build-image.sh --arch arm64    # 给 ARM NAS 打
```

产物是 `account-api-amd64-<版本>.tar.gz`（约 73MB），sha256 打在最后一行。脚本退出时清理：

- `mktemp` 里的中间 tar（docker save 的 213MB + 转换后的 213MB）；
- 同目录其它版本的 `.tar.gz`；
- 除当前版本外的镜像 tag（`--keep-old 1` 留一个旧版回滚用；被容器占用的会跳过并提示）；
- 悬空镜像。buildkit 缓存默认保留（下次 npm install 不用重跑），`--prune-builder` 可清。

手动等价命令：

```bash
# --provenance=false --sbom=false 很重要：否则会带上 attestation manifest，
# 老版本 Docker 的 docker load 会认为这是多架构索引而报错
docker buildx build --platform linux/amd64 --provenance=false --sbom=false \
  -t account-api:0.5.3 --load .

docker image inspect account-api:0.5.3 --format '{{.Architecture}}'   # 应为 amd64
```

国内网络慢时加镜像源：`--build-arg NPM_REGISTRY=https://registry.npmmirror.com`。

镜像分两阶段构建：先用 Node + Vite 把 Vue 3 管理台编译成 `admin-dist/`，运行镜像只保留
`mysql2` 和静态资源，不再包含 SQLite 原生模块。

## 导出 / 导入

`./build-image.sh` 已经做完这一节的全部事情（含压缩和清理），下面是手动步骤：

Docker Desktop 现在默认启用 containerd 镜像存储，`docker save` 出来的 tar 是 **OCI 布局**
（`blobs/sha256/...`），只有 Docker 25+ 能直接 `docker load`。绿联 NAS 常见是 24.x，所以这里
转换成 **legacy 布局**（`manifest.json` + `<sha>.json` + `<sha>.tar`），通吃老版本：

```bash
# Mac 上：先按上面构建，再导出 OCI 包
docker save account-api:0.5.3 -o /tmp/oci.tar

# 转成 legacy 格式（用 skopeo 容器，不用本地装东西）
docker run --rm -v /tmp:/work -w /work quay.io/skopeo/stable copy \
  --override-arch amd64 --override-os linux \
  docker-archive:oci.tar docker-archive:account-api-amd64.tar:account-api:0.5.3
```

NAS 上：

```bash
docker load -i account-api-amd64.tar
# 或直接吃压缩包，docker load 会自动识别 gzip
docker load -i account-api-amd64.tar.gz
```

绿联 NAS 的「镜像 → 导入」用 `account-api-amd64.tar`（UI 一般只认未压缩的 tar）；
文件太大传得慢就先传 `.tar.gz`，在 NAS 上 `gunzip` 一下再导入。

## NAS 部署

镜像导入后 tag 就是 `account-api:0.5.3`，与 `docker-compose.yaml` 里的 `image:` 一致，直接：

```bash
cp .env.example .env && vi .env      # 填 AUTH_PASSWORD / TOKEN_SECRET / DEVICE_SECRET / DB_*
docker compose up -d
docker compose logs -f account-api   # 看到 listening on :8080 即可
docker compose exec account-api node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>r.json()).then(console.log)"
```

**用 NAS 的「Compose 项目」界面粘贴的话，改用 `docker-compose.nas.yaml`**——那一版去掉了
YAML 锚点（`&logging` / `*logging`）、去掉了 `${VAR:?必须填}` 插值（因此不依赖 `.env`），
并补上 `version:` 顶层键。这三样是老一些的 `docker-compose` / NAS 校验器最容易判「无效配置」的地方。
镜像、MySQL 地址和两个应用密钥已经预置在里面；部署前至少填真实 `AUTH_PASSWORD` / `DB_PASSWORD`。

几个容易踩的点：

- **MySQL 连通性**：`account-api` 启动时必须能连到 `DB_HOST:DB_PORT/DB_NAME`，且账号具备建表和读写权限；
  首次启动会创建 9 张 `airhand_` 前缀表。
- **`./account-data` 目录**：现在只保存安装包目录（`releases/`、`apps/`）及临时上传文件，
  请保留挂载和备份；数据库备份改用 MySQL 的 `mysqldump`。
- **`TOKEN_SECRET` / `DEVICE_SECRET` 一旦定下就不能换**：换前者所有客户端 token 失效（要重新登录），
  换后者已存的配对码全部解不开（要重新注册设备）。备份时同时保存 `.env`、MySQL `mysqldump`
  和 `./account-data` 下的安装包。
- **端口**：默认 8080，和 NAS 上其它服务冲突就改 `ports` 左边，例如 `"18080:8080"`，
  客户端那边对应写 `http://NAS_IP:18080`。
- **防火墙**：AirHand 走 UDP 4433，account-api 走 TCP 8080，两个都要放行（内网也一样）。

## 软件管理（自研软件托管）

和 Airhand 自身的更新机制无关，用来托管自己开发的 macOS 小工具：管理台「软件管理」标签页里上传
（名称、slug、版本、官网、一句话简介、详细介绍、版本说明、安装包），自动生成公开下载页和下载直链。
详细介绍存 Markdown，下载页渲染成 HTML（标题、列表、表格、代码块、图片等）；图片可用 base64：
`![说明](data:image/png;base64,...)`（支持 png/jpeg/gif/webp；原始 HTML 会被转义）。管理台里也直接展示渲染后的完整预览（不省略、不折叠）；管理台不提供编辑，信息以重新上传为准（相同 slug 上传会更新简介/介绍/官网并追加版本，同版本号重传替换旧文件）。

- 公开下载页：`http://<NAS>:8080/app/<slug>`
- 最新版直链：`http://<NAS>:8080/app/<slug>/download`
- 全部软件 JSON：`http://<NAS>:8080/apps`

脚本一次上传全部信息（不限制来源地址、不需要登录，但必须带上管理台「软件管理 → 上传凭证」里创建的有效凭证；凭证分类型，软件凭证不能用于版本发布，反之亦然）：

```bash
curl -X POST http://192.168.110.176:8080/apps/upload \
  -H 'Authorization: Bearer aha_xxxxxxxx' \
  -F file=@MyTool-1.0.0.dmg \
  -F name='MyTool' \
  -F slug=mytool \
  -F version=1.0.0 \
  -F homepage='https://example.com/mytool' \
  -F summary='一句话简介' \
  -F description='详细的软件介绍' \
  -F notes='1.0.0 更新说明'
```

规则：`slug` 不填会按名字自动生成；同名再次上传沿用同一个软件记录；同一 `version` 重传替换旧文件；
下载链接默认按请求的 Host 生成，反代/域名访问时配置 `PUBLIC_BASE_URL`。

`/release/publish/macos` 同样要带绑定 Airhand + macOS 的发布凭证（`Authorization: Bearer ahr_xxxxxxxx`，或 `X-Upload-Token`）：
管理台「发布管理」选中 Airhand 后创建平台为 macOS 的凭证，把 token 写进 `.build-env` 的 `AIRHAND_RELEASE_TOKEN`，
`scripts/build-macos.sh` 会自动带上；没设 token 时脚本跳过上传并提示。
其他应用/平台在管理台先新增发布应用，再创建绑定「应用 + 平台」的凭证，使用 `/release/publish/:app/:platform`。
凭证过期（401）、删掉（401）、类型不对（403）、应用不匹配（403）或平台不匹配（403）都会被拒绝。

`scripts/build-macos.sh` 也会把同一个 dmg 同步到软件管理：在「软件管理 → 上传凭证」创建一个 `aha_` 凭证，
写进 `.build-env` 的 `AIRHAND_APPS_TOKEN`。名称、slug、简介和详细介绍默认分别是 `Airhand`、`airhand`、
「高性能、低延迟的远程桌面（macOS 版）」和 `docs/software/airhand.zh-CN.md`，可用
`AIRHAND_APPS_NAME` / `AIRHAND_APPS_SLUG` / `AIRHAND_APPS_SUMMARY` / `AIRHAND_APPS_HOMEPAGE` /
`AIRHAND_APPS_DESCRIPTION_FILE` / `AIRHAND_APPS_NOTES` 覆盖。
没设软件凭证时只跳过软件管理同步，不影响发布管理上传。

## 验证

```bash
TOKEN=$(curl -s -X POST http://127.0.0.1:8080/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"myuser","password":"你的密码"}' | sed 's/.*"token":"\([^"]*\)".*/\1/')

curl -s http://127.0.0.1:8080/device/list -H "Authorization: Bearer $TOKEN"
```
