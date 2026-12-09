import { appendUpload, createUpload, discardUpload, finishUpload } from "./native";
import type { ImportedMedia } from "./native";
import type { MediaExtension } from "./timeline";

export type CaptureMode = "audio" | "video";

const supportedTypes = {
  video: ["video/mp4;codecs=avc1.42001f,mp4a.40.2", "video/webm;codecs=vp8,opus", "video/mp4", "video/webm"],
  audio: ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"],
};

function extension(type: string, mode: CaptureMode): MediaExtension {
  if (type.includes("mp4")) return mode === "video" ? "mp4" : "m4a";
  return type.includes("ogg") ? "ogg" : "webm";
}

export async function captureStream(mode: CaptureMode) {
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) throw new Error("当前系统 WebView 不支持录制。");
  return navigator.mediaDevices.getUserMedia({
    audio: true,
    video: mode === "video" ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false,
  });
}

export async function startCameraPreview(video: HTMLVideoElement, stream: MediaStream) {
  video.srcObject = stream;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => end(new Error("摄像头未返回画面，请检查摄像头后重试。")), 6000);
    function loaded() {
      if (video.videoWidth > 0) end();
    }
    function end(error?: unknown) {
      window.clearTimeout(timeout);
      video.removeEventListener("loadeddata", loaded);
      if (error) reject(error);
      else resolve();
    }
    video.addEventListener("loadeddata", loaded);
    if (video.readyState >= 2) loaded();
    void video.play().catch(end);
  });
}

export async function startCapture(projectId: string, stream: MediaStream, mode: CaptureMode, onError: (reason: unknown) => void) {
  const mimeType = supportedTypes[mode].find(candidate => MediaRecorder.isTypeSupported(candidate));
  if (!mimeType) throw new Error("当前设备没有可用的录制编码器。");
  const recorder = new MediaRecorder(stream, {
    mimeType,
    audioBitsPerSecond: 128_000,
    ...(mode === "video" ? { videoBitsPerSecond: 4_000_000 } : {}),
  });
  const ext = extension(recorder.mimeType || mimeType, mode);
  const timestamp = new Date().toISOString().replace(/[T:.Z]/g, "-").slice(0, 19);
  const id = await createUpload(projectId, (mode === "video" ? "录像_" : "录音_") + timestamp + "." + ext, ext, true, mode === "video");

  let pending = Promise.resolve();
  const stopped = new Promise<void>(resolve => recorder.addEventListener("stop", () => resolve(), { once: true }));
  let failure: unknown;
  const fail = (reason: unknown) => {
    failure = reason;
    onError(reason);
    if (recorder.state !== "inactive") recorder.stop();
  };

  recorder.addEventListener("dataavailable", event => {
    if (event.data.size === 0 || failure) return;
    pending = pending.then(() => appendUpload(id, event.data)).catch(fail);
  });
  recorder.addEventListener("error", event => fail("录制失败：" + event.type));
  try {
    recorder.start(1000);
  } catch (error) {
    await discardUpload(id).catch(() => undefined);
    throw error;
  }

  async function close() {
    if (recorder.state !== "inactive") recorder.stop();
    await stopped;
    stream.getTracks().forEach(track => track.stop());
    await pending;
  }

  return {
    async finish(): Promise<ImportedMedia> {
      try {
        await close();
        if (failure) throw failure;
        return await finishUpload(id);
      } catch (error) {
        await discardUpload(id).catch(() => undefined);
        throw error;
      }
    },
    async discard() {
      await close();
      await discardUpload(id);
    },
  };
}
