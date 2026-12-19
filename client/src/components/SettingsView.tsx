// 设置：齿轮按钮打开，占满窗口（不是弹出层），左边是各部分，右边是内容。Esc 或"返回"回到原来的页面。
//
// * 通用：外观、主页背景、全屏悬浮条位置、连接时播放远程声音、本机名称；
// * 本机（桌面版）：被控端的选项（开机自动启动、结束远程后锁屏、允许远程终端……）、控制码和配对码的更换、忘掉配对过的设备。
//   以前这些都在托盘菜单里；
// * 服务器：连接状态、地址和证书指纹（桌面版可以改）；
// * 更新（桌面版，有更新源的构建才有）；
// * 关于：版本、GitHub 仓库、配置文件、快捷键、卸载（macOS）、退出 Airhand。
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api, toProblem, type HostState, type PrivacyChange, type Problem, type Relay, type ServerConfig } from "../lib/api";
import { baseUrl } from "../lib/account";
import { checkNow, clearIgnored, downloadNow, installNow, useUpdate } from "../lib/update";
import { hostAction, trackAppearanceSave } from "../lib/actions";
import { useT, type MsgKey } from "../lib/i18n";
import { problemText } from "../lib/messages";
import { localImage } from "../lib/local-image";
import { OS } from "../lib/platform";
import { normalizeFingerprint, validServer } from "../lib/server-config";
import { serverStatus, store, useStore, type SettingsSection } from "../lib/store";
import { THEMES, setThemePref, useResolvedTheme, useThemePref, type ThemePref } from "../lib/theme";
import {
  IconArrowLeft,
  IconBolt,
  IconCheck,
  IconContrast,
  IconCopy,
  IconCpu,
  IconDownload,
  IconImage,
  IconInfo,
  IconLogOut,
  IconMonitor,
  IconMoon,
  IconPointer,
  IconRefresh,
  IconServer,
  IconSettings,
  IconShieldOff,
  IconSun,
  IconTrash,
  IconWarn,
} from "./Icons";
import { Logo } from "./Logo";
import { PairingCode } from "./PairingCode";
import { ToolbarPositionPicker } from "./SessionToolbar";
import { RoutePreference } from "./Route";
import { WallpaperPicker } from "./Wallpaper";
import { GlassSelect, LiquidChoices, useGlassNav } from "./LiquidGlass";

const SECTIONS: { id: SettingsSection; label: MsgKey; icon: typeof IconSettings }[] = [
  { id: "general", label: "settings.general", icon: IconSettings },
  { id: "host", label: "settings.host", icon: IconMonitor },
  { id: "server", label: "settings.server", icon: IconServer },
  { id: "updates", label: "settings.updates", icon: IconDownload },
  { id: "about", label: "settings.about", icon: IconInfo },
];

export function SettingsView() {
  const t = useT();
  const current = useStore((s) => s.settingsSection);
  const host = useStore((s) => s.host);
  const hasHost = !!api.host && !!host?.available;
  const shown = SECTIONS.filter((s) => (s.id === "host" ? hasHost : true));
  // 没有本机被控端时（调试构建只当控制端）这一部分不显示：显示第一部分
  const section = shown.some((s) => s.id === current) ? current : "general";
  const nav = useGlassNav(section);

  useEffect(() => {
    const active = nav.current?.querySelector<HTMLElement>(".active");
    if (document.activeElement === document.body) active?.focus({ preventScroll: true });
    active?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [section, nav]);

  // Esc 回到原来的页面（正在输入、弹出层或对话框开着时不算）
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const el = document.activeElement;
      if (e.isComposing || e.keyCode === 229 || el instanceof HTMLTextAreaElement) return;
      if (el instanceof HTMLInputElement && !["checkbox", "radio"].includes(el.type)) return;
      if (document.querySelector("dialog[open], .popover")) return;
      store.closeSettings();
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, []);

  return (
    <div className="settings">
      <nav className="settings-nav glass-panel" ref={nav} aria-label={t("settings.title")}>
        <button className="settings-back" aria-label={t("settings.back")} onClick={store.closeSettings}>
          <IconArrowLeft size={16} />
          <span>{t("settings.back")}</span>
        </button>
        <div className="settings-nav-title">{t("settings.title")}</div>
        {shown.map((s) => (
          <button
            key={s.id}
            className={`nav-item ${section === s.id ? "active" : ""}`}
            aria-current={section === s.id ? "page" : undefined}
            onClick={() => store.setSettingsSection(s.id)}
          >
            <s.icon size={19} />
            <span>{t(s.label)}</span>
          </button>
        ))}
      </nav>
      <div className="settings-body" key={section}>
        <div className="settings-page">
          {section === "general" && <GeneralPage />}
          {section === "host" && host && <HostPage host={host} />}
          {section === "server" && <ServerPage />}
          {section === "updates" && api.updates && <UpdatesPage />}
          {section === "about" && <AboutPage />}
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── 通用的小部件 ─────────────────────────

function Group({ title, children, foot }: { title?: string; children: ReactNode; foot?: ReactNode }) {
  return (
    <section className="group">
      {title && <h2 className="group-title">{title}</h2>}
      <div className="rows">{children}</div>
      {foot && <div className="group-foot">{foot}</div>}
    </section>
  );
}

function Row({ title, desc, children, stack }: { title: ReactNode; desc?: ReactNode; children?: ReactNode; stack?: boolean }) {
  return (
    <div className={`row ${stack ? "stack" : ""}`}>
      <div className="row-text">
        <div className="row-title">{title}</div>
        {desc && <div className="row-desc">{desc}</div>}
      </div>
      {children && <div className="row-control">{children}</div>}
    </div>
  );
}

/**
 * 一个开关。改了之后先显示新的值，等 Rust 那边改好了（状态跟着变）再以它为准；一直没变（没改成）就过一会儿退回去
 */
export function ToggleRow({
  title,
  desc,
  checked,
  disabled,
  waitForHost = false,
  onChange,
  children,
}: {
  title: string;
  desc?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  /** 权限设置不能在被控服务确认前显示为已生效。 */
  waitForHost?: boolean;
  onChange: (on: boolean) => void;
  children?: ReactNode;
}) {
  const id = useId();
  const [pending, setPending] = useState<boolean | null>(null);
  useEffect(() => {
    if (pending !== null && checked === pending) setPending(null);
  }, [checked, pending]);
  useEffect(() => {
    if (pending === null) return;
    const timer = window.setTimeout(() => setPending(null), 5000);
    return () => clearTimeout(timer);
  }, [pending]);
  return (
    <div className={`row ${disabled ? "disabled" : ""}`}>
      <div className="row-text">
        <label className="row-title" htmlFor={id}>
          {title}
        </label>
        {desc && <div className="row-desc" id={`${id}-hint`}>{desc}</div>}
        {children}
      </div>
      <div className="row-control">
        <input
          id={id}
          type="checkbox"
          {...{ switch: "" }}
          role="switch"
          aria-describedby={desc ? `${id}-hint` : undefined}
          className="switch"
          checked={waitForHost ? checked : pending ?? checked}
          disabled={disabled || (waitForHost && pending !== null)}
          onChange={(e) => {
            setPending(e.target.checked);
            onChange(e.target.checked);
          }}
        />
      </div>
    </div>
  );
}

/** 复制一段文字，复制好了显示一会儿"已复制" */
function CopyButton({ text }: { text: string }) {
  const t = useT();
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(timer);
  }, [done]);
  return (
    <button
      className={`ghost-btn small ${done ? "done" : ""}`}
      onClick={() =>
        void navigator.clipboard?.writeText(text).then(
          () => setDone(true),
          () => {},
        )
      }
    >
      {done ? <IconCheck size={14} /> : <IconCopy size={14} />}
      <span>{t(done ? "common.copied" : "common.copy")}</span>
    </button>
  );
}

// ───────────────────────── 通用 ─────────────────────────

function GeneralPage() {
  const t = useT();
  const app = useStore((s) => s.app);
  const playRemoteSound = useStore((s) => s.playRemoteSound);
  const soundSaveFailed = useStore((s) => s.soundSaveFailed);
  return (
    <>
      <h1 className="page-title">{t("settings.general")}</h1>
      <Group title={t("settings.appearance")}>
        <div className="row stack">
          <ThemePicker />
        </div>
        <WallpaperPicker />
      </Group>
      <Group title={t("settings.preferences")}>
        <Row title={t("toolbar.position")} desc={t("toolbar.hint")}>
          <ToolbarPositionPicker />
        </Row>
        <ToggleRow
          title={t("settings.playRemoteSound")}
          desc={soundSaveFailed ? <span role="alert">{t("settings.soundSaveFailed")}</span> : t("settings.playRemoteSoundHint")}
          checked={playRemoteSound}
          onChange={store.setPlayRemoteSound}
        />
        <Row title={t("settings.name")} desc={t("settings.nameHint")}>
          <span className="row-value" title={app?.hostname}>
            {app?.hostname || t("common.thisComputer")}
          </span>
        </Row>
      </Group>
    </>
  );
}

const THEME_ICONS: Record<ThemePref, typeof IconSun> = { system: IconContrast, light: IconSun, dark: IconMoon };

/** 外观：三个选项，每个带一小块预览。跟随系统时写出系统现在是什么 */
function ThemePicker() {
  const t = useT();
  const pref = useThemePref();
  const resolved = useResolvedTheme();
  const [failed, setFailed] = useState<ThemePref | null>(null);
  const choose = (p: ThemePref, origin: HTMLElement) => {
    // 保存不依赖下一帧的过渡动画：用户切换后可能马上关窗。
    trackAppearanceSave(api.setTheme(p).then(() => setFailed(null), () => setFailed(p)));
    const apply = () => setThemePref(p);
    if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) return apply();
    const box = origin.getBoundingClientRect();
    document.documentElement.style.setProperty("--theme-origin", `${box.x + box.width / 2}px ${box.y + box.height / 2}px`);
    // 快速连续切换会跳过上一次动画，此时 ready 会被拒绝。
    void document.startViewTransition(apply).ready.catch(() => {});
  };
  return (
    <div className="theme-picker">
      <div className="theme-options" role="radiogroup" aria-label={t("settings.appearance")}>
        {THEMES.map((p) => {
          const Icon = THEME_ICONS[p];
          return (
            <label key={p} className={`theme-option ${pref === p ? "active" : ""}`}>
              <input type="radio" className="visually-hidden" name="theme" value={p} checked={pref === p}
                onChange={(e) => choose(p, e.currentTarget.parentElement!)} />
              <span className={`theme-preview ${p}`} aria-hidden>
                <span className="tp-bar" />
                <span className="tp-card" />
                <span className="tp-card" />
              </span>
              <span className="theme-label">
                <Icon size={15} />
                {t(`theme.${p}`)}
              </span>
            </label>
          );
        })}
      </div>
      {pref === "system" && <div className="row-desc">{t(`theme.systemNow.${resolved}`)}</div>}
      {failed === pref && <div className="field-error" role="alert">{t("theme.saveFailed")}</div>}
    </div>
  );
}

/**
 * 语言：这个 fork 只有中文界面（见 lib/i18n.ts 的 Lang），留着这个组件是为了不改调用处。
 */
export function LangSwitch() {
  return null;
}

// ───────────────────────── 本机 ─────────────────────────

/** 主页权限抽屉和设置页都必须等服务确认后才显示新权限。 */
export function AccessToggle({ viewOnly }: { viewOnly: boolean }) {
  const t = useT();
  return (
    <ToggleRow
      title={t("host.viewOnly")}
      desc={t("host.viewOnlyHint")}
      checked={viewOnly}
      waitForHost
      onChange={(on) => hostAction({ cmd: "setViewOnly", on })}
    />
  );
}

function HostPage({ host }: { host: HostState }) {
  const t = useT();
  const awdl = host.pauseAwdl;
  const autostart = host.autostart;
  const waylandHint = useId();
  const running = host.runtime === "running";
  // macOS 的登录项也能在系统设置里改。只在进入本页、切回本页时查，不在后台轮询。
  useEffect(() => {
    if (OS !== "mac") return;
    const refresh = () => hostAction({ cmd: "refreshAutostart" });
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  const autostartTitle = OS === "win" && !host.userInstall ? t("autostart.service") : t("autostart.user");
  const autostartHint =
    autostart?.note === "notInstalled"
      ? t("autostart.notInstalled")
      : autostart?.note === "needsApproval"
        ? t("autostart.needsApproval")
        : OS === "mac"
          ? t("autostart.macHint")
          : t(host.userInstall ? "autostart.userHint" : "autostart.serviceHint");
  return (
    <>
      <h1 className="page-title">{t("settings.host")}</h1>
      {host.userInstall && (
        <div className="alert">
          <IconInfo size={16} />
          <span className="alert-text">{t("settings.userInstall")}</span>
        </div>
      )}

      {autostart && (
        <Group title={t("settings.startup")}>
          <ToggleRow
            title={autostartTitle}
            desc={autostartHint}
            checked={autostart.on}
            disabled={!autostart.enabled}
            onChange={(on) => hostAction({ cmd: "setAutostart", on })}
          />
        </Group>
      )}

      {(host.viewOnly != null || host.lockOnEnd !== null || host.remoteTerminal !== null || host.waylandMode || host.usbKeyboardMouse != null || host.virtualDisplayGpu != null || host.preventSleep !== null || awdl) && (
        <Group title={t("settings.remote")}>
          {host.viewOnly != null && <AccessToggle viewOnly={host.viewOnly} />}
          {host.lockOnEnd !== null && (
            <ToggleRow
              title={t("lockOnEnd.title")}
              desc={t("lockOnEnd.hint")}
              checked={host.lockOnEnd}
              onChange={(on) => hostAction({ cmd: "setLockOnEnd", on })}
            />
          )}
          {host.remoteTerminal !== null && (
            <ToggleRow
              title={t("remoteTerminal.title")}
              desc={t(host.viewOnly ? "remoteTerminal.viewOnly" : "remoteTerminal.hint")}
              checked={!host.viewOnly && host.remoteTerminal}
              disabled={!!host.viewOnly}
              onChange={(on) => hostAction({ cmd: "setRemoteTerminal", on })}
            />
          )}
          {host.waylandMode && (
            <Row title={t("wayland.title")} desc={<span id={waylandHint}>{t("wayland.hint")}</span>} stack>
              <div className="segmented wrap" role="group" aria-label={t("wayland.title")} aria-describedby={waylandHint}>
                {(["portal", "remember", "wlr"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={host.waylandMode === mode ? "active" : ""}
                    aria-pressed={host.waylandMode === mode}
                    onClick={() => hostAction({ cmd: "setWaylandMode", mode })}
                  >
                    {t(`wayland.${mode}`)}
                  </button>
                ))}
              </div>
            </Row>
          )}
          {host.usbKeyboardMouse != null && (
            <ToggleRow
              title={t("usbKeyboardMouse.title")}
              desc={t("usbKeyboardMouse.hint")}
              checked={host.usbKeyboardMouse}
              waitForHost
              onChange={(on) => hostAction({ cmd: "setUsbKeyboardMouse", on })}
            />
          )}
          {host.virtualDisplayGpu != null && <VirtualDisplayGpuRow value={host.virtualDisplayGpu} />}
          {host.preventSleep !== null && (
            <ToggleRow
              title={t("preventSleep.title")}
              desc={t("preventSleep.hint")}
              checked={host.preventSleep}
              onChange={(on) => hostAction({ cmd: "setPreventSleep", on })}
            />
          )}
          {awdl && (
            <ToggleRow
              title={t("pauseAwdl.title")}
              desc={t("pauseAwdl.hint")}
              checked={awdl.on}
              disabled={awdl.busy}
              onChange={(on) => hostAction({ cmd: "setPauseAwdl", on })}
            >
              {awdl.busy ? (
                <div className="row-status">
                  <span className="spinner tiny" />
                  {t("pauseAwdl.busy")}
                </div>
              ) : awdl.problem ? (
                <div className="row-status warn">
                  <IconWarn size={14} />
                  {t(`pauseAwdl.${awdl.problem}`)}
                  <button className="text-btn" onClick={() => hostAction({ cmd: "repairAwdl" })}>
                    {t("pauseAwdl.repair")}
                  </button>
                </div>
              ) : (
                awdl.paused && <div className="row-status good">{t("pauseAwdl.paused")}</div>
              )}
            </ToggleRow>
          )}
        </Group>
      )}

      {host.privacySettings && (
        <PrivacyGroup
          value={host.privacySettings}
          vdd={host.virtualDisplayGpu != null}
          usbEnabled={host.usbKeyboardMouse !== false}
        />
      )}

      {running && (
        <Group title={t("settings.security")}>
          <Row title={t("host.code")} desc={t("security.codeHint")}>
            {host.code && <span className="row-value mono">{`${host.code.slice(0, 3)} ${host.code.slice(3)}`}</span>}
            <button className="ghost-btn small" disabled={!host.code} onClick={() => store.setConfirm({ kind: "newCode" })}>
              <IconRefresh size={14} />
              {t("common.change")}
            </button>
          </Row>
          <Row title={t("host.pairing")} desc={t("security.pairingHint")}>
            {host.pairing && !host.pairingLocked && <PairingCode value={host.pairing} />}
            <button className="ghost-btn small" onClick={() => hostAction({ cmd: "newPairing" })}>
              <IconRefresh size={14} />
              {t("common.change")}
            </button>
          </Row>
          <Row
            title={t("security.paired")}
            desc={host.paired > 0 ? t("security.pairedCount", { n: host.paired }) : t("security.pairedNone")}
          >
            <button
              className="danger-ghost small"
              disabled={host.paired === 0}
              onClick={() => store.setConfirm({ kind: "forgetPaired", n: host.paired })}
            >
              {t("security.forget")}
            </button>
          </Row>
        </Group>
      )}
    </>
  );
}

/** WebView 在当前用户下解码、缩小并去掉元数据。只把 RGBA8 PNG 交给被控端，不传路径。 */
async function privacyImage(file: File): Promise<string> {
  const png = await localImage(file, "image/png");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(",")[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(png);
  });
}

const PRIVACY_POLICIES = [
  ["disabled", IconShieldOff], ["manual", IconPointer], ["automatic", IconBolt],
] as const;

function PrivacyGroup({ value, vdd, usbEnabled }: {
  value: NonNullable<HostState["privacySettings"]>;
  vdd: boolean;
  usbEnabled: boolean;
}) {
  const t = useT();
  const id = useId();
  const picker = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<number | null>(null);
  const [reading, setReading] = useState(false);
  const [message, setMessage] = useState<MsgKey | null>(null);
  const busy = reading || pending !== null;
  const showMethod = value.saver != null && value.policy !== "disabled";
  useEffect(() => {
    if (pending === null) return;
    if (value.revision !== pending) {
      setPending(null);
      setMessage(value.failed ? "privacySettings.saveFailed" : "privacySettings.saved");
      return;
    }
    const timer = window.setTimeout(() => {
      setPending(null);
      setMessage("privacySettings.saveFailed");
    }, 15000);
    return () => clearTimeout(timer);
  }, [pending, value.revision, value.failed]);
  const save = (change: PrivacyChange) => {
    setMessage(null);
    setPending(value.revision);
    void api.host!.run({ cmd: "setPrivacySettings", change }).catch(() => {
      setPending(null);
      setMessage("privacySettings.saveFailed");
    });
  };
  const choose = async (file: File) => {
    setReading(true);
    setMessage(null);
    try {
      save({ image: await privacyImage(file) });
    } catch {
      setMessage("privacySettings.invalid");
    } finally {
      setReading(false);
    }
  };
  if (value.policy == null && !showMethod) return null;
  const status = busy ? t("privacySettings.saving") : message ? t(message) : showMethod && t("privacySettings.next");
  return (
    <Group title={t("privacy.toggle")} foot={status && <span role="status">{status}</span>}>
      {value.policy != null && (
        <div className="row stack privacy-options">
          <div className="row-desc" id={`${id}-policy-hint`}>{t("privacySettings.policyHint")}</div>
          <LiquidChoices count={PRIVACY_POLICIES.length} index={PRIVACY_POLICIES.findIndex(([policy]) => value.policy === policy)}
            aria-label={t("privacy.toggle")} aria-describedby={`${id}-policy-hint`} aria-busy={busy}>
            {PRIVACY_POLICIES.map(([policy, Icon]) => (
              <label key={policy} htmlFor={`${id}-${policy}`}>
                <input
                  id={`${id}-${policy}`} type="radio" name="privacy_policy" value={policy}
                  checked={value.policy === policy} aria-disabled={busy}
                  aria-describedby={policy === value.policy && policy !== "disabled" ? `${id}-policy-detail` : undefined}
                  onChange={() => { if (!busy) save({ policy }); }}
                />
                <span><Icon size={17} />{t(`privacySettings.${policy}`)}</span>
              </label>
            ))}
          </LiquidChoices>
          {value.policy !== "disabled" && (
            <div className="row-desc" id={`${id}-policy-detail`}>{t(`privacySettings.${value.policy}Hint`)}</div>
          )}
        </div>
      )}
      {showMethod && (
        <div className="row stack privacy-options">
          <div className="row-title" id={`${id}-method`}>{t("privacySettings.title")}</div>
          <LiquidChoices count={2} index={value.saver ? 0 : 1} aria-labelledby={`${id}-method`}
            aria-describedby={`${id}-hint`} aria-busy={busy}>
            {[true, false].map((saver) => (
              <label key={String(saver)} htmlFor={`${id}-${saver}`}>
                <input
                  id={`${id}-${saver}`} type="radio" name="privacy_saver" value={String(saver)} checked={value.saver === saver}
                  aria-disabled={busy} onChange={() => { if (!busy) save({ saver }); }}
                />
                <span>
                  {saver ? <IconImage size={17} /> : <IconMonitor size={17} />}
                  {t(saver ? "privacySettings.saver" : "privacySettings.isolate")}
                </span>
              </label>
            ))}
          </LiquidChoices>
          <div className="row-desc" id={`${id}-hint`}>
            {t(value.saver ? "privacySettings.saverHint" : vdd ? "privacySettings.isolateHint" : "privacySettings.noDriver")}
          </div>
        </div>
      )}
      {showMethod && value.saver && value.saverUsb != null && (
        <div className={`row ${usbEnabled ? "" : "disabled"}`}>
          <div className="row-text">
            <label className="row-title" htmlFor={`${id}-saver-usb`}>{t("privacySettings.saverUsb")}</label>
            <div className="row-desc" id={`${id}-usb-hint`}>
              {t(usbEnabled ? "privacySettings.saverUsbHint" : "privacySettings.saverUsbDisabled")}
            </div>
          </div>
          <input
            id={`${id}-saver-usb`} type="checkbox" name="privacy_saver_usb" className="switch" role="switch"
            checked={value.saverUsb} aria-describedby={`${id}-usb-hint`}
            disabled={!usbEnabled} aria-disabled={busy || !usbEnabled}
            onChange={(e) => { if (!busy) save({ saverUsb: e.target.checked }); }}
          />
        </div>
      )}
      {showMethod && value.saver && (
        <Row title={t(value.image ? "privacySettings.custom" : "privacySettings.black")}>
          <input
            ref={picker} hidden type="file" accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void choose(file);
            }}
          />
          <button type="button" className="ghost-btn small" disabled={busy} onClick={() => picker.current?.click()}>
            <IconImage size={15} />{t("privacySettings.choose")}
          </button>
          {value.image && (
            <button type="button" className="ghost-btn small" disabled={busy} onClick={() => save({ image: null })}>
              {t("privacySettings.clear")}
            </button>
          )}
        </Row>
      )}
    </Group>
  );
}

/** 选项来自本机 DXGI，已保存的值以被控端回报的为准（为所有用户安装时由服务写配置）。 */
function VirtualDisplayGpuRow({ value }: { value: string }) {
  const t = useT();
  const id = useId();
  const [list, setList] = useState<string[] | "failed" | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const saving = useRef<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  useEffect(() => {
    if (list !== null) return;
    let current = true;
    void api.host!.virtualDisplayGpus().then(
      (names) => {
        if (current) setList(names);
      },
      () => {
        if (current) setList("failed");
      },
    );
    return () => {
      current = false;
    };
  }, [list]);

  // 方向键连续选择时不禁用下拉框（会丢焦点）。上次保存确认后只发最后一次选择。
  useEffect(() => {
    if (pending === null) return;
    if (saving.current === value) saving.current = null;
    if (saving.current === null) {
      if (pending === value) {
        setPending(null);
        return;
      }
      saving.current = pending;
      hostAction({ cmd: "setVirtualDisplayGpu", gpu: pending });
    }
    const timer = window.setTimeout(() => {
      saving.current = null;
      setPending(null);
      setSaveFailed(true);
    }, 5000);
    return () => clearTimeout(timer);
  }, [pending, value]);

  // 手写配置可能大小写不同；显卡拔掉时也保留原选择，不能误显示为“自动”。
  const names = Array.isArray(list) ? list : [];
  const selected = pending ?? value;
  const key = selected.trim().toLowerCase();
  const match = ["", "default", ...names].find((name) => name.trim().toLowerCase() === key);
  let warning: MsgKey | null = null;
  if (saveFailed) warning = "displayGpu.saveFailed";
  else if (list === "failed") warning = "displayGpu.loadFailed";
  else if (list && match === undefined) warning = "displayGpu.missing";
  return (
    <div className="row stack">
      <div className="row-text">
        <label className="row-title" htmlFor={id}>
          {t("displayGpu.title")}
        </label>
        <div className="row-desc" id={`${id}-hint`}>
          {t("displayGpu.hint")}
        </div>
        <div id={`${id}-status`} role="status">
          {warning && (
            <div className="row-status warn">
              <IconWarn size={14} />
              {t(warning)}
            </div>
          )}
        </div>
      </div>
      <div className="row-control">
        <GlassSelect
          icon={IconCpu}
          id={id}
          name="virtual_display_gpu"
          aria-describedby={`${id}-hint ${id}-status`}
          value={match ?? selected}
          disabled={list === null}
          aria-busy={pending !== null}
          onChange={(e) => {
            setSaveFailed(false);
            setPending(e.target.value);
          }}
        >
          <option value="">{t("displayGpu.auto")}</option>
          <option value="default">{t("displayGpu.default")}</option>
          {match === undefined && <option value={selected} disabled>{selected}</option>}
          {names.map((name) => (
            <option key={name} value={name}>{name}</option>
          ))}
        </GlassSelect>
        <button
          type="button"
          className="icon-btn refresh-gpu"
          aria-label={t("displayGpu.refresh")}
          title={t("displayGpu.refresh")}
          disabled={list === null || pending !== null}
          onClick={() => {
            setList(null);
            setSaveFailed(false);
          }}
        >
          {list === null || pending !== null ? <span className="spinner tiny" /> : <IconRefresh size={18} />}
        </button>
      </div>
    </div>
  );
}

// ───────────────────────── 服务器 ─────────────────────────

function ServerPage() {
  const t = useT();
  const servers = useStore((s) => s.servers);
  const selected = useStore((s) => s.selectedServer);
  const sessions = useStore((s) => s.sessions);
  const busy = useStore((s) => s.draft.busy || s.savingServers);
  const app = useStore((s) => s.app);
  // null：列表；""：添加；其他：编辑该地址。
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <>
      <h1 className="page-title">{t("settings.server")}</h1>
      <Group
        title={t("server.title")}
        foot={
          <>
            {t("server.hint")}
            <span className="block">{t("server.multiHint")}</span>
          </>
        }
      >
        {app && servers.map((r, index) => {
          const status = serverStatus(r);
          const tone = status === "connected" ? "good" : status === "connecting" ? "warn" : "bad";
          const inUse = sessions.some((s) => s.server === r.server);
          const pinned = index === 0 ? app.pinned : !!r.fingerprint;
          return (
            <Row key={r.server}
              title={index === 0 && api.serverSettings ? t("server.primary") : r.name || t("server.address")}
              desc={<>
                <span className="mono">{r.server}</span>
                {!pinned && <span className="badge warn" title={t("server.unpinnedHint")}>{t("server.unpinned")}</span>}
                {r.problem && <span className="block field-error">{problemText(r.problem)} · {t(r.status.state === "connecting" ? "server.retrying" : "server.retryLater")}</span>}
                {api.serverSettings && inUse && <span className="block">{t("server.inUse")}</span>}
              </>}>
              {r.link && <span className={`status-pill ${tone} ${r.status.state === "connecting" ? "trying" : ""}`}>
                <span className="dot" />{t(`server.short.${status}`)}
              </span>}
              {servers.length > 1 && (r.server === selected
                ? <span className="badge">{t("server.selected")}</span>
                : <button className="ghost-btn small" disabled={busy || editing !== null}
                    onClick={() => store.selectServer(r.server)}>{t("server.select")}</button>)}
              {api.serverSettings && <button className="ghost-btn small" disabled={inUse || busy || editing !== null}
                onClick={() => setEditing(r.server)}>{t("server.edit")}</button>}
            </Row>
          );
        })}
        {app && api.serverSettings && (editing !== null ? (
          <div className="row stack">
            <ServerForm original={editing} onCancel={() => setEditing(null)} onSaved={(cfg, select) => {
              store.configureServers(app, cfg, select);
              setEditing(null);
            }} />
          </div>
        ) : (
          <div className="row">
            <button className="ghost-btn small" disabled={busy || servers.length > 16}
              onClick={() => setEditing("")}>{t("server.add")}</button>
          </div>
        ))}
      </Group>
      <Group foot={t("route.apply")}>
        <RoutePreference />
      </Group>
    </>
  );
}

/** 主服务器和附加服务器共用校验与证书编辑。打开时重新读取首次信任的指纹。 */
function ServerForm({ original, onCancel, onSaved }: {
  original: string; onCancel: () => void; onSaved: (cfg: ServerConfig, select?: string) => void;
}) {
  const t = useT();
  const settings = api.serverSettings!;
  const [cfg, setCfg] = useState<ServerConfig | null>(null);
  const [name, setName] = useState("");
  const [removing, setRemoving] = useState(false);
  const [address, setAddress] = useState("");
  const [fingerprint, setFingerprint] = useState("");
  const busy = useStore((s) => s.savingServers);
  const [error, setError] = useState<Problem | null>(null);
  const addressId = useId();
  const fpId = useId();
  const nameId = useId();

  useEffect(() => {
    let live = true;
    settings.get().then(
      (c) => {
        if (!live) return;
        const existing = c.relays.find((r) => r.server === original);
        if (original && original !== c.server && !existing) {
          setError({ kind: "failed", detail: t("server.notFound") });
          return;
        }
        setCfg(c);
        setName(existing?.name ?? "");
        setAddress(original);
        setFingerprint(existing?.fingerprint ?? (original === c.server ? c.fingerprint : ""));
      },
      (e) => live && setError(toProblem(e)),
    );
    return () => {
      live = false;
    };
  }, [settings, original, t]);

  if (!cfg) {
    return error ? (
      <div className="alert bad" role="alert">
        <IconWarn size={16} />
        <span className="alert-text">{problemText(error)}</span>
        <button type="button" className="ghost-btn small" onClick={onCancel}>{t("confirm.cancel")}</button>
      </div>
    ) : (
      <div className="loading">
        <span className="spinner tiny" />
      </div>
    );
  }

  const primary = original === cfg.server;
  const previous = primary ? { ...cfg, name: "" } : cfg.relays.find((r) => r.server === original);
  const server = address.trim();
  const duplicate = [cfg, ...cfg.relays].some((r) => r.server !== original && r.server.toLowerCase() === server.toLowerCase());
  const addressOk = validServer(address) && !duplicate;
  const fp = normalizeFingerprint(fingerprint);
  const changed = server !== original || fp !== previous?.fingerprint || name.trim() !== previous?.name;
  const isDefault = server === cfg.defaultServer && fp === cfg.defaultFingerprint;
  // 没有固定指纹、还是这个服务器时，给看第一次连接时记住的证书（可以和服务器日志对一下，一键固定）
  const remembered = !fp && server === original ? previous?.remembered : null;
  const canSave = addressOk && fp !== null && changed && !busy;

  const save = async (remove = false) => {
    if (store.get().savingServers || (!remove && !canSave)) return;
    store.setSavingServers(true);
    setError(null);
    try {
      if (remove) {
        onSaved(await settings.setRelays(cfg.relays.filter((r) => r.server !== original)));
      } else if (fp !== null && primary) {
        onSaved(await settings.set(server, fp));
      } else if (fp !== null) {
        const entry: Relay = { server, name: name.trim(), fingerprint: fp };
        const list = original ? cfg.relays.map((r) => r.server === original ? entry : r) : [...cfg.relays, entry];
        const select = !original || store.get().selectedServer === original;
        onSaved(await settings.setRelays(list), select ? server : undefined);
      }
    } catch (e) {
      setError(toProblem(e));
    } finally {
      store.setSavingServers(false);
    }
  };

  return (
    <form
      className="form"
      method="post"
      aria-label={t(original ? "server.edit" : "server.add")}
      onSubmit={(e) => {
        e.preventDefault();
        if (!removing) void save();
      }}
    >
      <h3 className="row-title">{t(primary ? "server.primary" : original ? "server.editExtra" : "server.add")}</h3>
      {!primary && <div className="field">
        <label className="field-label" htmlFor={nameId}>{t("server.name")}</label>
        <input id={nameId} name="name" className="text-input" value={name} maxLength={60}
          autoComplete="off" autoFocus disabled={busy} onChange={(e) => setName(e.target.value)} />
      </div>}
      <div className="field">
        <label className="field-label" htmlFor={addressId}>
          {t("server.address")}
        </label>
        <input
          id={addressId}
          name="server"
          required
          maxLength={512}
          aria-invalid={!!address.trim() && !addressOk}
          aria-describedby={address.trim() && !addressOk ? `${addressId}-error` : undefined}
          className={`text-input mono ${address.trim() && !addressOk ? "invalid" : ""}`}
          value={address}
          placeholder={cfg.defaultServer}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          autoFocus={primary}
          disabled={busy}
          onChange={(e) => setAddress(e.target.value)}
        />
        {address.trim() && !addressOk && <div id={`${addressId}-error`} className="field-error">{t(duplicate ? "server.duplicate" : "server.invalidAddress")}</div>}
      </div>

      <div className="field">
        <label className="field-label" htmlFor={fpId}>
          <span>
            {t("server.fingerprint")} <span className="field-optional">{t("server.optional")}</span>
          </span>
        </label>
        <textarea
          id={fpId}
          name="fingerprint"
          aria-invalid={fp === null}
          aria-describedby={`${fpId}-hint`}
          className={`text-input mono ${fp === null ? "invalid" : ""}`}
          rows={2}
          value={fingerprint}
          placeholder={t("server.fingerprintPlaceholder")}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          disabled={busy}
          onChange={(e) => setFingerprint(e.target.value)}
          // 指纹里没有换行：回车和地址栏一样是保存
          onKeyDown={(e) => {
            if (!removing && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
              e.preventDefault();
              void save();
            }
          }}
        />
        {fp === null ? (
          <div id={`${fpId}-hint`} className="field-error">{t("server.invalidFingerprint")}</div>
        ) : (
          <div id={`${fpId}-hint`} className="field-hint">{t(fp ? "server.pinnedHint" : "server.unpinnedEditHint")}</div>
        )}
        {remembered && (
          <div className="remembered">
            <div className="remembered-head">
              <span>{t("server.remembered")}</span>
              <button type="button" className="text-btn" disabled={busy} onClick={() => setFingerprint(remembered)}>
                {t("server.pinRemembered")}
              </button>
            </div>
            <div className="mono">{remembered}</div>
          </div>
        )}
      </div>

      {primary && <div className="field-hint">{t("server.applyHint")}</div>}
      {removing && <div className="alert warn" role="alert">{t("server.removeHint", { server: original })}</div>}

      {error && (
        <div className="alert bad" role="alert">
          <IconWarn size={16} />
          <span className="alert-text">{problemText(error)}</span>
        </div>
      )}

      <div className="form-actions">
        {primary && !isDefault && (
          <button
            type="button"
            className="text-btn"
            title={t("server.useDefaultHint")}
            disabled={busy}
            onClick={() => {
              setAddress(cfg.defaultServer);
              setFingerprint(cfg.defaultFingerprint);
            }}
          >
            {t("server.useDefault")}
          </button>
        )}
        {!primary && original && !removing && <button type="button" className="danger-ghost" disabled={busy}
          onClick={() => setRemoving(true)}>{t("server.remove")}</button>}
        <span className="spacer" />
        <button type="button" className="ghost-btn" disabled={busy} onClick={() => removing ? setRemoving(false) : onCancel()}>
          {t("confirm.cancel")}
        </button>
        {removing ? <button type="button" className="danger-btn" disabled={busy}
          onClick={() => void save(true)}>{t("server.remove")}</button> : <button type="submit" className="primary-btn" disabled={!canSave}>
          {busy && <span className="spinner tiny" />}
          {t("server.save")}
        </button>}
      </div>
    </form>
  );
}

// ───────────────────────── 更新 ─────────────────────────

/**
 * 自建更新：版本清单和安装包都在自己的 account-api 上（见 account-api/releases.js）。
 * 自动检查开不开、间隔多久、最低版本多少，全由后台「更新策略」决定；这里只是显示和手动操作。
 */
function UpdatesPage() {
  const t = useT();
  const app = useStore((s) => s.app);
  const u = useUpdate();
  const base = baseUrl();
  const busy = u.phase === "checking" || u.phase === "downloading";
  const pct = u.progress && u.progress.total > 0 ? Math.min(100, Math.floor((u.progress.received * 100) / u.progress.total)) : 0;
  const ignoredThis = !!u.release && u.release.version === u.ignored;

  const status =
    u.phase === "checking"
      ? t("update.checking")
      : u.phase === "downloading" && u.release
        ? t("update.downloading", { version: u.release.version, pct: String(pct) })
        : u.phase === "downloaded"
          ? t("update.downloaded")
          : u.phase === "failed"
            ? (u.error ?? t("update.failedCheck", { reason: u.error ?? "" }))
            : u.phase === "available" && u.release
              ? t("update.available", { version: u.release.version })
              : u.phase === "uptodate"
                ? t("update.upToDate")
                : t("update.idle");

  return (
    <>
      <h1 className="page-title">{t("settings.updates")}</h1>

      <Group title={t("settings.about")}>
        <Row title={t("update.current")}>
          <span className="row-value">v{app?.version ?? "—"}</span>
        </Row>
        <Row title={t("update.source")} desc={base || t("update.noSource")}>
          <span className="row-value ellipsis" title={base}>{base || "—"}</span>
        </Row>
      </Group>

      <Group title={t("update.policy")} foot={t("update.policyNote")}>
        <Row title={t("update.autoOn")}>
          <span className="row-value">{u.policy ? (u.policy.auto_check ? t("update.on") : t("update.autoOff")) : "—"}</span>
        </Row>
        <Row title={t("update.minVersion")}>
          <span className="row-value">{u.policy?.min_version ? `v${u.policy.min_version}` : t("update.none")}</span>
        </Row>
      </Group>

      <Group>
        <Row title={t("update.check")} desc={status}>
          <button className="primary-btn" disabled={busy || !api.updates} onClick={() => void checkNow()}>
            {u.phase === "checking" && <span className="spinner tiny" />}
            <span>{u.phase === "checking" ? t("update.checking") : t("update.check")}</span>
          </button>
        </Row>

        {u.release && (
          <Row title={t("update.notes")} stack>
            <div className="row-desc" style={{ whiteSpace: "pre-wrap" }}>{u.release.notes || "—"}</div>
            <div className="row-desc">
              {t("update.available", { version: u.release.version })} · {formatBytes(u.release.size)}
              {u.release.mandatory && <span className="badge warn" style={{ marginLeft: 8 }}>{t("update.mandatory")}</span>}
            </div>
            {ignoredThis && (
              <div className="row-desc">
                {t("update.ignored", { version: u.release.version })}
                <button className="text-btn" style={{ marginLeft: 8 }} onClick={() => clearIgnored()}>
                  {t("update.unignore")}
                </button>
              </div>
            )}
            {u.phase === "downloading" && u.progress && (
              <div className="progress" style={{ marginTop: 8 }}>
                <div style={{ width: `${pct}%` }} />
              </div>
            )}
            <div className="row" style={{ gap: 8, marginTop: 10 }}>
              {u.phase !== "downloaded" ? (
                <button className="primary-btn" disabled={u.phase === "downloading"} onClick={() => void downloadNow()}>
                  {t("update.download")}
                </button>
              ) : (
                <button className="primary-btn" onClick={() => void installNow()}>
                  {t("update.install")}
                </button>
              )}
              {(u.phase === "failed" || u.phase === "downloaded") && (
                <button className="ghost-btn" onClick={() => void checkNow()}>
                  {t("update.retry")}
                </button>
              )}
            </div>
            <div className="row-desc">{t("update.installHint")}</div>
          </Row>
        )}
      </Group>
    </>
  );
}

/** 1048576 → "1.0 MB" */
function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

// ───────────────────────── 关于 ─────────────────────────

const PROJECT_URL = "https://github.com/sqlpxc/airhand";

function AboutPage() {
  const t = useT();
  const app = useStore((s) => s.app);
  const host = useStore((s) => s.host);
  return (
    <>
      <h1 className="page-title">{t("settings.about")}</h1>
      <div className="about-head">
        <Logo size={52} />
        <div>
          <div className="about-name">Airhand</div>
          <div className="row-desc">{t("about.tagline")}</div>
          <div className="row-desc">{t("about.desktop", { version: app?.version ?? "—" })}</div>
        </div>
      </div>

      <Group>
        <Row
          title="GitHub"
          desc={
            <a className="text-btn" href={PROJECT_URL} target="_blank" rel="noopener noreferrer">
              {PROJECT_URL}
            </a>
          }
        >
          <CopyButton text={PROJECT_URL} />
        </Row>
      </Group>

      {/* 设置、本机的控制码、我的设备都在这个文件里 */}
      {app?.configPath && (
        <Group title={t("menu.config")} foot={t("menu.configHint")}>
          <div className="row">
            <div className="row-text">
              <div className="path">{breakablePath(app.configPath)}</div>
            </div>
            <div className="row-control">
              <CopyButton text={app.configPath} />
            </div>
          </div>
        </Group>
      )}

      <Group title={t("menu.shortcuts")} foot={t("menu.shortcutsHint")}>
        <div className="row">
          <div className="keys-grid">
            <Keys keys={["Ctrl", "T"]}>{t("shortcut.newTab")}</Keys>
            <Keys keys={["Ctrl", "W"]}>{t("shortcut.closeTab")}</Keys>
            <Keys keys={["Ctrl", "Tab"]}>{t("shortcut.nextTab")}</Keys>
            <Keys keys={["Ctrl", "1~9"]}>{t("shortcut.nthTab")}</Keys>
            <Keys keys={["Ctrl", "Shift", "T"]}>{t("shortcut.reopen")}</Keys>
            <Keys keys={["Ctrl", ","]}>{t("shortcut.settings")}</Keys>
          </div>
        </div>
      </Group>

      {api.host && (
        <Group>
          {host?.canUninstall && (
            <Row
              title={
                <span className="row-title-icon">
                  <IconTrash size={15} />
                  {t("about.uninstall")}
                </span>
              }
              desc={t("about.uninstallHint")}
            >
              <button className="ghost-btn small" onClick={() => hostAction({ cmd: "uninstall" })}>
                {t("about.uninstall")}
              </button>
            </Row>
          )}
          <Row
            title={
              <span className="row-title-icon">
                <IconLogOut size={15} />
                {t("about.quit")}
              </span>
            }
            desc={t("about.quitHint")}
          >
            <button className="danger-ghost small" onClick={() => store.setConfirm({ kind: "quit" })}>
              {t("about.quit")}
            </button>
          </Row>
        </Group>
      )}
    </>
  );
}

/** 长路径只在分隔符后面换行，不把文件名从中间断开 */
function breakablePath(path: string): ReactNode[] {
  return path.split(/(?<=[\\/])/).map((part, i) => (
    <span key={i}>
      {part}
      <wbr />
    </span>
  ));
}

function Keys({ keys, children }: { keys: string[]; children: ReactNode }) {
  return (
    <>
      <span className="keys">
        {keys.map((k) => (
          <kbd key={k}>{k}</kbd>
        ))}
      </span>
      <span>{children}</span>
    </>
  );
}
