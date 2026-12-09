// 账号：登录后显示同一个账号下的设备（account-api，见 lib/account.ts）。
//
// 这是主页上唯一的设备列表——这个 fork 去掉了官方的「我的设备」（本机记录），
// 换台电脑也能看到同样的列表，配对码在连接时才从服务器取。
import { useEffect, useState } from "react";
import { BUILTIN_BASE, baseUrl, type AccountDevice } from "../lib/account";
import {
  connectAccountDevice,
  deleteAccountDevice,
  refreshAccountDevices,
  signIn,
  signOut,
  sortAccountDevices,
  togglePinned,
} from "../lib/actions";
import { fmtCode } from "../lib/devices";
import { useT } from "../lib/i18n";
import { useStore, type AccountState } from "../lib/store";
import { IconLogOut, IconMonitor, IconRefresh } from "./Icons";

export function AccountPanel() {
  const t = useT();
  const acc = useStore((s) => s.account);
  return (
    <section className="devices">
      <div className="section-head">
        <h2 className="section-title">{t("account.devices")}</h2>
        {acc.user && (
          <div className="section-tools">
            <span className="account-user" title={acc.base}>
              {acc.user}
            </span>
            <button
              type="button"
              className="text-btn"
              disabled={acc.busy}
              onClick={() => void refreshAccountDevices()}
            >
              <IconRefresh size={13} /> {t("account.refresh")}
            </button>
            <button type="button" className="text-btn" onClick={() => signOut()}>
              <IconLogOut size={13} /> {t("account.logout")}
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
  // 右键菜单（位置 + 是哪台）和删除确认框
  const [menu, setMenu] = useState<{ x: number; y: number; d: AccountDevice } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AccountDevice | null>(null);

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
              disabled={acc.busy}
              pinned={acc.pinned.includes(d.device_uuid)}
              onMenu={(x, y) => setMenu({ x, y, d })}
            />
          ))}
        </div>
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          pinned={acc.pinned.includes(menu.d.device_uuid)}
          onClose={() => setMenu(null)}
          onPin={() => {
            togglePinned(menu.d);
            setMenu(null);
          }}
          onDelete={() => {
            setPendingDelete(menu.d);
            setMenu(null);
          }}
        />
      )}

      {pendingDelete && (
        <ConfirmDelete
          device={pendingDelete}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            const d = pendingDelete;
            setPendingDelete(null);
            void deleteAccountDevice(d);
          }}
        />
      )}
    </>
  );
}

function DeviceRow({
  d,
  disabled,
  pinned,
  onMenu,
}: {
  d: AccountDevice;
  disabled: boolean;
  pinned: boolean;
  onMenu: (x: number, y: number) => void;
}) {
  const t = useT();
  const title = d.device_name?.trim() || fmtCode(d.control_code);
  return (
    <div
      role="button"
      tabIndex={0}
      className={`device-item ${disabled ? "disabled" : ""} ${pinned ? "pinned" : ""}`}
      title={[title, fmtCode(d.control_code)].filter(Boolean).join(" · ")}
      onClick={() => !disabled && void connectAccountDevice(d)}
      onKeyDown={(e) => e.key === "Enter" && !disabled && void connectAccountDevice(d)}
      onContextMenu={(e) => {
        e.preventDefault();
        if (disabled) return;
        onMenu(e.clientX, e.clientY);
      }}
    >
      <span className="avatar">{title.slice(0, 1).toUpperCase()}</span>
      <span className="device-meta">
        <span className="device-name">{title}</span>
        <span className="device-sub">{fmtCode(d.control_code)}</span>
      </span>
      {pinned && <span className="device-pin">{t("account.pinnedTag")}</span>}
      <span className="device-actions">
        <IconMonitor size={14} />
      </span>
    </div>
  );
}

/** 右键菜单：置顶 / 取消置顶、删除。点别处、按 Esc、滚轮都关掉 */
function ContextMenu({
  x,
  y,
  pinned,
  onClose,
  onPin,
  onDelete,
}: {
  x: number;
  y: number;
  pinned: boolean;
  onClose: () => void;
  onPin: () => void;
  onDelete: () => void;
}) {
  const t = useT();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  return (
    <div className="ctx-overlay" onClick={onClose} onContextMenu={(e) => e.preventDefault()}>
      <div
        className="ctx-menu"
        style={{ left: x, top: y }}
        onClick={(e) => e.stopPropagation()}
        role="menu"
      >
        <button type="button" role="menuitem" onClick={onPin}>
          {pinned ? t("account.unpin") : t("account.pin")}
        </button>
        <button type="button" role="menuitem" className="danger" onClick={onDelete}>
          {t("account.delete")}
        </button>
      </div>
    </div>
  );
}

/** 删除前的确认（和右键菜单分开，菜单一关就不可撤销地删太容易误触） */
function ConfirmDelete({
  device,
  onCancel,
  onConfirm,
}: {
  device: AccountDevice;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  const name = device.device_name?.trim() || fmtCode(device.control_code);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
  return (
    <div className="ctx-overlay" onClick={onCancel}>
      <div className="confirm-box" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <h3>{t("account.deleteTitle")}</h3>
        <p>{name}</p>
        <div className="confirm-actions">
          <button type="button" className="text-btn" onClick={onCancel}>
            {t("confirm.cancel")}
          </button>
          <button type="button" className="danger-btn" onClick={onConfirm}>
            {t("account.deleteConfirm")}
          </button>
        </div>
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
