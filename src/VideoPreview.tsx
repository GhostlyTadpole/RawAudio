import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { RefObject } from "react";
import { contentUrl } from "./native";
import type { Material, MediaDocument } from "./native";
import { backdrop, clipSpeed, cropRatios, defaultPicture, videoStackAt } from "./timeline";
import type { Draft, Picture, VideoFilter, VideoFrame } from "./timeline";

interface Size { width: number; height: number }

interface VideoPreviewProps {
  draft: Draft;
  media: MediaDocument | null;
  materials: Material[];
  duration: number;
  position: number;
  audio: RefObject<HTMLAudioElement | null>;
  start: number;
  playing: boolean;
  onPosition: (position: number) => void;
}

const previewFilters: Record<VideoFilter, string> = {
  none: "", mono: "grayscale(1)", warm: "sepia(.30) saturate(1.13)", cool: "sepia(.32) hue-rotate(155deg) saturate(1.22)",
  contrast: "contrast(1.25) saturate(1.2)", sepia: "sepia(1)",
};

function cropSize(size: Size, settings: Picture) {
  const sideways = settings.rotation % 180 !== 0;
  const width = sideways ? size.height : size.width;
  const height = sideways ? size.width : size.height;
  const ratio = settings.crop === "source" ? width / height : cropRatios[settings.crop];
  return { width: Math.min(width, height * ratio), height: Math.min(height, width / ratio), ratio };
}

export function VideoPreview({ draft, media, materials, duration, position, audio, start, playing, onPosition }: VideoPreviewProps) {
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

  function sourcePath(id: string) {
    return id === media?.source.id ? media.sourcePath : materials.find(item => item.source.id === id)?.sourcePath;
  }

  function remember(id: string, element: HTMLVideoElement) {
    const { videoWidth: width, videoHeight: height } = element;
    if (!width || !height) return;
    setSizes(current => current[id]?.width === width && current[id]?.height === height ? current : { ...current, [id]: { width, height } });
  }

  const keepFramesCurrent = useEffectEvent(() => {
    if (!audio.current || audio.current.ended) return;
    const head = start + audio.current.currentTime * 1000;
    const active = head < duration ? videoStackAt(draft, head) : [];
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

  return <>
    {referenceId && referencePath && !referenceSize && !frames.some(frame => frame.sourceId === referenceId) &&
      <video hidden preload="metadata" muted src={contentUrl(referencePath)} onLoadedMetadata={event => remember(referenceId, event.currentTarget)} />}
    <div className="picture" data-aspect={visual.aspect} style={{ backgroundColor: backdrop[visual.background],
      ...(ratio ? { width: "min(100cqw, " + 100 * ratio + "cqh)", height: "auto", aspectRatio: ratio } : {}),
    }}>
      {frames.map(frame => {
        const path = sourcePath(frame.sourceId);
        return path ? <PictureFrame key={frame.layerId ?? "primary"} frame={frame} uri={contentUrl(path)}
          size={sizes[frame.sourceId]} audio={audio} playing={playing} start={start} filter={visual.filter}
          onLoad={element => remember(frame.sourceId, element)} />
          : <span key={frame.layerId ?? "primary"} className="preview-missing">素材未下载</span>;
      })}
      {caption && <span className="preview-caption">{caption}</span>}
    </div>
  </>;
}

function PictureFrame({ frame, uri, size, audio, playing, start, filter, onLoad }: {
  frame: VideoFrame; uri: string; size?: Size; audio: RefObject<HTMLAudioElement | null>;
  playing: boolean; start: number; filter: VideoFilter; onLoad: (video: HTMLVideoElement) => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const { clip } = frame;
  const speed = clipSpeed(clip);
  const settings = clip.picture ?? defaultPicture;
  const inset = settings.inset;
  const percent = inset?.sizePercent ?? 100;
  const cropped = size && cropSize(size, settings);

  function seek(target: HTMLVideoElement, time: number) {
    if (!Number.isFinite(target.duration)) return;
    const desired = Math.min(time / 1000, Math.max(0, target.duration - 0.001));
    if ((!playing || !target.seeking) && Math.abs(target.currentTime - desired) > (playing ? 0.10 : 0.001)) target.currentTime = desired;
  }

  useEffect(() => {
    if (video.current && !playing) seek(video.current, frame.time);
  }, [frame.time, playing, uri]);

  useEffect(() => {
    const element = video.current;
    if (!element || !playing) return;
    element.playbackRate = speed;
    let request = 0;
    const update = () => {
      if (!audio.current || audio.current.ended) return;
      const position = start + audio.current.currentTime * 1000;
      if (position < frame.start || position >= frame.end) {
        element.pause();
        return;
      }
      seek(element, clip.startMs + (position - frame.start) * speed);
      request = requestAnimationFrame(update);
    };
    update();
    if (request) void element.play().catch(() => undefined);
    return () => {
      cancelAnimationFrame(request);
      element.pause();
    };
  }, [audio, clip, playing, speed, start, frame.start, frame.end, uri]);

  return <div className="picture-frame" data-sized={!!cropped} data-corner={inset?.corner}
    style={cropped ? { width: "min(" + percent + "%, " + percent * cropped.ratio + "cqh)", aspectRatio: cropped.ratio }
      : inset ? { width: percent + "%", height: percent + "%" } : undefined}>
    <video key={uri} ref={video} src={uri} muted playsInline preload="metadata"
      data-filter={settings.filter === "none" ? filter : settings.filter} data-rotation={settings.rotation}
      data-crop={settings.crop} data-speed={speed} style={size && cropped ? {
        width: 100 * size.width / cropped.width + "%", height: 100 * size.height / cropped.height + "%",
        transform: "translate(-50%, -50%) scaleX(" + (settings.mirror ? -1 : 1) + ") rotate(" + settings.rotation + "deg)",
        filter: [previewFilters[filter], previewFilters[settings.filter]].filter(Boolean).join(" ") || undefined,
      } : undefined} onLoadedMetadata={event => {
        onLoad(event.currentTarget);
        const time = playing && audio.current ? clip.startMs + Math.max(0, start + audio.current.currentTime * 1000 - frame.start) * speed : frame.time;
        seek(event.currentTarget, time);
      }} />
  </div>;
}
