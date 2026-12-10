import { useEffect, useRef, useState } from "react";
import * as native from "./native";
import type { ImportedMedia, Material, MediaDocument, Session } from "./native";
import { defaultVisual, editTrack, minimumClipMs, projectDuration, split, trackClips } from "./timeline";
import type { Clip, ClipEdit, Draft, Format, Selection, Track, VideoQuality, VisualSettings } from "./timeline";
import { usePlayback } from "./usePlayback";

interface Job {
  label: string;
  percent: number;
  id?: string;
}

interface Snapshot {
  draft: Draft;
  selected: Selection | null;
}

export function useEditor(projectId: string) {
  const [document, setDocument] = useState<MediaDocument | null>(null);
  const [materials, setMaterials] = useState<Material[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [original, setOriginal] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [message, setMessage] = useState("");
  const [engineError, setEngineError] = useState("");
  const [loading, setLoading] = useState(true);
  const history = useRef<Snapshot[]>([]);
  const busy = useRef(false);
  const persistence = useRef(Promise.resolve<unknown>(undefined));
  const pendingSeek = useRef<number | undefined>(undefined);
  const playback = usePlayback(projectId, setMessage);
  const { position: playPosition, stop: clearPreview } = playback;

  useEffect(() => {
    native.session(projectId).then(applySession)
      .catch(error => setEngineError(native.errorMessage(error))).finally(() => setLoading(false));
  }, [projectId]);

  function persist(next: Draft, delayed = false) {
    setDraft(next);
    window.clearTimeout(pendingSeek.current);
    const enqueue = () => {
      persistence.current = persistence.current.then(() => native.saveDraft(projectId, next)).catch(error => {
        setMessage(native.errorMessage(error));
      });
    };
    if (delayed) pendingSeek.current = window.setTimeout(enqueue, 180);
    else enqueue();
  }

  function applySession(session: Session) {
    const { source, sourcePath, posterPath, draft: saved } = session;
    resetSelection();
    setMaterials(session.materials);
    setDocument(source && sourcePath && saved ? { source, sourcePath, posterPath } : null);
    setDraft(source && saved ? {
      ...saved,
      videoClips: saved.videoClips ?? (source.video ? saved.clips : []),
      visual: saved.visual ?? defaultVisual,
    } : null);
    setEngineError(session.engineError ?? "");
    setMessage(session.recoveryError ?? "");
  }

  function resetSelection() {
    clearPreview();
    history.current = [];
    setSelected(null);
    setOriginal(false);
  }

  function install(media: ImportedMedia) {
    resetSelection();
    setDocument(media);
    setDraft(media.draft);
    setMaterials(list => [{ source: media.source, available: true }, ...list]);
    setMessage("");
  }

  async function flushDraft() {
    window.clearTimeout(pendingSeek.current);
    await persistence.current;
    if (draft) await native.saveDraft(projectId, { ...draft, positionMs: playPosition ?? draft.positionMs });
  }

  function openMaterial(sourceId: string) {
    if (sourceId === document?.source.id) return;
    return run("打开素材", async () => {
      await flushDraft();
      applySession(await native.session(projectId, sourceId));
    });
  }

  function leaveProject(onReturn: () => void) {
    return run("保存项目", async () => {
      await flushDraft();
      clearPreview();
      await playback.settled();
      onReturn();
    });
  }

  function seek(positionMs: number) {
    if (!draft || busy.current) return;
    const next = Math.max(0, Math.min(projectDuration(draft), Math.round(positionMs)));
    clearPreview();
    persist({ ...draft, positionMs: next }, true);
    return next;
  }

  function jump(positionMs: number) {
    const resume = !!playback.current;
    const next = seek(positionMs);
    if (draft && resume && next !== undefined && next < projectDuration(draft)) void playFrom(draft, next);
  }

  function stopPreview(positionMs = playPosition) {
    if (draft && positionMs !== null) persist({ ...draft, positionMs });
    clearPreview();
  }

  function nextPlaybackSegment() {
    return playback.advance(positionMs => {
      if (draft) persist({ ...draft, positionMs });
    });
  }

  function edit(clips: Clip[], nextSelected: number, status: string, position = playPosition ?? draft?.positionMs ?? 0) {
    if (!draft || !selected) return;
    clearPreview();
    history.current.push({ draft, selected });
    setSelected(clips.length ? { track: selected.track, index: nextSelected } : null);
    const next = selected.track === "audio" ? { ...draft, clips } : { ...draft, videoClips: clips };
    persist({ ...next, positionMs: Math.min(position, projectDuration(next)) });
    setMessage(status);
  }

  function splitClip() {
    if (!draft || !selected) return;
    const clips = split(trackClips(draft, selected.track), selected.index, playPosition ?? draft.positionMs,
      minimumClipMs(selected.track, document?.source.frameRate));
    if (!clips) { setMessage("请把播放头移到片段中间，画面切分后每段至少保留一帧。每轨最多 256 段。"); return; }
    edit(clips, selected.index + 1, "已分割片段");
  }

  function applyClipEdit(change: ClipEdit) {
    if (!draft || !selected || !document || busy.current) return;
    const updated = editTrack(trackClips(draft, selected.track), selected.index, change, document.source, selected.track);
    if (updated) edit(updated.clips, updated.index, change.kind === "move" ? "已调整片段顺序" : "已调整片段长度", updated.position);
  }

  function updateClip(clip: Clip, status: string) {
    if (!draft || !selected) return;
    edit(trackClips(draft, selected.track).map((item, index) => index === selected.index ? clip : item), selected.index, status);
  }

  function deleteClip() {
    if (!draft || !selected) return;
    const clips = trackClips(draft, selected.track).filter((_, index) => index !== selected.index);
    edit(clips, Math.max(0, Math.min(selected.index, clips.length - 1)), clips.length ? "已删除片段" : "所选轨道已清空，可撤销删除");
  }

  function selectClip(track: Track, index: number) {
    setSelected(current => current?.track === track && current.index === index ? null : { track, index });
  }

  function selectTrack(track: Track) {
    if (!draft) return;
    const clips = trackClips(draft, track);
    if (!clips.length) return;
    let position = playPosition ?? draft.positionMs;
    const index = clips.findIndex(clip => {
      position -= clip.endMs - clip.startMs;
      return position < 0;
    });
    setSelected({ track, index: index < 0 ? clips.length - 1 : index });
  }

  function undo() {
    const previous = history.current.pop();
    if (!previous) return;
    clearPreview();
    setSelected(previous.selected);
    persist(previous.draft);
    setMessage("已撤销上一步剪辑");
  }

  function updateReverb(reverb: Draft["reverb"]) {
    if (!draft) return;
    clearPreview();
    persist({ ...draft, reverb, positionMs: playPosition ?? draft.positionMs }, true);
  }

  function updateVisual(visual: VisualSettings) {
    if (!draft) return;
    clearPreview();
    history.current.push({ draft, selected });
    persist({ ...draft, visual, positionMs: playPosition ?? draft.positionMs });
  }

  async function run(label: string, work: (progress: (percent: number) => void) => Promise<void>, id?: string) {
    if (busy.current) return;
    busy.current = true;
    setMessage("");
    setJob({ label, percent: 0, id });
    try {
      await work(percent => setJob(current => current ? { ...current, percent } : null));
    } catch (error) {
      setMessage(native.errorMessage(error));
    } finally {
      busy.current = false;
      setJob(null);
    }
  }

  function importFile(file: File) {
    return run("导入素材", async progress => {
      await flushDraft();
      install(await native.importMedia(projectId, file, progress));
    });
  }

  async function listen() {
    if (!draft || !document || !projectDuration(draft) || busy.current) return;
    if (playback.current) { stopPreview(); return; }
    const start = draft.positionMs < projectDuration(draft) ? draft.positionMs : 0;
    await playFrom(draft, start);
  }

  function playFrom(draft: Draft, start: number) {
    const id = crypto.randomUUID();
    return run("准备播放", progress => playback.start(draft, original, start, id, progress), id);
  }

  function switchComparison(value: boolean) {
    if (value !== original) stopPreview();
    setOriginal(value);
  }

  async function exportMedia(format: Format, name: string, videoQuality: VideoQuality) {
    if (!draft || !(format === "mp4" ? draft.videoClips.length : draft.clips.length) || busy.current) return;
    const id = crypto.randomUUID();
    const filename = name + "." + format;
    stopPreview();
    await run("导出", async progress => {
      await playback.settled();
      const destination = native.android ? null : await native.chooseSavePath(filename, format);
      if (!native.android && !destination) return;
      const rendered = await native.renderMedia({
        id, projectId, draft, format, videoQuality, destination, preview: false, original: false,
      }, progress);
      const saved = destination || await native.finishMobileExport(rendered, filename);
      setMessage(saved ? "已导出 " + filename : "已取消保存");
    }, id);
  }

  return {
    document, materials, draft, loading, engineError, message, job, original, playback, selected,
    playPosition, canUndo: history.current.length > 0, setSelected, setMessage,
    install, importFile, seek, jump, splitClip, applyClipEdit, updateClip, deleteClip, undo, updateReverb, updateVisual, selectClip, selectTrack,
    listen, stopPreview, nextPlaybackSegment, switchComparison, exportMedia, openMaterial, leaveProject,
  };
}
