import { Camera, Download, FolderOpen, Mic, Square, Video, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { captureStream, startCameraPreview, startCapture } from "./capture";
import type { CaptureMode } from "./capture";
import { Dropdown } from "./Dropdown";
import { errorMessage } from "./native";
import type { ImportedMedia, Material, Settings } from "./native";
import { MaterialList } from "./panels";
import { clipDuration, clock, exportFormats, fileStem, sourceElapsed, videoFilters, videoQualities } from "./timeline";
import type { Clip, Format, Track, VideoQuality, VisualSettings } from "./timeline";

export function Modal({ title, children, onClose, locked = false, icon }: {
  title: string; children: ReactNode; onClose: () => void; locked?: boolean; icon?: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} aria-labelledby={label} data-transfer={icon ? true : undefined} onCancel={event => {
    event.preventDefault();
    if (!locked) onClose();
  }}>
    {icon ? <header className="dialog-heading">
      <span className="dialog-icon" aria-hidden="true">{icon}</span>
      <h2 id={label}>{title}</h2>
      <button type="button" className="dialog-close" aria-label="关闭" onClick={onClose} disabled={locked}><X size={18} /></button>
    </header> : <h2 id={label}>{title}</h2>}
    {children}
  </dialog>;
}

export function ClipDialog({ mode, clip, onApply, onClose }: {
  mode: "trim" | "volume"; clip: Clip; onApply: (clip: Clip) => void; onClose: () => void;
}) {
  const seconds = clipDuration(clip) / 1000;
  const [start, setStart] = useState("0");
  const [end, setEnd] = useState(String(seconds));
  const [volume, setVolume] = useState(clip.volume);
  const [error, setError] = useState("");
  return <Modal title={mode === "volume" ? "片段音量" : "截取片段"} onClose={onClose}>
    <form onSubmit={event => {
      event.preventDefault();
      if (mode === "volume") { onApply({ ...clip, volume }); return; }
      const startMs = Math.round(Number(start) * 1000);
      const endMs = Math.round(Number(end) * 1000);
      if (!start.trim() || !end.trim() || startMs >= endMs || endMs > clipDuration(clip)) {
        setError("保留区间须位于片段内，结束时间要晚于开始时间。");
        return;
      }
      const first = clip.startMs + sourceElapsed(clip, startMs);
      const last = Math.min(clip.endMs, clip.startMs + sourceElapsed(clip, endMs));
      if (first >= last) { setError("保留区间太短，请再延长一点。"); return; }
      onApply({ ...clip, startMs: first, endMs: last });
    }}>
      {mode === "volume"
        ? <div className="effect-group">
            <div className="range-label"><label htmlFor="volume">音量</label><output>{volume}%</output></div>
            <input id="volume" type="range" min={0} max={150} value={volume}
              onChange={event => setVolume(event.currentTarget.valueAsNumber)} />
          </div>
        : <>
            <label htmlFor="clip-start">开始时间（秒）</label>
            <input id="clip-start" type="number" inputMode="decimal" min="0" max={seconds} step=".001" value={start}
              required onChange={event => setStart(event.currentTarget.value)} />
            <label htmlFor="clip-end">结束时间（秒）</label>
            <input id="clip-end" type="number" inputMode="decimal" min=".001" max={seconds} step=".001" value={end}
              required onChange={event => setEnd(event.currentTarget.value)} />
          </>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" onClick={onClose}>返回</button><button className="primary" type="submit">应用</button></div>
    </form>
  </Modal>;
}

export function ExportDialog({ sourceName, audio, video, settings, onExport, onClose }: {
  sourceName: string; audio: boolean; video: boolean; settings: Settings;
  onExport: (format: Format, name: string, quality: VideoQuality) => void; onClose: () => void;
}) {
  const preferredFormat = settings.exportFormat;
  const [format, setFormat] = useState<Format>(
    preferredFormat && (preferredFormat === "mp4" ? video : audio) ? preferredFormat : video ? "mp4" : "wav",
  );
  const [quality, setQuality] = useState(settings.videoQuality);
  const [name, setName] = useState(fileStem(sourceName) + "_编辑");
  const [error, setError] = useState("");
  return <Modal title="导出" icon={<Download size={21} />} onClose={onClose}>
    <form onSubmit={event => {
      event.preventDefault();
      const filename = name.trim();
      if (!filename || /[<>:"/\\|?*]/.test(filename) || /[. ]$/.test(filename)) {
        setError("请输入有效的文件名。");
        return;
      }
      onExport(format, filename, quality);
    }}>
      <Dropdown id="export-format" label="格式" value={format}
        options={exportFormats.filter(option => option.id === "mp4" ? video : audio)}
        onChange={setFormat} />
      <label htmlFor="export-name">文件名</label>
      <div className="filename">
        <input id="export-name" value={name} maxLength={120} required onChange={event => setName(event.currentTarget.value)} />
        <span>.{format}</span>
      </div>
      {format === "mp4" && <fieldset className="quality-options">
        <legend>视频画质</legend>
        <div className="quality-grid">
          {videoQualities.map(option => <label key={option.id} className="quality-choice" data-active={quality === option.id}>
            <input type="radio" name="video-quality" value={option.id} checked={quality === option.id}
              onChange={() => setQuality(option.id)} />
            <span><strong>{option.label}</strong><small>{option.detail}</small></span>
          </label>)}
        </div>
      </fieldset>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" onClick={onClose}>返回</button><button className="primary" type="submit">选择保存位置</button></div>
    </form>
  </Modal>;
}

export function MaterialsDialog({ materials, activeId, onImport, onCapture, onOpen, onClose }: {
  materials: Material[]; activeId?: string; onImport: () => void; onCapture: (mode: CaptureMode) => void;
  onOpen: (id: string) => void; onClose: () => void;
}) {
  return <Modal title="项目素材" icon={<FolderOpen size={21} />} onClose={onClose}>
    <div className="material-actions">
      <button type="button" className="import-choice" onClick={onImport} aria-label="导入文件" aria-describedby="import-types">
        <FolderOpen size={22} aria-hidden="true" />
        <span><strong>导入文件</strong><small id="import-types">MP4、WebM、WAV、M4A、OGG</small></span>
      </button>
      <button type="button" onClick={() => onCapture("audio")}><Mic size={18} aria-hidden="true" />录音</button>
      <button type="button" onClick={() => onCapture("video")}><Video size={18} aria-hidden="true" />录像</button>
    </div>
    {materials.length > 0 && <MaterialList materials={materials} activeId={activeId} disabled={false} onOpen={onOpen} />}
  </Modal>;
}

export function TracksDialog({ onPick, onClose }: { onPick: (track: Track) => void; onClose: () => void }) {
  return <Modal title="选择要剪辑的轨道" onClose={onClose}>
    <div className="dialog-actions">
      <button type="button" onClick={() => onPick("video")}>画面轨</button>
      <button type="button" onClick={() => onPick("audio")}>音轨</button>
    </div>
  </Modal>;
}

export function LayerMaterialDialog({ track, materials, onPick, onImport, onClose }: {
  track: Track; materials: Material[]; onPick: (material: Material) => void; onImport: () => void; onClose: () => void;
}) {
  const compatible = materials.filter(item => track === "video" ? item.source.video : item.source.hasAudio !== false);
  return <Modal title={track === "video" ? "添加视频轨" : "添加音轨"} icon={<FolderOpen size={21} />} onClose={onClose}>
    <div className="material-actions">
      <button type="button" className="import-choice" onClick={onImport}><FolderOpen size={20} />导入并添加</button>
    </div>
    {compatible.length > 0 && <MaterialList materials={compatible} disabled={false} onOpen={id => {
      const material = compatible.find(item => item.source.id === id);
      if (material) onPick(material);
    }} />}
  </Modal>;
}

export function VisualDialog({ mode, visual, durationMs, positionMs, onApply, onClose }: {
  mode: "caption" | "background" | "filter"; visual: VisualSettings; durationMs: number; positionMs: number;
  onApply: (visual: VisualSettings) => void; onClose: () => void;
}) {
  const startMs = Math.min(positionMs, Math.max(0, durationMs - 1));
  const [draft, setDraft] = useState(visual);
  const [text, setText] = useState(visual.caption?.text ?? "");
  const [start, setStart] = useState(String((visual.caption?.startMs ?? startMs) / 1000));
  const [end, setEnd] = useState(String((visual.caption?.endMs ?? Math.min(durationMs, startMs + 3000)) / 1000));
  const [error, setError] = useState("");
  const title = { caption: "字幕", background: "背景", filter: "滤镜" }[mode];
  return <Modal title={title} onClose={onClose}>
    <form onSubmit={event => {
      event.preventDefault();
      if (mode !== "caption") { onApply(draft); return; }
      const first = Math.round(Number(start) * 1000);
      const last = Math.round(Number(end) * 1000);
      if (!text.trim() || first >= last || last > durationMs) {
        setError("请输入字幕并选择画面轨内的有效时间。");
        return;
      }
      onApply({ ...draft, caption: { text: text.trim(), startMs: first, endMs: last } });
    }}>
      {mode === "caption" && <>
        <label htmlFor="caption-text">字幕文字</label>
        <input id="caption-text" value={text} maxLength={48} required onChange={event => setText(event.currentTarget.value)} />
        <label htmlFor="caption-start">开始时间（秒）</label>
        <input id="caption-start" type="number" min="0" max={durationMs / 1000} step=".001" value={start}
          required onChange={event => setStart(event.currentTarget.value)} />
        <label htmlFor="caption-end">结束时间（秒）</label>
        <input id="caption-end" type="number" min=".001" max={durationMs / 1000} step=".001" value={end}
          required onChange={event => setEnd(event.currentTarget.value)} />
      </>}
      {mode === "background" && <>
        <Dropdown id="canvas-aspect" label="画幅" value={draft.aspect} options={[
          { id: "source", label: "原始比例" }, { id: "portrait", label: "竖屏 9:16" }, { id: "landscape", label: "横屏 16:9" },
        ]} onChange={aspect => setDraft({ ...draft, aspect })} />
        <Dropdown id="canvas-color" label="留白颜色" value={draft.background} disabled={draft.aspect === "source"} options={[
          { id: "black", label: "黑色" }, { id: "graphite", label: "深灰" }, { id: "indigo", label: "深蓝紫" },
        ]} onChange={background => setDraft({ ...draft, background })} />
      </>}
      {mode === "filter" && <>
        <Dropdown id="video-filter" label="画面滤镜" value={draft.filter} options={videoFilters}
          onChange={filter => setDraft({ ...draft, filter })} />
      </>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {mode === "caption" && visual.caption && <button type="button" onClick={() => onApply({ ...visual, caption: null })}>清除字幕</button>}
        <button type="button" onClick={onClose}>返回</button>
        <button type="submit" className="primary">应用</button>
      </div>
    </form>
  </Modal>;
}

export function CaptureDialog({ projectId, mode, onDone, onClose }: {
  projectId: string; mode: CaptureMode; onDone: (media: ImportedMedia) => void; onClose: () => void;
}) {
  const [stage, setStage] = useState<"idle" | "opening" | "recording" | "saving">("idle");
  const [error, setError] = useState("");
  const [time, setTime] = useState(0);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const live = useRef(true);
  const currentStream = useRef<MediaStream | null>(null);
  const active = useRef<Awaited<ReturnType<typeof startCapture>> | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const meter = useRef<HTMLMeterElement>(null);

  useEffect(() => () => {
    live.current = false;
    if (active.current) void active.current.discard().catch(() => undefined);
    currentStream.current?.getTracks().forEach(track => track.stop());
  }, []);

  useEffect(() => {
    if (!stream || stage !== "recording") return;
    const start = Date.now();
    const timer = window.setInterval(() => setTime(Date.now() - start), 200);
    let context: AudioContext | undefined;
    let frame = 0;
    if (meter.current && globalThis.AudioContext) {
      context = new AudioContext();
      const analyser = context.createAnalyser();
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      function readLevel() {
        analyser.getFloatTimeDomainData(samples);
        const volume = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
        if (meter.current) meter.current.value = Math.min(1, volume * 3);
        frame = window.requestAnimationFrame(readLevel);
      }
      void context.resume().catch(() => undefined);
      readLevel();
    }
    return () => {
      window.clearInterval(timer);
      window.cancelAnimationFrame(frame);
      void context?.close().catch(() => undefined);
    };
  }, [stream, stage]);

  async function start() {
    setError("");
    setStage("opening");
    try {
      const granted = await captureStream(mode);
      if (!live.current) { granted.getTracks().forEach(track => track.stop()); return; }
      currentStream.current = granted;
      setStream(granted);
      if (mode === "video" && video.current) await startCameraPreview(video.current, granted);
      if (!live.current) return;
      const capture = await startCapture(projectId, granted, mode, reason => {
        if (live.current) setError(errorMessage(reason));
      });
      if (!live.current) { await capture.discard(); return; }
      active.current = capture;
      setTime(0);
      setStage("recording");
    } catch (reason) {
      currentStream.current?.getTracks().forEach(track => track.stop());
      if (live.current) {
        setStream(null);
        setError(errorMessage(reason));
        setStage("idle");
      }
    }
  }

  async function finish() {
    const capture = active.current;
    if (!capture) return;
    active.current = null;
    setStage("saving");
    try { onDone(await capture.finish()); }
    catch (reason) {
      setStream(null);
      setStage("idle");
      setError(errorMessage(reason));
    }
  }

  const title = mode === "video" ? "录像" : "录音";
  return <Modal title={title} onClose={onClose} locked={stage === "saving"}>
    <div className="capture-stage" data-recording={stage === "recording"}>
      {mode === "video"
        ? <>{!stream && <Camera size={40} aria-hidden="true" />}<video ref={video} hidden={!stream} muted autoPlay playsInline /></>
        : <Mic size={40} aria-hidden="true" />}
      <output>{stage === "opening" ? "正在打开录制设备" : stage === "saving" ? "正在整理录制文件" : clock(time)}</output>
      {mode === "audio" && <meter ref={meter} min={0} max={1} value={0} aria-label="麦克风电平" />}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="dialog-actions">
      <button type="button" disabled={stage === "saving"} onClick={onClose}>取消</button>
      {stage === "recording"
        ? <button className="primary" type="button" onClick={() => void finish()}><Square size={15} aria-hidden="true" /> 停止{title}</button>
        : <button className="primary" type="button" disabled={stage !== "idle"} onClick={() => void start()}>开始{title}</button>}
    </div>
  </Modal>;
}
