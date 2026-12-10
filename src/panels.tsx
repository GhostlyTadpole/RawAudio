import { AudioLines, Check, FastForward, Image as ImageIcon, Pause, Play, Repeat2, Rewind, SkipBack, SkipForward, SlidersHorizontal, Undo2, Waves } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { contentUrl } from "./native";
import type { Material, MediaDocument } from "./native";
import { backdrop, clock, cropRatios, defaultPicture, defaultVisual, effectPresets, presetGroup, presetLabel, projectDuration, trackEnd, videoAt } from "./timeline";
import type { Draft, Preset, VideoFilter } from "./timeline";
import type { PlaybackSegment } from "./usePlayback";

export function Waveform({ peaks, count }: { peaks: number[]; count: number }) {
  const bars = useMemo(() => Array.from({ length: count }, (_, index) => {
    const start = Math.floor(index * peaks.length / count);
    const end = Math.max(start + 1, Math.ceil((index + 1) * peaks.length / count));
    return peaks.slice(start, end).reduce((peak, value) => Math.max(peak, value), 0.035);
  }), [count, peaks]);
  return <span className="waveform" aria-hidden="true">
    {bars.map((value, index) => <i key={index} style={{ height: (value * 100) + "%" }} />)}
  </span>;
}

interface PreviewProps {
  media: MediaDocument | null;
  materials: Material[];
  draft: Draft | null;
  segment: PlaybackSegment | null;
  nextSegment: PlaybackSegment | null;
  position: number;
  disabled: boolean;
  canUndo: boolean;
  onListen: () => void;
  onPause: (position: number) => void;
  onEnd: () => void;
  onSegmentEnd: () => void;
  onPosition: (position: number) => void;
  onSeek: (position: number) => void;
  onStep: (direction: -1 | 1) => void;
  onError: (message: string) => void;
  onUndo: () => void;
}
export function Preview(props: PreviewProps) {
  const { media, materials, draft, segment, nextSegment, position, disabled, onListen, onPause, onEnd, onSegmentEnd, onPosition, onError } = props;
  const start = segment?.start ?? 0;
  const sourceVideo = useRef<HTMLVideoElement>(null);
  const player = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [geometry, setGeometry] = useState<{ uri: string; width: number; height: number } | null>(null);
  const videoDuration = trackEnd(draft, "video");
  const video = videoDuration > 0 && position <= videoDuration;
  const total = projectDuration(draft);
  const visual = draft?.visual ?? defaultVisual;
  const caption = visual.caption && position >= visual.caption.startMs && position < visual.caption.endMs
    ? visual.caption.text : null;
  const visible = draft && video ? videoAt(draft, position) : null;
  const pictureSettings = visible?.clip.picture ?? defaultPicture;
  const sourcePath = visible?.layerId ? materials.find(item => item.source.id === visible.sourceId)?.sourcePath : media?.sourcePath;
  const originalUri = visible && sourcePath ? contentUrl(sourcePath) : null;
  const size = geometry?.uri === originalUri ? geometry : null;
  const sideways = pictureSettings.rotation % 180 !== 0;
  const naturalWidth = size ? (sideways ? size.height : size.width) : 1;
  const naturalHeight = size ? (sideways ? size.width : size.height) : 1;
  const ratio = pictureSettings.crop === "source" ? naturalWidth / naturalHeight : cropRatios[pictureSettings.crop];
  const croppedWidth = Math.min(naturalWidth, naturalHeight * ratio);
  const croppedHeight = Math.min(naturalHeight, naturalWidth / ratio);

  function updateFrame() {
    const picture = sourceVideo.current;
    if (picture && visible && !segment && Number.isFinite(picture.duration)) {
      const frame = visible.time / 1000;
      picture.currentTime = Math.min(frame, Math.max(0, picture.duration - 0.001));
    }
  }

  useEffect(() => {
    updateFrame();
  }, [draft, position, segment]);

  useEffect(() => {
    const picture = sourceVideo.current;
    const audio = player.current;
    if (!audio || !draft || !segment || !playing || !videoDuration) return;

    let frameRequest = 0;
    const synchronize = () => {
      const timelineTime = start + audio.currentTime * 1000;
      if (audio.ended) {
        picture?.pause();
        return;
      }
      const targetClip = timelineTime < videoDuration ? videoAt(draft, timelineTime) : null;
      if (targetClip?.clip !== visible?.clip || targetClip?.layerId !== visible?.layerId) {
        picture?.pause();
        onPosition(Math.round(timelineTime));
        return;
      }
      if (targetClip && picture && Number.isFinite(picture.duration) && !picture.seeking) {
        const frame = targetClip.time / 1000;
        const target = Math.min(frame, Math.max(0, picture.duration - 0.001));
        if (Math.abs(picture.currentTime - target) > 0.12) picture.currentTime = target;
      }
      frameRequest = requestAnimationFrame(synchronize);
    };
    synchronize();
    if (frameRequest && picture) void picture.play().catch(() => undefined);
    return () => {
      cancelAnimationFrame(frameRequest);
      picture?.pause();
    };
  }, [draft, playing, segment, start, videoDuration, visible?.clip, visible?.layerId, originalUri]);

  useEffect(() => {
    setPlaying(false);
    if (segment) void player.current?.play().catch(() => undefined);
  }, [segment]);

  function elapsed() {
    const within = Math.round((player.current?.currentTime ?? 0) * 1000);
    return Math.min(total, start + within);
  }

  function control() {
    if (!segment) { onListen(); return; }
    if (player.current?.paused && !player.current.ended) {
      void player.current.play().catch(() => onError("无法播放此片段"));
    } else onPause(elapsed());
  }

  const playback = {
    onTimeUpdate: () => { if (player.current) onPosition(elapsed()); },
    onPlaying: () => setPlaying(true),
    onPause: () => setPlaying(false),
    onWaiting: () => setPlaying(false),
    onEnded: () => { setPlaying(false); onSegmentEnd(); },
    onError: () => { onEnd(); onError("系统播放器无法读取此片段。"); },
  };
  const pause = playing || !!(segment && player.current?.ended);
  const transportDisabled = disabled || !total;

  return <section className="panel preview" aria-labelledby="preview-title">
    <header className="panel-head"><h2 id="preview-title">预览</h2><span>{media && (video ? "视频" : "音频")}</span></header>
    <div className="preview-stage" data-video={video}>
      {video
        ? <div className="picture" data-aspect={visual.aspect}
            style={{ backgroundColor: backdrop[visual.background] }}>
            {originalUri ? <div className="picture-frame" data-sized={!!size} style={size ? { width: `min(100cqw, ${100 * ratio}cqh)`, aspectRatio: ratio } : undefined}>
              <video key={originalUri} ref={sourceVideo} src={originalUri} muted playsInline preload="metadata"
                data-filter={pictureSettings.filter === "none" ? visual.filter : pictureSettings.filter} data-rotation={pictureSettings.rotation}
                data-crop={pictureSettings.crop} style={size ? {
                  width: `${100 * size.width / croppedWidth}%`, height: `${100 * size.height / croppedHeight}%`,
                  transform: `translate(-50%, -50%) scaleX(${pictureSettings.mirror ? -1 : 1}) rotate(${pictureSettings.rotation}deg)`,
                  filter: [previewFilters[visual.filter], previewFilters[pictureSettings.filter]].filter(Boolean).join(" ") || undefined,
                } : undefined} onLoadedMetadata={event => {
                  const { videoWidth, videoHeight } = event.currentTarget;
                  if (videoWidth && videoHeight) setGeometry({ uri: originalUri, width: videoWidth, height: videoHeight });
                  updateFrame();
                }} />
            </div> : visible && <span className="preview-missing">素材未下载</span>}
            {caption && <span className="preview-caption">{caption}</span>}
          </div>
        : media
          ? <div className="audio-visual"><Waveform peaks={media.source.peaks} count={78} /><span>{media.source.name}</span></div>
          : <div className="preview-empty"><AudioLines size={36} aria-hidden="true" /><span>导入或录制素材开始编辑</span></div>}
      {[segment, nextSegment].map(item => item && <audio key={item.media.id}
        src={contentUrl(item.media.path)} preload="auto" ref={item === segment ? player : undefined}
        {...(item === segment ? playback : {})} />)}
      {!!total && <output className="timestamp">{clock(position)} / {clock(total)}</output>}
    </div>
    <div className="transport">
      <div className="playback-controls" role="group" aria-label="播放控制">
        <button type="button" aria-label="后退一帧" title="后退一帧" disabled={transportDisabled || position <= 0} onClick={() => props.onStep(-1)}>
          <SkipBack size={17} aria-hidden="true" />
        </button>
        <button type="button" aria-label="快退 5 秒" title="快退 5 秒" disabled={transportDisabled || position <= 0} onClick={() => props.onSeek((segment ? elapsed() : position) - 5000)}>
          <Rewind size={17} aria-hidden="true" />
        </button>
        <button className="listen" type="button" aria-label={pause ? "暂停" : "播放"} title={pause ? "暂停" : "播放"}
          disabled={transportDisabled} onClick={control}>
          {pause ? <Pause size={20} aria-hidden="true" /> : <Play size={20} aria-hidden="true" />}
        </button>
        <button type="button" aria-label="快进 5 秒" title="快进 5 秒" disabled={transportDisabled || position >= total} onClick={() => props.onSeek((segment ? elapsed() : position) + 5000)}>
          <FastForward size={17} aria-hidden="true" />
        </button>
        <button type="button" aria-label="前进一帧" title="前进一帧" disabled={transportDisabled || position >= total} onClick={() => props.onStep(1)}>
          <SkipForward size={17} aria-hidden="true" />
        </button>
      </div>
      <button className="playback-undo" type="button" disabled={disabled || !props.canUndo} aria-label="撤销" title="撤销" onClick={props.onUndo}>
        <Undo2 size={19} aria-hidden="true" />
      </button>
    </div>
  </section>;
}

const previewFilters: Record<VideoFilter, string> = {
  none: "", mono: "grayscale(1)", warm: "sepia(.30) saturate(1.13)", cool: "sepia(.32) hue-rotate(155deg) saturate(1.22)",
  contrast: "contrast(1.25) saturate(1.2)", sepia: "sepia(1)",
};

export function Effects({ draft, visible, disabled, original, onChange, onCompare }: {
  draft: Draft | null; visible: boolean; disabled: boolean; original: boolean;
  onChange: (value: Draft["reverb"]) => void; onCompare: (original: boolean) => void;
}) {
  const settings = draft?.reverb ?? { preset: "room", strength: 25 };
  return <section id="effects-panel" className="panel effects" data-mobile-open={visible} aria-labelledby="effect-title">
    <header className="range-label">
      <h2 id="effect-title">音效</h2>
      {draft && <span className="current-preset">{presetLabel(settings.preset)}</span>}
    </header>
    <div className="effect-group">
      <PresetPicker key={draft?.sourceId} value={settings.preset} disabled={disabled}
        onChange={preset => onChange({ ...settings, preset })} />
    </div>
    <div className="effect-group">
      <div className="range-label"><label htmlFor="strength">效果强度</label><output htmlFor="strength">{settings.strength}%</output></div>
      <input id="strength" type="range" min={0} max={100} value={settings.strength} disabled={disabled}
        onChange={event => onChange({ ...settings, strength: event.currentTarget.valueAsNumber })} />
    </div>
    <div className="effect-group compare">
      <span id="compare-title">试听对比</span>
      <div className="segments" role="group" aria-labelledby="compare-title">
        <button type="button" disabled={disabled} aria-pressed={original} onClick={() => onCompare(true)}>原声</button>
        <button type="button" disabled={disabled} aria-pressed={!original} onClick={() => onCompare(false)}>处理后</button>
      </div>
    </div>
  </section>;
}

const presetIcons = { space: AudioLines, echo: Repeat2, modulation: Waves, tone: SlidersHorizontal };

export function PresetPicker({ value, disabled, onChange }: {
  value: Preset; disabled: boolean; onChange: (preset: Preset) => void;
}) {
  const selectedGroup = presetGroup(value);
  const [groupId, setGroupId] = useState(selectedGroup.id);
  const group = effectPresets.find(item => item.id === groupId) ?? selectedGroup;

  useEffect(() => setGroupId(presetGroup(value).id), [value]);

  return <div className="preset-picker">
    <div className="preset-categories" role="group" aria-label="音效分类">
      {effectPresets.map(category => {
        const Icon = presetIcons[category.id];
        return <button key={category.id} type="button" aria-pressed={group.id === category.id}
          disabled={disabled} onClick={() => setGroupId(category.id)}>
          <Icon size={16} aria-hidden="true" />{category.label}
        </button>;
      })}
    </div>
    <div className="preset-cards" role="group" aria-label={group.label + "预设"}>
      {group.options.map(option => <button key={option.id} type="button" aria-pressed={option.id === value}
        disabled={disabled} onClick={() => { if (option.id !== value) onChange(option.id); }}>
        {option.label}
        {option.id === value && <Check size={15} aria-hidden="true" />}
      </button>)}
    </div>
  </div>;
}

export function MaterialList({ materials, activeId, disabled, onOpen }: {
  materials: Material[]; activeId?: string; disabled: boolean; onOpen: (id: string) => void;
}) {
  return <div className="material-list">
    {materials.map(({ source, available }) => <button type="button" className="media-item" key={source.id}
      aria-pressed={source.id === activeId} disabled={disabled || !available} onClick={() => onOpen(source.id)}>
      {source.video ? <ImageIcon size={20} aria-hidden="true" /> : <AudioLines size={20} aria-hidden="true" />}
      <span><strong title={source.name}>{source.name}</strong>
        <small>{source.extension.toUpperCase()} · {clock(source.durationMs)}{!available && " · 待下载"}</small></span>
    </button>)}
  </div>;
}
