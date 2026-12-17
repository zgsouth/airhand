# account-api 镜像
#
# 运行时只需要 node + better-sqlite3 的预编译二进制（prebuild-install 会从 GitHub 下 linux-x64 的 .node），
# 所以镜像里不需要 python3/make/g++ 那一套工具链，构建快、体积小。
#
# 如果你的网络环境拿不到预编译包（构建报 node-gyp / prebuild-install 失败），
# 把下面注释掉的三行打开，改成源码编译：
#   RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
#    && rm -rf /var/lib/apt/lists/*
#   ENV npm_config_build_from_source=true
# qemu 模拟下编译 better-sqlite3 会比较慢，几分钟到十几分钟属正常。

FROM node:20-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    DB_PATH=/data/account.db \
    RELEASES_DIR=/data/releases \
    APPS_DIR=/data/apps \
    TZ=Asia/Shanghai

# 国内网络慢时：--build-arg NPM_REGISTRY=https://registry.npmmirror.com
ARG NPM_REGISTRY=https://registry.npmjs.org

COPY package.json ./
RUN npm config set registry "$NPM_REGISTRY" \
 && npm install --omit=dev --no-audit --no-fund \
 && npm cache clean --force

COPY server.js releases.js apps.js upload-tokens.js notifications.js admin.html ./

RUN mkdir -p /data /data/releases /data/apps

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
