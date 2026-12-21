import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 桌面客户端（Tauri）的界面构建。
export default defineConfig({
  plugins: [react()],
  define: { "import.meta.env.AIRHAND_DESKTOP": true },
  base: "./",
  clearScreen: false,
  server: {
    // Tauri 期望固定端口
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    // WebView2 基于最新 Chromium
    target: "es2023",
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 800,
  },
  worker: {
    format: "es",
    // libopus-wasm 只在 Node 环境才动态导入它，浏览器的 Worker 不需要打包占位模块。
    rolldownOptions: { external: ["node:module"] },
  },
});
