// 账号服务（account-api）的客户端：登录、拉同账号的设备列表、按需取配对码、上报本机。
//
// 和"我的设备"的区别：我的设备存在本机 config.toml 里，只有这台电脑知道；账号设备存在账户服务器上，
// 同一账号的每台设备都看得到。登录之后，"我的设备"照旧可用，账号设备是上面多出来的一块。
//
// 地址：构建时由 VITE_AIRHAND_ACCOUNT_API 注进去（见 .github/workflows/build-airhand.yml），
// 登录页里也能改（存在 localStorage）：内网换 IP 不用重新打包。
// token：account-api 自签的 HMAC token，永不过期；退出登录就是删掉它。
//
// 服务端接口见 account-api/README.md：/auth/login、/device/register、/device/heartbeat、
// /device/list、/device/credential。
import { invoke, isTauri } from "@tauri-apps/api/core";

const BASE_KEY = "airhand.account.base";
const TOKEN_KEY = "airhand.account.token";
const USER_KEY = "airhand.account.user";
const UUID_KEY = "airhand.account.uuid";

/** 构建时注入的默认地址（没有配置就是空字符串，用户得在登录页里填） */
export const BUILTIN_BASE = String(import.meta.env.VITE_AIRHAND_ACCOUNT_API ?? "").replace(/\/+$/, "");

function read(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) globalThis.localStorage?.removeItem(key);
    else globalThis.localStorage?.setItem(key, value);
  } catch {
    // 存不了（例如浏览器禁用了存储）：只在这次有效
  }
}

/** 账号服务器地址，结尾不带 / */
export const baseUrl = () => (read(BASE_KEY) ?? BUILTIN_BASE).replace(/\/+$/, "");

/** 改服务器地址（登录页用）。传空就是回到构建时注入的那个 */
export function setBaseUrl(url: string) {
  write(BASE_KEY, url.trim().replace(/\/+$/, "") || null);
}

export const token = () => read(TOKEN_KEY);
export const currentUser = () => read(USER_KEY);

/** 已经登录（有 token 且知道连哪儿） */
export const loggedIn = () => !!token() && !!baseUrl();

/** 本机在账号服务里的 id：一次生成，永久复用（只是主键，不是密钥） */
export function deviceUuid(): string {
  let id = read(UUID_KEY);
  if (!id) {
    id = newUuid();
    write(UUID_KEY, id);
  }
  return id;
}

/**
 * randomUUID 只在安全上下文（https / localhost / WebView）里有；网页版用 http://内网IP 打开时
 * 它是 undefined，所以留一个手搓的兜底。
 */
function newUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ───────────────────────── 错误 ─────────────────────────

export type AccountErrorKind = "noServer" | "network" | "unauthorized" | "notFound" | "server";

/** 账号服务的错。`kind` 给界面用（按当前语言显示），`detail` 是技术信息 */
export class AccountError extends Error {
  readonly kind: AccountErrorKind;
  readonly status: number;

  constructor(kind: AccountErrorKind, detail: string, status = 0) {
    super(detail);
    this.name = "AccountError";
    this.kind = kind;
    this.status = status;
  }
}

export function toAccountError(e: unknown): AccountError {
  return e instanceof AccountError ? e : new AccountError("server", e instanceof Error ? e.message : String(e));
}

// ───────────────────────── 请求 ─────────────────────────

async function call<T>(
  path: string,
  opts: { method?: string; body?: unknown; auth?: boolean } = {},
): Promise<T> {
  const base = baseUrl();
  if (!base) throw new AccountError("noServer", "no account server configured");
  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const tok = token();
  if (opts.auth !== false && tok) headers.Authorization = `Bearer ${tok}`;

  let res: Response;
  try {
    res = await fetch(base + path, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch (e) {
    // 服务器没开、IP 写错、明文 HTTP 被系统拦下（Android 9+ / iOS ATS）都到这儿
    throw new AccountError("network", e instanceof Error ? e.message : String(e));
  }

  if (res.status === 401) throw new AccountError("unauthorized", "unauthorized", 401);
  if (res.status === 404) throw new AccountError("notFound", "not found", 404);
  if (!res.ok) throw new AccountError("server", `HTTP ${res.status}`, res.status);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

// ───────────────────────── 接口 ─────────────────────────

/** 服务器上的设备（account-api 的 /device/list；配对码不在里面） */
export interface AccountDevice {
  device_uuid: string;
  device_name: string;
  /** 6 位控制码 */
  control_code: string;
  /** 最后一次登记（Unix 毫秒）。不拿它算"在线"：只有控制台/App 活着时才更新得动 */
  last_seen: number;
  /** 管理台里给这台设备起的备注名，空字符串表示没起。有备注时列表主标题用它，设备名降到副标题 */
  remark?: string;
  /**
   * 被控端平台：`windows` / `macos` / `linux`（以后可能还有 `android` / `ios`）。
   * 决定这台设备能开哪些连接方式（远程应用只有 Windows 有，扩展屏幕要 Windows 或 macOS）。
   * 空 / 缺省 = 老版本登记时没报平台，界面不做限制，连了不合适再报错
   */
  os?: string;
}

/** 登录：成功就把 token 和用户名记下来（之后 api 带 Bearer），并让 Rust 那边也存一份 */
export async function login(username: string, password: string): Promise<string> {
  const r = await call<{ token?: string }>("/auth/login", {
    method: "POST",
    auth: false,
    body: { username, password },
  });
  if (!r?.token) throw new AccountError("server", "login returned no token");
  write(TOKEN_KEY, r.token);
  write(USER_KEY, username);
  await persistSession();
  return r.token;
}

/** 退出登录：删掉本地的 token（服务器没有会话，不用通知），Rust 那边记着的也删掉 */
export function logout() {
  write(TOKEN_KEY, null);
  write(USER_KEY, null);
  if (isTauri()) void invoke("account_session_clear").catch((e) => console.warn("can't forget the account session", e));
}

// ───────────────────────── 记住登录（桌面版） ─────────────────────────

/**
 * Rust 那边存着的登录态（见 client/src-tauri/src/account.rs）。
 * 控制台窗口是隐私模式建的：WebView 不落盘任何网页数据，localStorage 里的 token 每次启动都会丢，
 * 所以"上次登录过"这件事只能由 Rust 记着。网页版没有这个东西（浏览器的 localStorage 自己会保存）
 */
interface Session {
  base: string;
  token: string;
  user: string;
  uuid: string;
}

/**
 * 把当前的登录态交给 Rust 存下来（登录成功后调用）。存不进去也不影响这次登录，只是下次还要再登
 */
async function persistSession(): Promise<void> {
  if (!isTauri()) return;
  const base = baseUrl();
  const tok = token();
  const user = currentUser();
  if (!base || !tok || !user) return;
  try {
    await invoke("account_session_save", { session: { base, token: tok, user, uuid: deviceUuid() } });
  } catch (e) {
    // 存不了（例如配置文件只读）：只在这次有效
    console.warn("can't remember the account session", e);
  }
}

/**
 * 启动时恢复上次的登录态，返回登录的用户名（没有就是 null）。
 *
 * 桌面版从 Rust 读，网页版看 localStorage（浏览器自己会保存）。恢复之后 localStorage 里也有一份，
 * 这次运行里所有同步的 `token()` / `loggedIn()` 照旧能用。
 * 顺带把 uuid 也恢复回来：不然每次启动都是新 uuid，服务器上同一台机器会被登记成好几条。
 */
export async function restoreSession(): Promise<string | null> {
  if (!isTauri()) return loggedIn() ? currentUser() : null;
  let s: Session | null = null;
  try {
    s = await invoke<Session | null>("account_session");
  } catch (e) {
    console.warn("can't read the saved account session", e);
    return null;
  }
  if (!s?.token || !s.base || !s.user) return null;
  write(TOKEN_KEY, s.token);
  write(BASE_KEY, s.base);
  write(USER_KEY, s.user);
  if (s.uuid) write(UUID_KEY, s.uuid);
  return s.user;
}

/** 同账号的设备列表 */
export function listDevices(): Promise<AccountDevice[]> {
  return call<AccountDevice[]>("/device/list");
}

/** 取某台设备的配对码（连接时按需取，平时不落到这台电脑上） */
export async function credential(uuid: string): Promise<string | null> {
  const r = await call<{ pairing_code?: string }>(`/device/credential?device_uuid=${encodeURIComponent(uuid)}`);
  return r?.pairing_code ?? null;
}

/** 把本机登记到账号（被控端在线时才有控制码和配对码） */
export async function registerSelf(d: {
  uuid: string;
  name: string;
  controlCode: string;
  pairingCode: string;
  /** 本机平台（windows / macos / linux），设备列表拿它决定能开哪些连接方式 */
  os: string;
}): Promise<void> {
  await call<{ ok: boolean }>("/device/register", {
    method: "POST",
    body: {
      device_uuid: d.uuid,
      device_name: d.name,
      control_code: d.controlCode,
      pairing_code: d.pairingCode,
      os: d.os,
    },
  });
}

/** 心跳：告诉服务器本机还在线（90 秒不心跳就算离线，见 account-api 的 OFFLINE_MS） */
export async function heartbeat(uuid: string): Promise<void> {
  await call<{ ok: boolean }>("/device/heartbeat", { method: "POST", body: { device_uuid: uuid } });
}

/** 被控端身份（桌面版才有）：控制台用它把本机登记到账号 */
export interface HostIdentity {
  code: number | null;
  pairing: string | null;
  name: string;
  /** 被控端此刻真的在跑。false = 身份是从配置里读的（macOS 开着控制台时），别的设备会看到离线 */
  hosting: boolean;
}

/** 读本机被控端的控制码和配对码；网页版没有（返回 null） */
export async function hostIdentity(): Promise<HostIdentity | null> {
  if (!isTauri()) return null;
  return invoke<HostIdentity>("host_identity");
}

// ───────────────────────── 置顶（只在本机） ─────────────────────────

/**
 * 置顶的设备 uuid。
 *
 * 存在 Rust 那边（`pinned.json`）而不是 localStorage：控制台窗口是隐私模式建的，
 * WebView 不落盘，localStorage 每次打开都是空的（登录态也是因为这个才存 Rust）。
 */
export async function pinnedDevices(): Promise<string[]> {
  if (!isTauri()) return [];
  try {
    const list = await invoke<unknown>("account_pinned");
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch (e) {
    console.warn("can't read the pinned devices", e);
    return [];
  }
}

/** 记下置顶列表（失败只影响下次打开，不影响这次的界面） */
export function savePinnedDevices(list: string[]): void {
  if (!isTauri()) return;
  void invoke("account_pinned_save", { pinned: list }).catch((e) =>
    console.warn("can't save the pinned devices", e),
  );
}
