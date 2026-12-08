// 界面文案：只有简体中文（这个 fork 不做多语言）。
//
// 保留 t() / useT() 这套接口，调用处不用改；词条在 src/locales/zh.ts。
import { useSyncExternalStore } from "react";
import zh from "../locales/zh.ts";

export type Lang = "zh";

export type Params = Record<string, string | number | boolean>;
/** 文案：字符串里的 {name} 会被参数替换；需要处理单复数等情况时写成函数 */
export type Msg = string | ((p: Params) => string);
/** 全部词条（以 locales/zh.ts 为准） */
export type MsgKey = keyof typeof zh;

const DICT: Record<Lang, Record<MsgKey, Msg>> = { zh };

/** 与 Rust 端 i18n::Lang::from_tag 相同的规则：中文用中文，其它一律英文 */
export function langFromTag(_tag?: string | null): Lang {
  return "zh";
}

function initialLang(): Lang {
  return "zh";
}

let lang: Lang = initialLang();
const listeners = new Set<() => void>();

function applyDocument() {
  if (typeof document === "undefined") return;
  document.documentElement.lang = "zh-CN";
  document.title = t("app.title");
}
applyDocument();

export const getLang = () => lang;

/** 只切换界面（通知 Rust 端请用 api.setLanguage） */
export function setLang(next: Lang) {
  if (next === lang) return;
  lang = next;
  applyDocument();
  for (const l of listeners) l();
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function t(key: MsgKey, params?: Params): string {
  // 词条缺失（例如 Rust 端新增了问题类型而前端还没补）时显示 key，而不是出错
  const m = DICT[lang][key] ?? key;
  if (typeof m === "function") return m(params ?? {});
  if (!params) return m;
  return m.replace(/\{(\w+)\}/g, (all, k: string) => (k in params ? String(params[k]) : all));
}

/** 组件里使用：语言切换时重新渲染 */
export function useT(): typeof t {
  useSyncExternalStore(subscribe, getLang);
  return t;
}

export function useLang(): Lang {
  return useSyncExternalStore(subscribe, getLang);
}
