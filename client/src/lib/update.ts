// 自建更新的前端状态（只有桌面版）：一次检查拿回「策略 + 有没有新版 + 是否强制」。
//
// 策略在后台配（account-api 管理台「更新策略」）：
//   * auto_check：启动后自动查一次，有新版只在设置图标上亮个点，装不装用户决定；
//   * interval_hours：运行期间每隔这么久再查一次；
//   * min_version：低于它的客户端被完全挡住（见 ForceUpdateGate），只能更新或退出。
import { useSyncExternalStore } from "react";
import { api, type UpdatePolicy, type UpdateRelease } from "./api";
import { baseUrl } from "./account";

export type UpdatePhase = "idle" | "checking" | "uptodate" | "available" | "downloading" | "downloaded" | "failed";

export interface UpdateSnapshot {
  phase: UpdatePhase;
  release: UpdateRelease | null;
  policy: UpdatePolicy | null;
  /** 当前版本低于后台设的最低版本：挡住整个界面 */
  force: boolean;
  progress: { received: number; total: number } | null;
  error: string | null;
  /** 下载好、校验通过的本地路径 */
  file: string | null;
  checkedAt: number | null;
  /** 该弹「发现新版本」的窗口了（自动检查发现、且没被忽略过） */
  prompt: boolean;
  /** 用户点过「忽略此版本」的版本号：同一个版本不再弹窗，但设置里还能手动更新 */
  ignored: string | null;
}

const IGNORED_KEY = "airhand.update.ignored";

function readIgnored(): string | null {
  try {
    return globalThis.localStorage?.getItem(IGNORED_KEY) || null;
  } catch {
    return null;
  }
}

function writeIgnored(version: string | null) {
  try {
    if (version) globalThis.localStorage?.setItem(IGNORED_KEY, version);
    else globalThis.localStorage?.removeItem(IGNORED_KEY);
  } catch {
    // 隐私模式下存不了：只在这次运行里生效
  }
}

const initial: UpdateSnapshot = {
  phase: "idle",
  release: null,
  policy: null,
  force: false,
  progress: null,
  error: null,
  file: null,
  checkedAt: null,
  prompt: false,
  ignored: readIgnored(),
};

let snapshot: UpdateSnapshot = initial;
const listeners = new Set<() => void>();

function set(patch: Partial<UpdateSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  for (const l of listeners) l();
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export const getUpdate = () => snapshot;

/** 订阅更新状态（设置页、标题栏、强制更新遮罩都用它） */
export function useUpdate(): UpdateSnapshot {
  return useSyncExternalStore(subscribe, getUpdate);
}

/** 查一次。失败只记在 error 里，不抛（启动时的自动检查不该弹错） */
export async function checkNow(): Promise<void> {
  if (!api.updates) return;
  const base = baseUrl();
  if (!base) {
    set({ phase: "failed", error: "还没配置账号服务地址" });
    return;
  }
  if (snapshot.phase === "checking" || snapshot.phase === "downloading") return;
  set({ phase: "checking", error: null });
  try {
    const current = (await api.appInfo()).version;
    const result = await api.updates.check(base, current);
    const release = result.release;
    const ignored = readIgnored();
    // 自动检查发现新版、而且这个版本没被「忽略此版本」过，才弹窗；
    // 关掉自动检查时只留在设置页里，不主动提示。强制更新不看忽略列表。
    const prompt =
      !!release &&
      (result.force || (result.policy.auto_check && release.version !== ignored));
    set({
      policy: result.policy,
      force: result.force,
      release,
      prompt,
      ignored,
      phase: release ? "available" : "uptodate",
      checkedAt: Date.now(),
    });
  } catch (e) {
    set({ phase: "failed", error: String(e) });
  }
}

/** 下载并校验；进度写进 snapshot */
export async function downloadNow(): Promise<void> {
  const { release } = snapshot;
  if (!api.updates || !release) return;
  set({ phase: "downloading", error: null, progress: { received: 0, total: release.size } });
  try {
    const path = await api.updates.download(baseUrl(), release, (received, total) =>
      set({ progress: { received, total } }),
    );
    set({ file: path, phase: "downloaded", progress: null });
  } catch (e) {
    set({ phase: "failed", error: String(e) });
  }
}

/** 交给系统安装（Windows 拉起安装程序，macOS 打开 dmg） */
export async function installNow(): Promise<void> {
  const { file } = snapshot;
  if (!api.updates || !file) return;
  try {
    await api.updates.install(file);
  } catch (e) {
    set({ phase: "failed", error: String(e) });
  }
}

let timer: number | null = null;
let started = false;

/**
 * 启动时调用一次：先查一次（策略和强制都在里面），之后按后台配的间隔复查。
 * 只查，不下载、不安装。
 */
export function startAutoCheck(): void {
  if (started || !api.updates) return;
  started = true;
  // 等界面先画出来、账号地址读出来，再发请求
  globalThis.setTimeout(() => void checkNow(), 6000);
  const arm = () => {
    if (timer !== null) globalThis.clearInterval(timer);
    const hours = snapshot.policy?.interval_hours ?? 6;
    const ms = Math.min(Math.max(hours, 1), 168) * 3600 * 1000;
    timer = globalThis.setInterval(() => {
      if (snapshot.policy?.auto_check === false) return;
      void checkNow();
    }, ms) as unknown as number;
  };
  arm();
  // 策略是第一次查完才知道的，拿到之后按真实间隔重排
  const un = subscribe(() => {
    if (snapshot.policy) {
      arm();
      un();
    }
  });
}

/** 关掉「发现新版本」的弹窗（稍后再说）：下次启动/下次检查还会弹 */
export function dismissPrompt(): void {
  set({ prompt: false });
}

/**
 * 忽略这个版本：同一个版本不再弹窗，设置图标也不亮点了，
 * 但「设置 → 更新」里照样能看到、能手动装。出了更新的版本会重新弹。
 */
export function ignoreThisVersion(): void {
  const version = snapshot.release?.version ?? null;
  if (!version) return;
  writeIgnored(version);
  set({ ignored: version, prompt: false });
}

/** 取消忽略：下次检查（或下次启动）又会提示这个版本 */
export function clearIgnored(): void {
  writeIgnored(null);
  set({ ignored: null });
}

/** 这次被忽略的版本要不要在界面上提示（弹窗、标题栏的小点） */
export function isIgnored(): boolean {
  return !!snapshot.release && snapshot.release.version === snapshot.ignored;
}

/** 后台关掉了自动检查：界面上的「自动检查」就显示关，只保留手动 */
export function autoCheckEnabled(): boolean {
  return snapshot.policy?.auto_check !== false;
}
