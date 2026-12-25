// 账号：登录后显示同一个账号下的设备（account-api，见 lib/account.ts）。
//
// 这是主页上唯一的设备列表——这个 fork 去掉了官方的「我的设备」（本机记录），
// 换台电脑也能看到同样的列表，配对码在连接时才从服务器取。
import { useLayoutEffect, useState } from "react";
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
  IconPin,
  IconRefresh,
  IconTerminal,
} from "./Icons";

/**
 * 账号设备能开的连接方式，和新建连接页的五个模式一一对应（终端单独一条路，见 openTerminal）。
 * 卡片上半部分点一下是远程桌面，下半部分直接列出这台设备支持的方式。
 */
const MODES = [
  ["desktop", IconMonitor, "connect.desktop", "account.mode.desktop"],
  ["viewOnly", IconEye, "connect.viewOnly", "account.mode.viewOnly"],
  ["extension", IconExtension, "connect.extension", "account.mode.extension"],
  ["application", IconAppWindow, "connect.application", "account.mode.application"],
  ["terminal", IconTerminal, "connect.terminal", "account.mode.terminal"],
] as const;

type ConnectMode = (typeof MODES)[number][0];

/**
 * 这台设备能不能开这个方式。`os` 为空是没上报平台的老版本，先全部显示；
 * 不支持的方式隐藏，避免一排按钮里大半是灰的。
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
            />
          ))}
        </div>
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
}: {
  d: AccountDevice;
  online?: boolean;
  disabled: boolean;
  pinned: boolean;
}) {
  const t = useT();
  const remark = d.remark?.trim() ?? "";
  const name = d.device_name?.trim() || "";
  // 有备注：主标题是备注名，设备名降到副标题；没备注：主标题是设备名，副标题是控制码
  const title = remark || name || fmtCode(d.control_code);
  const sub = remark ? (name || fmtCode(d.control_code)) : fmtCode(d.control_code);
  const presenceLabel = online !== undefined ? t(online ? "devices.online" : "devices.offline") : undefined;
  const modes = MODES.filter(([mode]) => canUse(d.os, mode));

  return (
    <div
      className={`account-device-card ${disabled ? "disabled" : ""} ${pinned ? "pinned" : ""}`}
      title={[title, presenceLabel, sub].filter(Boolean).join(" · ")}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button
        type="button"
        className="account-device-main"
        disabled={disabled}
        onClick={() => void connectAccountDevice(d)}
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
      </button>
      <button
        type="button"
        className={`account-device-pin ${pinned ? "on" : ""}`}
        title={pinned ? t("account.unpin") : t("account.pin")}
        aria-label={pinned ? t("account.unpin") : t("account.pin")}
        aria-pressed={pinned}
        onClick={() => togglePinned(d)}
      >
        <IconPin size={15} />
      </button>
      <div className="account-device-actions" role="group" aria-label={t("account.modes")}>
        {modes.map(([mode, Icon, label, shortLabel]) => (
          <button
            key={mode}
            type="button"
            className="account-device-action"
            disabled={disabled}
            title={t(label)}
            aria-label={`${t(label)} · ${title}`}
            onClick={() => void connectAccountDevice(d, mode)}
          >
            <Icon size={14} />
            <span>{t(shortLabel)}</span>
          </button>
        ))}
      </div>
    </div>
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
