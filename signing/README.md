# signing/ — 本地签名证书

这个目录放**本机用的代码签名证书**。里面的 p12 已被 `.gitignore` 忽略，不会提交
（私钥泄露 = 别人能签出冒充你的包）。

## 为什么需要

macOS 的权限（屏幕录制、辅助功能、输入监控、本地网络）认的是**代码签名**，不是 App 路径或名字。
用临时签名（ad-hoc）时每次编译的 cdhash 都不同，系统就把每次安装当成一个新 App —— 权限全部作废，
要重新勾一遍。放一张固定证书进来，`scripts/build-macos.sh` 第一次会把它导入登录钥匙串、设为信任，
之后每次构建都用同一个身份，覆盖安装后权限也保留（CI 上就是 `MACOS_CERT_P12` / `MACOS_SIGNING_IDENTITY` 那套）。

## 怎么来

钥匙串访问 → 证书助理 → 创建证书：

- 名称：`Airhand Dev`（和 CI 的 `MACOS_SIGNING_IDENTITY` 保持一致）
- 身份类型：自签名根证书
- 证书类型：**代码签名**
- 勾「让我覆盖默认值」→ 有效期 **3650 天**（默认 365 天，到期后签名身份就变了，权限又得重授权）
- 建好后双击它 → 展开「信任」→ 「使用此证书时」选 **始终信任**
- 右键 → 导出为 `signing/Airhand Dev.p12`，设个密码

## 用

仓库根目录的 `.build-env`（不进 Git）：

```bash
AIRHAND_CERT_PASSWORD="证书密码"      # 只在第一次导入时用到
AIRHAND_SIGN_IDENTITY="Airhand Dev"  # 可选，不写就从 p12 里读证书名
```

然后 `./scripts/build-macos.sh` 就行，脚本会打印它用的是哪个身份；
`./scripts/build-macos.sh --check` 只检查，不导入、不改钥匙串。
