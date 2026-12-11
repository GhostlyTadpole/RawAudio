import {
  AudioLines, Blend, Captions, ChevronLeft, Copy, Crop, Diamond, Film, FlipHorizontal2, Gauge, Layers, MapPin, PictureInPicture2, RectangleHorizontal,
  RotateCcw, RotateCw, ScanLine, Scissors, SlidersHorizontal, Trash2, Volume2, Waves, Wind,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { useEditor } from "./useEditor";
import { clipDuration, cropPresets, cropUnits, defaultPicture, defaultTrackMix, insetCorners, layerFor, offsetOf, preciseClock, rotatePicture, trackClips, videoFilters } from "./timeline";
import type { Clip, Picture, Track, TrackMix } from "./timeline";

export type EditorPanel = "add" | "picture" | "filters" | "fade" | "offset" | "speed" | "inset" | "placement" | "transition" | "motion" | "denoise" | "mask" | "mix";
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
  freePlace: boolean;
  snapClips: boolean;
  clip?: Clip;
  panel: EditorPanel | null;
  onPanel: (panel: EditorPanel | null) => void;
  onFreePlace: () => void;
  onSnapClips: () => void;
  onEffects: () => void;
  onDialog: (dialog: EditorToolDialog) => void;
  onAdd: (track: Track) => void;
}

export function EditorToolbar({ editor, disabled, effects, hasAudio, hasVideo, position, clip, panel, freePlace, snapClips,
  onPanel, onFreePlace, onSnapClips, onEffects, onDialog, onAdd }: ToolbarProps) {
  const view = useRef<HTMLElement>(null);
  const { selected, draft } = editor;
  const track = selected?.track;
  const layer = layerFor(draft, selected?.layerId);
  const ready = !!clip;
  const start = draft && selected ? (layer?.offsetMs ?? 0) + offsetOf(trackClips(draft, selected.track, selected.layerId), selected.index) : 0;
  const at = clip && position >= start && position <= start + clipDuration(clip)
    ? Math.round((position - start) * 1000 / clipDuration(clip)) : undefined;
  const keyframe = clip?.motion?.find(item => item.at === at);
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
    { Icon: SlidersHorizontal, label: "混音", panel: "mix", enabled: ready, run: () => toggle("mix") },
    { Icon: Volume2, label: "音量", enabled: ready, run: () => onDialog("volume") },
    { Icon: Waves, label: "淡入淡出", panel: "fade", enabled: ready, run: () => toggle("fade") },
    { Icon: Wind, label: "降噪", panel: "denoise", enabled: ready, run: () => toggle("denoise") },
    effect("混响"),
  ];
  const video: Tool[] = [
    { Icon: Crop, label: "画面调整", panel: "picture", enabled: ready, run: () => toggle("picture") },
    { Icon: Blend, label: "片段滤镜", panel: "filters", enabled: ready, run: () => toggle("filters") },
  ];
  const clips: Tool[] = [
    ...common, ...(track === "audio" ? audio : video),
    { Icon: MapPin, label: "摆放", panel: "placement", enabled: ready, run: () => toggle("placement") },
    ...(track === "video" ? [
      { Icon: Blend, label: "转场", panel: "transition" as const, enabled: ready, run: () => toggle("transition") },
      { Icon: Diamond, label: "关键帧", panel: "motion" as const, enabled: ready, run: () => toggle("motion") },
      { Icon: ScanLine, label: "蒙版", panel: "mask" as const, enabled: ready, run: () => toggle("mask") },
    ] : []),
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
    const unchanged = !next.rotation && next.crop === "source" && !next.cropRect && !next.mirror && next.filter === "none" && !next.inset && !next.mask;
    editor.updateClip({ ...clip, picture: unchanged ? undefined : next }, "已更新画面");
  }

  function setKeyframe(zoomPercent?: number) {
    if (!clip || at === undefined || keyframe?.zoomPercent === zoomPercent) return;
    const keys = (clip.motion ?? []).filter(item => item.at !== at);
    if (zoomPercent !== undefined) {
      if (!keyframe && keys.length >= 16) { editor.setMessage("单个片段最多添加 16 个缩放关键帧"); return; }
      keys.push({ at, zoomPercent });
      keys.sort((a, b) => a.at - b.at);
    }
    editor.updateClip({ ...clip, motion: keys }, zoomPercent === undefined ? "已删除关键帧" : "已保存缩放关键帧");
  }

  return <div className="editor-dock">
    {panel && <div id="secondary-tools" className="secondary-tools">
      {panel === "add" && <div className="secondary-actions" role="group" aria-label="添加轨道">
        <button type="button" disabled={disabled} onClick={() => onAdd("video")}><Film size={16} />视频轨</button>
        <button type="button" disabled={disabled} onClick={() => onAdd("audio")}><AudioLines size={16} />音频轨</button>
      </div>}
      {clip && panel === "picture" && <div className="secondary-actions" role="group" aria-label="画面调整">
        <button type="button" disabled={disabled} onClick={() => applyPicture(rotatePicture(picture, (picture.rotation + 270) % 360))}>
          <RotateCcw size={16} />左转</button>
        <button type="button" disabled={disabled} onClick={() => applyPicture(rotatePicture(picture, (picture.rotation + 90) % 360))}>
          <RotateCw size={16} />右转</button>
        <button type="button" disabled={disabled} aria-pressed={picture.mirror} onClick={() => {
          const rect = picture.cropRect;
          applyPicture({ mirror: !picture.mirror, cropRect: rect && { ...rect, x: cropUnits - rect.x - rect.width } });
        }}>
          <FlipHorizontal2 size={16} />镜像</button>
        <div className="secondary-options" role="group" aria-label="裁剪比例">
          {cropPresets.map(({ id, label }) => <button key={id} type="button" disabled={disabled}
            aria-pressed={!picture.cropRect && picture.crop === id} onClick={() => applyPicture({ crop: id, cropRect: undefined })}>{label}</button>)}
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
      {clip && panel === "placement" && <div className="secondary-actions" role="group" aria-label="片段摆放">
        <button type="button" disabled={disabled} aria-pressed={freePlace} onClick={onFreePlace}>自由拖动</button>
        <button type="button" disabled={disabled} aria-pressed={snapClips} onClick={onSnapClips}>吸附</button>
        <button type="button" disabled={disabled || start === position} onClick={() => editor.placeAt(position)}>对齐播放头</button>
        <PositionInput key={start} start={start} disabled={disabled} onApply={editor.placeAt} />
      </div>}
      {clip && panel === "transition" && <div className="secondary-actions" role="group" aria-label="转场">
        <button type="button" disabled={disabled} aria-pressed={!clip.transition}
          onClick={() => clip.transition && editor.updateClip({ ...clip, transition: undefined }, "已清除转场")}>无</button>
        {(["black", "white"] as const).map(color => <button type="button" key={color} disabled={disabled}
          aria-pressed={clip.transition?.color === color}
          onClick={() => editor.updateClip({ ...clip, transition: { color, durationMs: clip.transition?.durationMs ?? 600 } }, "已更新转场")}>
          {color === "black" ? "黑场" : "白场"}
        </button>)}
        {clip.transition && <div className="secondary-options" role="group" aria-label="转场时长">
          {[400, 600, 1000].map(durationMs => <button key={durationMs} type="button" disabled={disabled}
            aria-pressed={clip.transition?.durationMs === durationMs}
            onClick={() => { if (clip.transition) editor.updateClip({ ...clip, transition: { ...clip.transition, durationMs } }, "已更新转场时长"); }}>
            {durationMs / 1000} 秒</button>)}
        </div>}
      </div>}
      {clip && panel === "motion" && <div className="secondary-actions" role="group" aria-label="缩放关键帧">
        <span className="tool-time">{at === undefined ? "把播放头移到片段内" : `缩放 · ${preciseClock(position)}`}</span>
        {[100, 125, 150, 175, 200].map(zoom => <button type="button" key={zoom} disabled={disabled || at === undefined}
          aria-pressed={keyframe?.zoomPercent === zoom} onClick={() => setKeyframe(zoom)}>{zoom}%</button>)}
        {keyframe && <button type="button" disabled={disabled} onClick={() => setKeyframe()}>删除当前关键帧</button>}
      </div>}
      {clip && panel === "denoise" && <div className="secondary-actions" role="group" aria-label="自适应降噪">
        {([{ id: undefined, label: "关闭" }, { id: "light", label: "轻度" }, { id: "strong", label: "强力" }] as const).map(({ id, label }) =>
          <button key={label} type="button" disabled={disabled} aria-pressed={clip.denoise === id}
            onClick={() => { if (clip.denoise !== id) editor.updateClip({ ...clip, denoise: id }, id ? "已应用自适应降噪" : "已关闭降噪"); }}>
            {label}</button>)}
      </div>}
      {clip && panel === "mask" && <div className="secondary-actions" role="group" aria-label="蒙版">
        {([{ id: undefined, label: "无" }, { id: "rectangle", label: "矩形" }, { id: "ellipse", label: "椭圆" }] as const).map(({ id, label }) =>
          <button key={label} type="button" disabled={disabled} aria-pressed={picture.mask === id}
            onClick={() => { if (picture.mask !== id) applyPicture({ mask: id }); }}>{label}</button>)}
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
      {track === "audio" && panel === "mix" && <MixControls key={layer?.id ?? "primary"}
        mix={(layer ? layer.mix : draft?.audioMix) ?? defaultTrackMix} disabled={disabled} onApply={editor.updateTrackMix} />}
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

function MixControls({ mix, disabled, onApply }: { mix: TrackMix; disabled: boolean; onApply: (mix: TrackMix) => void }) {
  const [values, setValues] = useState(mix);
  const changed = values.volume !== mix.volume || values.balance !== mix.balance || values.muted !== mix.muted || values.solo !== mix.solo;
  const balance = values.balance ? `${values.balance < 0 ? "左" : "右"} ${Math.abs(values.balance)}%` : "居中";

  return <div className="mix-controls" role="group" aria-label="音轨混音">
    <label>轨道音量 <output>{values.volume}%</output><input type="range" min="0" max="150" value={values.volume}
      aria-label="轨道音量" disabled={disabled} onChange={event => setValues({ ...values, volume: event.currentTarget.valueAsNumber })} /></label>
    <label>左右平衡 <output>{balance}</output><input type="range" min="-100" max="100" value={values.balance}
      aria-label="左右平衡" aria-valuetext={balance} disabled={disabled} onChange={event => setValues({ ...values, balance: event.currentTarget.valueAsNumber })} /></label>
    <div className="mix-actions">
      <button type="button" disabled={disabled} aria-pressed={values.muted} onClick={() => setValues({ ...values, muted: !values.muted })}>静音</button>
      <button type="button" disabled={disabled} aria-pressed={values.solo} onClick={() => setValues({ ...values, solo: !values.solo })}>独听</button>
      <button type="button" disabled={disabled} onClick={() => setValues(defaultTrackMix)}>重置</button>
      <button type="button" className="primary" disabled={disabled || !changed} onClick={() => onApply(values)}>应用</button>
    </div>
  </div>;
}

function PositionInput({ start, disabled, onApply }: { start: number; disabled: boolean; onApply: (start: number) => void }) {
  const [value, setValue] = useState(String(start / 1000));
  return <form className="placement-form" onSubmit={event => {
    event.preventDefault();
    onApply(Math.round(Number(value) * 1000));
  }}>
    <label>起点 <input type="number" value={value} min="0" max="14400" step=".001" required
      disabled={disabled} aria-label="片段起点（秒）" onChange={event => setValue(event.target.value)} /></label>
    <button type="submit" disabled={disabled}>移动</button>
  </form>;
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
