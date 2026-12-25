// 自建更新的前端状态（只有桌面版）：一次检查拿回「策略 + 有没有新版 + 是否强制」。
//
// 策略在后台配（account-api 管理台「更新策略」）：
//   * auto_check：启动时自动查一次，有新版弹窗（可稍后 / 忽略此版本）；
//   * min_version：低于它的客户端被完全挡住（见 ForceUpdateGate），只能更新或退出。
// 检查**只在启动时做一次**：运行期间不再定时查，也没有「间隔」这一项。
import { useSyncExternalStore } from "react";
import { api, type UpdatePolicy, type UpdateRelease } from "./api";
import { baseUrl } from "./account";
import { hostAction } from "./actions";
import { OS } from "./platform";
import { getPref, setPref, removePref } from "./prefs";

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
  return getPref(IGNORED_KEY) || null;
}

function writeIgnored(version: string | null) {
  if (version) setPref(IGNORED_KEY, version);
  else removePref(IGNORED_KEY);
}

function releaseKey(release: UpdateRelease): string {
  return release.build_id ? `${release.version}@${release.build_id}` : release.version;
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
    const info = await api.appInfo();
    const result = await api.updates.check(base, info.version, info.buildId ?? "");
    const release = result.release;
    const ignored = readIgnored();
    const ignoredRelease = release ? releaseKey(release) === ignored : false;
    // 自动检查发现新版、而且这个版本没被「忽略此版本」过，才弹窗；
    // 关掉自动检查时只留在设置页里，不主动提示。强制更新不看忽略列表。
    const prompt =
      !!release &&
      (result.force || (result.policy.auto_check && !ignoredRelease));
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

/** 交给系统安装（Windows 拉起安装程序，macOS 起脚本替换并重启） */
export async function installNow(): Promise<void> {
  const { file } = snapshot;
  if (!api.updates || !file) return;
  try {
    await api.updates.install(file);
    // macOS 不允许覆盖正在运行的 .app：Rust 那边写完脚本就安排自己退出了（不依赖这里），
    // 这一句只是让它退得更快。不 await、也不等设备列表保存 —— 退出前多等一秒半，
    // 用户看到的就是「点了安装，什么都没发生」。
    if (OS === "mac") hostAction({ cmd: "quit" });
  } catch (e) {
    set({ phase: "failed", error: String(e) });
  }
}

let started = false;

/**
 * 启动时调用一次：等界面画出来、账号地址读出来，查一次。
 * 策略（要不要提示）和强制都在这一次的结果里；之后不再复查。
 */
export function checkOnStartup(): void {
  if (started || !api.updates) return;
  started = true;
  globalThis.setTimeout(() => void checkNow(), 6000);
}

/** 关掉「发现新版本」的弹窗（稍后再说）：下次启动还会弹 */
export function dismissPrompt(): void {
  set({ prompt: false });
}

/**
 * 忽略这个版本：同一个版本不再弹窗，设置图标也不亮点了，
 * 但「设置 → 更新」里照样能看到、能手动装。出了更新的版本会重新弹。
 */
export function ignoreThisVersion(): void {
  const release = snapshot.release;
  if (!release) return;
  const key = releaseKey(release);
  writeIgnored(key);
  set({ ignored: key, prompt: false });
}

/** 取消忽略：下次启动又会提示这个版本 */
export function clearIgnored(): void {
  writeIgnored(null);
  set({ ignored: null });
}

/** 这次被忽略的版本要不要在界面上提示（弹窗、标题栏的小点） */
export function isIgnored(): boolean {
  return !!snapshot.release && releaseKey(snapshot.release) === snapshot.ignored;
}

/** 后台关掉了自动检查：界面上的「自动检查」就显示关，只保留手动 */
export function autoCheckEnabled(): boolean {
  return snapshot.policy?.auto_check !== false;
}
