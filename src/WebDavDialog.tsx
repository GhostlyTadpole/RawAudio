import { Cloud, Download, RefreshCw, Upload } from "lucide-react";
import { useState } from "react";
import { Modal } from "./dialogs";
import { errorMessage, syncWebDav } from "./native";
import type { Project, SyncOperation, WebDavCredentials } from "./native";

const profileKey = "rawaudio.webdav";

function savedProfile(): WebDavCredentials {
  try {
    const profile = JSON.parse(localStorage.getItem(profileKey) ?? "{}");
    return {
      endpoint: typeof profile.endpoint === "string" ? profile.endpoint : "",
      username: typeof profile.username === "string" ? profile.username : "",
      password: "",
    };
  } catch {
    return { endpoint: "", username: "", password: "" };
  }
}

export function WebDavDialog({ projects, onClose, onSync }: {
  projects: Project[]; onClose: () => void; onSync: () => Promise<unknown>;
}) {
  const [credentials, setCredentials] = useState(savedProfile);
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "");
  const [operation, setOperation] = useState<SyncOperation | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const selectedProject = projects.some(project => project.id === projectId) ? projectId : projects[0]?.id ?? "";
  const enabled = !operation && !!credentials.endpoint.trim();

  async function run(next: SyncOperation) {
    setOperation(next);
    setStatus("");
    setError("");
    const { endpoint, username } = credentials;
    try {
      const result = await syncWebDav(credentials, next, next === "sync" ? undefined : selectedProject);
      localStorage.setItem(profileKey, JSON.stringify({ endpoint, username }));
      await onSync();
      if (next === "sync") {
        setStatus(`已同步 ${result.transferred} 个项目的记录和全局设置。`);
      } else {
        const action = next === "upload" ? "上传" : "下载";
        setStatus(`已${action} ${result.transferred} 项，已有 ${result.skipped} 项，缺少 ${result.missing} 项。`);
      }
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setOperation(null);
    }
  }

  return <Modal title="WebDAV 同步" icon={<Cloud size={22} />} locked={!!operation} onClose={onClose}>
    <form onSubmit={event => event.preventDefault()}>
      <label htmlFor="dav-endpoint">目录地址</label>
      <input id="dav-endpoint" type="url" placeholder="https://nas.example.com/dav/RawAudio/" value={credentials.endpoint}
        disabled={!!operation} onChange={event => setCredentials({ ...credentials, endpoint: event.currentTarget.value })} />
      <label htmlFor="dav-username">账号</label>
      <input id="dav-username" type="text" autoComplete="username" value={credentials.username}
        disabled={!!operation} onChange={event => setCredentials({ ...credentials, username: event.currentTarget.value })} />
      <label htmlFor="dav-password">密码</label>
      <input id="dav-password" type="password" autoComplete="current-password" value={credentials.password}
        disabled={!!operation} onChange={event => setCredentials({ ...credentials, password: event.currentTarget.value })} />
      <small>账号和地址保存在此设备，密码用于本次会话。</small>
      <button type="button" className="primary sync-records" disabled={!enabled} onClick={() => void run("sync")}>
        <RefreshCw size={17} aria-hidden="true" />同步项目和设置
      </button>
      <label htmlFor="dav-project">音视频素材所在项目</label>
      <select id="dav-project" value={selectedProject} disabled={!!operation || !projects.length}
        onChange={event => setProjectId(event.currentTarget.value)}>
        {!projects.length && <option value="">暂无项目</option>}
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select>
      <div className="sync-actions">
        <button type="button" disabled={!enabled || !selectedProject} onClick={() => void run("upload")}>
          <Upload size={17} aria-hidden="true" />上传素材
        </button>
        <button type="button" disabled={!enabled || !selectedProject} onClick={() => void run("download")}>
          <Download size={17} aria-hidden="true" />下载素材
        </button>
      </div>
      {operation && <p role="status">正在{operation === "sync" ? "同步项目和设置" : operation === "upload" ? "上传素材" : "下载素材"}…</p>}
      {status && <p role="status">{status}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  </Modal>;
}
