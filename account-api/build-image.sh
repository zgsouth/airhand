#!/usr/bin/env bash
#
# account-api 镜像：构建 → 导出 legacy 布局 → 压缩 → 清理临时文件与旧版本
#
#   ./build-image.sh                    # 用 package.json 里的版本构建
#   ./build-image.sh --bump 0.3.2       # 先把版本号改成 0.3.2（package.json / lock / server.js 三处），再构建
#   ./build-image.sh --keep-old 1       # 保留最近 1 个旧镜像 tag（默认 0，即只留当前版本）
#   ./build-image.sh --arch arm64       # 给 ARM NAS 打（默认 amd64）
#   ./build-image.sh --no-legacy        # 不转 legacy 布局，直接压 OCI（只有 Docker 25+ 能 load）
#   ./build-image.sh --skip-build       # 不重新构建，只重新导出当前版本
#
# 产物：./account-api-<arch>-<version>.tar.gz（同目录旧的同名包会被删掉）
# 临时文件：mktemp 目录，无论成功失败退出时都会删（约 430MB 的中间 tar 不留）
#
set -euo pipefail

cd "$(dirname "$0")"
HERE="$(pwd)"

IMAGE="account-api"
ARCH="amd64"
VERSION=""
BUMP=""
KEEP_OLD=0
SKIP_BUILD=0
NO_LEGACY=0
PRUNE_BUILDER=0
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}"

C_RST=$'\033[0m'; C_B=$'\033[1m'; C_G=$'\033[32m'; C_Y=$'\033[33m'; C_R=$'\033[31m'; C_D=$'\033[2m'
say()  { printf '%s\n' "$*"; }
step() { printf '\n%s▶ %s%s\n' "$C_B" "$*" "$C_RST"; }
ok()   { printf '  %s✓ %s%s\n' "$C_G" "$*" "$C_RST"; }
warn() { printf '  %s! %s%s\n' "$C_Y" "$*" "$C_RST"; }
die()  { printf '\n%s✗ %s%s\n' "$C_R" "$*" "$C_RST" >&2; exit 1; }

usage() { sed -n '3,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0; }

while [ $# -gt 0 ]; do
  case "$1" in
    --bump)       BUMP="${2:-}"; [ -n "$BUMP" ] || die "--bump 要给版本号，例如 --bump 0.3.2"; shift 2 ;;
    --version)    VERSION="${2:-}"; [ -n "$VERSION" ] || die "--version 要给版本号"; shift 2 ;;
    --arch)       ARCH="${2:-}"; [ -n "$ARCH" ] || die "--arch 要给 amd64 / arm64"; shift 2 ;;
    --keep-old)   KEEP_OLD="${2:-}"; [ -n "$KEEP_OLD" ] || die "--keep-old 要给数字"; shift 2 ;;
    --registry)   NPM_REGISTRY="${2:-}"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --no-legacy)  NO_LEGACY=1; shift ;;
    --prune-builder) PRUNE_BUILDER=1; shift ;;
    -h|--help)    usage ;;
    *) die "不认识的参数：$1（--help 看用法）" ;;
  esac
done

command -v docker >/dev/null 2>&1 || die "找不到 docker"
docker info >/dev/null 2>&1 || die "docker 没在运行（Docker Desktop 起了吗？）"

pkg_version() { grep -m1 '"version"' package.json | sed 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/'; }
src_version() { grep -m1 '^const VERSION = ' server.js | sed "s/^const VERSION = '\([^']*\)';.*/\1/"; }

# ---------- 版本：先统一，省得 tag 和 /healthz 各说一套 ----------
if [ -n "$BUMP" ]; then
  step "改版本号 → $BUMP"
  printf '%s' "$BUMP" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "版本号要 x.y.z 三段数字：$BUMP"
  BUMP="$BUMP" node -e '
    const fs = require("fs");
    const v = process.env.BUMP;
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
    pkg.version = v;
    fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
    const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
    lock.version = v;
    if (lock.packages && lock.packages[""]) lock.packages[""].version = v;
    fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
  '
  SRC="server.js" BUMP="$BUMP" node -e '
    const fs = require("fs");
    const p = process.env.SRC, v = process.env.BUMP;
    const s = fs.readFileSync(p, "utf8");
    const out = s.replace(/^const VERSION = .*$/m, `const VERSION = \x27${v}\x27;`);
    if (out === s && !s.includes(`\x27${v}\x27`)) { console.error("server.js 里没找到 const VERSION = ..."); process.exit(1); }
    fs.writeFileSync(p, out);
  '
  ok "package.json / package-lock.json / server.js → $BUMP"
fi

PV="$(pkg_version)"; SV="$(src_version)"
VERSION="${VERSION:-$PV}"
[ -n "$VERSION" ] || die "package.json 里读不到 version"
[ "$PV" = "$VERSION" ] || die "package.json 是 $PV，与要构建的 $VERSION 不一致（用 --bump 统一）"
[ "$SV" = "$VERSION" ] || die "server.js 里 const VERSION = '$SV'，与 $VERSION 不一致 —— /healthz 会报旧版本（用 --bump $VERSION 统一）"
ok "版本 $VERSION（package.json / server.js 一致）"

OUT="$HERE/$IMAGE-$ARCH-$VERSION.tar.gz"
TMP="$(mktemp -d 2>/dev/null || mktemp -d -t airhand)"
# Git Bash / MSYS 下 mktemp 返回 C:\...\tmp.xxx，纯 Windows 路径传给 rm 会被路径校验拦掉，转成 /c/...
if command -v cygpath >/dev/null 2>&1; then TMP="$(cygpath -u "$TMP")"; fi
cleanup_tmp() {
  if [ -n "${TMP:-}" ] && [ -d "$TMP" ]; then rm -rf "$TMP" 2>/dev/null || true; fi
}
trap cleanup_tmp EXIT INT TERM

# ---------- 构建 ----------
if [ "$SKIP_BUILD" -eq 1 ]; then
  step "跳过构建（--skip-build），直接导出 $IMAGE:$VERSION"
  docker image inspect "$IMAGE:$VERSION" >/dev/null 2>&1 || die "本地没有 $IMAGE:$VERSION，去掉 --skip-build 再跑"
else
  step "构建 linux/$ARCH（npm 源 $NPM_REGISTRY）"
  docker buildx build \
    --platform "linux/$ARCH" \
    --provenance=false --sbom=false \
    --build-arg "NPM_REGISTRY=$NPM_REGISTRY" \
    -t "$IMAGE:$VERSION" \
    --load . 2>&1 | tail -12
  ok "镜像 $IMAGE:$VERSION（$(docker image inspect "$IMAGE:$VERSION" --format '{{.Architecture}}/{{.Os}}')）"
fi

# ---------- 导出 ----------
step "导出镜像（中间文件放临时目录，退出时自动删）"
# 在临时目录里用相对路径调 docker：Git Bash 下把 /c/... 传给 docker.exe 会被当成非法路径
( cd "$TMP" && docker save "$IMAGE:$VERSION" -o save.tar )
ok "docker save → $(du -h "$TMP/save.tar" | cut -f1)"

LEGACY="$TMP/save.tar"
if [ "$NO_LEGACY" -eq 0 ]; then
  # Docker 23 及以前 save 出来就是 legacy（含 manifest.json），containerd 存储则是 OCI 布局
  tar tf "$TMP/save.tar" > "$TMP/list.txt" 2>/dev/null || true
  if grep -qx 'manifest.json' "$TMP/list.txt"; then
    ok "已经是 legacy 布局，不用转换"
  else
    step "转成 legacy 布局（老版本 docker load / NAS 只认这个）"
    WIN_DIR="$TMP"
    if command -v cygpath >/dev/null 2>&1; then WIN_DIR="$(cygpath -w "$TMP")"; fi
    MSYS_NO_PATHCONV=1 docker run --rm -v "$WIN_DIR:/work" -w /work quay.io/skopeo/stable \
      copy --override-arch "$ARCH" --override-os linux \
      docker-archive:save.tar "docker-archive:legacy.tar:$IMAGE:$VERSION" 2>&1 | tail -4
    LEGACY="$TMP/legacy.tar"
    [ -f "$LEGACY" ] || die "skopeo 转换失败（离线环境可加 --no-legacy，但只有 Docker 25+ 能 load）"
    ok "legacy 布局（$(du -h "$LEGACY" | cut -f1)）"
  fi
fi

# ---------- 压缩 ----------
step "压缩"
rm -f "$OUT"
gzip -6 -c "$LEGACY" > "$OUT"
gzip -t "$OUT" || die "压缩包校验失败：$OUT"
SIZE="$(du -h "$OUT" | cut -f1)"
SUM="$(sha256sum "$OUT" 2>/dev/null | cut -d' ' -f1 || shasum -a 256 "$OUT" | cut -d' ' -f1)"
ok "$(basename "$OUT")（$SIZE）"
ok "sha256 $SUM"

# ---------- 清理：临时文件 ----------
step "清理"
cleanup_tmp
TMP=""
ok "临时目录已删（中间 tar 约 430MB）"

# ---------- 清理：旧安装包 ----------
shopt -s nullglob
for f in "$HERE/$IMAGE-$ARCH-"*.tar.gz; do
  [ "$f" = "$OUT" ] && continue
  rm -f -- "$f"
  ok "删掉旧安装包 $(basename "$f")"
done
shopt -u nullglob

# ---------- 清理：旧镜像 tag ----------
# latest 不动（compose 可能引用它）；正在被容器用的跳过；--keep-old N 留最近 N 个
OLD_TAGS="$(docker images --format '{{.Tag}}\t{{.CreatedAt}}' "$IMAGE" 2>/dev/null \
  | awk -F'\t' -v cur="$VERSION" '$1 != cur && $1 != "latest" && $1 != "<none>" { print }' \
  | sort -r -k2 || true)"
KEPT=0
while IFS=$'\t' read -r tag created; do
  [ -n "${tag:-}" ] || continue
  KEPT=$((KEPT + 1))
  if [ "$KEPT" -le "$KEEP_OLD" ]; then
    ok "保留旧镜像 $IMAGE:$tag（--keep-old $KEEP_OLD）"
    continue
  fi
  if docker rmi "$IMAGE:$tag" >/dev/null 2>&1; then
    ok "删掉旧镜像 $IMAGE:$tag"
  else
    warn "旧镜像 $IMAGE:$tag 正被容器使用，跳过"
  fi
done <<EOF
$OLD_TAGS
EOF

# 构建过程留下的悬空层
DANGLING="$(docker images -q -f dangling=true | wc -l | tr -d ' ')"
if [ "$DANGLING" != "0" ]; then
  docker image prune -f >/dev/null 2>&1 && ok "清掉 $DANGLING 个悬空镜像"
fi

if [ "$PRUNE_BUILDER" -eq 1 ]; then
  docker builder prune -f >/dev/null 2>&1 && ok "清掉 buildkit 缓存（下次构建会慢一些）"
else
  CACHE="$(docker system df --format '{{.Type}}\t{{.Size}}' 2>/dev/null | awk -F'\t' '$1=="Build Cache"{print $2}')"
  [ -n "$CACHE" ] && warn "buildkit 缓存 ${CACHE} 保留着（加 --prune-builder 可清，但下次 npm install 要重跑）"
fi

step "完成"
say "  镜像   $IMAGE:$VERSION（linux/$ARCH）"
say "  安装包 $(basename "$OUT")  $SIZE"
say "  sha256 $SUM"
say ""
say "${C_D}NAS 上：gunzip -c $(basename "$OUT") | docker load；或先 gunzip 再用 UI 导入未压缩的 tar${C_RST}"
