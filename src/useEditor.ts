import { useEffect, useRef, useState } from "react";
import * as native from "./native";
import type { ImportedMedia, Material, MediaDocument, Session } from "./native";
import { clipDuration, clipGap, clipSpeed, defaultTrackMix, defaultVisual, duration, editTrack, fitFades, layerFor, maxExtraTracks, maxTrackMs, minimumClipMs, offsetOf, placeClip, projectDuration, split, trackClips, trackEnd } from "./timeline";
import type { Clip, ClipEdit, Draft, Format, Selection, Track, TrackMix, VideoQuality, VisualSettings } from "./timeline";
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
    setMaterials(list => [{ source: media.source, sourcePath: media.sourcePath, posterPath: media.posterPath, available: true }, ...list]);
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

  function edit(clips: Clip[], nextSelected: number, status: string, position = playPosition ?? draft?.positionMs ?? 0, target = selected) {
    if (!draft || !target || busy.current) return;
    if (duration(clips) + (layerFor(draft, target.layerId)?.offsetMs ?? 0) > maxTrackMs) {
      setMessage("调整后轨道长度会超过 4 小时");
      return;
    }
    const next = target.layerId
      ? { ...draft, layers: draft.layers?.flatMap(layer => layer.id !== target.layerId ? [layer] : clips.length ? [{ ...layer, clips }] : []) }
      : target.track === "audio" ? { ...draft, clips } : { ...draft, videoClips: clips };
    applyEdit(next, clips.length ? { ...target, index: nextSelected } : null, status, position);
  }

  function applyEdit(next: Draft, selection: Selection | null, status: string, position: number) {
    if (!draft) return;
    clearPreview();
    history.current.push({ draft, selected });
    setSelected(selection);
    persist({ ...next, positionMs: Math.min(position, projectDuration(next)) });
    setMessage(status);
  }

  function splitClip() {
    if (!draft || !selected) return;
    const layer = layerFor(draft, selected.layerId);
    const source = layer ? materials.find(item => item.source.id === layer.sourceId)?.source : document?.source;
    const clips = split(trackClips(draft, selected.track, selected.layerId), selected.index,
      (playPosition ?? draft.positionMs) - (layer?.offsetMs ?? 0), minimumClipMs(selected.track, source?.frameRate));
    if (!clips) { setMessage("请把播放头移到片段中间，画面切分后每段至少保留一帧。每轨最多 256 段。"); return; }
    edit(clips, selected.index + 1, "已分割片段");
  }

  function applyClipEdit(change: ClipEdit, target = selected) {
    if (!draft || !target || !document || busy.current) return;
    const layer = layerFor(draft, target.layerId);
    const source = layer ? materials.find(item => item.source.id === layer.sourceId)?.source : document.source;
    const offset = layer?.offsetMs ?? 0;
    const updated = source && editTrack(trackClips(draft, target.track, target.layerId), target.index, change, source, target.track, offset);
    if (updated) edit(updated.clips, updated.index, change.kind === "place" ? "已摆放片段" : change.kind === "move" ? "已调整片段顺序" : "已调整片段长度", offset + updated.position, target);
  }

  function updateTrackMix(mix: TrackMix) {
    if (!draft || selected?.track !== "audio" || busy.current) return;
    const layer = layerFor(draft, selected.layerId);
    if (selected.layerId && !layer) return;
    const before = (layer ? layer.mix : draft.audioMix) ?? defaultTrackMix;
    if (before.volume === mix.volume && before.balance === mix.balance && before.muted === mix.muted && before.solo === mix.solo) return;
    const value = mix.volume === 100 && mix.balance === 0 && !mix.muted && !mix.solo ? undefined : mix;
    const next = layer ? { ...draft, layers: draft.layers?.map(item => item === layer ? { ...item, mix: value } : item) }
      : { ...draft, audioMix: value };
    applyEdit(next, selected, "已更新音轨混音", playPosition ?? draft.positionMs);
  }

  function placeAt(positionMs: number) {
    if (!draft || !selected || !Number.isFinite(positionMs)) return;
    const offset = layerFor(draft, selected.layerId)?.offsetMs ?? 0;
    const clips = trackClips(draft, selected.track, selected.layerId);
    const updated = placeClip(clips, selected.index, positionMs - offset, offset);
    if (updated) edit(updated.clips, updated.index, "已摆放片段", offset + updated.position);
  }

  function updateClip(clip: Clip, status: string) {
    if (!draft || !selected) return;
    edit(trackClips(draft, selected.track, selected.layerId).map((item, index) => index === selected.index ? fitFades(clip) : item), selected.index, status);
  }

  function changeSpeed(percent: number) {
    if (!draft || !selected) return;
    const clips = trackClips(draft, selected.track, selected.layerId);
    const clip = clips[selected.index];
    if (!clip || percent === (clip.speedPercent ?? 100)) return;
    const updated = fitFades({ ...clip, speedPercent: percent === 100 ? undefined : percent });
    const start = (layerFor(draft, selected.layerId)?.offsetMs ?? 0) + offsetOf(clips, selected.index);
    const position = playPosition ?? draft.positionMs;
    const elapsed = position - start;
    const length = clipDuration(clip);
    const next = elapsed < 0 ? position : elapsed >= length ? position + clipDuration(updated) - length
      : start + Math.min(clipDuration(updated) - 1, Math.round(elapsed * clipSpeed(clip) / clipSpeed(updated)));
    edit(clips.map((item, index) => index === selected.index ? updated : item), selected.index, `已调整至 ${percent / 100}×`, next);
  }

  function deleteClip() {
    if (!draft || !selected) return;
    const clips = trackClips(draft, selected.track, selected.layerId).filter((_, index) => index !== selected.index);
    edit(clips, Math.max(0, Math.min(selected.index, clips.length - 1)), clips.length ? "已删除片段" : "所选轨道已清空，可撤销删除");
  }

  function duplicateClip() {
    if (!draft || !selected) return;
    const clips = trackClips(draft, selected.track, selected.layerId);
    const clip = clips[selected.index];
    const offset = layerFor(draft, selected.layerId)?.offsetMs ?? 0;
    if (!clip || clips.length >= 256 || offset + duration(clips) + clipDuration(clip) > maxTrackMs) {
      setMessage("已达到轨道长度或片段数量上限");
      return;
    }
    const index = selected.index + 1;
    edit([...clips.slice(0, index), { ...clip, gapBeforeMs: undefined }, ...clips.slice(index)], index, "已复制片段");
  }

  function selectClip(track: Track, index: number, layerId?: string) {
    setSelected(current => current?.track === track && current.index === index && current.layerId === layerId
      ? null : { track, index, layerId });
  }

  function selectTrack(track: Track) {
    if (!draft) return;
    const clips = trackClips(draft, track);
    if (!clips.length) return;
    let position = playPosition ?? draft.positionMs;
    const index = clips.findIndex(clip => {
      position -= clipGap(clip) + clipDuration(clip);
      return position < 0;
    });
    setSelected({ track, index: index < 0 ? clips.length - 1 : index });
  }

  function addLayer(track: Track, material: Material) {
    if (!draft || !material.available) return;
    if (track === "video" ? !material.source.video : material.source.hasAudio === false) {
      setMessage(track === "video" ? "此素材没有画面，无法添加到视频轨" : "此素材没有音频，无法添加到音轨");
      return;
    }
    if ((draft.layers?.length ?? 0) >= maxExtraTracks) {
      setMessage(`最多添加 ${maxExtraTracks} 条附加轨道`);
      return;
    }
    const clip = { startMs: 0, endMs: material.source.durationMs, volume: 100 };
    const offsetMs = Math.max(0, Math.min(playPosition ?? draft.positionMs, maxTrackMs - clip.endMs));
    const layer = { id: crypto.randomUUID(), kind: track, sourceId: material.source.id, offsetMs, clips: [clip] };
    applyEdit({ ...draft, layers: [...(draft.layers ?? []), layer] }, { track, index: 0, layerId: layer.id },
      track === "video" ? "已添加视频轨" : "已添加音轨", offsetMs);
  }

  function moveLayer(offsetMs: number) {
    const layer = layerFor(draft, selected?.layerId);
    if (!draft || !layer || busy.current) return;
    const offset = Math.max(0, Math.min(Math.round(offsetMs), maxTrackMs - duration(layer.clips)));
    if (layer.offsetMs === offset) return;
    applyEdit({ ...draft, layers: draft.layers?.map(item => item === layer ? { ...item, offsetMs: offset } : item) },
      selected, "已调整轨道起点", offset);
  }

  function moveVideoLayer(direction: -1 | 1) {
    const layer = layerFor(draft, selected?.layerId);
    if (!draft?.layers || !layer || layer.kind !== "video" || busy.current) return;
    const layers = draft.layers.slice();
    const index = layers.indexOf(layer);
    let next = index + direction;
    while (next >= 0 && next < layers.length && layers[next].kind !== "video") next += direction;
    if (!layers[next]) return;
    [layers[next], layers[index]] = [layers[index], layers[next]];
    applyEdit({ ...draft, layers }, selected, "已调整画面层级", playPosition ?? draft.positionMs);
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

  function importFile(file: File, track?: Track) {
    return run("导入素材", async progress => {
      await flushDraft();
      const imported = await native.importMedia(projectId, file, progress);
      if (!track || !draft) {
        install(imported);
        if (track === "audio" && imported.source.hasAudio !== false) persist({ ...imported.draft, videoClips: [] });
        if (track === "video" && imported.source.video) persist({ ...imported.draft, clips: [] });
        return;
      }
      const session = await native.session(projectId, draft.sourceId);
      setMaterials(session.materials);
      const material = session.materials.find(item => item.source.id === imported.source.id);
      if (material) addLayer(track, material);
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
    if (!draft || !trackEnd(draft, format === "mp4" ? "video" : "audio") || busy.current) return;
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
    install, importFile, seek, jump, splitClip, applyClipEdit, placeAt, updateClip, updateTrackMix, changeSpeed, deleteClip, duplicateClip, addLayer, moveLayer, moveVideoLayer,
    undo, updateReverb, updateVisual, selectClip, selectTrack,
    listen, stopPreview, nextPlaybackSegment, switchComparison, exportMedia, openMaterial, leaveProject,
  };
}
