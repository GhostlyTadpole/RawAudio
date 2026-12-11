export type MediaExtension = "wav" | "m4a" | "mp4" | "webm" | "ogg";
export type Format = "wav" | "m4a" | "mp4";
export const exportFormats = [
  { id: "mp4", label: "MP4 视频" }, { id: "wav", label: "WAV 音频" }, { id: "m4a", label: "M4A 音频" },
] as const;
export type VideoQuality = "original" | "high" | "balanced" | "compact";
export const videoQualities = [
  { id: "original", label: "原画", detail: "优先复用源画面" },
  { id: "high", label: "高清压缩", detail: "最高 1080p" },
  { id: "balanced", label: "均衡压缩", detail: "最高 720p" },
  { id: "compact", label: "小文件", detail: "最高 480p" },
] as const satisfies readonly { id: VideoQuality; label: string; detail: string }[];
export type Track = "audio" | "video";
export const maxTrackMs = 4 * 60 * 60 * 1000;
export const maxExtraTracks = 8;

export const effectPresets = [
  { id: "space", label: "混响", options: [
    { id: "studio", label: "录音棚" },
    { id: "room", label: "小房间" },
    { id: "bathroom", label: "浴室" },
    { id: "chamber", label: "室内乐厅" },
    { id: "hall", label: "大厅" },
    { id: "plate", label: "板式混响" },
    { id: "cathedral", label: "教堂" },
    { id: "theater", label: "大剧院" },
    { id: "ethereal", label: "空灵" },
  ] },
  { id: "echo", label: "回声", options: [
    { id: "slapback", label: "短回声" },
    { id: "echo", label: "标准回声" },
    { id: "pingpong", label: "乒乓回声" },
    { id: "longecho", label: "长回声" },
  ] },
  { id: "modulation", label: "调制", options: [
    { id: "chorus", label: "合唱" },
    { id: "flanger", label: "镶边" },
    { id: "vibrato", label: "音高颤音" },
    { id: "tremolo", label: "音量颤音" },
  ] },
  { id: "tone", label: "音色", options: [
    { id: "telephone", label: "电话人声" },
    { id: "bassboost", label: "低音增强" },
    { id: "clarity", label: "人声清晰" },
    { id: "compressor", label: "动态压缩" },
  ] },
] as const;

export type Preset = (typeof effectPresets)[number]["options"][number]["id"];

export function presetGroup(preset: Preset) {
  return effectPresets.find(group => group.options.some(option => option.id === preset)) ?? effectPresets[0];
}

export function presetLabel(preset: Preset) {
  return presetGroup(preset).options.find(option => option.id === preset)?.label ?? preset;
}

export interface Selection {
  track: Track;
  index: number;
  layerId?: string;
}

export type ClipEdit = { kind: "move"; to: number } | { kind: "place"; at: number } | { kind: "start" | "end"; delta: number };

export interface Caption {
  text: string;
  startMs: number;
  endMs: number;
}

export interface VisualSettings {
  aspect: "source" | "portrait" | "landscape";
  background: "black" | "graphite" | "indigo";
  filter: VideoFilter;
  caption: Caption | null;
}

export const videoFilters = [
  { id: "none", label: "原色" }, { id: "mono", label: "黑白" }, { id: "warm", label: "暖色" },
  { id: "cool", label: "冷色" }, { id: "contrast", label: "鲜明" }, { id: "sepia", label: "复古" },
] as const;
export type VideoFilter = (typeof videoFilters)[number]["id"];
export const cropPresets = [
  { id: "source", label: "原始" }, { id: "square", label: "1:1" },
  { id: "portrait", label: "9:16" }, { id: "landscape", label: "16:9" },
] as const;
export type Crop = (typeof cropPresets)[number]["id"];
export const cropRatios: Record<Exclude<Crop, "source">, number> = { square: 1, portrait: 9 / 16, landscape: 16 / 9 };
export const cropUnits = 1000;
export const minCropSize = 50;

export interface CropRect { x: number; y: number; width: number; height: number }

export interface Picture {
  rotation: number;
  crop: Crop;
  cropRect?: CropRect;
  mirror: boolean;
  filter: VideoFilter;
  inset?: Inset;
  mask?: "rectangle" | "ellipse";
}

export const insetCorners = [
  { id: "topLeft", label: "左上" }, { id: "topRight", label: "右上" },
  { id: "bottomLeft", label: "左下" }, { id: "bottomRight", label: "右下" },
] as const;
export interface Inset {
  corner: (typeof insetCorners)[number]["id"];
  sizePercent: number;
}

export const defaultPicture: Picture = { rotation: 0, crop: "source", mirror: false, filter: "none" };

export function rotatePicture(picture: Picture, rotation: number): Picture {
  let cropRect = picture.cropRect;
  const turns = ((rotation - picture.rotation) / 90 * (picture.mirror ? -1 : 1) + 4) % 4;
  for (let i = 0; cropRect && i < turns; i++) {
    const { x, y, width, height } = cropRect;
    cropRect = { x: cropUnits - y - height, y: x, width: height, height: width };
  }
  return { ...picture, rotation, cropRect };
}

export const defaultVisual: VisualSettings = { aspect: "source", background: "black", filter: "none", caption: null };
export const backdrop: Record<VisualSettings["background"], string> = { black: "#151515", graphite: "#3b3b3b", indigo: "#211f37" };

export interface Source {
  id: string;
  name: string;
  extension: MediaExtension;
  durationMs: number;
  video: boolean;
  frameRate?: number;
  hasAudio?: boolean;
  peaks: number[];
}

export interface Clip {
  startMs: number;
  endMs: number;
  volume: number;
  speedPercent?: number;
  fades?: { fadeInMs: number; fadeOutMs: number };
  picture?: Picture;
  gapBeforeMs?: number;
  transition?: Transition;
  denoise?: "light" | "strong";
  motion?: MotionKeyframe[];
}

export interface Transition { color: "black" | "white"; durationMs: number }
export interface MotionKeyframe { at: number; zoomPercent: number }

export interface Layer {
  id: string;
  kind: Track;
  sourceId: string;
  offsetMs: number;
  clips: Clip[];
  mix?: TrackMix;
}

export interface TrackMix {
  volume: number;
  balance: number;
  muted: boolean;
  solo: boolean;
}

export const defaultTrackMix: TrackMix = { volume: 100, balance: 0, muted: false, solo: false };

export interface Draft {
  sourceId: string;
  clips: Clip[];
  audioMix?: TrackMix;
  videoClips: Clip[];
  layers?: Layer[];
  visual: VisualSettings;
  positionMs: number;
  reverb: { preset: Preset; strength: number };
}

export const clipSpeed = (clip: Clip) => (clip.speedPercent ?? 100) / 100;
export const sourceLength = (clip: Clip) => clip.endMs - clip.startMs;
export const clipDuration = (clip: Clip) => Math.max(1, Math.round(sourceLength(clip) / clipSpeed(clip)));
export const sourceElapsed = (clip: Clip, ms: number) => Math.round(ms * clipSpeed(clip));
export const clipGap = (clip?: Clip) => clip?.gapBeforeMs ?? 0;
export const duration = (clips: Clip[]) => clips.reduce((total, clip) => total + clipGap(clip) + clipDuration(clip), 0);
export const offsetOf = (clips: Clip[], index: number) => duration(clips.slice(0, index)) + clipGap(clips[index]);
export const layerFor = (draft: Draft | null, id?: string) => draft?.layers?.find(layer => layer.id === id);
export const trackClips = (draft: Draft, track: Track, layerId?: string) => layerId
  ? layerFor(draft, layerId)?.clips ?? [] : track === "audio" ? draft.clips : draft.videoClips;
export const trackEnd = (draft: Draft | null, track: Track) => draft
  ? Math.max(duration(trackClips(draft, track)), ...(draft.layers ?? []).filter(layer => layer.kind === track)
    .map(layer => layer.offsetMs + duration(layer.clips))) : 0;
export const projectDuration = (draft: Draft | null) => Math.max(trackEnd(draft, "audio"), trackEnd(draft, "video"));

export function clipAt(clips: Clip[], position: number) {
  let start = 0;
  if (position < 0) return null;
  for (const [index, clip] of clips.entries()) {
    start += clipGap(clip);
    const end = start + clipDuration(clip);
    if (position < start) return null;
    if (position < end) return { clip, index, start, end, time: clip.startMs + (position - start) * clipSpeed(clip),
      outgoing: clipGap(clips[index + 1]) ? undefined : clips[index + 1]?.transition };
    start = end;
  }
  return null;
}

export function clipZoom(clip: Clip, elapsed: number) {
  const keys = clip.motion;
  if (!keys?.length) return 100;
  const position = elapsed * 1000 / clipDuration(clip);
  const next = keys.findIndex(key => key.at >= position);
  if (next === 0) return keys[0].zoomPercent;
  if (next === -1) return keys[keys.length - 1].zoomPercent;
  const left = keys[next - 1];
  const right = keys[next];
  return left.zoomPercent + (right.zoomPercent - left.zoomPercent) * (position - left.at) / (right.at - left.at);
}

function motionRange(clip: Clip, from: number, to: number) {
  if (!clip.motion?.length) return undefined;
  const length = clipDuration(clip);
  const first = from * 1000 / length;
  const last = to * 1000 / length;
  const ranged = [
    { at: 0, zoomPercent: Math.round(clipZoom(clip, from)) },
    ...clip.motion.filter(key => key.at > first && key.at < last).map(key => ({ ...key, at: Math.round(1000 * (key.at - first) / (last - first)) })),
    { at: 1000, zoomPercent: Math.round(clipZoom(clip, to)) },
  ];
  return ranged.filter((key, index) => key.at !== ranged[index + 1]?.at);
}

export function placeClip(clips: Clip[], index: number, at: number, offset = 0) {
  const clip = clips[index];
  if (!clip) return null;
  const length = clipDuration(clip);
  const limit = maxTrackMs - offset;
  let cursor = 0;
  const placed = clips.map((item, i) => {
    const start = cursor + clipGap(item);
    cursor = start + clipDuration(item);
    return { item, start, end: cursor, i };
  }).filter(item => item.i !== index);
  let start = 0;
  let position: number | undefined;
  for (const next of [...placed, { start: limit, end: limit }]) {
    const last = next.start - length;
    if (last >= start) {
      const candidate = Math.max(start, Math.min(last, Math.round(at)));
      if (position === undefined || Math.abs(candidate - at) < Math.abs(position - at)) position = candidate;
    }
    start = next.end;
  }
  if (position === undefined || position === offsetOf(clips, index)) return null;
  placed.push({ item: clip, start: position, end: position + length, i: index });
  placed.sort((a, b) => a.start - b.start);
  let end = 0;
  return { position, index: placed.findIndex(item => item.i === index), clips: placed.map(({ item, start, end: nextEnd }) => {
    const gap = start - end;
    end = nextEnd;
    return { ...item, gapBeforeMs: gap || undefined };
  }) };
}

export interface VideoFrame extends NonNullable<ReturnType<typeof clipAt>> {
  sourceId: string;
  layerId?: string;
}

export function videoStackAt(draft: Draft, time: number): VideoFrame[] {
  const visible: VideoFrame[] = [];
  const layers = draft.layers ?? [];
  for (let index = layers.length - 1; index >= 0; index--) {
    const layer = layers[index];
    if (layer.kind !== "video") continue;
    const hit = clipAt(layer.clips, time - layer.offsetMs);
    if (!hit) continue;
    visible.push({ ...hit, start: hit.start + layer.offsetMs, end: hit.end + layer.offsetMs, sourceId: layer.sourceId, layerId: layer.id });
    if (!hit.clip.picture?.inset && !hit.clip.picture?.mask) return visible.reverse();
  }
  const hit = clipAt(draft.videoClips, time);
  if (hit) visible.push({ ...hit, sourceId: draft.sourceId });
  return visible.reverse();
}

export function videoAt(draft: Draft, position: number) {
  return videoStackAt(draft, Math.min(position, Math.max(0, trackEnd(draft, "video") - 1))).at(-1) ?? null;
}

export function fitFades(clip: Clip): Clip {
  if (!clip.fades) return clip;
  const length = clipDuration(clip);
  const fadeInMs = Math.min(length, clip.fades.fadeInMs);
  const fadeOutMs = Math.min(length, clip.fades.fadeOutMs);
  return { ...clip, fades: fadeInMs || fadeOutMs ? { fadeInMs, fadeOutMs } : undefined };
}

export function minimumClipMs(track: Track, frameRate?: number) {
  return track === "video" ? Math.ceil(1000 / (frameRate && frameRate > 0 ? frameRate : 30)) : 1;
}

export function editTrack(clips: Clip[], index: number, change: ClipEdit, source: Source, track: Track, offset = 0) {
  const clip = clips[index];
  if (!clip) return null;
  if (change.kind === "place") return placeClip(clips, index, change.at, offset);
  if (change.kind === "move") {
    const target = Math.max(0, Math.min(clips.length - 1, change.to));
    if (target === index) return null;
    const ordered = clips.slice();
    ordered.splice(index, 1);
    ordered.splice(target, 0, clip);
    return { clips: ordered, index: target, position: offsetOf(ordered, target) };
  }
  const minimum = Math.min(sourceLength(clip), minimumClipMs(track, source.frameRate));
  const remaining = maxTrackMs - offset - duration(clips) + clipDuration(clip);
  const sourceRemaining = Math.ceil((remaining + 0.5) * clipSpeed(clip)) - 1;
  const delta = sourceElapsed(clip, change.delta);
  const updated = change.kind === "start"
    ? { ...clip, startMs: Math.max(0, clip.endMs - sourceRemaining, Math.min(clip.endMs - minimum, clip.startMs + delta)) }
    : { ...clip, endMs: Math.min(source.durationMs, clip.startMs + sourceRemaining, Math.max(clip.startMs + minimum, clip.endMs + delta)) };
  if (updated.startMs === clip.startMs && updated.endMs === clip.endMs) return null;
  return {
    clips: clips.map((item, offset) => offset === index ? fitFades(updated) : item),
    index,
    position: offsetOf(clips, index) + (change.kind === "end" ? clipDuration(updated) : 0),
  };
}

export function split(clips: Clip[], index: number, positionMs: number, minimum = 1): Clip[] | null {
  const clip = clips[index];
  if (!clip) return null;
  const played = positionMs - offsetOf(clips, index);
  const cut = clip.startMs + sourceElapsed(clip, played);
  if (cut - clip.startMs < minimum || clip.endMs - cut < minimum || clips.length >= 256) return null;
  const start = fitFades({ ...clip, endMs: cut, motion: motionRange(clip, 0, played), fades: clip.fades && { ...clip.fades, fadeOutMs: 0 } });
  const end = fitFades({ ...clip, startMs: cut, gapBeforeMs: undefined, transition: undefined,
    motion: motionRange(clip, played, clipDuration(clip)), fades: clip.fades && { ...clip.fades, fadeInMs: 0 } });
  return [...clips.slice(0, index), start, end, ...clips.slice(index + 1)];
}

export function sourcePosition(clips: Clip[], positionMs: number): number {
  let remaining = positionMs;
  for (const clip of clips) {
    remaining -= clipGap(clip);
    if (remaining < 0) return clip.startMs;
    if (remaining < clipDuration(clip)) return clip.startMs + remaining * clipSpeed(clip);
    remaining -= clipDuration(clip);
  }
  return clips.at(-1)?.endMs ?? 0;
}

export function stepFrame(clips: Clip[], position: number, frameRate: number | undefined, direction: -1 | 1): number {
  const step = 1000 / (frameRate && Number.isFinite(frameRate) && frameRate > 0 ? frameRate : 30);
  let offset = 0;
  for (const [index, clip] of clips.entries()) {
    offset += clipGap(clip);
    if (position < offset) return direction === 1 ? offset : Math.max(0, position - Math.round(step));
    const end = offset + clipDuration(clip);
    if (position < end) {
      const source = clip.startMs + (position - offset) * clipSpeed(clip);
      const frame = Math.floor((source + 0.5) / step) + direction;
      const next = Math.round(frame * step);
      if (next >= clip.endMs) return end;
      if (next >= clip.startMs) return offset + Math.round((next - clip.startMs) / clipSpeed(clip));
      const previous = clips[index - 1];
      if (!previous) return offset;
      const last = Math.round(Math.floor((previous.endMs - 0.5) / step) * step);
      return offset - clipGap(clip) - clipDuration(previous) + Math.round((Math.max(previous.startMs, last) - previous.startMs) / clipSpeed(previous));
    }
    if (position === end && index === clips.length - 1 && direction === -1) {
      const last = Math.round(Math.floor((clip.endMs - 0.5) / step) * step);
      return offset + Math.round((Math.max(clip.startMs, last) - clip.startMs) / clipSpeed(clip));
    }
    offset = end;
  }
  const index = direction === 1 ? Math.floor((position + 0.5) / step) + 1 : Math.ceil((position - 0.5) / step) - 1;
  return Math.max(0, Math.round(index * step));
}

export function clock(ms: number) {
  const total = Math.floor(Math.max(0, ms) / 1000);
  const part = (value: number) => String(value).padStart(2, "0");
  return part(Math.floor(total / 60)) + ":" + part(total % 60);
}

export function preciseClock(ms: number) {
  return clock(ms) + "." + String(Math.round(ms) % 1000).padStart(3, "0");
}

export function fileStem(name: string) {
  return name.replace(/\.[^.]+$/, "");
}
