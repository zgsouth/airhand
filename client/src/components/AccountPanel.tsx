// 账号：登录后显示同一个账号下的设备（account-api，见 lib/account.ts）。
//
// 这是主页上唯一的设备列表——这个 fork 去掉了官方的「我的设备」（本机记录），
// 换台电脑也能看到同样的列表，配对码在连接时才从服务器取。
import { useState } from "react";
import { BUILTIN_BASE, baseUrl, type AccountDevice } from "../lib/account";
import {
  connectAccountDevice,
  deleteAccountDevice,
  refreshAccountDevices,
  signIn,
  signOut,
} from "../lib/actions";
import { fmtCode } from "../lib/devices";
import { useT } from "../lib/i18n";
import { useStore, type AccountState } from "../lib/store";
import { IconClose, IconLogOut, IconMonitor, IconRefresh } from "./Icons";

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
  if (acc.busy && !acc.loaded) return <p className="devices-empty">{t("account.loading")}</p>;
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
      {acc.devices.length === 0 ? (
        <p className="devices-empty">{t("account.empty")}</p>
      ) : (
        <div className="device-list">
          {acc.devices.map((d) => (
            <DeviceRow key={d.device_uuid} d={d} disabled={acc.busy} />
          ))}
        </div>
      )}
    </>
  );
}

function DeviceRow({ d, disabled }: { d: AccountDevice; disabled: boolean }) {
  const t = useT();
  const title = d.device_name?.trim() || fmtCode(d.control_code);
  // 删除要点两下：第一下把按钮变成「确认？」，3 秒内再点才真删
  const [confirming, setConfirming] = useState(false);
  const askDelete = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (disabled) return;
    if (!confirming) {
      setConfirming(true);
      globalThis.setTimeout(() => setConfirming(false), 3000);
      return;
    }
    setConfirming(false);
    void deleteAccountDevice(d);
  };
  return (
    <div
      role="button"
      tabIndex={0}
      className={`device-item ${disabled ? "disabled" : ""}`}
      title={[title, fmtCode(d.control_code)].filter(Boolean).join(" · ")}
      onClick={() => !disabled && void connectAccountDevice(d)}
      onKeyDown={(e) => e.key === "Enter" && !disabled && void connectAccountDevice(d)}
    >
      <span className="avatar">{title.slice(0, 1).toUpperCase()}</span>
      <span className="device-meta">
        <span className="device-name">{title}</span>
        <span className="device-sub">{fmtCode(d.control_code)}</span>
      </span>
      <span className="device-actions">
        <IconMonitor size={14} />
        <button
          type="button"
          className={`device-del ${confirming ? "confirming" : ""}`}
          disabled={disabled}
          title={t("account.delete")}
          aria-label={t("account.delete")}
          onClick={askDelete}
        >
          {confirming ? t("account.deleteConfirm") : <IconClose size={12} />}
        </button>
      </span>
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
