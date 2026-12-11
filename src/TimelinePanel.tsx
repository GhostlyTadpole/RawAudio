import { Film } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { createPortal } from "react-dom";
import { android, contentUrl } from "./native";
import type { Material, MediaDocument } from "./native";
import { Waveform } from "./panels";
import { clipDuration, clipGap, clipSpeed, clock, editTrack, layerFor, minimumClipMs, offsetOf, preciseClock, projectDuration, trackClips } from "./timeline";
import type { Clip, ClipEdit, Draft, Selection, Source, Track } from "./timeline";

interface TimelineProps {
  media: MediaDocument | null;
  materials: Material[];
  draft: Draft | null;
  position: number;
  selected: Selection | null;
  disabled: boolean;
  freePlace: boolean;
  snapClips: boolean;
  onSeek: (ms: number) => void;
  onSelect: (track: Track, index: number, layerId?: string) => void;
  onDeselect: () => void;
  onStep: (direction: -1 | 1) => void;
  onClipEdit: (change: ClipEdit, target: Selection) => void;
}

interface Gesture {
  id: number;
  x: number;
  left: number;
  pan: boolean;
  moved: boolean;
}

type GripKind = "move" | "start" | "end";

interface ClipGesture {
  id: number;
  kind: GripKind;
  x: number;
  left: number;
  target: Selection;
  element: HTMLButtonElement;
  moved: boolean;
  lift?: { width: number; anchorX: number; anchorY: number; scrollbarHeight: number };
}

interface LiftedClip {
  target: Selection;
  x: number;
  y: number;
  width: number;
  scrollbarHeight: number;
}

interface ClipGuide {
  position: number;
  duration?: number;
}

interface ZoomAnchor {
  time: number;
  x: number;
}

interface Pinch {
  distance: number;
  level: number;
  time: number;
}

const handles = [
  { kind: "start", label: "调整片段起点" },
  { kind: "end", label: "调整片段终点" },
] as const;

const rulerSteps = [50, 100, 250, 500, 1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 1_800_000, 3_600_000];
const defaultViewMs = 30_000;
const rulerEndPadding = 64;
const maxZoom = 6;

export function Timeline({ media, materials, draft, position, selected, disabled, freePlace, snapClips, onSeek, onSelect, onDeselect, onStep, onClipEdit }: TimelineProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const pointer = useRef<Gesture | null>(null);
  const clipPointer = useRef<ClipGesture | null>(null);
  const suppressClick = useRef(false);
  const zoomAnchor = useRef<ZoomAnchor | null>(null);
  const pinch = useRef<Pinch | null>(null);
  const [zoom, setZoom] = useState(0);
  const [width, setWidth] = useState(0);
  const [left, setLeft] = useState(0);
  const [guide, setGuide] = useState<ClipGuide | null>(null);
  const [lifted, setLifted] = useState<LiftedClip | null>(null);
  const [landing, setLanding] = useState<Selection | null>(null);
  const total = projectDuration(draft);
  const basePixelsPerMs = Math.max(1, width - 32) / defaultViewMs;
  const minZoom = Math.min(-2, Math.log2(defaultViewMs / Math.max(1, total)));
  const level = Math.max(minZoom, zoom);
  const pixelsPerMs = basePixelsPerMs * 2 ** level;
  const trackWidth = total * pixelsPerMs;
  const contentWidth = Math.max(width, total ? trackWidth + rulerEndPadding + (lifted || freePlace && selected ? width : 0) : 0);
  const canPan = contentWidth > width + 1;
  const layers = draft?.layers ?? [];
  const layerTracks = (type: Track, label: string) => layers.filter(layer => layer.kind === type).map((layer, index) => {
    const material = materials.find(item => item.source.id === layer.sourceId);
    const primaryExists = type === "video" ? media?.source.video : media?.source.hasAudio !== false;
    return { type, label: `${label} ${index + (primaryExists ? 2 : 1)}`, layerId: layer.id, clips: layer.clips, offset: layer.offsetMs,
      source: material?.source, posterPath: material?.posterPath, available: !!material?.available };
  });
  const primary = (type: Track, label: string, clips: Clip[]) => ({ type, label, clips, layerId: undefined,
    offset: 0, source: media?.source, posterPath: media?.posterPath, available: true });
  const tracks = [
    ...layerTracks("video", "画面").reverse(),
    ...(media?.source.video ? [primary("video", "画面", draft?.videoClips ?? [])] : []),
    ...(media?.source.hasAudio === false ? [] : [primary("audio", "音频", draft?.clips ?? [])]),
    ...layerTracks("audio", "音频"),
  ];

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    setWidth(element.clientWidth);
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || !pixelsPerMs) return;
    if (zoomAnchor.current !== null) {
      element.scrollLeft = zoomAnchor.current.time * pixelsPerMs - zoomAnchor.current.x;
      zoomAnchor.current = null;
    } else if (!pointer.current && !clipPointer.current && !pinch.current) {
      const head = position * pixelsPerMs;
      if (head < element.scrollLeft || head > element.scrollLeft + width) element.scrollLeft = head - width / 2;
    }
  }, [pixelsPerMs, position, width]);

  function changeZoom(next: number, x: number, time = ((viewport.current?.scrollLeft ?? 0) + x) / pixelsPerMs) {
    const element = viewport.current;
    if (!element || !pixelsPerMs) return;
    const bounded = Math.max(minZoom, Math.min(maxZoom, next));
    if (bounded === level) {
      element.scrollLeft = time * pixelsPerMs - x;
      return;
    }
    zoomAnchor.current = { time, x };
    setZoom(bounded);
  }

  const wheel = useEffectEvent((event: WheelEvent) => {
    const element = viewport.current;
    if (android || disabled || !element || !total || !event.deltaY || event.shiftKey
      || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    event.preventDefault();
    const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1;
    const delta = Math.max(-0.75, Math.min(0.75, event.deltaY * multiplier / 360));
    changeZoom(level - delta, event.clientX - element.getBoundingClientRect().left);
  });

  const touchStart = useEffectEvent((event: TouchEvent) => {
    const element = viewport.current;
    if (disabled || !element || !total || event.touches.length !== 2 || pinch.current) return;
    event.preventDefault();
    const { distance, x } = pinchGeometry(event.touches, element);
    pinch.current = { distance, level, time: (element.scrollLeft + x) / pixelsPerMs };
    pointer.current = null;
    clearClipGesture();
    suppressClick.current = true;
  });

  const touchMove = useEffectEvent((event: TouchEvent) => {
    const element = viewport.current;
    const current = pinch.current;
    if (!element || !current || event.touches.length !== 2) return;
    event.preventDefault();
    const { distance, x } = pinchGeometry(event.touches, element);
    changeZoom(current.level + Math.log2(distance / current.distance), x, current.time);
  });

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => wheel(event);
    const onTouchStart = (event: TouchEvent) => touchStart(event);
    const onTouchMove = (event: TouchEvent) => touchMove(event);
    const onTouchEnd = (event: TouchEvent) => {
      if (!pinch.current) return;
      event.preventDefault();
      if (!event.touches.length) pinch.current = null;
    };
    const listener = { passive: false };
    element.addEventListener("wheel", onWheel, listener);
    element.addEventListener("touchstart", onTouchStart, listener);
    element.addEventListener("touchmove", onTouchMove, listener);
    element.addEventListener("touchend", onTouchEnd, listener);
    element.addEventListener("touchcancel", onTouchEnd, listener);
    return () => {
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", onTouchEnd);
    };
  }, []);

  function peakRange(clip: Clip, source?: Source) {
    if (!source) return [];
    const { peaks, durationMs } = source;
    const first = Math.floor(clip.startMs * peaks.length / durationMs);
    const end = Math.ceil(clip.endMs * peaks.length / durationMs);
    return peaks.slice(first, end);
  }

  function seekAt(event: PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    onSeek((event.clientX - bounds.left) / pixelsPerMs);
  }

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (pinch.current) return;
    suppressClick.current = false;
    if (disabled || !total || !event.isPrimary || event.button !== 0) return;
    const head = event.target instanceof Element && event.target.closest(".playhead");
    pointer.current = { id: event.pointerId, x: event.clientX, left: viewport.current?.scrollLeft ?? 0,
      pan: canPan && !head && !event.shiftKey, moved: false };
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const gesture = pointer.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    const change = event.clientX - gesture.x;
    if (!gesture.moved && Math.abs(change) < 4) return;
    if (!gesture.moved) {
      gesture.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    if (gesture.pan && viewport.current) viewport.current.scrollLeft = gesture.left - change;
    else seekAt(event);
  }

  function end(event: PointerEvent<HTMLDivElement>) {
    const gesture = pointer.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    suppressClick.current = gesture.moved;
    if (!gesture.moved || !gesture.pan) seekAt(event);
    pointer.current = null;
  }

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (disabled || !total) return;
    switch (event.key) {
      case "ArrowLeft": onStep(-1); break;
      case "ArrowRight": onStep(1); break;
      case "PageUp": onSeek(position - 5000); break;
      case "PageDown": onSeek(position + 5000); break;
      case "Home": onSeek(0); break;
      case "End": onSeek(total); break;
      case "+":
      case "=": changeZoom(level + 0.5, width / 2); break;
      case "-": changeZoom(level - 0.5, width / 2); break;
      default: return;
    }
    event.preventDefault();
  }

  function beginClip(event: PointerEvent<HTMLButtonElement>, kind: GripKind, target: Selection) {
    event.stopPropagation();
    const view = viewport.current;
    if (disabled || !event.isPrimary || event.button !== 0 || !view || pinch.current) return;
    const element = event.currentTarget;
    const gesture: ClipGesture = { id: event.pointerId, kind, target, element, moved: false, x: event.clientX, left: view.scrollLeft };
    if (kind === "move") {
      const box = element.getBoundingClientRect();
      const bounds = view.getBoundingClientRect();
      const start = Math.max(box.left, bounds.left);
      const end = Math.min(box.right, bounds.right);
      const width = Math.max(44, Math.min(232, end - start));
      const fraction = (event.clientX - start) / Math.max(1, end - start);
      gesture.lift = { width, anchorX: Math.max(5, Math.min(width - 5, width * fraction)), anchorY: event.clientY - box.top,
        scrollbarHeight: view.offsetHeight - view.clientHeight };
    }
    setLanding(null);
    suppressClick.current = false;
    clipPointer.current = gesture;
    element.setPointerCapture(event.pointerId);
  }

  function snapPosition(desired: number, length: number, selection: Selection) {
    if (!snapClips) return desired;
    let best = 9 / pixelsPerMs;
    let target = desired;
    const consider = (point: number) => {
      for (const at of [point, point - length]) {
        const delta = Math.abs(at - desired);
        if (delta < best) { best = delta; target = at; }
      }
    };
    consider(position);
    for (const track of tracks) {
      let end = track.offset;
      for (const [index, clip] of track.clips.entries()) {
        const start = end + clipGap(clip);
        end = start + clipDuration(clip);
        if (track.type === selection.track && track.layerId === selection.layerId && index === selection.index) continue;
        consider(start);
        consider(end);
      }
    }
    return target;
  }

  function locateClipEdit(event: PointerEvent<HTMLButtonElement>, gesture: ClipGesture) {
    const view = viewport.current;
    const target = gesture.target;
    if (!view || !draft || !media || !pixelsPerMs) return null;
    const layer = layerFor(draft, target.layerId);
    const source = layer ? materials.find(item => item.source.id === layer.sourceId)?.source : media.source;
    if (!source) return null;
    const offset = layer?.offsetMs ?? 0;
    const clips = trackClips(draft, target.track, target.layerId);
    const delta = event.clientX - gesture.x;
    const movement = delta + view.scrollLeft - gesture.left;
    if (Math.abs(movement) < 4) return null;
    let change: ClipEdit;
    if (gesture.kind === "move" && (freePlace || event.altKey || clips.length === 1)) {
      const clip = clips[target.index];
      if (!clip) return null;
      const desired = offset + offsetOf(clips, target.index) + movement / pixelsPerMs;
      change = { kind: "place", at: snapPosition(desired, clipDuration(clip), target) - offset };
    } else if (gesture.kind === "move") {
      const time = (event.clientX - view.getBoundingClientRect().left + view.scrollLeft) / pixelsPerMs - offset;
      let boundaryStart = 0;
      const boundary = clips.findIndex(clip => {
        boundaryStart += clipGap(clip);
        const length = clipDuration(clip);
        const before = time < boundaryStart + length / 2;
        boundaryStart += length;
        return before;
      });
      const insertion = boundary < 0 ? clips.length : boundary;
      change = { kind: "move", to: insertion > target.index ? insertion - 1 : insertion };
    } else {
      change = { kind: gesture.kind, delta: Math.round(movement / pixelsPerMs) };
    }
    const updated = editTrack(clips, target.index, change, source, target.track, offset);
    if (!updated) return null;
    const position = change.kind === "move" ? offsetOf(clips, change.to > target.index ? change.to + 1 : change.to)
      : change.kind === "start" ? Math.max(0, updated.position + (updated.clips[updated.index].startMs - clips[target.index].startMs) / clipSpeed(clips[target.index]))
      : updated.position;
    return { change, index: updated.index, guide: { position: offset + position, duration: gesture.kind === "move" ? undefined : clipDuration(updated.clips[updated.index]) } };
  }

  function moveClip(event: PointerEvent<HTMLButtonElement>) {
    event.stopPropagation();
    const gesture = clipPointer.current;
    const view = viewport.current;
    if (!gesture || gesture.id !== event.pointerId || !view) return;
    if (!gesture.moved && Math.abs(event.clientX - gesture.x) < (event.pointerType === "touch" ? 7 : 5)) return;
    gesture.moved = true;
    if (gesture.lift) setLifted({ target: gesture.target, x: event.clientX - gesture.lift.anchorX,
      y: event.clientY - gesture.lift.anchorY, width: gesture.lift.width, scrollbarHeight: gesture.lift.scrollbarHeight });
    const bounds = view.getBoundingClientRect();
    if (event.clientX > bounds.right - 18 && event.clientX > gesture.x) view.scrollLeft += 12;
    else if (event.clientX < bounds.left + 18 && event.clientX < gesture.x) view.scrollLeft -= 12;
    setGuide(locateClipEdit(event, gesture)?.guide ?? null);
  }

  function clearClipGesture() {
    const gesture = clipPointer.current;
    clipPointer.current = null;
    setLifted(null);
    setGuide(null);
    if (gesture?.element.hasPointerCapture(gesture.id)) gesture.element.releasePointerCapture(gesture.id);
  }

  function endClip(event: PointerEvent<HTMLButtonElement>, commit: boolean) {
    event.stopPropagation();
    const gesture = clipPointer.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    const update = commit && gesture.moved ? locateClipEdit(event, gesture) : null;
    const view = viewport.current;
    suppressClick.current = gesture.moved;
    clearClipGesture();
    if (gesture.moved && gesture.kind === "move") setLanding({ ...gesture.target, index: update?.index ?? gesture.target.index });
    if (update) onClipEdit(update.change, gesture.target);
    else if (commit && !gesture.moved && gesture.kind === "move" && view) {
      onSeek((event.clientX - view.getBoundingClientRect().left + view.scrollLeft) / pixelsPerMs);
    }
  }

  function handleKey(event: KeyboardEvent<HTMLButtonElement>, kind: GripKind, target: Selection) {
    if (!draft || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    const direction = event.key === "ArrowLeft" ? -1 : 1;
    const clips = trackClips(draft, target.track, target.layerId);
    if (kind === "move" && (freePlace || event.altKey || clips.length === 1)) {
      onClipEdit({ kind: "place", at: offsetOf(clips, target.index) + direction * (event.shiftKey ? 500 : 100) }, target);
    } else if (kind === "move") onClipEdit({ kind, to: target.index + direction }, target);
    else {
      const source = tracks.find(track => track.type === target.track && track.layerId === target.layerId)?.source;
      const clip = clips[target.index];
      const nudge = target.track === "video" && clip ? Math.ceil(minimumClipMs("video", source?.frameRate) / clipSpeed(clip)) : 100;
      onClipEdit({ kind, delta: direction * nudge * (event.shiftKey ? 5 : 1) }, target);
    }
  }

  const step = rulerSteps.find(value => value * pixelsPerMs >= rulerEndPadding) ?? rulerSteps.at(-1)!;
  const subdivision = step / 5;
  const first = Math.max(0, Math.floor(left / pixelsPerMs / step) * step);
  const last = Math.min(contentWidth / pixelsPerMs, (left + width) / pixelsPerMs + step);
  const ticks: number[] = [];
  if (width) for (let time = first; time <= last; time += subdivision) ticks.push(time);
  const liftedTrack = lifted && tracks.find(track => track.type === lifted.target.track && track.layerId === lifted.target.layerId);
  const liftedClip = lifted && liftedTrack?.clips[lifted.target.index];

  return <section className="panel timeline" aria-labelledby="timeline-title" onKeyDownCapture={event => {
    if (event.key !== "Escape" || !clipPointer.current?.moved) return;
    event.preventDefault();
    suppressClick.current = true;
    clearClipGesture();
  }}>
    <header className="panel-head">
      <h2 id="timeline-title">时间线</h2>
      <output className="timeline-time" aria-label={guide?.duration !== undefined ? "片段长度" : guide ? "片段目标时间" : "播放头时间"}>
        {preciseClock(guide?.duration ?? guide?.position ?? position)}
      </output>
    </header>
    <div className="timeline-layout">
      <div className="track-labels">
        {tracks.map(track => <span key={track.layerId ?? track.type} title={track.source?.name}
          data-selected={selected?.track === track.type && selected.layerId === track.layerId}>{track.label}</span>)}
      </div>
      <div className="track-view" ref={viewport} data-lifted={!!lifted}
        style={lifted ? { paddingBottom: `calc(var(--track-bottom-pad) + ${lifted.scrollbarHeight}px)` } : undefined}
        onScroll={event => setLeft(event.currentTarget.scrollLeft)}>
        <div className="timeline-content" data-pannable={canPan} data-dragging={!!lifted} style={{ width: contentWidth }} onPointerDown={begin}
          onPointerMove={move} onPointerUp={end} onPointerCancel={() => { pointer.current = null; }}
          onClick={event => {
            if (!disabled && event.target instanceof Element && event.target.closest(".track-stack") && !event.target.closest("button")) onDeselect();
          }}
          onClickCapture={event => {
            if (event.detail && suppressClick.current) { event.stopPropagation(); suppressClick.current = false; }
          }}>
          <div className="ruler" role="slider" aria-label="时间线播放位置" aria-valuemin={0} aria-valuemax={total}
            aria-valuenow={position} aria-valuetext={preciseClock(position)} aria-disabled={disabled || !total}
            tabIndex={disabled || !total ? -1 : 0} onKeyDown={keyboard}
            title={android ? "双指缩放，横向拖动浏览" : "滚轮缩放，横向拖动浏览"}>
            {ticks.map(time => <span key={time} aria-hidden="true" data-major={time % step === 0} style={{ left: time * pixelsPerMs }}>
              {time % step === 0 ? (time % 1000 ? preciseClock(time).replace(/0+$/, "") : clock(time)) : null}
            </span>)}
          </div>
          <div className="track-stack">
            {tracks.map(({ type, label, clips, layerId, source, posterPath, available, offset }) => <div
              key={layerId ?? type} className="track-lane" role="group" aria-label={label + "轨"}
              style={offset ? { paddingLeft: offset * pixelsPerMs } : undefined}>
              {clips.length ? clips.map((clip, index) => {
                const target = { track: type, index, layerId };
                const active = sameClip(selected, target);
                const landed = sameClip(landing, target);
                const clipWidth = clipDuration(clip) * pixelsPerMs;
                return <div className="track-segment" key={index} data-selected={active} data-lifted={sameClip(lifted?.target, target)}
                  data-landing={landed} onAnimationEnd={() => { if (landed) setLanding(null); }}
                  style={{ flexBasis: clipWidth, marginLeft: clipGap(clip) * pixelsPerMs }}>
                  <button className="track-clip" data-track={type} type="button" disabled={disabled}
                    aria-label={`${label}片段 ${index + 1}，${(clipDuration(clip) / 1000).toFixed(2)} 秒${type === "audio" ? "，音量 " + clip.volume + "%" : ""}`}
                    aria-pressed={active} onClick={() => onSelect(type, index, layerId)}
                    onKeyDown={event => handleKey(event, "move", target)} onPointerDown={event => beginClip(event, "move", target)}
                    onPointerMove={moveClip} onPointerUp={event => endClip(event, true)}
                    onPointerCancel={event => endClip(event, false)} onLostPointerCapture={event => endClip(event, false)}>
                    {type === "audio"
                      ? <Waveform peaks={peakRange(clip, source)} count={Math.min(100, Math.max(4, Math.ceil(clipWidth / 3)))} />
                      : posterPath ? <span className="film-strip" style={{ backgroundImage: `url("${contentUrl(posterPath)}")` }} /> : <Film size={16} />}
                    {(layerId || clip.fades || clip.picture || clip.speedPercent) && <span className="track-clip-label">
                      {!available ? "素材未下载" : [clip.speedPercent && `${clipSpeed(clip)}×`, clip.picture?.inset && "画中画",
                        layerId ? source?.name : clip.fades ? "淡入淡出" : clip.picture && !clip.picture.inset ? "画面效果" : null].filter(Boolean).join(" · ")}
                    </span>}
                  </button>
                  {clip.transition && <span className="transition-mark" title="转场" aria-hidden="true" />}
                  {clip.motion?.map(key => <span className="keyframe-mark" key={key.at} aria-hidden="true" style={{ left: key.at / 10 + "%" }} />)}
                  {active && handles.map(handle => <button key={handle.kind} className="clip-handle" data-kind={handle.kind}
                    type="button" disabled={disabled} aria-label={handle.label} title={handle.label}
                    onKeyDown={event => handleKey(event, handle.kind, target)} onPointerDown={event => beginClip(event, handle.kind, target)}
                    onPointerMove={moveClip} onPointerUp={event => endClip(event, true)}
                    onPointerCancel={event => endClip(event, false)} onLostPointerCapture={event => endClip(event, false)} />)}
                </div>;
              }) : <span className="track-empty">暂无片段</span>}
            </div>)}
          </div>
          {!!total && <span className="playhead" aria-hidden="true" style={{ left: position * pixelsPerMs }} />}
          {guide && <span className="clip-guide" aria-hidden="true" style={{ left: Math.min(contentWidth - 2, guide.position * pixelsPerMs) }} />}
        </div>
      </div>
    </div>
    {lifted && liftedTrack && liftedClip && createPortal(<div className="clip-lift" aria-hidden="true" style={{
      left: Math.max(4, Math.min(window.innerWidth - lifted.width - 4, lifted.x)),
      top: Math.max(4, Math.min(window.innerHeight - 48, lifted.y - 9)), width: lifted.width,
    }}>
      {liftedTrack.type === "audio" ? <Waveform peaks={peakRange(liftedClip, liftedTrack.source)} count={48} />
        : liftedTrack.posterPath ? <span className="film-strip" style={{ backgroundImage: `url("${contentUrl(liftedTrack.posterPath)}")` }} />
        : <Film size={17} />}
      <span className="clip-lift-caption">{liftedTrack.source?.name ?? liftedTrack.label}</span>
    </div>, document.body)}
  </section>;
}

function sameClip(first: Selection | null | undefined, second: Selection) {
  return first?.track === second.track && first.layerId === second.layerId && first.index === second.index;
}

function pinchGeometry(touches: TouchList, element: HTMLDivElement) {
  const [first, second] = [touches[0], touches[1]];
  return {
    x: (first.clientX + second.clientX) / 2 - element.getBoundingClientRect().left,
    distance: Math.max(1, Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY)),
  };
}
