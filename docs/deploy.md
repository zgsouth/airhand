# Deployment: relay server

[← Back to README](../README.md) · [简体中文](deploy.zh-CN.md)

## Relay server

The server listens on **UDP 4433**. On first start it generates a self-signed certificate in the `data/` directory next to `docker-compose.yml`. **Keep that directory**: clients recognise the server by the certificate's fingerprint, and it holds the SQLite database with the hosts' fixed control codes (`airhand.db`, plus its `-wal` / `-shm` files while the server runs). Every host that keeps its code (the desktop client with its `config.toml`, Android) gets the same code back from it, however long it has been offline.

Upgrade the clients and relay together. All use signaling v10 and send video on one QUIC stream per frame. [Frame streams and reference invalidation](architecture.md#frame-streams-and-reference-invalidation)

**Dual-stack candidates**: the relay now listens on both IPv4 and IPv6 by default. Check firewall rules for both, or set `AIRHAND_LISTEN=0.0.0.0:4433` for IPv4 only. To discover both public mappings, configure clients with a relay hostname that has A and AAAA records. UDP on both families must reach the same relay with the same certificate. Check that Docker networking or UDP proxies preserve source IPs and ports; publishing a port alone may not preserve IPv6 sources. With an IP literal, a single-stack network or an unreachable second family, clients keep the original mapping and local interface candidates. No third-party STUN service is contacted.

On its first start a newer server upgrades `airhand.db` to a new format (a table of retired control codes was added); older servers then refuse to open it and won't start. Back up the `data/` directory before upgrading, and restore the backup if you need to go back (and pin the old version with `AIRHAND_VERSION`, see [Images and upgrades](#images-and-upgrades)).

Environment variables (see `docker-compose.yml`):

| Variable | Default | Description |
|---|---|---|
| `AIRHAND_LISTEN` | `[::]:4433` | Dual-stack UDP. If unset and dual stack is unavailable, falls back to `0.0.0.0:4433` |
| `AIRHAND_CERT` / `AIRHAND_KEY` | `data/cert.pem` / `data/key.pem` next to the server binary (`/data/cert.pem` / `/data/key.pem` in the Docker image) | Certificate paths; generated automatically if missing; the `data/` folder is created if it doesn't exist |
| `AIRHAND_CERT_NAMES` | `airhand,localhost` | SANs written into an auto-generated certificate |
| `AIRHAND_DB` | `airhand.db` next to the certificate (by default `data/airhand.db` next to the server binary) | SQLite database with the fixed control codes (code, hash of the host's secret, last seen) and the retired ones (codes their hosts changed: code, when it was retired). Without it, codes of hosts that are offline could go to other hosts (a host still gets its code back if nobody took it), and changed codes could be taken back. If it can't be opened, or was written by a newer server, the server doesn't start and logs an error (rather than handing codes out again from an empty table) |
| `AIRHAND_MAX_SESSIONS` | `4` | Max simultaneous controllers per host |
| `AIRHAND_MAX_CONNS_PER_IP` | `128` | Max simultaneous connections per IPv4 address / IPv6 /64 (raise it if many hosts share one public IP) |
| `AIRHAND_NEW_CODES_PER_IP` | `30` | Max fresh control codes per IPv4 address / IPv6 /48 per 10 minutes (getting an existing code back doesn't count) |
| `AIRHAND_CONNECTS_PER_MINUTE` | `6` | Max connections per minute from one IPv4 address / IPv6 /64 to the same host (never lower than `AIRHAND_MAX_SESSIONS`; raise it if many controllers behind one public IP connect to the same host) |
| `AIRHAND_MAX_FILE_SIZE` | `50MiB` | Clipboard file transfer: the most one paste may send through the relay (`512KiB`, `2GiB` or a byte count; `0`: the relay carries no files; `unlimited`: no limit). Doesn't apply while the two ends have a direct path. The server only sees ciphertext and enforces it per stream: it's a resource limit, not a security boundary |
| `RUST_LOG` | `info` | Log level |

The image (`ghcr.io/sqlpxc/airhand-server`, see [Images and upgrades](#images-and-upgrades)) is based on distroless and is about 28 MB. It runs as root inside the container, so the bind-mounted `data/` is writable whoever owns it (Docker creates it as root if it doesn't exist). On a Linux host with rootful Docker, the files the server creates there belong to root: use `sudo` to read, back up or delete them.

**UDP buffers**: the server sets its socket's send and receive buffers to 8 MiB (the system default is only about 208 KB, which a burst of video at a few tens of Mbps fills up, dropping whole batches of packets: stutter and latency spikes). The Linux kernel silently caps anything above `net.core.rmem_max` / `wmem_max` (this can't be changed from inside the container; set it on the host), and the server logs a warning at startup when that happens:

```bash
sudo sysctl -w net.core.rmem_max=8388608 net.core.wmem_max=8388608
# to keep it after a reboot:
echo -e 'net.core.rmem_max=8388608\nnet.core.wmem_max=8388608' | sudo tee /etc/sysctl.d/90-airhand.conf
```

## Images and upgrades

Every release also publishes the Docker images of the relay server to the GitHub Container Registry, for linux/amd64 and linux/arm64:

| Image | For |
|---|---|
| `ghcr.io/sqlpxc/airhand-server` | Relay server (`docker-compose.yml`) |

Every release is tagged with its version (`0.4.2`; pre-releases `0.4.2-rc.1`); stable releases also move the minor-version tag (such as `0.4`) and `latest`.

The Compose file uses `latest`, the newest stable release, by default. `docker compose up -d` pulls the image if it isn't on the machine yet, and builds it from source only if the pull fails (for example, when there's no published image for this platform); an image already on the machine is used as is and never updated on its own.

- **Upgrade**:

  ```bash
  docker compose pull     # fetch the newest image
  docker compose up -d    # recreate the container from it; the certificates and database in data/ are kept
  ```

  Back up the relay's `data/` first (a newer server may upgrade the database format, see [Relay server](#relay-server)). Upgrade the clients and relay together
- **Pin a version**: put `AIRHAND_VERSION=0.4.2` in a `.env` file next to the Compose file (the repository root). All `docker compose` commands then use that version, and `docker compose pull` doesn't move past it. To upgrade, change the version and run the two commands above; to go back, change it back to the old version (and, for the relay, restore the `data/` backup from before the upgrade)
- **Build from source** (you changed the code, or want changes that aren't released yet): `docker compose up -d --build`. The built image gets the same name as above, so a later `docker compose pull` replaces it with the published one
- Without Compose, run the image directly, e.g. the relay (pass environment variables with `-e`):

  ```bash
  docker run -d --name airhand-server --restart unless-stopped \
    -p 4433:4433/udp -v "$PWD/data:/data" ghcr.io/sqlpxc/airhand-server:latest
  ```
