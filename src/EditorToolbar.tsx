import {
  AudioLines, Blend, Captions, ChevronLeft, Copy, Crop, Film, FlipHorizontal2, Gauge, Layers, MapPin, PictureInPicture2, RectangleHorizontal,
  RotateCcw, RotateCw, ScanLine, Scissors, SlidersHorizontal, Trash2, Volume2, Waves,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { useEditor } from "./useEditor";
import { clipDuration, cropPresets, defaultPicture, insetCorners, layerFor, videoFilters } from "./timeline";
import type { Clip, Picture, Track } from "./timeline";

export type EditorPanel = "add" | "picture" | "filters" | "fade" | "offset" | "speed" | "inset";
export type EditorToolDialog = "trim" | "volume" | "tracks" | "caption" | "background" | "filter";

interface Tool {
  Icon: LucideIcon;
  label: string;
  run: () => void;
  enabled?: boolean;
  panel?: EditorPanel;
  effects?: boolean;
}

interface ToolbarProps {
  editor: ReturnType<typeof useEditor>;
  disabled: boolean;
  effects: boolean;
  hasAudio: boolean;
  hasVideo: boolean;
  position: number;
  clip?: Clip;
  panel: EditorPanel | null;
  onPanel: (panel: EditorPanel | null) => void;
  onEffects: () => void;
  onDialog: (dialog: EditorToolDialog) => void;
  onAdd: (track: Track) => void;
}

export function EditorToolbar({ editor, disabled, effects, hasAudio, hasVideo, position, clip, panel, onPanel, onEffects, onDialog, onAdd }: ToolbarProps) {
  const view = useRef<HTMLElement>(null);
  const { selected, draft } = editor;
  const track = selected?.track;
  const layer = layerFor(draft, selected?.layerId);
  const ready = !!clip;
  const toggle = (page: EditorPanel) => onPanel(panel === page ? null : page);
  const effect = (label: string): Tool => ({ Icon: SlidersHorizontal, label, effects: true, enabled: hasAudio, run: onEffects });

  const general: Tool[] = [
    { Icon: Layers, label: "添加轨道", panel: "add", run: () => toggle("add") },
    { Icon: Captions, label: "字幕", enabled: hasVideo, run: () => onDialog("caption") },
    effect("音效"),
    { Icon: Scissors, label: "剪辑", enabled: !!(draft?.clips.length || draft?.videoClips.length), run: () => onDialog("tracks") },
    { Icon: RectangleHorizontal, label: "背景", enabled: hasVideo, run: () => onDialog("background") },
    { Icon: Blend, label: "全局滤镜", enabled: hasVideo, run: () => onDialog("filter") },
  ];
  const common: Tool[] = [
    { Icon: ChevronLeft, label: "返回", run: () => { onPanel(null); editor.setSelected(null); } },
    { Icon: Scissors, label: "分割", enabled: ready, run: editor.splitClip },
    { Icon: ScanLine, label: "截取", enabled: ready, run: () => onDialog("trim") },
  ];
  const audio: Tool[] = [
    { Icon: Volume2, label: "音量", enabled: ready, run: () => onDialog("volume") },
    { Icon: Waves, label: "淡入淡出", panel: "fade", enabled: ready, run: () => toggle("fade") },
    effect("混响"),
  ];
  const video: Tool[] = [
    { Icon: Crop, label: "画面调整", panel: "picture", enabled: ready, run: () => toggle("picture") },
    { Icon: Blend, label: "片段滤镜", panel: "filters", enabled: ready, run: () => toggle("filters") },
  ];
  const clips: Tool[] = [
    ...common, ...(track === "audio" ? audio : video),
    { Icon: Gauge, label: "变速", panel: "speed", enabled: ready, run: () => toggle("speed") },
    ...(layer?.kind === "video" ? [{ Icon: PictureInPicture2, label: "画中画", panel: "inset" as const, run: () => toggle("inset") }] : []),
    ...(layer ? [{ Icon: MapPin, label: "轨道位置", panel: "offset" as const, run: () => toggle("offset") }] : []),
    { Icon: Copy, label: "复制", enabled: ready, run: editor.duplicateClip },
    { Icon: Trash2, label: "删除", enabled: ready, run: editor.deleteClip },
  ];

  useEffect(() => {
    if (view.current) view.current.scrollLeft = 0;
  }, [track, selected?.layerId]);

  useEffect(() => {
    const element = view.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY) || element.scrollWidth <= element.clientWidth) return;
      event.preventDefault();
      element.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, []);

  const picture = clip?.picture ?? defaultPicture;
  function applyPicture(change: Partial<Picture>) {
    if (!clip) return;
    const next = { ...picture, ...change };
    const unchanged = !next.rotation && next.crop === "source" && !next.mirror && next.filter === "none" && !next.inset;
    editor.updateClip({ ...clip, picture: unchanged ? undefined : next }, "已更新画面");
  }

  return <div className="editor-dock">
    {panel && <div id="secondary-tools" className="secondary-tools">
      {panel === "add" && <div className="secondary-actions" role="group" aria-label="添加轨道">
        <button type="button" disabled={disabled} onClick={() => onAdd("video")}><Film size={16} />视频轨</button>
        <button type="button" disabled={disabled} onClick={() => onAdd("audio")}><AudioLines size={16} />音频轨</button>
      </div>}
      {clip && panel === "picture" && <div className="secondary-actions" role="group" aria-label="画面调整">
        <button type="button" disabled={disabled} onClick={() => applyPicture({ rotation: (picture.rotation + 270) % 360 })}>
          <RotateCcw size={16} />左转</button>
        <button type="button" disabled={disabled} onClick={() => applyPicture({ rotation: (picture.rotation + 90) % 360 })}>
          <RotateCw size={16} />右转</button>
        <button type="button" disabled={disabled} aria-pressed={picture.mirror} onClick={() => applyPicture({ mirror: !picture.mirror })}>
          <FlipHorizontal2 size={16} />镜像</button>
        <div className="secondary-options" role="group" aria-label="裁剪比例">
          {cropPresets.map(({ id, label }) => <button key={id} type="button" disabled={disabled}
            aria-pressed={picture.crop === id} onClick={() => applyPicture({ crop: id })}>{label}</button>)}
        </div>
      </div>}
      {clip && panel === "filters" && <div className="secondary-actions" role="group" aria-label="片段滤镜">
        {videoFilters.map(({ id, label }) => <button key={id} type="button" disabled={disabled}
          aria-pressed={picture.filter === id} onClick={() => applyPicture({ filter: id })}>{label}</button>)}
      </div>}
      {clip && panel === "speed" && <div className="secondary-actions" role="group" aria-label="片段变速">
        {[50, 75, 100, 125, 150, 200].map(percent => <button key={percent} type="button" disabled={disabled}
          aria-pressed={(clip.speedPercent ?? 100) === percent} onClick={() => editor.changeSpeed(percent)}>{percent / 100}×</button>)}
      </div>}
      {clip && layer?.kind === "video" && panel === "inset" && <div className="secondary-actions" role="group" aria-label="画中画">
        <button type="button" disabled={disabled} aria-pressed={!picture.inset} onClick={() => applyPicture({ inset: undefined })}>全屏</button>
        {insetCorners.map(({ id, label }) => <button key={id} type="button" disabled={disabled}
          aria-pressed={picture.inset?.corner === id}
          onClick={() => applyPicture({ inset: { corner: id, sizePercent: picture.inset?.sizePercent ?? 35 } })}>{label}</button>)}
        {picture.inset && <div className="secondary-options" role="group" aria-label="画中画尺寸">
          {[25, 35, 50].map(sizePercent => <button key={sizePercent} type="button" disabled={disabled}
            aria-pressed={picture.inset?.sizePercent === sizePercent}
            onClick={() => { if (picture.inset) applyPicture({ inset: { ...picture.inset, sizePercent } }); }}>{sizePercent}%</button>)}
        </div>}
      </div>}
      {clip && panel === "fade" && <FadeControls key={[selected?.layerId ?? track, selected?.index].join(":")} clip={clip} disabled={disabled}
        onApply={(fadeInMs, fadeOutMs) => editor.updateClip({ ...clip, fades: { fadeInMs, fadeOutMs } }, "已更新片段淡入淡出")} />}
      {layer && panel === "offset" && <div className="secondary-actions" role="group" aria-label="轨道位置">
        <button type="button" disabled={disabled || layer.offsetMs === position} onClick={() => editor.moveLayer(position)}>移到播放头</button>
        <button type="button" disabled={disabled || layer.offsetMs === 0} onClick={() => editor.moveLayer(0)}>移到开头</button>
        {layer.kind === "video" && draft?.layers && <>
          <button type="button" disabled={disabled || !draft.layers.slice(draft.layers.indexOf(layer) + 1).some(item => item.kind === "video")}
            onClick={() => editor.moveVideoLayer(1)}>上移一轨</button>
          <button type="button" disabled={disabled || !draft.layers.slice(0, draft.layers.indexOf(layer)).some(item => item.kind === "video")}
            onClick={() => editor.moveVideoLayer(-1)}>下移一轨</button>
        </>}
      </div>}
    </div>}
    <nav className="editor-tools" ref={view} data-track={track ?? "none"} aria-label={track === "audio" ? "音轨工具" : track === "video" ? "画面轨工具" : "编辑工具"}>
      {(selected ? clips : general).map(({ Icon, label, run, enabled, panel: page, effects: effectTool }) =>
        <button key={label} type="button" disabled={disabled || enabled === false} onClick={run}
          aria-controls={effectTool ? "effects-panel" : page && panel === page ? "secondary-tools" : undefined}
          aria-expanded={effectTool ? effects : page ? panel === page : undefined}>
          <Icon aria-hidden="true" /><span>{label}</span>
        </button>)}
    </nav>
  </div>;
}

function FadeControls({ clip, disabled, onApply }: { clip: Clip; disabled: boolean; onApply: (start: number, end: number) => void }) {
  const max = Math.min(30_000, clipDuration(clip));
  const [start, setStart] = useState(clip.fades?.fadeInMs ?? 0);
  const [end, setEnd] = useState(clip.fades?.fadeOutMs ?? 0);
  const value = (ms: number) => (ms / 1000).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + " 秒";
  return <div className="fade-controls" role="group" aria-label="淡入淡出">
    <label>淡入 <output>{value(start)}</output><input type="range" min="0" max={max} step={max >= 1_000 ? 50 : 1}
      value={start} aria-label="淡入时长" disabled={disabled} onChange={event => setStart(event.currentTarget.valueAsNumber)} /></label>
    <label>淡出 <output>{value(end)}</output><input type="range" min="0" max={max} step={max >= 1_000 ? 50 : 1}
      value={end} aria-label="淡出时长" disabled={disabled} onChange={event => setEnd(event.currentTarget.valueAsNumber)} /></label>
    <button type="button" className="primary" disabled={disabled} onClick={() => onApply(start, end)}>应用</button>
  </div>;
}
