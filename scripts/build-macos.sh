#!/usr/bin/env bash
# 在 Mac 上本地打包 Airhand（桌面 dmg / 可选 iOS ipa）。一条龙：
# 体检环境 → 拉代码 → 同步依赖 → 导入签名证书 → 编译 → 校验产物。
#
# 用法（在仓库根目录）：
#   ./scripts/build-macos.sh              # 只打 macOS（.app + dmg）
#   ./scripts/build-macos.sh --ios        # 只打 iOS（ipa，要完整 Xcode + xcodegen，不编桌面版）
#   ./scripts/build-macos.sh --all        # 同时打 macOS 和 iOS
#   ./scripts/build-macos.sh --no-pull    # 不拉代码，直接打包（改完代码想快速看效果）
#   ./scripts/build-macos.sh --check      # 只体检环境（含签名证书 / iOS 工具链），不编译、不改钥匙串
#   ./scripts/build-macos.sh --clean      # 先清掉 target 再打（换依赖、编译出怪问题时用；只影响桌面版）
#   ./scripts/build-macos.sh --no-upload  # 打完不上传（默认把 dmg 传到发布管理，并同步到软件管理）
#
# 必须提供三个构建期变量（客户端的服务器地址是编译时烧进去的，不设就是空值）：
#   AIRHAND_SERVER         192.168.110.176:4433        中转服务器，host:port
#   AIRHAND_SERVER_FP      64 位十六进制证书指纹       服务器日志里打印的那串
#   AIRHAND_ACCOUNT_API    http://192.168.110.176:8080 账号/更新服务，必须带 http:// 或 https://
# 可选：
#   AIRHAND_ACCOUNT_USER   登录页预填的用户名
#   AIRHAND_CERT_P12       签名证书路径（默认自动用 signing/*.p12）
#   AIRHAND_CERT_PASSWORD  p12 的密码（没密码就不设）
#   AIRHAND_SIGN_IDENTITY  签名证书的名字，例如 "Airhand Dev"；不设就从 p12 里读证书名
#                          两个都没有就用临时签名（ad-hoc），每次重编后权限都要重新授权
#   AIRHAND_RELEASE_CHANNEL 发布通道：stable（默认）/ beta
#   AIRHAND_RELEASE_NOTES   更新说明
#   AIRHAND_RELEASE_MANDATORY 1 = 强制更新（默认 0）
#   AIRHAND_RELEASE_TOKEN   上传凭证（管理台「发布管理」选 Airhand + macOS 创建，带有效期）；
#                           不设就跳过自动上传，仍可 --no-upload 显式跳过
#   AIRHAND_APPS_TOKEN      软件上传凭证（管理台「软件管理 → 上传凭证」创建，aha_ 开头）；
#                           不设只跳过软件管理同步，不影响发布管理上传
#   AIRHAND_APPS_NAME       软件管理里的名称，默认 Airhand
#   AIRHAND_APPS_SLUG       下载页 slug，默认 airhand
#   AIRHAND_APPS_SUMMARY    一句话简介，默认「高性能、低延迟的远程桌面（macOS 版）」
#   AIRHAND_APPS_HOMEPAGE   官网/源码地址，默认 https://github.com/zgsouth/airhand
#   AIRHAND_APPS_DESCRIPTION_FILE  详细介绍 Markdown，默认 docs/software/airhand.zh-CN.md
#   AIRHAND_APPS_NOTES      版本说明，默认沿用 AIRHAND_RELEASE_NOTES
#   TEAM_ID                --ios / --all 用：Apple 开发者团队 ID；设了会用 Xcode 自动签名导出可直接安装的 ipa，
#                          不设则生成只做 ad-hoc 签名的 ipa（需自行重签名安装）
#   EXPORT_METHOD          --ios / --all + TEAM_ID 用：development（默认）/ ad-hoc / app-store-connect / enterprise
#
# 也可以写进仓库根目录的 .build-env（不进 Git），内容形如：
#   AIRHAND_SERVER=192.168.110.176:4433
#   AIRHAND_SERVER_FP=AB12...
#   AIRHAND_ACCOUNT_API=http://192.168.110.176:8080
#   AIRHAND_CERT_PASSWORD=证书密码
#   AIRHAND_SIGN_IDENTITY=Airhand Dev
#   # 自动发布（可选；AIRHAND_ACCOUNT_API 和 AIRHAND_RELEASE_TOKEN 缺一个就跳过上传）：
#   AIRHAND_RELEASE_CHANNEL=stable
#   AIRHAND_RELEASE_NOTES=修复了...
#   AIRHAND_RELEASE_MANDATORY=0
#   AIRHAND_RELEASE_TOKEN=ahr_xxxxxxxx
#   # 软件管理同步（可选；缺 AIRHAND_APPS_TOKEN 就跳过）：
#   AIRHAND_APPS_TOKEN=aha_xxxxxxxx
#
# 签名证书：把导出的 .p12 放进 signing/（已被 .gitignore 忽略）。脚本第一次会导入登录钥匙串
# 并设为信任，之后自动复用。证书有效期要长（自签名默认只有 365 天，创建时设成 3650 天）。

set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

# rustup 装到 ~/.cargo/bin、brew 装到 /opt/homebrew/bin，但非登录 shell（IDE、cron、Finder 启动的进程）
# 不会读 ~/.zshenv，PATH 里可能都没有 —— 先补上，免得把「装过了」误报成「没装」
for _d in "$HOME/.cargo/bin" /opt/homebrew/bin /usr/local/bin; do
  if [ -d "$_d" ]; then
    case ":$PATH:" in
      *":$_d:"*) ;;
      *) PATH="$_d:$PATH" ;;
    esac
  fi
done
export PATH
unset _d

PULL=1
UPLOAD=1
MACOS=1
IOS=0
CLEAN=0
CHECK=0
for arg in "$@"; do
  case "$arg" in
    --no-pull) PULL=0 ;;
    --no-upload) UPLOAD=0 ;;
    --ios) MACOS=0; IOS=1 ;;
    --all) MACOS=1; IOS=1 ;;
    --clean) CLEAN=1 ;;
    --check) CHECK=1 ;;
    -h|--help) sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d'; exit 0 ;;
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
warn() { printf '%s! %s%s\n' "$YEL" "$*" "$RST" >&2; }

# 版本比较：ver_ge 1.90.0 1.85 → 真（$1 >= $2）
ver_ge() {
  awk -v a="$1" -v b="$2" 'BEGIN{
    n = split(a, x, "."); m = split(b, y, ".")
    k = (n > m ? n : m)
    for (i = 1; i <= k; i++) {
      xi = (i <= n ? x[i] : 0) + 0; yi = (i <= m ? y[i] : 0) + 0
      if (xi > yi) exit 0
      if (xi < yi) exit 1
    }
    exit 0
  }'
}

# ---------- 环境变量 ----------
# set -a 很关键：.build-env 里写的是普通赋值，不加它这些只是当前 shell 的变量，
# 不会传给 npm/cargo；而 Rust 侧用 option_env!("AIRHAND_SERVER") 在**编译期**取值，
# 拿不到就回退成 127.0.0.1:4433 —— 包能编出来，但连不上服务器，而且不报错。
if [ -f "$ROOT/.build-env" ]; then
  # 在 Windows 上编辑过的文件是 CRLF，值末尾会多一个 \r（指纹校验必挂、地址也连不上），先去掉
  if grep -q $'\r' "$ROOT/.build-env" 2>/dev/null; then
    warn ".build-env 是 CRLF 换行，已自动去掉 \\r（建议把编辑器改成 LF）"
  fi
  ENV_COPY="$(mktemp)"
  tr -d '\r' < "$ROOT/.build-env" > "$ENV_COPY"
  # 值里有空格又没加引号时，source 会把后半截当成命令执行（报 "Dev: command not found" 之类），
  # 这种错误很难联想到 .build-env，先指出来
  awk -v sq="'" '
    /^[A-Za-z_][A-Za-z0-9_]*=/ {
      key = substr($0, 1, index($0, "=") - 1)
      v = substr($0, index($0, "=") + 1)
      first = substr(v, 1, 1)
      if (v ~ /[ \t]/ && first != "\"" && first != sq)
        printf "  .build-env 第 %d 行：%s 的值里有空格，要加引号（%s=\"...\"）\n", NR, key, key
    }
  ' "$ENV_COPY" >&2
  set -a
  # shellcheck disable=SC1090
  . "$ENV_COPY"
  set +a
  rm -f "$ENV_COPY"
fi

need() {
  local name="$1" hint="$2"
  if [ -z "${!name:-}" ]; then
    die "缺少 $name（$hint）。可以写进仓库根目录的 .build-env，或者临时 export。"
  fi
}
need AIRHAND_SERVER "中转服务器 host:port，例如 192.168.110.176:4433"
need AIRHAND_SERVER_FP "服务器日志里的 64 位证书指纹"
if [ -z "${AIRHAND_ACCOUNT_API:-}" ]; then
  warn "没设 AIRHAND_ACCOUNT_API：登录页不会预填账号服务地址，用户得自己填（形如 http://192.168.110.176:8080）"
fi

case "$AIRHAND_SERVER" in
  *://*) die "AIRHAND_SERVER 不要带协议，只写 host:port" ;;
esac
FP_NORM="$(printf '%s' "$AIRHAND_SERVER_FP" | tr -d ':[:space:]')"
if ! printf '%s' "$FP_NORM" | grep -Eq '^[0-9a-fA-F]{64}$'; then
  die "AIRHAND_SERVER_FP 不是 64 位十六进制（现在是 ${#FP_NORM} 位）"
fi
if [ -n "${AIRHAND_ACCOUNT_API:-}" ]; then
  case "$AIRHAND_ACCOUNT_API" in
    http://*|https://*) ;;
    *) die "AIRHAND_ACCOUNT_API 必须带 http:// 或 https://" ;;
  esac
  # 只去掉结尾斜杠，路径保留（反代放在子路径下时是合法的）
  AIRHAND_ACCOUNT_API="${AIRHAND_ACCOUNT_API%/}"
  export AIRHAND_ACCOUNT_API
fi
# Vite 用的那份由这里派生，避免两处写不一致
export VITE_AIRHAND_ACCOUNT_API="${AIRHAND_ACCOUNT_API:-}"
export VITE_AIRHAND_ACCOUNT_USER="${AIRHAND_ACCOUNT_USER:-}"
# 再显式导出一遍：.build-env 之外的写法（比如脚本里 source 别的文件）也不会漏
export AIRHAND_SERVER AIRHAND_SERVER_FP

say "${DIM}中转：$AIRHAND_SERVER${RST}"
say "${DIM}账号：${AIRHAND_ACCOUNT_API:-（未设置）}${RST}"

# ---------- 环境体检 ----------
step "检查工具链"
if ! command -v node >/dev/null 2>&1; then die "没装 Node（brew install node）"; fi
if ! command -v npm >/dev/null 2>&1; then die "没装 npm（跟着 Node 一起装）"; fi
NODE_V="$(node -v)"; NODE_V="${NODE_V#v}"
if ! ver_ge "$NODE_V" "22.12"; then
  die "Node 版本太低（v$NODE_V），要 22.12 以上（Vite 8 的要求，推荐 22.18+）：brew install node"
fi
if ! command -v cargo >/dev/null 2>&1; then
  die "没装 Rust（https://rustup.rs，装完 source \"\$HOME/.cargo/env\"）"
fi
RUSTC_V="$(rustc --version 2>/dev/null | awk '{print $2}' || true)"
if ! ver_ge "${RUSTC_V:-0}" "1.85"; then
  die "Rust 太旧（${RUSTC_V:-未知}），edition 2024 要 1.85 以上：rustup update stable"
fi
if ! command -v cmake >/dev/null 2>&1; then die "没装 CMake（brew install cmake）—— 编 opus 等原生依赖要用"; fi

DEV_DIR="$(xcode-select -p 2>/dev/null || true)"
if [ -z "$DEV_DIR" ]; then die "没装 Xcode 命令行工具（xcode-select --install）"; fi
case "$DEV_DIR" in
  *CommandLineTools*)
    # 打 app/dmg 只用 hdiutil、osascript、codesign，CommandLineTools 就够（不用为此装 15GB 的完整 Xcode）
    if [ "$IOS" = 1 ]; then
      die "打 iOS 需要完整 Xcode：
    sudo xcode-select -s /Applications/Xcode.app
    sudo xcodebuild -license accept"
    fi
    say "使用 CommandLineTools（打 dmg 够用；要打 iOS 再切到完整 Xcode）"
    ;;
  *)
    if ! xcodebuild -version >/dev/null 2>&1; then
      warn "xcodebuild 起不来，可能需要 sudo xcodebuild -license accept（只影响 iOS，dmg 不受影响）"
    fi
    ;;
esac

say "node v$NODE_V，rustc ${RUSTC_V:-?}，$(cmake --version | head -1)"
say "macOS $(sw_vers -productVersion 2>/dev/null || echo '?')"

# iOS 额外检查：xcodegen（含 build-ipa.sh 约定的本地安装路径）、iOS SDK、Rust 目标
if [ "$IOS" = 1 ]; then
  if ! command -v xcodegen >/dev/null 2>&1; then
    if [ -x "$HOME/airhand-ios-setup/xcodegen/bin/xcodegen" ]; then
      PATH="$HOME/airhand-ios-setup/xcodegen/bin:$PATH"
      export PATH
    else
      die "打 iOS 需要 XcodeGen：brew install xcodegen（或把发布包放到 $HOME/airhand-ios-setup/xcodegen/bin/xcodegen）"
    fi
  fi
  if ! xcodebuild -showsdks 2>/dev/null | grep -q 'iphoneos'; then
    die "当前 Xcode 找不到 iOS SDK（xcodebuild -showsdks 没有 iphoneos）：确认已切到完整 Xcode（sudo xcode-select -s /Applications/Xcode.app）且版本够新"
  fi
  if command -v rustup >/dev/null 2>&1 && ! rustup target list --installed 2>/dev/null | grep -qx 'aarch64-apple-ios'; then
    die "Rust 缺少 iOS 编译目标：rustup target add aarch64-apple-ios"
  fi
fi

if [ "$(uname -m)" != "arm64" ]; then
  warn "这台是 $(uname -m)，编出来的是 Intel 包。要 Apple Silicon 原生包得在 arm64 的 Mac 上打"
fi

# ---------- 签名证书 ----------
# macOS 的权限（屏幕录制、辅助功能、输入监控、本地网络）认的是**代码签名**，不是 App 路径或名字。
# 临时签名（ad-hoc）每次编译的 cdhash 都不同，系统就把每次安装当成一个新 App，权限全部作废。
# 这里把 signing/ 里的 p12 导进登录钥匙串、设为信任，再把**稳定的签名身份**交给 Tauri。
SIGN_DIR="$ROOT/signing"
SIGN_LINE=""

find_p12() {
  local p="${AIRHAND_CERT_P12:-}"
  if [ -n "$p" ]; then
    case "$p" in
      /*) ;;
      *) p="$ROOT/$p" ;;
    esac
    [ -f "$p" ] || die "AIRHAND_CERT_P12 指向的文件不存在：$p"
    printf '%s' "$p"
    return 0
  fi
  # -print -quit：只取第一个，不会因为管道被 head 关掉而 SIGPIPE
  find "$SIGN_DIR" -maxdepth 1 -type f -name '*.p12' -print -quit 2>/dev/null || true
}

# 从钥匙串里找一行 "  1) <哈希> \"<名字>\""
identity_line() {
  # 空串会让 grep -F "" 匹配到任意一行（拿到一个不相干的 Apple 证书），必须挡住
  [ -n "$1" ] || return 1
  security find-identity -v -p codesigning 2>/dev/null | grep -F -- "$1" | head -1 || true
}

p12_subject_cn() {
  /usr/bin/openssl pkcs12 -in "$1" -clcerts -nokeys -passin "pass:${2:-}" 2>/dev/null \
    | /usr/bin/openssl x509 -noout -subject 2>/dev/null \
    | sed -n 's/.*[Cc][Nn] *= *//p' | head -1 || true
}

# 把一行身份解析成 APPLE_SIGNING_IDENTITY=<哈希>（哈希比名字更稳：证书 CN 带额外字段也能签）
use_identity_line() {
  SIGN_LINE="$1"
  APPLE_SIGNING_IDENTITY="$(printf '%s' "$1" | awk '{print $2}')"
  export APPLE_SIGNING_IDENTITY
}

# 证书导入后钥匙串要刷一下，find-identity 才会出现
identity_line_retry() {
  local i line
  for i in 1 2 3 4 5; do
    line="$(identity_line "$1")"
    [ -n "$line" ] && { printf '%s' "$line"; return 0; }
    sleep 0.3
  done
  return 1
}

describe_signing() {
  if [ -z "$SIGN_LINE" ]; then
    warn "没有可用的固定签名证书：会用临时签名（ad-hoc），每次重编后屏幕录制/辅助功能/输入监控权限都要重新授权"
    warn "要永久签名：把证书导出的 .p12 放进 signing/，需要密码就在 .build-env 里写 AIRHAND_CERT_PASSWORD"
    return 0
  fi
  printf '%s\n' "$SIGN_LINE" | sed 's/^[[:space:]]*[0-9]*) */  /' | sed "s/^/${DIM}签名身份：/; s/$/${RST}/"
  say "${DIM}（固定签名：改代码重编也是同一个身份，覆盖安装后权限保留）${RST}"
}

prepare_signing() {
  local p12 cn want line pem
  p12="$(find_p12 || true)"

  # 1) 钥匙串里已经有（之前导过）就直接用，不重复导入
  if [ -n "$p12" ]; then
    cn="$(p12_subject_cn "$p12" "${AIRHAND_CERT_PASSWORD:-}")"
  else
    cn=""
  fi
  want="${AIRHAND_SIGN_IDENTITY:-$cn}"
  if [ -n "$want" ]; then
    line="$(identity_line "$want")"
    if [ -n "$line" ]; then use_identity_line "$line"; return 0; fi
  fi

  # 2) 没有 p12：明确告诉用户，仍然继续（ad-hoc）
  if [ -z "$p12" ]; then
    if [ -n "${AIRHAND_SIGN_IDENTITY:-}" ]; then
      warn "钥匙串里没有签名身份「$AIRHAND_SIGN_IDENTITY」，signing/ 里也没有 .p12"
    fi
    return 0
  fi

  # 3) 导入 p12
  say "导入签名证书：${p12#"$ROOT"/}"
  if ! security import "$p12" -k "$HOME/Library/Keychains/login.keychain-db" \
    -P "${AIRHAND_CERT_PASSWORD:-}" -T /usr/bin/codesign -T /usr/bin/security >/dev/null 2>&1; then
    die "导入 $p12 失败：密码不对（在 .build-env 里设 AIRHAND_CERT_PASSWORD）或者文件已损坏"
  fi

  # 自签名证书必须设为信任，否则 security find-identity -v 里不出现，Tauri 解析不到身份。
  # 用用户信任域（不加 -d），不需要 sudo，也就不会卡在无人值守时的密码输入上。
  pem="$(mktemp)"
  if /usr/bin/openssl pkcs12 -in "$p12" -clcerts -nokeys \
    -passin "pass:${AIRHAND_CERT_PASSWORD:-}" -out "$pem" 2>/dev/null && [ -s "$pem" ]; then
    security add-trusted-cert -r trustRoot \
      -k "$HOME/Library/Keychains/login.keychain-db" "$pem" >/dev/null 2>&1 || true
  else
    warn "p12 里没有证书（只有私钥？）——导出时在钥匙串里选「证书」那一行，p12 才会带上证书"
  fi
  rm -f "$pem"

  line=""
  if [ -n "$want" ]; then line="$(identity_line_retry "$want" || true)"; fi
  if [ -z "$line" ] && [ -n "$cn" ]; then line="$(identity_line_retry "$cn" || true)"; fi
  if [ -z "$line" ]; then
    die "导入后在钥匙串里找不到证书「${want:-$cn}」：
    先看 security find-identity -v -p codesigning 有没有它 —— 证书过期（自签名默认 365 天）
    或者 p12 只有私钥都不行，需要重新导出或重建一张证书"
  fi
  use_identity_line "$line"
  say "${GRN}✓ 证书已导入登录钥匙串并设为信任${RST}"
}

if [ "$MACOS" = 1 ]; then
  step "检查签名证书"
  if [ "$CHECK" = 1 ]; then
    # 体检模式只读：不导入、不改钥匙串
    P12_FOR_CHECK="$(find_p12 || true)"
    CN_FOR_CHECK=""
    if [ -n "$P12_FOR_CHECK" ]; then
      say "cert：${P12_FOR_CHECK#"$ROOT"/}"
      CN_FOR_CHECK="$(p12_subject_cn "$P12_FOR_CHECK" "${AIRHAND_CERT_PASSWORD:-}")"
      [ -n "$CN_FOR_CHECK" ] && say "证书名：$CN_FOR_CHECK"
    fi
    if [ -n "${AIRHAND_SIGN_IDENTITY:-}" ] && [ -n "$(identity_line "$AIRHAND_SIGN_IDENTITY")" ]; then
      say "${GRN}✓ 钥匙串里有身份「$AIRHAND_SIGN_IDENTITY」（构建会用它）${RST}"
    elif [ -n "$CN_FOR_CHECK" ] && [ -n "$(identity_line "$CN_FOR_CHECK")" ]; then
      say "${GRN}✓ 钥匙串里有身份「$CN_FOR_CHECK」（构建会用它）${RST}"
    elif [ -n "$P12_FOR_CHECK" ]; then
      warn "钥匙串里还没有这张证书，构建时会自动导入"
    else
      warn "signing/ 里没有 .p12：构建会用 ad-hoc（每次重编权限都要重授权）"
    fi
    step "体检结束（--check，不编译）"
    exit 0
  fi

  prepare_signing
  describe_signing
elif [ "$CHECK" = 1 ]; then
  # 只打 iOS 时不需要 macOS 签名证书，工具链检查已在上文完成
  step "体检结束（--check，不编译）"
  exit 0
fi

# ---------- 拉代码 ----------
if [ "$PULL" = 1 ]; then
  step "同步仓库"
  if [ -n "$(git status --porcelain)" ]; then
    warn "工作区有未提交的改动，跳过 git pull（自己确认要不要合并）"
  else
    BRANCH="$(git rev-parse --abbrev-ref HEAD)"
    if [ "$BRANCH" = "HEAD" ]; then
      warn "当前是 detached HEAD（大概在看某个 tag），跳过 git pull"
    elif ! git rev-parse --abbrev-ref '@{u}' >/dev/null 2>&1; then
      warn "当前分支 $BRANCH 没有上游分支（git branch -u origin/$BRANCH），跳过 git pull"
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
  fi
else
  step "跳过同步（--no-pull），当前 $(git rev-parse --short HEAD)"
fi

# 内容构建标识：版本号不变时，更新器也用它判断包内容有没有变化。
# GitHub CI 会注入 run_id-sha；本脚本默认用当前提交，工作区脏时加时间避免重复。
if [ -z "${AIRHAND_BUILD_ID:-}" ]; then
  BUILD_ID="$(git rev-parse --short=12 HEAD 2>/dev/null || true)"
  [ -n "$BUILD_ID" ] || BUILD_ID="local-$(date +%s)"
  if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
    BUILD_ID="${BUILD_ID}-dirty-$(date +%s)"
  fi
  export AIRHAND_BUILD_ID="$BUILD_ID"
fi

# ---------- 依赖与桌面版（只有 MACOS=1 才做；--ios 只打 iOS） ----------
APP=""
DMG=""
IPA=""

if [ "$MACOS" = 1 ]; then
step "同步依赖"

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
  rm -rf client/dist
fi

# 先清掉上一次的产物：否则编译失败时下面的查找会把旧包当成本次结果报成功
BUNDLE_DIR="client/src-tauri/target/release/bundle"
rm -rf "$BUNDLE_DIR/macos" "$BUNDLE_DIR/dmg"

# ---------- 打包 ----------
step "编译桌面版（dmg）"
# 必须显式指定 --bundles：tauri.conf.json 的 bundle.targets 只有 nsis，
# 不指定的话在 macOS 上不会产出 dmg（CI 里也是这么写的）
( cd client && npm run tauri build -- --bundles app,dmg )

APP="$(ls -d "$BUNDLE_DIR"/macos/*.app 2>/dev/null | head -1 || true)"
DMG="$(ls -t "$BUNDLE_DIR"/dmg/*.dmg 2>/dev/null | head -1 || true)"
[ -n "$APP" ] || die "没找到 .app，看看上面的编译输出"

# ---------- 校验产物（防止编出一个连不上服务器的包） ----------
EXE="$(find "$APP/Contents/MacOS" -maxdepth 1 -type f -print -quit 2>/dev/null || true)"
[ -n "$EXE" ] || die "在 $APP/Contents/MacOS 里找不到可执行文件"
if ! grep -qaF -- "$AIRHAND_SERVER" "$EXE"; then
  die "产物里没有中转地址 $AIRHAND_SERVER —— 编译期变量没生效，这个包别用（检查 .build-env 有没有 export / 是否被 --clean 后重编）"
fi
if ! grep -qaF -- "$AIRHAND_SERVER_FP" "$EXE"; then
  die "产物里没有服务器指纹 —— 同上，编译期变量没生效"
fi
if [ -n "${AIRHAND_ACCOUNT_API:-}" ] && ! grep -qaF -- "$AIRHAND_ACCOUNT_API" client/dist/assets/*.js 2>/dev/null; then
  warn "前端产物里没找到账号服务地址 $AIRHAND_ACCOUNT_API，登录页可能要手动填"
fi
say "${GRN}✓ 编译期变量已烧进产物${RST}"

# ---------- 校验签名 ----------
SIG_INFO="$(codesign -dv --verbose=2 "$APP" 2>&1 || true)"
SIG_AUTH="$(printf '%s\n' "$SIG_INFO" | sed -n 's/^Authority=//p' | head -1)"
if printf '%s' "$SIG_INFO" | grep -q 'Signature=adhoc'; then
  warn "产物是临时签名（ad-hoc）：本机覆盖安装后权限会重置，拷到别的 Mac 上也会被 Gatekeeper 拦"
else
  say "${GRN}✓ 签名：${SIG_AUTH:-（见 codesign -dv 输出）}${RST}"
  if [ -n "$SIGN_LINE" ] && [ -z "$SIG_AUTH" ]; then
    warn "要用的是固定身份，但 codesign 没打出 Authority —— 检查证书是不是自签名且没设信任"
  fi
  # 自签名证书没有 TeamIdentifier：本机 TCC 权限照常保留，但别的 Mac 上仍会被 Gatekeeper 拦
  if printf '%s' "$SIG_INFO" | grep -q 'TeamIdentifier=not set'; then
    say "${DIM}（自签名证书：只在本机受信；拷到别的 Mac 要右键打开或 xattr -dr com.apple.quarantine）${RST}"
  fi
fi
if codesign --verify --strict "$APP" >/dev/null 2>&1; then
  say "${GRN}✓ 签名校验通过${RST}"
else
  warn "codesign --verify 没通过：包可能被改过或签名不完整"
fi

say "${GRN}✓ app：$APP${RST}"
if [ -n "$DMG" ]; then
  say "${GRN}✓ dmg：$DMG${RST}（$(du -h "$DMG" | awk '{print $1}')）"
else
  warn "没找到 dmg（只有 .app）。要单独出安装包就再跑一次，或检查上面 --bundles 的输出"
fi
else
  step "跳过桌面版（只打 iOS）"
fi

if [ "$IOS" = 1 ]; then
  step "编译 iOS"
  # 清掉旧产物，避免这次编译失败却把上次的 ipa 当成本次结果
  rm -f ios/build/Airhand.ipa
  rm -rf ios/build/export
  AIRHAND_ACCOUNT_API="${AIRHAND_ACCOUNT_API:-}" AIRHAND_ACCOUNT_USER="${AIRHAND_ACCOUNT_USER:-}" \
    TEAM_ID="${TEAM_ID:-}" EXPORT_METHOD="${EXPORT_METHOD:-development}" \
    ios/scripts/build-ipa.sh
  IPA="$HOME/Downloads/Airhand.ipa"
  [ -f "$IPA" ] || die "没找到 ipa（应在 $IPA，看看上面的 xcodebuild 输出）"
  say "${GRN}✓ ipa：$IPA${RST}（$(du -h "$IPA" | awk '{print $1}')）"
fi

# ---------- 发布到账号服务（发布管理 + 软件管理） ----------
step "发布 macOS 版本"
VER="$(node -e "console.log(require('./client/src-tauri/tauri.conf.json').version)")"
PUBLISHED_URL=""
if [ "$MACOS" = 0 ]; then
  say "只打 iOS，跳过 macOS 发布"
elif [ "$UPLOAD" = 0 ]; then
  say "跳过上传（--no-upload）"
elif [ -z "$DMG" ]; then
  warn "没有 dmg，跳过发布 $VER"
elif [ -z "${AIRHAND_ACCOUNT_API:-}" ]; then
  warn "没设 AIRHAND_ACCOUNT_API，跳过上传（要自动发布就在 .build-env 里配上账号服务地址）"
elif [ -z "${AIRHAND_RELEASE_TOKEN:-}" ]; then
  warn "没设 AIRHAND_RELEASE_TOKEN，跳过上传（到管理台「发布管理 → 上传凭证」创建一个带有效期的凭证，写进 .build-env；不想自动传就加 --no-upload）"
  if [ -f "$ROOT/.build-env" ] && grep -Eq '^[[:space:]]*#[[:space:]]*AIRHAND_RELEASE_TOKEN=' "$ROOT/.build-env"; then
    warn ".build-env 里的 AIRHAND_RELEASE_TOKEN 那行被 # 注释掉了，去掉行首的 # 才会生效"
  fi
else
  command -v curl >/dev/null 2>&1 || die "没装 curl，没法上传 dmg"
  # 去掉首尾空白（.build-env 里手写时容易多带空格），并检查前缀
  REL_TOKEN="$(printf '%s' "$AIRHAND_RELEASE_TOKEN" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  [ -n "$REL_TOKEN" ] || die "AIRHAND_RELEASE_TOKEN 是空的（到管理台「发布管理 → 上传凭证」创建一个）"
  case "$REL_TOKEN" in
    ahr_*) ;;
    *) warn "AIRHAND_RELEASE_TOKEN 不是 ahr_ 开头（发布凭证应以 ahr_ 开头，aha_ 是软件上传凭证，不能混用）" ;;
  esac
  REL_CHANNEL="${AIRHAND_RELEASE_CHANNEL:-stable}"
  REL_NOTES="${AIRHAND_RELEASE_NOTES:-}"
  REL_MANDATORY="${AIRHAND_RELEASE_MANDATORY:-0}"
  case "$REL_CHANNEL" in
    stable|beta) ;;
    *) die "AIRHAND_RELEASE_CHANNEL 只能是 stable 或 beta" ;;
  esac
  case "$REL_MANDATORY" in
    1|true) REL_MANDATORY=1 ;;
    0|false|'') REL_MANDATORY=0 ;;
    *) die "AIRHAND_RELEASE_MANDATORY 只能是 1 或 0" ;;
  esac
  DMG_NAME="$(basename "$DMG")"
  RES="$(mktemp)"; ERR="$(mktemp)"
  say "上传 $DMG_NAME（$(du -h "$DMG" | awk '{print $1}')）→ $AIRHAND_ACCOUNT_API/release/publish/macos"
  if ! HTTP_CODE="$(curl -sS -o "$RES" -w '%{http_code}' \
      -X POST "$AIRHAND_ACCOUNT_API/release/publish/macos" \
      -H "Authorization: Bearer $REL_TOKEN" \
      -F "file=@$DMG;filename=$DMG_NAME;type=application/octet-stream" \
      -F "version=$VER" \
      -F "build_id=$AIRHAND_BUILD_ID" \
      -F "channel=$REL_CHANNEL" \
      -F "notes=$REL_NOTES" \
      -F "mandatory=$REL_MANDATORY" \
      2>"$ERR")"; then
    cat "$ERR" >&2
    rm -f "$RES" "$ERR"
    die "上传失败：连不上 $AIRHAND_ACCOUNT_API（确认地址、网络和反向代理）"
  fi
  if [ "$HTTP_CODE" != "200" ]; then
    warn "账号服务返回 HTTP $HTTP_CODE：$(cat "$RES")"
    if [ "$HTTP_CODE" = "401" ] || [ "$HTTP_CODE" = "403" ]; then
      warn "401/403 一般是上传凭证无效、已过期或应用/平台不匹配（到管理台「发布管理 → 上传凭证」重新创建）"
    fi
    rm -f "$RES" "$ERR"
    die "发布 $VER 失败"
  fi
  if ! UPLOAD_OUT="$(node -e '
    const fs = require("node:fs");
    const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const base = process.argv[2];
    const url = /^https?:/i.test(r.url || "") ? r.url : base + r.path;
    console.log(`id=${r.id}  ${r.platform}/${r.channel}  v${r.version}  sha256=${String(r.sha256).slice(0, 16)}…`);
    console.log(`url=${url}`);
  ' "$RES" "$AIRHAND_ACCOUNT_API")"; then
    warn "上传成功但返回内容看不懂：$(cat "$RES")"
    rm -f "$RES" "$ERR"
    die "读取发布结果失败"
  fi
  PUBLISHED_URL="$(printf '%s\n' "$UPLOAD_OUT" | sed -n 's/^url=//p' | head -1)"
  say "  $(printf '%s\n' "$UPLOAD_OUT" | head -1)"
  if [ -n "$PUBLISHED_URL" ]; then say "  下载地址：$PUBLISHED_URL"; fi
  rm -f "$RES" "$ERR"
  say "${GRN}✓ 已发布 macOS $VER 并设为可更新${RST}"
fi

step "同步到软件管理"
APP_PAGE_URL=""
APP_DOWNLOAD_URL=""
if [ "$MACOS" = 0 ]; then
  say "只打 iOS，跳过软件管理同步"
elif [ "$UPLOAD" = 0 ]; then
  say "跳过上传（--no-upload）"
elif [ -z "$DMG" ]; then
  warn "没有 dmg，跳过同步到软件管理"
elif [ -z "${AIRHAND_ACCOUNT_API:-}" ]; then
  warn "没设 AIRHAND_ACCOUNT_API，跳过软件管理同步"
elif [ -z "${AIRHAND_APPS_TOKEN:-}" ]; then
  warn "没设 AIRHAND_APPS_TOKEN，跳过软件管理同步（到管理台「软件管理 → 上传凭证」创建一个 aha_ 凭证，写进 .build-env；不想自动传就加 --no-upload）"
  if [ -f "$ROOT/.build-env" ] && grep -Eq '^[[:space:]]*#[[:space:]]*AIRHAND_APPS_TOKEN=' "$ROOT/.build-env"; then
    warn ".build-env 里的 AIRHAND_APPS_TOKEN 那行被 # 注释掉了，去掉行首的 # 才会生效"
  fi
else
  command -v curl >/dev/null 2>&1 || die "没装 curl，没法上传 dmg 到软件管理"
  APPS_TOKEN="$(printf '%s' "$AIRHAND_APPS_TOKEN" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  [ -n "$APPS_TOKEN" ] || die "AIRHAND_APPS_TOKEN 是空的（到管理台「软件管理 → 上传凭证」创建一个）"
  case "$APPS_TOKEN" in
    aha_*) ;;
    *) warn "AIRHAND_APPS_TOKEN 不是 aha_ 开头（软件上传凭证应以 aha_ 开头，ahr_ 是发布凭证，不能混用）" ;;
  esac

  APP_NAME="${AIRHAND_APPS_NAME:-Airhand}"
  APP_SLUG="${AIRHAND_APPS_SLUG:-airhand}"
  APP_SUMMARY="${AIRHAND_APPS_SUMMARY:-高性能、低延迟的远程桌面（macOS 版）}"
  APP_HOMEPAGE="${AIRHAND_APPS_HOMEPAGE:-https://github.com/zgsouth/airhand}"
  APP_NOTES="${AIRHAND_APPS_NOTES:-${AIRHAND_RELEASE_NOTES:-Airhand $VER macOS 安装包。}}"
  APP_DESC_FILE="${AIRHAND_APPS_DESCRIPTION_FILE:-docs/software/airhand.zh-CN.md}"
  if [ -f "$APP_DESC_FILE" ]; then
    APP_DESCRIPTION="$(cat "$APP_DESC_FILE")"
  else
    warn "没找到 $APP_DESC_FILE，软件介绍改用一句话简介"
    APP_DESCRIPTION="$APP_SUMMARY"
  fi

  DMG_NAME="$(basename "$DMG")"
  RES="$(mktemp)"; ERR="$(mktemp)"
  say "上传 $DMG_NAME（$(du -h "$DMG" | awk '{print $1}')）→ $AIRHAND_ACCOUNT_API/apps/upload"
  if ! HTTP_CODE="$(curl -sS -o "$RES" -w '%{http_code}' \
      -X POST "$AIRHAND_ACCOUNT_API/apps/upload" \
      -H "Authorization: Bearer $APPS_TOKEN" \
      -F "file=@$DMG;filename=$DMG_NAME;type=application/octet-stream" \
      --form-string "name=$APP_NAME" \
      --form-string "slug=$APP_SLUG" \
      --form-string "version=$VER" \
      --form-string "summary=$APP_SUMMARY" \
      --form-string "description=$APP_DESCRIPTION" \
      --form-string "homepage=$APP_HOMEPAGE" \
      --form-string "notes=$APP_NOTES" \
      2>"$ERR")"; then
    cat "$ERR" >&2
    rm -f "$RES" "$ERR"
    die "上传失败：连不上 $AIRHAND_ACCOUNT_API（确认地址、网络和反向代理）"
  fi
  if [ "$HTTP_CODE" != "200" ]; then
    warn "账号服务返回 HTTP $HTTP_CODE：$(cat "$RES")"
    if [ "$HTTP_CODE" = "401" ] || [ "$HTTP_CODE" = "403" ]; then
      warn "401/403 一般是软件上传凭证无效或已过期（到管理台「软件管理 → 上传凭证」重新创建）"
    fi
    rm -f "$RES" "$ERR"
    die "同步 Airhand $VER 到软件管理失败"
  fi
  if ! APP_OUT="$(node -e '
    const fs = require("node:fs");
    const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const latest = r.latest || {};
    console.log(`software=${r.name || ""} (${r.slug || ""})  v${latest.version || ""}  sha256=${String(latest.sha256 || "").slice(0, 16)}…`);
    console.log(`page=${r.page_url || ""}`);
    console.log(`download=${r.download_url || ""}`);
  ' "$RES")"; then
    warn "上传成功但返回内容看不懂：$(cat "$RES")"
    rm -f "$RES" "$ERR"
    die "读取软件管理结果失败"
  fi
  APP_PAGE_URL="$(printf '%s\n' "$APP_OUT" | sed -n 's/^page=//p' | head -1)"
  APP_DOWNLOAD_URL="$(printf '%s\n' "$APP_OUT" | sed -n 's/^download=//p' | head -1)"
  say "  $(printf '%s\n' "$APP_OUT" | head -1)"
  if [ -n "$APP_PAGE_URL" ]; then say "  软件页：$APP_PAGE_URL"; fi
  if [ -n "$APP_DOWNLOAD_URL" ]; then say "  下载地址：$APP_DOWNLOAD_URL"; fi
  rm -f "$RES" "$ERR"
  say "${GRN}✓ 已同步 macOS $VER 到软件管理${RST}"
fi

# ---------- 收尾 ----------
step "完成"
VER="$(node -e "console.log(require('./client/src-tauri/tauri.conf.json').version)")"
say "版本：$VER（$(git rev-parse --short HEAD)）"
TAG="$(git describe --tags --exact-match 2>/dev/null || true)"
if [ -n "$TAG" ] && [ "v$VER" != "$TAG" ]; then
  warn "当前提交的 tag 是 $TAG，但 tauri.conf.json 里版本是 $VER —— 发版前确认一下"
fi
abs_path() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$ROOT" "$1" ;; esac; }
say "打包路径（不自动安装）："
if [ "$MACOS" = 1 ]; then
  say "  app：$(abs_path "$APP")"
  if [ -n "$DMG" ]; then say "  dmg：$(abs_path "$DMG")"; fi
fi
if [ -n "$IPA" ]; then say "  ipa：$(abs_path "$IPA")"; fi
if [ "$MACOS" = 1 ]; then
  if [ -z "$SIGN_LINE" ]; then
    say "临时签名：每次重编后要去 系统设置 → 隐私与安全性 → 屏幕录制 / 辅助功能 / 输入监控 重新授权"
  else
    say "固定签名：第一次授权一次，之后覆盖安装都保留"
  fi
  if [ -n "$PUBLISHED_URL" ]; then
    say "已上传发布：$PUBLISHED_URL"
  elif [ -n "${AIRHAND_ACCOUNT_API:-}" ] && [ -n "${AIRHAND_RELEASE_TOKEN:-}" ]; then
    say "发布：把 dmg 传到管理台 ${AIRHAND_ACCOUNT_API}/admin → 发布管理"
  else
    say "发布：把 dmg 传到管理台 /admin → 发布管理（自动上传需要 .build-env 里同时配 AIRHAND_ACCOUNT_API 和 AIRHAND_RELEASE_TOKEN）"
  fi
  if [ -n "$APP_PAGE_URL" ]; then
    say "已同步软件管理：$APP_PAGE_URL"
  elif [ -n "${AIRHAND_ACCOUNT_API:-}" ] && [ -n "${AIRHAND_APPS_TOKEN:-}" ]; then
    say "软件管理：把 dmg 传到管理台 ${AIRHAND_ACCOUNT_API}/admin → 软件管理"
  else
    say "软件管理：把 dmg 传到管理台 /admin → 软件管理（自动同步需要 .build-env 里配 AIRHAND_APPS_TOKEN）"
  fi
fi
