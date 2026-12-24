// 账号：登录后显示同一个账号下的设备（account-api，见 lib/account.ts）。
//
// 这是主页上唯一的设备列表——这个 fork 去掉了官方的「我的设备」（本机记录），
// 换台电脑也能看到同样的列表，配对码在连接时才从服务器取。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BUILTIN_BASE, baseUrl, type AccountDevice } from "../lib/account";
import type { DevicePresence } from "../lib/api";
import {
  connectAccountDevice,
  refreshAccountDevices,
  signIn,
  signOut,
  sortAccountDevices,
  togglePinned,
} from "../lib/actions";
import { fmtCode } from "../lib/devices";
import { useT } from "../lib/i18n";
import { selectedRelay, useStore, type AccountState } from "../lib/store";
import {
  IconAppWindow,
  IconExtension,
  IconEye,
  IconLogOut,
  IconMonitor,
  IconRefresh,
  IconTerminal,
} from "./Icons";

/**
 * 账号设备能开的连接方式，和新建连接页的五个模式一一对应（终端单独一条路，见 openTerminal）。
 * 单击设备 = 远程桌面（老手感不变）；右键或按住不放 = 选别的方式。
 */
const MODES = [
  ["desktop", IconMonitor, "connect.desktop"],
  ["viewOnly", IconEye, "connect.viewOnly"],
  ["extension", IconExtension, "connect.extension"],
  ["application", IconAppWindow, "connect.application"],
  ["terminal", IconTerminal, "connect.terminal"],
] as const;

type ConnectMode = (typeof MODES)[number][0];

/** 长按多久算“要选方式”。太短会和单击撞车，太长像卡住 */
const HOLD_MS = 450;

/**
 * 这台设备能不能开这个方式。`os` 为空是没上报平台的老版本，不限制——
 * 连了不合适会有具体的错误提示，比在列表里凭空藏掉要好排查。
 */
function canUse(os: string | undefined, mode: ConnectMode): boolean {
  if (!os) return true;
  if (mode === "application") return os === "windows";
  if (mode === "extension") return os === "windows" || os === "macos";
  if (mode === "terminal") return os === "windows" || os === "macos" || os === "linux";
  return true;
}

export function AccountPanel() {
  const t = useT();
  const acc = useStore((s) => s.account);
  return (
    <section className="devices">
      <div className="devices-head">
        <div className="devices-heading">
          <h2 className="section-title">{t("account.devices")}</h2>
          {acc.user && (
            <span className="account-chip" title={acc.base || acc.user}>
              {acc.user}
            </span>
          )}
        </div>
        {acc.user && (
          <div className="devices-tools">
            <button
              type="button"
              className="icon-btn"
              title={t("account.refresh")}
              aria-label={t("account.refresh")}
              disabled={acc.busy}
              onClick={() => void refreshAccountDevices()}
            >
              <IconRefresh size={15} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t("account.logout")}
              aria-label={t("account.logout")}
              onClick={() => signOut()}
            >
              <IconLogOut size={15} />
            </button>
          </div>
        )}
      </div>
      {acc.user ? <DeviceList acc={acc} /> : <SignInCard />}
    </section>
  );
}

function SignInCard() {
  const t = useT();
  const busy = useStore((s) => s.account.busy);
  const error = useStore((s) => s.account.error);
  const [user, setUser] = useState("");
  const [pass, setPass] = useState("");
  const [server, setServer] = useState(baseUrl() || BUILTIN_BASE);
  const [local, setLocal] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocal(null);
    try {
      await signIn(user.trim(), pass, server.trim());
    } catch (err) {
      // signIn 已经把错误写进 store；这里只是兜底，避免未处理的 Promise
      setLocal(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <form className="account-signin" onSubmit={submit}>
      <p className="devices-empty">{t("account.signedOut")}</p>
      <div className="account-fields">
        <label>
          <span>{t("account.username")}</span>
          <input value={user} onChange={(e) => setUser(e.target.value)} autoComplete="username" required />
        </label>
        <label>
          <span>{t("account.password")}</span>
          <input
            type="password"
            value={pass}
            onChange={(e) => setPass(e.target.value)}
            autoComplete="current-password"
            required
          />
        </label>
        <label className="wide">
          <span>{t("account.server")}</span>
          <input value={server} onChange={(e) => setServer(e.target.value)} placeholder="http://host:port" required />
        </label>
      </div>
      {error && <p className="account-error">{accountErrorText(error)}</p>}
      {local && !error && <p className="account-error">{local}</p>}
      <button type="submit" className="primary-btn" disabled={busy}>
        {busy ? t("account.signingIn") : t("account.signIn")}
      </button>
    </form>
  );
}

function DeviceList({ acc }: { acc: AccountState }) {
  const t = useT();
  const presence = useAccountPresence();
  // 菜单（位置 + 是哪台）：连接方式 + 置顶 / 取消置顶，删除只在 web 管理端做
  const [menu, setMenu] = useState<{ x: number; y: number; d: AccountDevice } | null>(null);

  if (acc.busy && !acc.loaded) return <p className="devices-empty">{t("account.loading")}</p>;

  // 置顶的排在前面（只在本机生效，见 actions.togglePinned）
  const list = sortAccountDevices(acc.devices, acc.pinned);

  return (
    <>
      {acc.error && <p className="account-error">{accountErrorText(acc.error, true)}</p>}
      {acc.self !== true && typeof acc.self === "string" && (
        <p className="devices-empty small">
          {acc.self === "hostOffline" || acc.self === "notHosting"
            ? t("account.selfNotHosting")
            : acc.self}
        </p>
      )}
      {list.length === 0 ? (
        <p className="devices-empty">{t("account.empty")}</p>
      ) : (
        <div className="device-list">
          {list.map((d) => (
            <DeviceRow
              key={d.device_uuid}
              d={d}
              online={presence.get(d.control_code)}
              disabled={acc.busy}
              pinned={acc.pinned.includes(d.device_uuid)}
              onMenu={(x, y) => setMenu({ x, y, d })}
            />
          ))}
        </div>
      )}

      {menu && (
        <DeviceMenu
          x={menu.x}
          y={menu.y}
          d={menu.d}
          pinned={acc.pinned.includes(menu.d.device_uuid)}
          onClose={() => setMenu(null)}
          onPin={() => {
            togglePinned(menu.d);
            setMenu(null);
          }}
        />
      )}
    </>
  );
}

/** 在线状态来自当前中转服务器的本地重连凭证；没有凭证的账号设备保持未知。 */
function useAccountPresence(): DevicePresence {
  const relay = useStore(selectedRelay);
  const allDevices = useStore((s) => s.devices);
  const savingServers = useStore((s) => s.savingServers);
  const [presence, setPresence] = useState<DevicePresence>(() => new Map());
  useLayoutEffect(() => {
    if (savingServers || !relay.link || !relay.server) {
      setPresence(new Map());
      return;
    }
    return relay.link.watchDevices(relay.server, allDevices, setPresence);
  }, [relay.link, relay.server, allDevices, savingServers]);
  return presence;
}

function DeviceRow({
  d,
  online,
  disabled,
  pinned,
  onMenu,
}: {
  d: AccountDevice;
  online?: boolean;
  disabled: boolean;
  pinned: boolean;
  onMenu: (x: number, y: number) => void;
}) {
  const t = useT();
  const remark = d.remark?.trim() ?? "";
  const name = d.device_name?.trim() || "";
  // 有备注：主标题是备注名，设备名降到副标题；没备注：主标题是设备名，副标题是控制码
  const title = remark || name || fmtCode(d.control_code);
  const sub = remark ? (name || fmtCode(d.control_code)) : fmtCode(d.control_code);
  const presenceLabel = online !== undefined ? t(online ? "devices.online" : "devices.offline") : undefined;

  // 长按 = 选方式。按住期间指针一动（想滚动、拖选）就取消，免得滑一下手指就弹菜单
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  // 菜单刚弹出来的时间：长按松手时浏览器还可能补一个 click，用它把那次“连远程桌面”挡掉
  const openedAt = useRef(0);

  const cancelHold = () => {
    if (hold.current !== null) {
      window.clearTimeout(hold.current.timer);
      hold.current = null;
    }
  };

  const openMenu = (x: number, y: number) => {
    openedAt.current = Date.now();
    onMenu(x, y);
  };

  useEffect(() => cancelHold, []);

  return (
    <div
      role="button"
      tabIndex={0}
      className={`device-item ${disabled ? "disabled" : ""} ${pinned ? "pinned" : ""}`}
      title={[title, presenceLabel, sub].filter(Boolean).join(" · ")}
      onClick={() => {
        // 长按 / 右键刚弹过菜单：紧接着那一下 click 不算“远程桌面”
        if (Date.now() - openedAt.current < 700) return;
        if (!disabled) void connectAccountDevice(d);
      }}
      onKeyDown={(e) => {
        // Shift+Enter / 菜单键：不用鼠标也能选方式
        if ((e.key === "Enter" && e.shiftKey) || e.key === "ContextMenu") {
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          openMenu(r.left + 24, r.bottom);
          return;
        }
        if (e.key === "Enter" && !disabled) void connectAccountDevice(d);
      }}
      onPointerDown={(e) => {
        if (disabled || e.button !== 0) return;
        cancelHold();
        const { clientX, clientY } = e;
        hold.current = {
          timer: window.setTimeout(() => {
            hold.current = null;
            openMenu(clientX, clientY);
          }, HOLD_MS),
          x: clientX,
          y: clientY,
        };
      }}
      onPointerMove={(e) => {
        const h = hold.current;
        if (h && Math.hypot(e.clientX - h.x, e.clientY - h.y) > 8) cancelHold();
      }}
      onPointerUp={cancelHold}
      onPointerLeave={cancelHold}
      onPointerCancel={cancelHold}
      onContextMenu={(e) => {
        e.preventDefault();
        if (disabled) return;
        cancelHold();
        openMenu(e.clientX, e.clientY);
      }}
    >
      <span className="avatar">{title.slice(0, 1).toUpperCase()}</span>
      <span className="device-meta">
        <span className="device-name">{title}</span>
        <span className="device-sub">
          {presenceLabel && (
            <span
              className={`dot ${online ? "online" : "offline"}`}
              role="img"
              aria-label={presenceLabel}
              title={presenceLabel}
            />
          )}
          <span className="ellipsis">{sub}</span>
        </span>
      </span>
      {pinned && <span className="device-pin">{t("account.pinnedTag")}</span>}
      <span className="device-actions">
        <IconMonitor size={15} />
      </span>
    </div>
  );
}

/**
 * 设备菜单：先选连接方式（远程桌面 / 仅观看 / 扩展屏幕 / 远程应用 / 远程终端），
 * 分隔线下面是置顶。点别处、按 Esc 都关掉。
 */
function DeviceMenu({
  x,
  y,
  d,
  pinned,
  onClose,
  onPin,
}: {
  x: number;
  y: number;
  d: AccountDevice;
  pinned: boolean;
  onClose: () => void;
  onPin: () => void;
}) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ x, y });

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const margin = 8;
    const rect = el.getBoundingClientRect();
    setPosition({
      x: Math.max(margin, Math.min(x, window.innerWidth - rect.width - margin)),
      y: Math.max(margin, Math.min(y, window.innerHeight - rect.height - margin)),
    });
  }, [x, y]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  return createPortal(
    <div
      className="ctx-overlay"
      onClick={onClose}
      onContextMenu={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div
        ref={box}
        className="ctx-menu mode-menu"
        style={{ left: position.x, top: position.y }}
        onClick={(e) => e.stopPropagation()}
        role="menu"
        aria-label={t("account.modes")}
      >
        {MODES.map(([mode, Icon, label]) => {
          const ok = canUse(d.os, mode);
          return (
            <button
              key={mode}
              type="button"
              role="menuitem"
              disabled={!ok}
              title={ok ? undefined : t("account.modeUnsupported")}
              onClick={() => {
                onClose();
                void connectAccountDevice(d, mode);
              }}
            >
              <Icon size={15} />
              <span>{t(label)}</span>
            </button>
          );
        })}
        <div className="ctx-sep" role="separator" />
        <button type="button" role="menuitem" onClick={onPin}>
          {pinned ? t("account.unpin") : t("account.pin")}
        </button>
      </div>
    </div>,
    document.body,
  );
}

/**
 * 错误文案。`signedIn`：已经登录着（后台拉列表失败）时 401 是「token 失效」，
 * 不是「账号密码错」，别让用户以为是自己输错了。
 */
function accountErrorText(e: { kind: string; detail: string }, signedIn = false): string {
  const t = useT();
  if (e.kind === "network" || e.kind === "noServer") return t("account.errNetwork");
  if (e.kind === "unauthorized") return t(signedIn ? "account.errExpired" : "account.errAuth");
  return t("account.errServer", { detail: e.detail });
}
