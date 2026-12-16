# 部署：中转服务器

[← 返回 README](../README.zh-CN.md) · [English](deploy.md)

## 中转服务器

服务器监听 **UDP 4433**。首次启动时会在 `docker-compose.yml` 同目录的 `data/` 下生成自签名证书，**请保留这个目录**：客户端靠证书指纹认出服务器，被控端固定的控制码也记在这里的 SQLite 数据库里（`airhand.db`，服务器运行时旁边还有 `-wal`、`-shm` 两个文件）。保存控制码的被控端（有 `config.toml` 的桌面客户端、Android）不管离线多久，都能从这里取回原来的控制码。

客户端和中转服务器均使用信令 v10，请一起升级。视频每帧独占一条 QUIC 流。[帧流与参考帧失效](architecture.zh-CN.md#帧流与参考帧失效)

**双栈直连候选**：默认监听 IPv4 和 IPv6，请检查两边的防火墙规则。只想开放 IPv4 时明确设置 `AIRHAND_LISTEN=0.0.0.0:4433`。要让两端同时获取两种公网映射，客户端应填写同时有 A 和 AAAA 记录的中转域名，两个地址族的 UDP 端口都要能到达同一中转、使用同一张证书。检查 Docker 网络或 UDP 代理是否保留了客户端真实的源 IP 和端口（只发布端口不一定能保留 IPv6 来源）。只有单栈、填写 IP 字面量或另一路不可达时，仍使用已有映射和本机网卡候选；不会查询第三方 STUN。

新版本的服务器第一次启动时会把 `airhand.db` 升级到新的格式（加了一张记作废控制码的表），之后旧版本的服务器打不开它，不会启动。升级前请先备份 `data/` 目录，要退回旧版本时换回备份（再用 `AIRHAND_VERSION` 固定旧的版本，见[镜像与升级](#镜像与升级)）。

环境变量（见 `docker-compose.yml`）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `AIRHAND_LISTEN` | `[::]:4433` | UDP 双栈；未指定且双栈不可用时回退 `0.0.0.0:4433` |
| `AIRHAND_CERT` / `AIRHAND_KEY` | 服务端程序旁边的 `data/cert.pem` / `data/key.pem`（Docker 镜像里是 `/data/cert.pem` / `/data/key.pem`） | 证书路径，不存在时自动生成；`data/` 文件夹不存在时自动创建 |
| `AIRHAND_CERT_NAMES` | `airhand,localhost` | 自动生成证书时写入的 SAN |
| `AIRHAND_DB` | 证书旁边的 `airhand.db`（默认就是服务端程序旁边的 `data/airhand.db`） | SQLite 数据库，存固定的控制码（控制码、被控端密钥的哈希、最后在线时间）和作废了的控制码（被控端更换了控制码：控制码、作废的时间）。丢了它，离线的被控端的控制码就可能分给别人（没人占用的话仍然能取回），更换掉的旧控制码也可能被取回去。打不开、或者是更新版本的服务器写的时候，服务器不启动，在日志里报错（不会拿一张空表重新分配控制码） |
| `AIRHAND_MAX_SESSIONS` | `4` | 每台被控端同时允许的控制端数量 |
| `AIRHAND_MAX_CONNS_PER_IP` | `128` | 同一个 IPv4 地址 / IPv6 的 /64 同时最多几条连接（很多被控端共用一个出口 IP 时调大） |
| `AIRHAND_NEW_CODES_PER_IP` | `30` | 同一个 IPv4 地址 / IPv6 的 /48 每 10 分钟最多分配几个新控制码（取回原来的控制码不算） |
| `AIRHAND_CONNECTS_PER_MINUTE` | `6` | 同一个 IPv4 地址 / IPv6 的 /64 一分钟内最多向同一台被控端发起几次连接（不低于 `AIRHAND_MAX_SESSIONS`；很多控制端共用一个出口 IP 连同一台被控端时调大） |
| `AIRHAND_MAX_FILE_SIZE` | `50MiB` | 剪贴板传文件时，一次粘贴经中转最多传多少（可以写 `512KiB`、`2GiB` 或字节数；`0`：中转不传文件；`unlimited`：不限）。两端直连通着时不经中转，不受它限制。服务器只看得到密文，按单条流兜底，这是资源上的限制，不是安全边界 |
| `RUST_LOG` | `info` | 日志级别 |

镜像（`ghcr.io/sqlpxc/airhand-server`，见[镜像与升级](#镜像与升级)）基于 distroless，约 28 MB，容器里以 root 运行：挂载进来的 `data/` 不管属于谁都写得进去（目录不存在时 Docker 会替你建一个属于 root 的）。Linux 宿主机上用 rootful Docker 时，服务在里面生成的文件属于 root，读取、备份、删除要用 sudo。

**UDP 缓冲区**：服务器把 socket 的收发缓冲区设成 8 MiB（系统默认只有约 208 KB，几十 Mbps 的画面一个突发就能把它填满、整批丢包，表现为卡顿和延迟尖峰）。Linux 内核会把超过 `net.core.rmem_max` / `wmem_max` 的部分悄悄截掉（容器里改不了，要在宿主机上改），被截掉时服务器启动时会在日志里警告：

```bash
sudo sysctl -w net.core.rmem_max=8388608 net.core.wmem_max=8388608
# 重启后仍然有效：
echo -e 'net.core.rmem_max=8388608\nnet.core.wmem_max=8388608' | sudo tee /etc/sysctl.d/90-airhand.conf
```

## 镜像与升级

每次发布新版本时，中转服务器的 Docker 镜像也会发布到 GitHub Container Registry，支持 linux/amd64 和 linux/arm64：

| 镜像 | 用途 |
|---|---|
| `ghcr.io/sqlpxc/airhand-server` | 中转服务器（`docker-compose.yml`） |

每个版本都有版本号标签（`0.4.2`，预发布版是 `0.4.2-rc.1`）；正式版还会更新 `0.4` 这样的次版本标签和 `latest`。

Compose 文件默认用 `latest`，也就是最新的正式版。`docker compose up -d` 时本机还没有这个镜像就拉取，拉不到（例如这个平台没有发布的镜像）才从源码构建；本机已经有了就直接用，不会自己更新。

- **升级**：

  ```bash
  docker compose pull     # 拉取最新的镜像
  docker compose up -d    # 用新镜像重新创建容器，data/ 里的证书和数据库都保留
  ```

  中转服务器升级前先备份 `data/`（新版本可能会升级数据库的格式，见[中转服务器](#中转服务器)）。客户端和中转服务器要一起升级
- **固定版本**：在 Compose 文件所在目录的 `.env` 文件里写 `AIRHAND_VERSION=0.4.2`（仓库根目录的 `.env`），之后的 `docker compose` 命令都用这个版本，`docker compose pull` 也不会换成更新的版本。升级时改这个版本号，再执行上面两条命令；退回旧版本时同样改回旧的版本号（中转服务器还要换回升级前备份的 `data/`）
- **从源码构建**（改了代码，或者要用还没发布的改动）：`docker compose up -d --build`。构建出来的镜像也用上面的名字，之后执行 `docker compose pull` 会把它换回发布的镜像
- 不用 Compose 也可以直接运行，例如中转服务器（环境变量用 `-e` 传入）：

  ```bash
  docker run -d --name airhand-server --restart unless-stopped \
    -p 4433:4433/udp -v "$PWD/data:/data" ghcr.io/sqlpxc/airhand-server:latest
  ```
