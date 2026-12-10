import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import type { Draft, Format, MediaExtension, Source, VideoQuality } from "./timeline";

export interface Project {
  id: string;
  name: string;
  materialCount: number;
  updatedAt: number;
}

export interface Settings {
  theme: Theme;
  checkForUpdates: boolean;
  defaultEffect: Draft["reverb"];
  exportFormat: Format | null;
  videoQuality: VideoQuality;
}

export type Theme = "amber" | "ocean" | "forest" | "plum" | "rose" | "light";

export interface Material {
  source: Source;
  available: boolean;
  sourcePath?: string | null;
  posterPath?: string | null;
}

export const android = /Android/i.test(navigator.userAgent);
export const contentUrl = convertFileSrc;

export interface MediaDocument {
  source: Source;
  sourcePath: string;
  posterPath: string | null;
}

export interface ImportedMedia extends MediaDocument {
  draft: Draft;
}

export interface Session {
  materials: Material[];
  source: Source | null;
  sourcePath: string | null;
  posterPath: string | null;
  draft: Draft | null;
  engineError: string | null;
  recoveryError: string | null;
}

export interface Rendered {
  id: string;
  format: Format;
  path: string;
  durationMs: number;
}

interface RenderRequest {
  id: string;
  projectId: string;
  draft: Draft;
  format: Format;
  preview: boolean;
  original: boolean;
  videoQuality?: VideoQuality;
  destination: string | null;
}

const chunkSize = android ? 192 * 1024 : 1024 * 1024;
const formats = new Set(["wav", "m4a", "mp4", "webm", "ogg"]);

export const listProjects = () => invoke<Project[]>("list_projects");
export const createProject = (name: string) => invoke<string>("create_project", { name });
export const renameProject = (projectId: string, name: string) => invoke("rename_project", { projectId, name });
export const readSettings = () => invoke<Settings>("read_settings");
export const writeSettings = (settings: Settings) => invoke("write_settings", { settings });

export interface UpdateStatus {
  currentVersion: string;
  available: { version: string; notes: string | null } | null;
}

export interface UpdateTransfer {
  received: number;
  total: number | null;
}

export const checkUpdate = () => invoke<UpdateStatus>("check_update");
export function installUpdate(version: string, onProgress: (transfer: UpdateTransfer) => void) {
  const progress = new Channel<UpdateTransfer>(onProgress);
  return invoke<"started" | "permissionRequired">("install_update", { version, progress });
}

export interface WebDavCredentials {
  endpoint: string;
  username: string;
  password: string;
}

export type SyncOperation = "sync" | "upload" | "download";

export const syncWebDav = (credentials: WebDavCredentials, operation: SyncOperation, projectId?: string) =>
  invoke<{ transferred: number; skipped: number; missing: number }>("sync_webdav", { credentials, operation, projectId });

export const session = (projectId: string, sourceId?: string) => invoke<Session>("open_session", { projectId, sourceId });
export const saveDraft = (projectId: string, draft: Draft) => invoke("persist_draft", { projectId, draft });
export const cancelRender = (id: string) => invoke("cancel_render", { id });
export const releasePreview = ({ id, format }: Rendered) => invoke("release_preview", { id, format });
export const finishMobileExport = ({ id, format }: Rendered, filename: string) =>
  invoke<boolean>("finish_mobile_export", { id, format, filename });
export const createUpload = (projectId: string, name: string, extension: MediaExtension, recording: boolean, videoRequired = false) =>
  invoke<string>("begin_ingest", { projectId, name, extension, recording, videoRequired });
export const finishUpload = (id: string) => invoke<ImportedMedia>("finish_ingest", { id });
export const discardUpload = (id: string) => invoke("discard_ingest", { id });

function encodeChunk(bytes: ArrayBuffer) {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (let offset = 0; offset < view.length; offset += 8192) {
    binary += String.fromCharCode(...view.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export async function appendUpload(id: string, file: Blob, onBytes?: (total: number) => void) {
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    const bytes = await file.slice(offset, offset + chunkSize).arrayBuffer();
    // Android WebView transports the request body as JSON.
    const payload = android ? { base64: encodeChunk(bytes) } : bytes;
    await invoke("append_ingest", payload, { headers: { "x-upload-id": id } });
    onBytes?.(offset + bytes.byteLength);
  }
}

export async function importMedia(projectId: string, file: File, onProgress: (value: number) => void) {
  const extension = file.name.split(".").at(-1)?.toLowerCase();
  if (!extension || !formats.has(extension)) throw new Error("请选择 WAV、M4A、MP4、WebM 或 OGG 素材。");
  if (!file.size) throw new Error("文件为空。");
  if (file.size > 2 * 1024 * 1024 * 1024) throw new Error("单个素材最大支持 2 GB。");
  const id = await createUpload(projectId, file.name, extension as MediaExtension, false);
  try {
    await appendUpload(id, file, bytes => onProgress(Math.min(94, Math.round(bytes * 94 / file.size))));
    return await finishUpload(id);
  } catch (error) {
    await discardUpload(id).catch(() => undefined);
    throw error;
  }
}

export const renderMedia = (request: RenderRequest, onProgress: (value: number) => void) => {
  const channel = new Channel<number>(onProgress);
  const caption = request.format === "mp4" ? request.draft.visual.caption : null;
  return invoke<Rendered>("render_media", {
    request: { ...request, captionPixels: caption ? captionPixels(caption.text) : null },
    onProgress: channel,
  });
};

function captionPixels(text: string) {
  const canvas = document.createElement("canvas");
  canvas.width = 480;
  canvas.height = 104;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法生成字幕图层。");
  ctx.font = '600 24px system-ui, "Microsoft YaHei UI", sans-serif';
  const lines: string[] = [];
  let line = "";
  for (const character of text.trim()) {
    if (character === "\n" || ctx.measureText(line + character).width > 442) {
      lines.push(line);
      line = "";
      if (character === "\n") continue;
    }
    line += character;
  }
  lines.push(line);
  const shown = lines.slice(0, 3);
  const height = shown.length * 28 + 12;
  const top = 104 - height;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = 4;
  ctx.strokeStyle = "rgba(0,0,0,.9)";
  ctx.fillStyle = "#fff";
  shown.forEach((value, index) => {
    const y = top + 19 + index * 28;
    ctx.strokeText(value, 240, y);
    ctx.fillText(value, 240, y);
  });
  return encodeChunk(ctx.getImageData(0, 0, 480, 104).data.buffer);
}

export const chooseSavePath = (filename: string, format: Format) => save({
  defaultPath: filename,
  filters: [{ name: format.toUpperCase(), extensions: [format] }],
});

export function errorMessage(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError") return "未获得录制权限，请在系统设置中允许访问麦克风或摄像头。";
    if (error.name === "NotFoundError") return "找不到可用的麦克风或摄像头。";
    if (error.name === "NotReadableError") return "设备可能正在被其他应用使用，请关闭后重试。";
  }
  return error instanceof Error ? error.message : String(error);
}
