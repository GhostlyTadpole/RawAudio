import { AudioLines, Film, Image as ImageIcon, Pause, Play, Undo2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { contentUrl } from "./native";
import type { Material, MediaDocument, Rendered } from "./native";
import { backdrop, clipDuration, clock, defaultVisual, duration, effectPresets, projectDuration, sourcePosition } from "./timeline";
import type { Clip, Draft, Preset, Selection, Track } from "./timeline";

function Waveform({ peaks, count }: { peaks: number[]; count: number }) {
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
  draft: Draft | null;
  rendered: Rendered | null;
  start: number;
  position: number;
  disabled: boolean;
  canUndo: boolean;
  onListen: () => void;
  onEnd: () => void;
  onPosition: (position: number) => void;
  onError: (message: string) => void;
  onUndo: () => void;
}
export function Preview(props: PreviewProps) {
  const { media, draft, rendered, start, position, disabled, onListen, onEnd, onPosition, onError } = props;
  const sourceVideo = useRef<HTMLVideoElement>(null);
  const player = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const videoDuration = draft ? duration(draft.videoClips) : 0;
  const video = videoDuration > 0 && position <= videoDuration;
  const total = projectDuration(draft);
  const visual = draft?.visual ?? defaultVisual;
  const caption = visual.caption && position >= visual.caption.startMs && position < visual.caption.endMs
    ? visual.caption.text : null;
  const uri = rendered && contentUrl(rendered.path);
  const originalUri = media && contentUrl(media.sourcePath);

  function updateFrame() {
    const picture = sourceVideo.current;
    if (picture && draft && !rendered && Number.isFinite(picture.duration)) {
      const frame = sourcePosition(draft.videoClips, position) / 1000;
      picture.currentTime = Math.min(frame, Math.max(0, picture.duration - 0.001));
    }
  }

  useEffect(() => {
    updateFrame();
  }, [draft, position, rendered]);

  useEffect(() => {
    const picture = sourceVideo.current;
    const audio = player.current;
    if (!picture || !audio || !draft || !rendered || !playing) return;

    let frameRequest = 0;
    const synchronize = () => {
      const timelineTime = start + audio.currentTime * 1000;
      if (timelineTime >= videoDuration || audio.ended) {
        picture.pause();
        return;
      }
      if (Number.isFinite(picture.duration) && !picture.seeking) {
        const frame = sourcePosition(draft.videoClips, timelineTime) / 1000;
        const target = Math.min(frame, Math.max(0, picture.duration - 0.001));
        if (Math.abs(picture.currentTime - target) > 0.12) picture.currentTime = target;
      }
      frameRequest = requestAnimationFrame(synchronize);
    };
    synchronize();
    if (frameRequest) void picture.play().catch(() => undefined);
    return () => {
      cancelAnimationFrame(frameRequest);
      picture.pause();
    };
  }, [draft, playing, rendered, start, video, videoDuration]);

  useEffect(() => {
    setPlaying(false);
    if (rendered) void player.current?.play().catch(() => undefined);
  }, [rendered]);

  function control() {
    if (!rendered) { onListen(); return; }
    if (player.current?.paused) void player.current.play().catch(() => onError("无法播放此片段"));
    else onEnd();
  }

  const playback = {
    src: uri ?? undefined,
    onTimeUpdate: () => { if (player.current) onPosition(Math.min(total, start + Math.round(player.current.currentTime * 1000))); },
    onPlaying: () => setPlaying(true),
    onPause: () => setPlaying(false),
    onWaiting: () => setPlaying(false),
    onEnded: onEnd,
    onError: () => { onEnd(); onError("系统播放器无法读取此片段。"); },
  };

  return <section className="panel preview" aria-labelledby="preview-title">
    <header className="panel-head"><h2 id="preview-title">预览</h2><span>{media && (video ? "视频" : "音频")}</span></header>
    <div className="preview-stage" data-video={video}>
      {video && originalUri
        ? <div className="picture" data-aspect={visual.aspect}
            style={{ backgroundColor: visual.aspect !== "source" ? backdrop[visual.background] : undefined }}>
            <video key={originalUri} ref={sourceVideo} src={originalUri} muted playsInline preload="metadata"
              data-filter={visual.filter} onLoadedMetadata={updateFrame} />
            {caption && <span className="preview-caption">{caption}</span>}
          </div>
        : media
          ? <div className="audio-visual"><Waveform peaks={media.source.peaks} count={78} /><span>{media.source.name}</span></div>
          : <div className="preview-empty"><AudioLines size={36} aria-hidden="true" /><span>导入或录制素材开始编辑</span></div>}
      {rendered && <audio key={rendered.id} ref={player} {...playback} />}
    </div>
    <div className="transport">
      <output className="timestamp">{clock(position)} / {clock(total)}</output>
      <button className="listen" type="button" disabled={disabled || !total} onClick={control}>
        {playing ? <Pause size={18} /> : <Play size={18} />}
        {playing ? "停止" : "播放"}
      </button>
      <button className="playback-undo" type="button" disabled={disabled || !props.canUndo} aria-label="撤销" onClick={props.onUndo}>
        <Undo2 size={19} aria-hidden="true" />
      </button>
    </div>
  </section>;
}

interface TimelineProps {
  media: MediaDocument | null;
  draft: Draft | null;
  position: number;
  selected: Selection | null;
  disabled: boolean;
  onSeek: (ms: number) => void;
  onSelect: (track: Track, index: number) => void;
}
export function Timeline(props: TimelineProps) {
  const { media, draft, position, selected, disabled } = props;
  const total = projectDuration(draft);
  const tracks = [
    ...(media?.source.video ? [{ type: "video" as const, label: "画面", clips: draft?.videoClips ?? [] }] : []),
    ...(media?.source.hasAudio === false ? [] : [{ type: "audio" as const, label: "音频", clips: draft?.clips ?? [] }]),
  ];
  const poster = media?.posterPath ? contentUrl(media.posterPath) : null;
  function peakRange(clip: Clip): number[] {
    if (!media) return [];
    const { peaks, durationMs } = media.source;
    const first = Math.floor(clip.startMs * peaks.length / durationMs);
    const end = Math.ceil(clip.endMs * peaks.length / durationMs);
    return peaks.slice(first, end);
  }

  return <section className="panel timeline" aria-labelledby="timeline-title">
    <header className="panel-head"><h2 id="timeline-title">时间线</h2><output>{clock(position)}</output></header>
    <div className="timeline-layout">
      <div className="track-labels">
        {tracks.map(track => <span key={track.type} data-selected={selected?.track === track.type}>{track.label}</span>)}
      </div>
      <div className="track-view">
        <div className="ruler" aria-hidden="true">
          <span>00:00</span>{total > 3000 && <><span>{clock(total / 3)}</span><span>{clock(total * 2 / 3)}</span></>}<span>{clock(total)}</span>
        </div>
        <div className="track-stack">
          {tracks.map(({ type, label, clips }) =>
            <div key={type} className="track-lane" role="group" aria-label={label + "轨"}>
              {clips.length ? clips.map((clip, index) =>
                <button className="track-clip" data-track={type} key={clip.startMs} type="button" disabled={disabled}
                  style={{ flexBasis: 100 * clipDuration(clip) / total + "%" }}
                  aria-label={`${label}片段 ${index + 1}，${(clipDuration(clip) / 1000).toFixed(2)} 秒${type === "audio" ? "，音量 " + clip.volume + "%" : ""}`}
                  aria-pressed={type === selected?.track && index === selected.index} onClick={() => props.onSelect(type, index)}>
                  {type === "audio"
                    ? <Waveform peaks={peakRange(clip)} count={Math.min(100, Math.max(4, Math.ceil(100 * clipDuration(clip) / total)))} />
                    : poster ? <span className="film-strip" style={{ backgroundImage: `url("${poster}")` }} /> : <Film size={16} />}
                </button>) : <span className="track-empty">暂无片段</span>}
            </div>)}
          {!!total && <span className="playhead" style={{ left: Math.min(99.7, 100 * position / total) + "%" }} />}
        </div>
        <input className="position" aria-label="时间线播放位置" aria-valuetext={clock(position)}
          type="range" min={0} max={Math.max(1, total)} value={position} step={1}
          disabled={!total || disabled} onChange={event => props.onSeek(event.currentTarget.valueAsNumber)} />
      </div>
    </div>
  </section>;
}

export function Effects({ draft, visible, disabled, original, onChange, onCompare }: {
  draft: Draft | null; visible: boolean; disabled: boolean; original: boolean;
  onChange: (value: Draft["reverb"]) => void; onCompare: (original: boolean) => void;
}) {
  const settings = draft?.reverb ?? { preset: "room", strength: 25 };
  return <section id="effects-panel" className="panel effects" data-mobile-open={visible} aria-labelledby="effect-title">
    <h2 id="effect-title">音效</h2>
    <div className="effect-group">
      <label htmlFor="effect-preset">预设</label>
      <PresetSelect id="effect-preset" value={settings.preset} disabled={disabled}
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

export function PresetSelect({ id, value, disabled, onChange }: {
  id: string; value: Preset; disabled: boolean; onChange: (preset: Preset) => void;
}) {
  return <select id={id} value={value} disabled={disabled}
    onChange={event => onChange(event.currentTarget.value as Preset)}>
    {effectPresets.map(group => <optgroup key={group.label} label={group.label}>
      {group.options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
    </optgroup>)}
  </select>;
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
