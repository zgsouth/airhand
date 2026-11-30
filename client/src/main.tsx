import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { baseUrl, restoreSession } from "./lib/account";
import { store } from "./lib/store";
import "./styles.css";

// 仅开发模式：方便用 DevTools / 自动化脚本查看会话状态（例如测量音画同步）
if (import.meta.env.DEV) Object.assign(window, { __airhand: { store } });

/**
 * 上次登录过就直接进控制台（`docs/account.zh-CN.md` 的"不想每次打开都登录"）。
 * 控制台窗口是隐私模式的，WebView 不落盘，登录态在 Rust 那边（`src-tauri/src/account.rs`），
 * 所以要等它读回来再渲染——不然会先闪一下登录页。
 */
async function boot() {
  const user = await restoreSession();
  if (user) store.setAccount({ user, base: baseUrl() });
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void boot();
