import { Download, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { Modal } from "./dialogs";
import { checkUpdate, errorMessage, installUpdate } from "./native";
import type { UpdateStatus, UpdateTransfer } from "./native";

export function UpdateDialog({ initial, onClose }: { initial: UpdateStatus | null; onClose: () => void }) {
  const [status, setStatus] = useState(initial);
  const [checking, setChecking] = useState(!initial);
  const [installing, setInstalling] = useState(false);
  const [transfer, setTransfer] = useState<UpdateTransfer | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function check() {
    setChecking(true);
    setError("");
    setMessage("");
    try {
      setStatus(await checkUpdate());
    } catch (reason) {
      setStatus(null);
      setError(errorMessage(reason));
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => { if (!initial) void check(); }, [initial]);

  async function install() {
    if (!status?.available || installing) return;
    setInstalling(true);
    setTransfer(null);
    setError("");
    setMessage("");
    try {
      const result = await installUpdate(status.available.version, setTransfer);
      setMessage(result === "permissionRequired"
        ? "在系统设置中允许 RawAudio 安装应用，返回后再次点击下载并安装。"
        : "已打开系统安装器，请完成安装。");
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setInstalling(false);
    }
  }

  const available = status?.available;
  return <Modal title="检查更新" icon={<RefreshCw size={21} />} locked={installing} onClose={onClose}>
    {status && <p>当前版本 {status.currentVersion}</p>}
    {checking && <p role="status">正在检查 GitHub Releases…</p>}
    {!checking && status && !available && <p role="status">当前已是最新版本。</p>}
    {!checking && available && <div className="update-release">
      <strong>可更新至 {available.version}</strong>
      {available.notes && <p>{available.notes}</p>}
    </div>}
    {installing && <div className="update-progress">
      <p role="status">{transfer?.total && transfer.received >= transfer.total ? "正在校验安装包…" : "正在下载更新…"}</p>
      <progress max={transfer?.total ?? undefined} value={transfer?.total ? transfer.received : undefined} aria-label="更新下载进度" />
    </div>}
    {message && <p role="status">{message}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="dialog-actions">
      <button type="button" onClick={onClose} disabled={installing}>关闭窗口</button>
      {available
        ? <button type="button" className="primary" onClick={() => void install()} disabled={checking || installing}>
            <Download size={17} aria-hidden="true" />下载并安装
          </button>
        : <button type="button" className="primary" onClick={() => void check()} disabled={checking}>重新检查</button>}
    </div>
  </Modal>;
}
