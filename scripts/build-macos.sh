#!/usr/bin/env bash
# 在 Mac 上本地打包 Airhand（桌面 dmg / 可选 iOS ipa）。
#
# 用法（在仓库根目录）：
#   ./scripts/build-macos.sh              # 拉代码 → 同步依赖 → 打包 dmg
#   ./scripts/build-macos.sh --no-pull    # 不拉代码，直接打包（改完代码想快速看效果）
#   ./scripts/build-macos.sh --ios        # 额外打未签名 ipa
#   ./scripts/build-macos.sh --clean      # 先清掉 target 再打（换依赖、编译出怪问题时用）
#
# 必须提供三个构建期变量（客户端的服务器地址是编译时烧进去的，不设就是空值）：
#   AIRHAND_SERVER         192.168.110.176:4433       中转服务器，host:port
#   AIRHAND_SERVER_FP      64 位十六进制证书指纹      服务器日志里打印的那串
#   AIRHAND_ACCOUNT_API    http://192.168.110.176:4434 账号/更新服务，必须带 http:// 或 https://
# 可选：
#   AIRHAND_ACCOUNT_USER   登录页预填的用户名
#
# 也可以写进仓库根目录的 .build-env（不进 Git），内容形如：
#   AIRHAND_SERVER=192.168.110.176:4433
#   AIRHAND_SERVER_FP=AB12...
#   AIRHAND_ACCOUNT_API=http://192.168.110.176:4434

set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

PULL=1
IOS=0
CLEAN=0
for arg in "$@"; do
  case "$arg" in
    --no-pull) PULL=0 ;;
    --ios) IOS=1 ;;
    --clean) CLEAN=1 ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "不认识的参数：$arg（用 --help 看用法）" >&2; exit 2 ;;
  esac
done

# ---------- 颜色（不是终端就关掉） ----------
if [ -t 1 ]; then
  B=$'\033[1m'; DIM=$'\033[2m'; RED=$'\033[31m'; GRN=$'\033[32m'; YEL=$'\033[33m'; RST=$'\033[0m'
else
  B=""; DIM=""; RED=""; GRN=""; YEL=""; RST=""
fi
say() { printf '%s\n' "$*"; }
step() { printf '\n%s==> %s%s\n' "$B" "$*" "$RST"; }
die() { printf '%s✗ %s%s\n' "$RED" "$*" "$RST" >&2; exit 1; }

# ---------- 环境变量 ----------
if [ -f "$ROOT/.build-env" ]; then
  # shellcheck disable=SC1091
  . "$ROOT/.build-env"
fi

need() {
  local name="$1" hint="$2"
  if [ -z "${!name:-}" ]; then
    die "缺少 $name（$hint）。可以写进仓库根目录的 .build-env，或者临时 export。"
  fi
}
need AIRHAND_SERVER "中转服务器 host:port，例如 192.168.110.176:4433"
need AIRHAND_SERVER_FP "服务器日志里的 64 位证书指纹"
need AIRHAND_ACCOUNT_API "账号服务地址，必须带 http:// 或 https://"

case "$AIRHAND_SERVER" in
  *://*) die "AIRHAND_SERVER 不要带协议，只写 host:port" ;;
esac
FP_NORM="$(printf '%s' "$AIRHAND_SERVER_FP" | tr -d ':[:space:]')"
if ! printf '%s' "$FP_NORM" | grep -Eq '^[0-9a-fA-F]{64}$'; then
  die "AIRHAND_SERVER_FP 不是 64 位十六进制（现在是 ${#FP_NORM} 位）"
fi
case "$AIRHAND_ACCOUNT_API" in
  http://*|https://*) ;;
  *) die "AIRHAND_ACCOUNT_API 必须带 http:// 或 https://" ;;
esac
AIRHAND_ACCOUNT_API="${AIRHAND_ACCOUNT_API%/}"
# Vite 用的那份由这里派生，避免两处写不一致
export VITE_AIRHAND_ACCOUNT_API="$AIRHAND_ACCOUNT_API"
export VITE_AIRHAND_ACCOUNT_USER="${AIRHAND_ACCOUNT_USER:-}"

say "${DIM}中转：$AIRHAND_SERVER${RST}"
say "${DIM}账号：$AIRHAND_ACCOUNT_API${RST}"

# ---------- 拉代码 ----------
if [ "$PULL" = 1 ]; then
  step "同步仓库"
  if [ -n "$(git status --porcelain)" ]; then
    say "${YEL}工作区有未提交的改动，跳过 git pull（自己确认要不要合并）${RST}"
  else
    BEFORE="$(git rev-parse HEAD)"
    git fetch --prune origin
    git pull --ff-only
    AFTER="$(git rev-parse HEAD)"
    if [ "$BEFORE" = "$AFTER" ]; then
      say "已经是最新（$(git rev-parse --short HEAD)）"
    else
      say "${GRN}更新了：$(git rev-parse --short "$BEFORE") → $(git rev-parse --short "$AFTER")${RST}"
      git --no-pager log --oneline "$BEFORE..$AFTER" | sed 's/^/  /'
    fi
  fi
else
  step "跳过同步（--no-pull），当前 $(git rev-parse --short HEAD)"
fi

# ---------- 依赖 ----------
step "检查依赖"
if ! command -v node >/dev/null 2>&1; then die "没装 Node（brew install node）"; fi
if ! command -v cargo >/dev/null 2>&1; then die "没装 Rust（https://rustup.rs）"; fi
if ! xcode-select -p >/dev/null 2>&1; then die "没装 Xcode 命令行工具（xcode-select --install）"; fi
say "node $(node -v)，$(cargo --version)，$(xcodebuild -version | head -1)"

# package-lock 变了才重装：把锁文件的哈希存在 node_modules 里
LOCK_HASH="$(shasum -a 256 client/package-lock.json | awk '{print $1}')"
STAMP="client/node_modules/.lockhash"
if [ ! -d client/node_modules ] || [ ! -f "$STAMP" ] || [ "$(cat "$STAMP")" != "$LOCK_HASH" ]; then
  say "安装前端依赖（npm ci）…"
  ( cd client && npm ci --no-audit --no-fund )
  printf '%s\n' "$LOCK_HASH" > "$STAMP"
else
  say "前端依赖没变，跳过 npm ci"
fi

if [ "$CLEAN" = 1 ]; then
  step "清理编译缓存"
  ( cd client/src-tauri && cargo clean )
fi

# ---------- 打包 ----------
step "编译桌面版（dmg）"
( cd client && npm run tauri build )

APP="$(ls -d client/src-tauri/target/release/bundle/macos/*.app 2>/dev/null | head -1 || true)"
DMG="$(ls -t client/src-tauri/target/release/bundle/dmg/*.dmg 2>/dev/null | head -1 || true)"
[ -n "$APP" ] || die "没找到 .app，看看上面的编译输出"
say "${GRN}✓ app：$APP${RST}"
if [ -n "$DMG" ]; then
  say "${GRN}✓ dmg：$DMG${RST}（$(du -h "$DMG" | awk '{print $1}')）"
fi

if [ "$IOS" = 1 ]; then
  step "编译 iOS（未签名 ipa）"
  command -v xcodegen >/dev/null 2>&1 || die "没装 XcodeGen（brew install xcodegen）"
  AIRHAND_ACCOUNT_API="$AIRHAND_ACCOUNT_API" AIRHAND_ACCOUNT_USER="${AIRHAND_ACCOUNT_USER:-}" \
    ios/scripts/build-ipa.sh
  IPA="$(ls -t ios/build/Airhand.ipa 2>/dev/null | head -1 || true)"
  [ -n "$IPA" ] || die "没找到 ipa"
  say "${GRN}✓ ipa：$IPA${RST}"
fi

step "完成"
say "版本：$(node -e "console.log(require('./client/src-tauri/tauri.conf.json').version)")"
say "装到本机试：open \"$APP\""
say "发布：把 dmg 传到管理台 http://${AIRHAND_ACCOUNT_API#*://}/ → 发布管理"
