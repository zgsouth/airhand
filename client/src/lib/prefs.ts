// 本机偏好设置：存在 Rust 的 prefs.json 里（见 client/src-tauri/src/prefs.rs），启动时注入
// `window.__AIRHAND_PREFS__`，所以首屏就能同步读到；改动通过 invoke 写回 Rust。
//
// 不用 localStorage：控制台窗口是隐私模式建的（incognito），WebView 不落盘，localStorage 每次启动都会丢。
import { invoke } from "@tauri-apps/api/core";

type PrefValues = Record<string, string>;

const injected = (globalThis as { __AIRHAND_PREFS__?: unknown }).__AIRHAND_PREFS__;
const values: PrefValues = {};
if (injected && typeof injected === "object") {
  for (const [key, value] of Object.entries(injected)) {
    if (typeof value === "string") values[key] = value;
  }
}

/** 读一项（没有就是 null） */
export function getPref(key: string): string | null {
  return Object.prototype.hasOwnProperty.call(values, key) ? values[key]! : null;
}

/** 记下一项：先改内存里的值，再交给 Rust 落盘（失败只影响下次启动） */
export function setPref(key: string, value: string): void {
  values[key] = value;
  void invoke("prefs_set", { key, value }).catch((e) => console.warn(`can't save the preference ${key}`, e));
}

/** 删掉一项（取消忽略版本、恢复默认账号服务器地址等） */
export function removePref(key: string): void {
  delete values[key];
  void invoke("prefs_remove", { key }).catch((e) => console.warn(`can't remove the preference ${key}`, e));
}
