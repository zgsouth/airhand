# 管理台 Vue 3 构建阶段：只有静态资源进入运行镜像
FROM node:24-bookworm-slim AS ui-builder

WORKDIR /src
ARG NPM_REGISTRY=https://registry.npmjs.org

COPY package.json package-lock.json vite.config.mjs ./
RUN npm config set registry "$NPM_REGISTRY" \
 && npm ci --no-audit --no-fund

COPY ui ./ui
RUN npm run build:ui

# 运行阶段：Node + MySQL 驱动，不含 SQLite 原生模块
FROM node:24-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    RELEASES_DIR=/data/releases \
    APPS_DIR=/data/apps \
    TZ=Asia/Shanghai

ARG NPM_REGISTRY=https://registry.npmjs.org

COPY package.json package-lock.json ./
RUN npm config set registry "$NPM_REGISTRY" \
 && npm ci --omit=dev --no-audit --no-fund \
 && npm cache clean --force

COPY server.js db.js async-routes.js platforms.js \
     releases.js apps.js upload-tokens.js notifications.js migrate-sqlite.js ./
COPY --from=ui-builder /src/admin-dist ./admin-dist

RUN mkdir -p /data/releases /data/apps

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
