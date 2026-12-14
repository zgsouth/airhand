// 更新相关的两个弹窗（只有桌面版）：
//
// * UpdatePrompt：自动检查发现新版 → 弹一次，可以「稍后」或「忽略此版本」；
//   忽略之后同一个版本不再弹（设置里照样能手动更新），出了更新的版本会重新弹。
// * ForceUpdateGate：当前版本低于后台设的最低版本 → 挡住整个界面，只能更新或退出。
import { useEffect, useRef } from "react";
import { quitApp } from "../lib/actions";
import { useT } from "../lib/i18n";
import { dismissPrompt, downloadNow, getUpdate, ignoreThisVersion, installNow, useUpdate } from "../lib/update";
import { IconDownload } from "./Icons";

/** 下载（如果还没下）然后交给系统安装 */
async function updateAndInstall() {
  const st = getUpdate();
  if (!st.file) {
    await downloadNow();
    if (!getUpdate().file) return;
  }
  await installNow();
}

function size(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function Progress({ done, total }: { done: number; total: number }) {
  const pct = total > 0 ? Math.min(100, Math.floor((done * 100) / total)) : 0;
  return (
    <div className="progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div style={{ width: `${pct}%` }} />
    </div>
  );
}

/** 自动检查发现新版：弹一次，可以忽略这个版本 */
export function UpdatePrompt() {
  const t = useT();
  const u = useUpdate();
  const ref = useRef<HTMLDialogElement>(null);
  const open = u.prompt && !u.force && !!u.release;

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    else if (!open && d.open) d.close();
  }, [open]);

  const busy = u.phase === "downloading";
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby="update-title"
      {...({ closedby: "any" } as object)}
      onClose={() => dismissPrompt()}
      data-tauri-drag-region="false"
    >
      {u.release && (
        <>
          <div className="dialog-icon">
            <IconDownload size={20} />
          </div>
          <h1 id="update-title" className="dialog-title">
            {t("update.available", { version: u.release.version })}
          </h1>
          <div className="dialog-body">
            <p style={{ margin: "0 0 8px" }}>
              {size(u.release.size)}
              {u.release.mandatory && <span className="badge warn" style={{ marginLeft: 8 }}>{t("update.mandatory")}</span>}
            </p>
            {u.release.notes && (
              <p style={{ margin: "0 0 10px", whiteSpace: "pre-wrap", maxHeight: 180, overflow: "auto" }}>
                {u.release.notes}
              </p>
            )}
            {busy && u.progress && (
              <>
                <Progress done={u.progress.received} total={u.progress.total} />
                <p className="dialog-hint" style={{ marginTop: 6 }}>
                  {t("update.downloading", {
                    version: u.release.version,
                    pct: String(u.progress.total > 0 ? Math.floor((u.progress.received * 100) / u.progress.total) : 0),
                  })}
                </p>
              </>
            )}
            {u.error && <p className="dialog-hint bad">{u.error}</p>}
          </div>
          <div className="dialog-actions">
            <button className="ghost-btn" disabled={busy} onClick={() => ignoreThisVersion()}>
              {t("update.ignore")}
            </button>
            <button className="ghost-btn" disabled={busy} onClick={() => dismissPrompt()}>
              {t("update.later")}
            </button>
            <button className="primary-btn" disabled={busy} onClick={() => void updateAndInstall()}>
              {busy && <span className="spinner tiny" />}
              <span>{busy ? t("update.downloading", { version: u.release.version, pct: "…" }) : t("update.install")}</span>
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}

/** 低于后台设的最低版本：挡住整个界面，只能更新或退出 */
export function ForceUpdateGate() {
  const t = useT();
  const u = useUpdate();
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (u.force && !d.open) d.showModal();
    else if (!u.force && d.open) d.close();
  }, [u.force]);

  const busy = u.phase === "downloading";
  return (
    <dialog
      ref={ref}
      className="dialog force-update"
      aria-labelledby="force-update-title"
      // 不能 Esc、不能点外面关掉
      onCancel={(e) => e.preventDefault()}
      data-tauri-drag-region="false"
    >
      <div className="dialog-icon danger">
        <IconDownload size={20} />
      </div>
      <h1 id="force-update-title" className="dialog-title">
        {t("update.forceTitle")}
      </h1>
      <div className="dialog-body">
        <p style={{ margin: "0 0 8px" }}>
          {t("update.forceBody", { min: u.policy?.min_version || "", current: u.release?.version || "" })}
        </p>
        {u.release?.notes && (
          <p style={{ margin: "0 0 10px", whiteSpace: "pre-wrap", maxHeight: 180, overflow: "auto" }}>{u.release.notes}</p>
        )}
        {busy && u.progress && <Progress done={u.progress.received} total={u.progress.total} />}
        {u.error && <p className="dialog-hint bad">{u.error}</p>}
      </div>
      <div className="dialog-actions">
        <button className="ghost-btn" disabled={busy} onClick={() => void quitApp()}>
          {t("update.quit")}
        </button>
        <button className="primary-btn" disabled={busy} onClick={() => void updateAndInstall()}>
          {busy && <span className="spinner tiny" />}
          <span>{busy ? t("update.downloading", { version: u.release?.version ?? "", pct: "…" }) : t("update.install")}</span>
        </button>
      </div>
    </dialog>
  );
}
