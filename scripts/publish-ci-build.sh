#!/usr/bin/env bash
# 拉取最近一次成功的 GitHub Actions 构建，按平台比较 account-api 已发布版本；
# 只有构建版本更大时才下载产物并发布。
# 每个平台上传完成后立即删除下载产物，失败或中断时也会清理临时目录。
#
# 用法（在仓库根目录）：
#   ./scripts/publish-ci-build.sh
#   ./scripts/publish-ci-build.sh --dry-run
#   ./scripts/publish-ci-build.sh --run 123456789 --platform android
#   ./scripts/publish-ci-build.sh --platform windows --channel beta
#   ./scripts/publish-ci-build.sh --repo zgsouth/airhand
#
# 从仓库根目录 .build-env 读取：
#   AIRHAND_ACCOUNT_API=http://192.168.110.176:4434
#   AIRHAND_RELEASE_TOKEN=ahr_xxxxxxxx
#   AIRHAND_RELEASE_CHANNEL=stable     # 可选
#   AIRHAND_RELEASE_NOTES=...          # 可选
#   AIRHAND_RELEASE_MANDATORY=0        # 可选
#
# 发布接口不限制来源地址，必须配置有效的 AIRHAND_RELEASE_TOKEN。

set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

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

if [ -t 1 ]; then
  B=$'\033[1m'; DIM=$'\033[2m'; RED=$'\033[31m'; GRN=$'\033[32m'; YEL=$'\033[33m'; RST=$'\033[0m'
else
  B=""; DIM=""; RED=""; GRN=""; YEL=""; RST=""
fi
say() { printf '%s\n' "$*"; }
step() { printf '\n%s==> %s%s\n' "$B" "$*" "$RST"; }
ok() { printf '  %s✓ %s%s\n' "$GRN" "$*" "$RST"; }
warn() { printf '  %s! %s%s\n' "$YEL" "$*" "$RST" >&2; }
die() { printf '%s✗ %s%s\n' "$RED" "$*" "$RST" >&2; exit 1; }

usage() { sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d'; }

RUN_ID=""
REPO_ARG=""
PLATFORM="all"
CHANNEL_ARG=""
BRANCH=""
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --run)
      [ $# -ge 2 ] || die "--run 要给 GitHub Actions run ID"
      RUN_ID="$2"
      shift 2
      ;;
    --repo)
      [ $# -ge 2 ] || die "--repo 要给 owner/repo"
      REPO_ARG="$2"
      shift 2
      ;;
    --platform)
      [ $# -ge 2 ] || die "--platform 要给 all / windows / android"
      PLATFORM="$2"
      shift 2
      ;;
    --channel)
      [ $# -ge 2 ] || die "--channel 要给 stable / beta"
      CHANNEL_ARG="$2"
      shift 2
      ;;
    --branch)
      [ $# -ge 2 ] || die "--branch 要给分支名"
      BRANCH="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "不认识的参数：$1（--help 看用法）"
      ;;
  esac
done

case "$PLATFORM" in
  all|windows|android) ;;
  *) die "--platform 只能是 all / windows / android" ;;
esac

if [ -f "$ROOT/.build-env" ]; then
  if grep -q $'\r' "$ROOT/.build-env" 2>/dev/null; then
    warn ".build-env 是 CRLF 换行，已自动去掉 \\r"
  fi
  ENV_COPY="$(mktemp)"
  tr -d '\r' < "$ROOT/.build-env" > "$ENV_COPY"
  set -a
  # shellcheck disable=SC1090
  . "$ENV_COPY"
  set +a
  rm -f "$ENV_COPY"
fi

CHANNEL="${CHANNEL_ARG:-${AIRHAND_RELEASE_CHANNEL:-stable}}"
case "$CHANNEL" in
  stable|beta) ;;
  *) die "发布通道只能是 stable 或 beta" ;;
esac

MANDATORY_RAW="${AIRHAND_RELEASE_MANDATORY:-0}"
case "$MANDATORY_RAW" in
  1|true) MANDATORY=1 ;;
  0|false|'') MANDATORY=0 ;;
  *) die "AIRHAND_RELEASE_MANDATORY 只能是 1 或 0" ;;
esac

command -v gh >/dev/null 2>&1 || die "没装 GitHub CLI（brew install gh）"
command -v node >/dev/null 2>&1 || die "没装 Node（brew install node）"
command -v curl >/dev/null 2>&1 || die "没装 curl"
gh auth status >/dev/null 2>&1 || die "GitHub CLI 还没登录（gh auth login）"

[ -n "${AIRHAND_ACCOUNT_API:-}" ] || die "缺少 AIRHAND_ACCOUNT_API（写进 .build-env 或临时 export）"
case "$AIRHAND_ACCOUNT_API" in
  http://*|https://*) ;;
  *) die "AIRHAND_ACCOUNT_API 必须带 http:// 或 https://" ;;
esac
API="${AIRHAND_ACCOUNT_API%/}"

REL_TOKEN="$(printf '%s' "${AIRHAND_RELEASE_TOKEN:-}" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
if [ "$DRY_RUN" = 0 ] && [ -z "$REL_TOKEN" ]; then
  die "缺少 AIRHAND_RELEASE_TOKEN（管理台「发布管理 → 上传凭证」创建，写进 .build-env）"
fi
if [ -n "$REL_TOKEN" ]; then
  case "$REL_TOKEN" in
    ahr_*) ;;
    *) warn "AIRHAND_RELEASE_TOKEN 不是 ahr_ 开头，请确认使用的是发布凭证" ;;
  esac
fi

if [ -n "$REPO_ARG" ]; then
  REPO="$REPO_ARG"
elif [ -n "${GH_REPO:-}" ]; then
  REPO="$GH_REPO"
else
  REMOTE_URL="$(git remote get-url origin 2>/dev/null || true)"
  if [ -n "$REMOTE_URL" ]; then
    REPO="$(printf '%s' "$REMOTE_URL" \
      | sed -E 's#^git@[^:]+:##; s#^https?://[^/]+/##; s#^ssh://git@[^/]+/##; s#\.git$##; s#/$##')"
  else
    REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
  fi
fi
[ -n "$REPO" ] || die "识别不到 GitHub 仓库"
if [ -z "$BRANCH" ]; then
  BRANCH="$(gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name)"
fi

json_str() {
  node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d));
    process.stdin.on("end", () => {
      let v;
      try { v = JSON.parse(s); } catch { process.exit(2); }
      for (const k of process.argv[1].split(".")) v = v == null ? v : v[k];
      if (v === undefined || v === null) process.exit(3);
      process.stdout.write(typeof v === "object" ? JSON.stringify(v) : String(v));
    });
  ' "$1"
}

build_number() {
  node -e '
    const raw = String(process.argv[1] || "").trim().replace(/^v/i, "");
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/i.exec(raw);
    if (!m) process.exit(1);
    const [, major, minor, patch, rc] = m;
    if (rc !== undefined && Number(rc) > 98) process.exit(1);
    const n = Number(major) * 1000000 + Number(minor) * 10000
      + Number(patch) * 100 + (rc === undefined ? 99 : Number(rc));
    if (!(n > 0 && n < 2147483647)) process.exit(1);
    process.stdout.write(String(n));
  ' "$1"
}

step "选择 GitHub Actions 构建"
if [ -z "$RUN_ID" ]; then
  RUN_LIST="$(gh run list -R "$REPO" --workflow build-airhand.yml \
    --branch "$BRANCH" --status success --limit 1 \
    --json databaseId,headSha,headBranch,event,url)" || die "读取 build-airhand 运行列表失败"
  RUN_ID="$(printf '%s' "$RUN_LIST" | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d));
    process.stdin.on("end", () => {
      const r = JSON.parse(s);
      if (!r[0]) process.exit(1);
      process.stdout.write(String(r[0].databaseId));
    });
  ')" || die "分支 $BRANCH 上没有成功的 build-airhand 构建"
fi

RUN_JSON="$(gh run view "$RUN_ID" -R "$REPO" \
  --json databaseId,headSha,headBranch,event,status,conclusion,url)" || die "读取 run $RUN_ID 失败"
RUN_STATUS="$(printf '%s' "$RUN_JSON" | json_str status)"
RUN_CONCLUSION="$(printf '%s' "$RUN_JSON" | json_str conclusion)"
RUN_SHA="$(printf '%s' "$RUN_JSON" | json_str headSha)"
RUN_BRANCH="$(printf '%s' "$RUN_JSON" | json_str headBranch)"
RUN_URL="$(printf '%s' "$RUN_JSON" | json_str url)"
BUILD_ID="${RUN_ID}-${RUN_SHA}"

[ "$RUN_STATUS" = "completed" ] && [ "$RUN_CONCLUSION" = "success" ] \
  || die "run $RUN_ID 还没成功完成（$RUN_STATUS / $RUN_CONCLUSION）"

say "仓库：$REPO"
say "运行：#$RUN_ID（$RUN_BRANCH，${RUN_SHA:0:7}）"
say "构建 ID：$BUILD_ID"
say "地址：$RUN_URL"
say "通道：$CHANNEL"
if [ "$DRY_RUN" = 1 ]; then
  warn "dry-run：只比较版本，不下载、不上传"
fi

ARTIFACTS_JSON="$(gh api "repos/$REPO/actions/runs/$RUN_ID/artifacts?per_page=100")" \
  || die "读取 run $RUN_ID 的产物列表失败"

has_artifact() {
  printf '%s' "$ARTIFACTS_JSON" | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d));
    process.stdin.on("end", () => {
      const r = JSON.parse(s);
      const name = process.argv[1];
      process.exit((r.artifacts || []).some((a) => a.name === name && !a.expired) ? 0 : 1);
    });
  ' "$1"
}

fetch_repo_file() {
  gh api -H "Accept: application/vnd.github.raw" \
    "repos/$REPO/contents/$1?ref=$RUN_SHA"
}

platform_version() {
  case "$1" in
    windows)
      local raw
      raw="$(fetch_repo_file "client/src-tauri/tauri.conf.json")" \
        || die "读取构建所用 Windows 版本号失败"
      printf '%s' "$raw" | node -e '
        let s = "";
        process.stdin.on("data", (d) => (s += d));
        process.stdin.on("end", () => {
          const v = JSON.parse(s).version;
          if (!v) process.exit(1);
          process.stdout.write(String(v));
        });
      '
      ;;
    android)
      local raw
      raw="$(fetch_repo_file "android/app/build.gradle.kts")" \
        || die "读取构建所用 Android 版本号失败"
      printf '%s' "$raw" | node -e '
        let s = "";
        process.stdin.on("data", (d) => (s += d));
        process.stdin.on("end", () => {
          const m = /^val\s+appVersion\s*=\s*"([^"]+)"/m.exec(s);
          if (!m) process.exit(1);
          process.stdout.write(m[1]);
        });
      '
      ;;
  esac
}

published_release() {
  local platform="$1"
  local res err code
  res="$(mktemp)"
  err="$(mktemp)"
  if ! code="$(curl -sS --connect-timeout 5 --max-time 20 -o "$res" -w '%{http_code}' \
      "$API/release/check?app=airhand&platform=$platform&channel=$CHANNEL" \
      2>"$err")"; then
    cat "$err" >&2
    rm -f "$res" "$err"
    die "连不上 account-api：$API（确认网络、地址和反向代理）"
  fi
  if [ "$code" != "200" ]; then
    cat "$res" >&2
    rm -f "$res" "$err"
    die "查询 $platform 已发布版本失败：HTTP $code"
  fi
  if ! PUBLISHED_VERSION="$(node -e '
    const fs = require("node:fs");
    const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(d.release?.version || ""));
  ' "$res")"; then
    rm -f "$res" "$err"
    die "account-api 返回的 $platform 版本信息看不懂"
  fi
  if ! PUBLISHED_BUILD_ID="$(node -e '
    const fs = require("node:fs");
    const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(d.release?.build_id || ""));
  ' "$res")"; then
    rm -f "$res" "$err"
    die "account-api 返回的 $platform 构建标识看不懂"
  fi
  rm -f "$res" "$err"
}

find_one_file() {
  local dir="$1" pattern="$2" label="$3"
  local list count
  list="$(find "$dir" -type f -name "$pattern" -print | LC_ALL=C sort)"
  count="$(printf '%s\n' "$list" | awk 'NF { n++ } END { print n + 0 }')"
  if [ "$count" -ne 1 ]; then
    [ "$count" -eq 0 ] && die "$label 产物里找不到 $pattern"
    die "$label 产物里有 $count 个 $pattern，无法确定要发布哪一个"
  fi
  printf '%s\n' "$list"
}

upload_release() {
  local platform="$1" file="$2" version="$3" upload_name="$4"
  local res err code out url
  res="$(mktemp)"
  err="$(mktemp)"
  say "上传 $upload_name（$(du -h "$file" | awk '{print $1}')）→ $API/release/publish/airhand/$platform"
  if ! code="$(curl -sS --connect-timeout 5 --max-time 600 -o "$res" -w '%{http_code}' \
      -X POST "$API/release/publish/airhand/$platform" \
      -H "Authorization: Bearer $REL_TOKEN" \
      -F "file=@$file;filename=$upload_name;type=application/octet-stream" \
      --form-string "version=$version" \
      --form-string "build_id=$BUILD_ID" \
      --form-string "channel=$CHANNEL" \
      --form-string "notes=$REL_NOTES" \
      --form-string "mandatory=$MANDATORY" \
      2>"$err")"; then
    cat "$err" >&2
    rm -f "$res" "$err"
    die "上传失败：连不上 $API"
  fi
  if [ "$code" != "200" ]; then
    warn "account-api 返回 HTTP $code：$(cat "$res")"
    rm -f "$res" "$err"
    die "发布 $platform $version 失败"
  fi
  if ! out="$(node -e '
    const fs = require("node:fs");
    const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const base = process.argv[2];
    const url = /^https?:/i.test(r.url || "") ? r.url : base + r.path;
    console.log(`id=${r.id}  ${r.platform}/${r.channel}  v${r.version}  sha256=${String(r.sha256).slice(0, 16)}…`);
    console.log(`url=${url}`);
  ' "$res" "$API")"; then
    warn "上传成功但返回内容看不懂：$(cat "$res")"
    rm -f "$res" "$err"
    die "读取发布结果失败"
  fi
  url="$(printf '%s\n' "$out" | sed -n 's/^url=//p' | head -1)"
  say "  $(printf '%s\n' "$out" | head -1)"
  [ -z "$url" ] || say "  下载地址：$url"
  rm -f "$res" "$err"
  ok "已发布 $platform $version"
}

REL_NOTES="${AIRHAND_RELEASE_NOTES:-GitHub Actions 构建 #$RUN_ID（${RUN_SHA:0:7}）}"
TMP="$(mktemp -d)"
cleanup() {
  if [ -n "${TMP:-}" ] && [ -d "$TMP" ]; then rm -rf "$TMP"; fi
}
trap cleanup EXIT INT TERM

if [ "$PLATFORM" = "all" ]; then
  PLATFORMS=(windows android)
else
  PLATFORMS=("$PLATFORM")
fi

step "比较版本"
FOUND=0
WOULD_PUBLISH=0
SKIPPED=0

for platform in "${PLATFORMS[@]}"; do
  artifact="airhand-$platform"
  if ! has_artifact "$artifact"; then
    warn "$platform：run $RUN_ID 没有可用的 $artifact 产物，跳过"
    continue
  fi
  FOUND=$((FOUND + 1))

  if ! version="$(platform_version "$platform")" || [ -z "$version" ]; then
    die "$platform：读取不到构建版本号"
  fi
  if ! built_num="$(build_number "$version")"; then
    die "$platform：构建版本号不合法：$version"
  fi

  PUBLISHED_VERSION=""
  PUBLISHED_BUILD_ID=""
  published_release "$platform"
  published="$PUBLISHED_VERSION"
  if [ -n "$published" ]; then
    if ! published_num="$(build_number "$published")"; then
      die "$platform：account-api 已发布版本号不合法：$published"
    fi
    if [ "$built_num" -lt "$published_num" ]; then
      say "  $platform：构建 $version < 已发布 $published，跳过"
      SKIPPED=$((SKIPPED + 1))
      continue
    fi
    if [ "$built_num" -eq "$published_num" ] && [ "$PUBLISHED_BUILD_ID" = "$BUILD_ID" ]; then
      say "  $platform：构建 $version 的标识与已发布相同，跳过"
      SKIPPED=$((SKIPPED + 1))
      continue
    fi
    if [ "$built_num" -eq "$published_num" ]; then
      say "  $platform：版本同为 $version，但构建标识不同，需要发布"
    else
      say "  $platform：构建 $version > 已发布 $published，需要发布"
    fi
  else
    say "  $platform：本地还没有已发布版本，需要发布 $version"
  fi

  WOULD_PUBLISH=$((WOULD_PUBLISH + 1))
  if [ "$DRY_RUN" = 1 ]; then
    say "  $platform：dry-run，跳过下载和上传"
    continue
  fi

  dest="$TMP/$platform"
  mkdir -p "$dest"
  say "  $platform：下载 $artifact"
  gh run download "$RUN_ID" -R "$REPO" -n "$artifact" -D "$dest" >/dev/null \
    || die "下载 $artifact 失败"

  case "$platform" in
    windows)
      file="$(find_one_file "$dest" '*.exe' "Windows")"
      upload_name="Airhand_${version}_windows-x64-setup.exe"
      ;;
    android)
      file="$(find_one_file "$dest" '*.apk' "Android")"
      upload_name="Airhand_${version}_android.apk"
      ;;
  esac
  upload_release "$platform" "$file" "$version" "$upload_name"
  rm -rf -- "$dest"
  say "  $platform：已删除下载的产物"
done

step "完成"
if [ "$FOUND" -eq 0 ]; then
  die "run $RUN_ID 里没有请求平台的构建产物"
fi
if [ "$DRY_RUN" = 1 ]; then
  say "dry-run：$WOULD_PUBLISH 个平台待发布，$SKIPPED 个平台已是最新"
else
  say "已处理：$WOULD_PUBLISH 个平台发布成功，$SKIPPED 个平台已是最新"
fi
