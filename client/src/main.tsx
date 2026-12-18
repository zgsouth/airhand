import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// 最先应用外观（浅色 / 深色），第一帧就是对的颜色
import "./lib/theme";
import { App } from "./App";
import { pinnedDevices, restoreSession } from "./lib/account";
import { startAccountSync } from "./lib/actions";
import { store } from "./lib/store";
import "./styles.css";
import "./glass.css";
import "./home.css";

// 仅开发模式：方便用 DevTools / 自动化脚本查看会话状态（例如测量音画同步）
if (import.meta.env.DEV) Object.assign(window, { __airhand: { store } });

/**
 * 先把上次的登录态、置顶列表读回来再渲染，界面不会先闪一下登录卡片。
 *
 * 两者都存在 Rust 那边（控制台窗口是隐私模式建的，WebView 不往磁盘写网页数据，见
 * src-tauri/src/account.rs 的 account.json / pinned.json）；读回来之后就开始账号同步
 * （45 秒一次心跳）。
 * 除非用户自己点「退出登录」，否则一直登录着，重启、关掉控制台再开都不用重新登录。
 */
void Promise.all([
  restoreSession().catch((e) => {
    // 读不出来（文件坏了、DPAPI 换了）：照常显示登录卡片
    console.warn("can't restore the account session", e);
    return null;
  }),
  pinnedDevices(),
])
  .then(([user, pinned]) => {
    if (user) {
      // 状态里也要标成"已登录"，否则界面还是登录卡片（startAccountSync 也要求 user 非空）
      store.signedIn(user);
      startAccountSync();
    }
    // 放在 signedIn 之后：它会重置账号状态（包括置顶）
    store.setPinned(pinned);
  })
  .finally(() => {
    createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  });
