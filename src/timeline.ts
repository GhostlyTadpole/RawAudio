export type MediaExtension = "wav" | "m4a" | "mp4" | "webm" | "ogg";
export type Format = "wav" | "m4a" | "mp4";
export type VideoQuality = "original" | "high" | "balanced" | "compact";
export const videoQualities = [
  { id: "original", label: "原画", detail: "优先复用源画面" },
  { id: "high", label: "高清压缩", detail: "最高 1080p" },
  { id: "balanced", label: "均衡压缩", detail: "最高 720p" },
  { id: "compact", label: "小文件", detail: "最高 480p" },
] as const satisfies readonly { id: VideoQuality; label: string; detail: string }[];
export type Track = "audio" | "video";

export const effectPresets = [
  { label: "空间混响", options: [
    { id: "studio", label: "录音棚" },
    { id: "room", label: "小房间" },
    { id: "bathroom", label: "浴室" },
    { id: "chamber", label: "室内乐厅" },
    { id: "hall", label: "大厅" },
    { id: "plate", label: "板式混响" },
    { id: "cathedral", label: "教堂" },
    { id: "theater", label: "大剧院" },
  ] },
  { label: "延迟回声", options: [
    { id: "slapback", label: "短回声" },
    { id: "echo", label: "标准回声" },
    { id: "pingpong", label: "乒乓回声" },
    { id: "longecho", label: "长回声" },
  ] },
  { label: "调制", options: [
    { id: "chorus", label: "合唱" },
    { id: "flanger", label: "镶边" },
    { id: "vibrato", label: "音高颤音" },
    { id: "tremolo", label: "音量颤音" },
  ] },
  { label: "音色与动态", options: [
    { id: "telephone", label: "电话人声" },
    { id: "bassboost", label: "低音增强" },
    { id: "clarity", label: "人声清晰" },
    { id: "compressor", label: "动态压缩" },
  ] },
] as const;

export type Preset = (typeof effectPresets)[number]["options"][number]["id"];

export interface Selection {
  track: Track;
  index: number;
}

export interface Caption {
  text: string;
  startMs: number;
  endMs: number;
}

export interface VisualSettings {
  aspect: "source" | "portrait" | "landscape";
  background: "black" | "graphite" | "indigo";
  filter: "none" | "mono" | "warm";
  caption: Caption | null;
}

export const defaultVisual: VisualSettings = { aspect: "source", background: "black", filter: "none", caption: null };
export const backdrop: Record<VisualSettings["background"], string> = { black: "#151515", graphite: "#3b3b3b", indigo: "#211f37" };

export interface Source {
  id: string;
  name: string;
  extension: MediaExtension;
  durationMs: number;
  video: boolean;
  hasAudio?: boolean;
  peaks: number[];
}

export interface Clip {
  startMs: number;
  endMs: number;
  volume: number;
}

export interface Draft {
  sourceId: string;
  clips: Clip[];
  videoClips: Clip[];
  visual: VisualSettings;
  positionMs: number;
  reverb: { preset: Preset; strength: number };
}

export const clipDuration = (clip: Clip) => clip.endMs - clip.startMs;
export const duration = (clips: Clip[]) => clips.reduce((total, clip) => total + clipDuration(clip), 0);
export const offsetOf = (clips: Clip[], index: number) => duration(clips.slice(0, index));
export const trackClips = (draft: Draft, track: Track) => track === "audio" ? draft.clips : draft.videoClips;
export const projectDuration = (draft: Draft | null) => draft ? Math.max(duration(draft.clips), duration(draft.videoClips)) : 0;

export function split(clips: Clip[], index: number, positionMs: number): Clip[] | null {
  const clip = clips[index];
  const cut = clip.startMs + positionMs - offsetOf(clips, index);
  if (cut <= clip.startMs || cut >= clip.endMs || clips.length >= 256) return null;
  return [...clips.slice(0, index), { ...clip, endMs: cut }, { ...clip, startMs: cut }, ...clips.slice(index + 1)];
}

export function sourcePosition(clips: Clip[], positionMs: number): number {
  let remaining = positionMs;
  for (const clip of clips) {
    if (remaining < clipDuration(clip)) return clip.startMs + remaining;
    remaining -= clipDuration(clip);
  }
  return clips.at(-1)?.endMs ?? 0;
}

export function clock(ms: number) {
  const total = Math.floor(Math.max(0, ms) / 1000);
  const part = (value: number) => String(value).padStart(2, "0");
  return part(Math.floor(total / 60)) + ":" + part(total % 60);
}

export function fileStem(name: string) {
  return name.replace(/\.[^.]+$/, "");
}
