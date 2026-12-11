import { Check, RotateCw } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { contentUrl } from "./native";
import type { Material, MediaDocument } from "./native";
import { backdrop, clipDuration, clipSpeed, clipZoom, cropRatios, cropUnits, defaultPicture, minCropSize, rotatePicture, videoStackAt } from "./timeline";
import type { CropRect, Draft, Picture, Selection, VideoFilter, VideoFrame } from "./timeline";

interface Size { width: number; height: number }

interface VideoPreviewProps {
  draft: Draft;
  media: MediaDocument | null;
  materials: Material[];
  duration: number;
  position: number;
  readPosition: () => number | null;
  playing: boolean;
  selected: Selection | null;
  editing: boolean;
  disabled: boolean;
  onPosition: (position: number) => void;
  onSelect: (frame: VideoFrame) => void;
  onChange: (frame: VideoFrame, picture: Picture) => void;
  onClose: () => void;
}

const previewFilters: Record<VideoFilter, string> = {
  none: "", mono: "grayscale(1)", warm: "sepia(.30) saturate(1.13)", cool: "sepia(.32) hue-rotate(155deg) saturate(1.22)",
  contrast: "contrast(1.25) saturate(1.2)", sepia: "sepia(1)",
};

function turnedSize(size: Size, rotation: number) {
  return rotation % 180 ? { width: size.height, height: size.width } : size;
}

function cropSize(size: Size, settings: Picture) {
  const { width, height } = turnedSize(size, settings.rotation);
  const rect = settings.cropRect;
  if (rect) {
    const croppedWidth = width * rect.width / cropUnits;
    const croppedHeight = height * rect.height / cropUnits;
    return { width: croppedWidth, height: croppedHeight, ratio: croppedWidth / croppedHeight,
      left: 100 * (cropUnits / 2 - rect.x) / rect.width, top: 100 * (cropUnits / 2 - rect.y) / rect.height };
  }
  const ratio = settings.crop === "source" ? width / height : cropRatios[settings.crop];
  return { width: Math.min(width, height * ratio), height: Math.min(height, width / ratio), ratio, left: 50, top: 50 };
}

export function VideoPreview({ draft, media, materials, duration, position, readPosition, playing, onPosition,
  selected, editing, disabled, onSelect, onChange, onClose }: VideoPreviewProps) {
  const [sizes, setSizes] = useState<Record<string, Size>>({});
  const frames = videoStackAt(draft, Math.min(position, Math.max(0, duration - 1)));
  const firstLayer = draft.layers?.find(layer => layer.kind === "video" && layer.clips.length);
  const referenceClip = draft.videoClips[0] ?? firstLayer?.clips[0];
  const referenceId = draft.videoClips.length ? draft.sourceId : firstLayer?.sourceId;
  const referenceSize = referenceId ? sizes[referenceId] : undefined;
  const referencePath = referenceId ? sourcePath(referenceId) : undefined;
  const visual = draft.visual;
  const ratio = visual.aspect === "portrait" ? 9 / 16 : visual.aspect === "landscape" ? 16 / 9
    : referenceSize && cropSize(referenceSize, referenceClip?.picture ?? defaultPicture).ratio;
  const caption = visual.caption && position >= visual.caption.startMs && position < visual.caption.endMs ? visual.caption.text : null;
  const editingFrame = editing && selected?.track === "video"
    ? frames.find(frame => frame.index === selected.index && frame.layerId === selected.layerId) : undefined;
  const editingPath = editingFrame && sourcePath(editingFrame.sourceId);
  const editingSize = editingFrame && sizes[editingFrame.sourceId];

  function sourcePath(id: string) {
    return id === media?.source.id ? media.sourcePath : materials.find(item => item.source.id === id)?.sourcePath;
  }

  function remember(id: string, element: HTMLVideoElement) {
    const { videoWidth: width, videoHeight: height } = element;
    if (!width || !height) return;
    setSizes(current => current[id]?.width === width && current[id]?.height === height ? current : { ...current, [id]: { width, height } });
  }

  const keepFramesCurrent = useEffectEvent(() => {
    const head = readPosition();
    if (head === null || head > duration) return;
    const active = videoStackAt(draft, Math.min(head, Math.max(0, duration - 1)));
    if (active.length !== frames.length || active.some((frame, index) => frame.clip !== frames[index].clip || frame.layerId !== frames[index].layerId)) {
      onPosition(Math.round(head));
    }
  });

  useEffect(() => {
    if (!playing) return;
    let request = 0;
    const update = () => {
      keepFramesCurrent();
      request = requestAnimationFrame(update);
    };
    request = requestAnimationFrame(update);
    return () => cancelAnimationFrame(request);
  }, [playing]);

  if (editingFrame && editingPath && editingSize) return <PictureEditor
    key={`${editingFrame.sourceId}/${editingFrame.layerId ?? "primary"}/${editingFrame.index}`}
    uri={contentUrl(editingPath)} size={editingSize} time={editingFrame.time} picture={editingFrame.clip.picture ?? defaultPicture}
    onChange={picture => onChange(editingFrame, picture)} onClose={onClose} />;

  return <>
    {referenceId && referencePath && !referenceSize && !frames.some(frame => frame.sourceId === referenceId) &&
      <video hidden preload="metadata" muted src={contentUrl(referencePath)} onLoadedMetadata={event => remember(referenceId, event.currentTarget)} />}
    <div className="picture" data-aspect={visual.aspect} style={{ backgroundColor: backdrop[visual.background],
      ...(ratio ? { width: "min(100cqw, " + 100 * ratio + "cqh)", height: "auto", aspectRatio: ratio } : {}),
    }}>
      {frames.map(frame => {
        const path = sourcePath(frame.sourceId);
        return path ? <PictureFrame key={frame.layerId ?? "primary"} frame={frame} uri={contentUrl(path)}
          size={sizes[frame.sourceId]} readPosition={readPosition} playing={playing} filter={visual.filter} background={backdrop[visual.background]}
          disabled={disabled} onSelect={() => onSelect(frame)} onLoad={element => remember(frame.sourceId, element)} />
          : <span key={frame.layerId ?? "primary"} className="preview-missing">素材未下载</span>;
      })}
      {caption && <span className="preview-caption">{caption}</span>}
    </div>
  </>;
}

function PictureFrame({ frame, uri, size, readPosition, playing, filter, background, disabled, onSelect, onLoad }: {
  frame: VideoFrame; uri: string; size?: Size; readPosition: () => number | null;
  playing: boolean; filter: VideoFilter; background: string; disabled: boolean; onSelect: () => void;
  onLoad: (video: HTMLVideoElement) => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const motion = useRef<HTMLDivElement>(null);
  const fade = useRef<HTMLSpanElement>(null);
  const { clip } = frame;
  const speed = clipSpeed(clip);
  const settings = clip.picture ?? defaultPicture;
  const inset = settings.inset;
  const percent = inset?.sizePercent ?? 100;
  const cropped = size && cropSize(size, settings);
  const affected = !!(clip.motion?.length || clip.transition || frame.outgoing || settings.mask);
  const widthPercent = affected ? 100 : percent;
  const elapsed = (frame.time - clip.startMs) / speed;

  function updateEffects(time: number) {
    if (motion.current) motion.current.style.transform = "scale(" + clipZoom(clip, time) / 100 + ")";
    if (fade.current) {
      const shading = transitionAt(frame, time);
      fade.current.style.backgroundColor = shading.color;
      fade.current.style.opacity = String(shading.opacity);
    }
  }

  useEffect(() => {
    if (video.current && !playing) seekVideo(video.current, frame.time);
  }, [frame.time, playing, uri]);

  useEffect(() => {
    const element = video.current;
    if (!element || !playing) return;
    element.playbackRate = speed;
    let request = 0;
    let lastPosition = -1;
    let lastAdvance = performance.now();
    let lastSeek = -Infinity;
    const update = (now: number) => {
      const position = readPosition();
      if (position !== null && position >= frame.start && position < frame.end) {
        if (position !== lastPosition) lastAdvance = now;
        lastPosition = position;
        const time = clip.startMs + (position - frame.start) * speed;
        const drift = time / 1000 - element.currentTime;
        if (element.readyState >= 1 && !element.seeking && Math.abs(drift) > 0.24 * speed && now - lastSeek > 440) {
          seekVideo(element, time);
          lastSeek = now;
        } else if (!element.seeking) {
          const rate = speed * Math.max(0.92, Math.min(1.08, 1 + drift * 0.45));
          if (Math.abs(element.playbackRate - rate) > 0.015) element.playbackRate = rate;
        }
        if (now - lastAdvance > 120) element.pause();
        else if (element.paused && !element.seeking && element.readyState >= 2 && !element.ended) void element.play().catch(() => undefined);
        if (affected) updateEffects(position - frame.start);
      } else {
        element.pause();
      }
      request = requestAnimationFrame(update);
    };
    const position = readPosition();
    if (position !== null) seekVideo(element, clip.startMs + Math.max(0, position - frame.start) * speed);
    request = requestAnimationFrame(update);
    return () => {
      cancelAnimationFrame(request);
      element.pause();
    };
  }, [readPosition, clip, playing, speed, frame.start, frame.end, frame.outgoing, uri, affected]);

  const picture = <div className="picture-frame" data-sized={!!cropped} data-corner={affected ? undefined : inset?.corner}
    style={cropped ? { width: "min(" + widthPercent + "%, " + widthPercent * cropped.ratio + "cqh)", aspectRatio: cropped.ratio }
      : inset && !affected ? { width: percent + "%", height: percent + "%" } : undefined}>
    <video key={uri} ref={video} src={uri} muted playsInline preload="metadata"
      data-filter={settings.filter === "none" ? filter : settings.filter} data-rotation={settings.rotation}
      data-crop={settings.cropRect ? "custom" : settings.crop} data-speed={speed} style={size && cropped ? {
        width: 100 * size.width / cropped.width + "%", height: 100 * size.height / cropped.height + "%",
        left: cropped.left + "%", top: cropped.top + "%",
        transform: "translate(-50%, -50%) scaleX(" + (settings.mirror ? -1 : 1) + ") rotate(" + settings.rotation + "deg)",
        filter: [previewFilters[filter], previewFilters[settings.filter]].filter(Boolean).join(" ") || undefined,
      } : undefined} onLoadedMetadata={event => {
        onLoad(event.currentTarget);
        const position = playing ? readPosition() : null;
        seekVideo(event.currentTarget, position === null ? frame.time : clip.startMs + Math.max(0, position - frame.start) * speed);
      }} />
    <button className="picture-select" type="button" aria-label="调整预览画面" title="调整预览画面" disabled={disabled} onClick={onSelect} />
  </div>;
  if (!affected) return picture;

  const shading = transitionAt(frame, elapsed);
  return <div className="picture-effects" data-corner={inset?.corner} data-mask={settings.mask}
    style={{ backgroundColor: background, ...(inset ? { width: percent + "%", height: percent + "%" } : {}) }}>
    <div ref={motion} className="picture-motion" style={{ transform: "scale(" + clipZoom(clip, elapsed) / 100 + ")" }}>{picture}</div>
    <span ref={fade} className="picture-fade" aria-hidden="true" style={{ backgroundColor: shading.color, opacity: shading.opacity }} />
  </div>;
}

function seekVideo(video: HTMLVideoElement, time: number) {
  if (!Number.isFinite(video.duration)) return;
  const desired = Math.min(time / 1000, Math.max(0, video.duration - 0.001));
  if (Math.abs(video.currentTime - desired) > 0.001) video.currentTime = desired;
}

const cropHandles = [
  { id: "nw", label: "左上裁剪手柄" }, { id: "ne", label: "右上裁剪手柄" },
  { id: "sw", label: "左下裁剪手柄" }, { id: "se", label: "右下裁剪手柄" },
] as const;
type PictureHandle = (typeof cropHandles)[number]["id"] | "move" | "rotate";

function cropBounds(size: Size, picture: Picture): CropRect {
  if (picture.cropRect) return picture.cropRect;
  const full = turnedSize(size, picture.rotation);
  const cropped = cropSize(size, picture);
  const width = Math.max(minCropSize, Math.round(cropUnits * cropped.width / full.width));
  const height = Math.max(minCropSize, Math.round(cropUnits * cropped.height / full.height));
  return { x: Math.floor((cropUnits - width) / 2), y: Math.floor((cropUnits - height) / 2), width, height };
}

function moveCrop(rect: CropRect, handle: PictureHandle, dx: number, dy: number) {
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
  if (handle === "move") return { ...rect, x: clamp(rect.x + dx, 0, cropUnits - rect.width),
    y: clamp(rect.y + dy, 0, cropUnits - rect.height) };
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const x = handle.endsWith("w") ? clamp(rect.x + dx, 0, right - minCropSize) : rect.x;
  const y = handle.startsWith("n") ? clamp(rect.y + dy, 0, bottom - minCropSize) : rect.y;
  return { x, y, width: (handle.endsWith("e") ? clamp(right + dx, x + minCropSize, cropUnits) : right) - x,
    height: (handle.startsWith("s") ? clamp(bottom + dy, y + minCropSize, cropUnits) : bottom) - y };
}

function changedCrop(before: CropRect, after: CropRect) {
  return before.x !== after.x || before.y !== after.y || before.width !== after.width || before.height !== after.height;
}

function PictureEditor({ uri, size, time, picture, onChange, onClose }: {
  uri: string; size: Size; time: number; picture: Picture; onChange: (picture: Picture) => void; onClose: () => void;
}) {
  const source = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const rotateButton = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ id: number; handle: PictureHandle; pointer: HTMLButtonElement; bounds: DOMRect;
    x: number; y: number; rect: CropRect; base: Picture; moved: boolean; pending?: Picture } | null>(null);
  const [preview, setPreview] = useState<Picture | null>(null);
  const current = preview ?? picture;
  const box = cropBounds(size, current);
  const full = turnedSize(size, current.rotation);
  const ratio = full.width / full.height;

  useEffect(() => {
    if (video.current) seekVideo(video.current, time);
  }, [time, uri]);

  useEffect(() => rotateButton.current?.focus(), []);

  function begin(event: PointerEvent<HTMLButtonElement>, handle: PictureHandle) {
    if (!event.isPrimary || event.button !== 0 || !source.current || drag.current) return;
    const pointer = event.currentTarget;
    drag.current = { id: event.pointerId, handle, pointer, bounds: source.current.getBoundingClientRect(),
      x: event.clientX, y: event.clientY, rect: box, base: picture, moved: false };
    pointer.setPointerCapture(event.pointerId);
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const gesture = drag.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    const dx = event.clientX - gesture.x;
    const dy = event.clientY - gesture.y;
    if (!gesture.moved && Math.hypot(dx, dy) < 3) return;
    gesture.moved = true;
    if (gesture.handle === "rotate") {
      const centerX = gesture.bounds.left + gesture.bounds.width / 2;
      const centerY = gesture.bounds.top + gesture.bounds.height / 2;
      const start = Math.atan2(gesture.y - centerY, gesture.x - centerX);
      const end = Math.atan2(event.clientY - centerY, event.clientX - centerX);
      const rotation = (gesture.base.rotation + Math.round((end - start) / (Math.PI / 2)) * 90 + 360) % 360;
      gesture.pending = rotation !== gesture.base.rotation ? rotatePicture(gesture.base, rotation) : undefined;
    } else {
      const rect = moveCrop(gesture.rect, gesture.handle, Math.round(dx * cropUnits / gesture.bounds.width),
        Math.round(dy * cropUnits / gesture.bounds.height));
      gesture.pending = changedCrop(gesture.rect, rect) ? { ...gesture.base, crop: "source", cropRect: rect } : undefined;
    }
    setPreview(gesture.pending ?? null);
  }

  function end(commit: boolean, id = drag.current?.id) {
    const gesture = drag.current;
    if (!gesture || gesture.id !== id) return;
    drag.current = null;
    setPreview(null);
    if (gesture.pointer.hasPointerCapture(gesture.id)) gesture.pointer.releasePointerCapture(gesture.id);
    if (commit && gesture.pending) onChange(gesture.pending);
    else if (commit && !gesture.moved && gesture.handle === "rotate") onChange(rotatePicture(picture, (picture.rotation + 90) % 360));
  }

  function key(event: KeyboardEvent<HTMLButtonElement>, handle: PictureHandle) {
    const step = event.shiftKey ? 50 : 10;
    const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
    const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
    if ((!dx && !dy) || drag.current) return;
    event.preventDefault();
    if (handle === "rotate") onChange(rotatePicture(picture, (picture.rotation + (dx < 0 || dy < 0 ? 270 : 90)) % 360));
    else {
      const next = moveCrop(box, handle, dx, dy);
      if (changedCrop(box, next)) onChange({ ...picture, crop: "source", cropRect: next });
    }
  }

  function grip(handle: PictureHandle) {
    return {
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => begin(event, handle), onPointerMove: move,
      onPointerUp: (event: PointerEvent<HTMLButtonElement>) => end(true, event.pointerId),
      onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => end(false, event.pointerId),
      onLostPointerCapture: (event: PointerEvent<HTMLButtonElement>) => end(false, event.pointerId),
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => key(event, handle),
    };
  }

  return <div className="picture-editor" role="group" aria-label="预览画面调整" onKeyDown={event => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    if (drag.current) end(false);
    else onClose();
  }}>
    <button className="picture-done" type="button" aria-label="完成画面调整" title="完成画面调整" onClick={onClose}><Check size={17} /></button>
    <div className="picture-edit-source" ref={source} style={{ width: `min(calc(100cqw - 24px), calc((100cqh - 66px) * ${ratio}))`, aspectRatio: ratio }}>
      <div className="picture-edit-image"><video ref={video} src={uri} muted playsInline preload="metadata"
        style={{ width: 100 * size.width / full.width + "%", height: 100 * size.height / full.height + "%",
          transform: `translate(-50%, -50%) scaleX(${current.mirror ? -1 : 1}) rotate(${current.rotation}deg)` }}
        onLoadedMetadata={event => seekVideo(event.currentTarget, time)} /></div>
      <div className="picture-crop-box" style={{ left: box.x / 10 + "%", top: box.y / 10 + "%", width: box.width / 10 + "%", height: box.height / 10 + "%" }}>
        <button className="picture-crop-move" type="button" aria-label="移动裁剪范围" {...grip("move")} />
        {cropHandles.map(({ id, label }) => <button key={id} className="picture-crop-handle" data-corner={id}
          type="button" aria-label={label} {...grip(id)} />)}
      </div>
      <button className="picture-rotate" type="button" ref={rotateButton} aria-label="旋转画面" title="拖动旋转，点击转动 90°"
        {...grip("rotate")} onClick={event => { if (event.detail === 0) onChange(rotatePicture(picture, (picture.rotation + 90) % 360)); }}>
        <RotateCw size={16} aria-hidden="true" />
      </button>
    </div>
  </div>;
}

function transitionAt(frame: VideoFrame, elapsed: number) {
  const length = clipDuration(frame.clip);
  const half = Math.min(length / 2, (frame.clip.transition?.durationMs ?? 0) / 2);
  if (frame.clip.transition && half > 0 && elapsed < half) {
    return { color: frame.clip.transition.color, opacity: Math.max(0, Math.min(1, 1 - elapsed / half)) };
  }
  const out = Math.min(length / 2, (frame.outgoing?.durationMs ?? 0) / 2);
  if (frame.outgoing && out > 0 && elapsed > length - out) {
    return { color: frame.outgoing.color, opacity: Math.min(1, (elapsed - length + out) / out) };
  }
  return { color: "transparent", opacity: 0 };
}
