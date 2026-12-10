import { Blend, Captions, ChevronLeft, FolderOpen, Mic, RectangleHorizontal, ScanLine, Scissors, SlidersHorizontal, Trash2, Video, Volume2 } from "lucide-react";
import { useEffect, useImperativeHandle, useRef, useState } from "react";
import type { Ref } from "react";
import { CaptureDialog, ClipDialog, ExportDialog, MaterialsDialog, TracksDialog, VisualDialog } from "./dialogs";
import { Effects, MaterialList, Preview } from "./panels";
import { Timeline } from "./TimelinePanel";
import { cancelRender, errorMessage } from "./native";
import type { Project, Settings } from "./native";
import brandIcon from "./rawaudio.svg";
import { duration, stepFrame, trackClips } from "./timeline";
import { useEditor } from "./useEditor";

type ModalName = "audio" | "video" | "trim" | "volume" | "export" | "materials" | "tracks" | "caption" | "background" | "filter";

export interface EditorNavigation {
  back: () => void;
}

export function App({ project, settings, onReturn, ref }: {
  project: Project; settings: Settings; onReturn: () => void; ref: Ref<EditorNavigation>;
}) {
  const editor = useEditor(project.id);
  const file = useRef<HTMLInputElement>(null);
  const [modal, setModal] = useState<ModalName | null>(null);
  const [effects, setEffects] = useState(false);
  const { document: media, draft, job } = editor;
  const disabled = editor.loading || !!job || !!editor.engineError;
  const position = editor.playPosition ?? draft?.positionMs ?? 0;
  const hasAudio = !!draft?.clips.length;
  const hasVideo = !!draft?.videoClips.length;
  const selection = editor.selected;
  const selectedClip = draft && selection ? trackClips(draft, selection.track)[selection.index] : undefined;

  function back() {
    if (!editor.loading && !job) void editor.leaveProject(onReturn);
  }

  function step(direction: -1 | 1) {
    editor.seek(stepFrame(draft?.videoClips ?? [], position, media?.source.frameRate, direction));
  }

  useImperativeHandle(ref, () => ({ back }));

  useEffect(() => {
    if (effects) document.getElementById("effects-panel")?.scrollIntoView({ block: "nearest" });
  }, [effects]);

  function openCapture(mode: "audio" | "video") {
    editor.stopPreview();
    setModal(mode);
  }

  const sourceControls = [
    { Icon: FolderOpen, label: "导入", onClick: () => setModal("materials") },
    { Icon: Mic, label: "录音", onClick: () => openCapture("audio") },
    { Icon: Video, label: "录像", onClick: () => openCapture("video") },
  ];

  const toggleEffects = () => setEffects(!effects);
  const globalActions = [
    { Icon: Captions, label: "字幕", enabled: hasVideo, run: () => setModal("caption") },
    { Icon: SlidersHorizontal, label: "音效", enabled: hasAudio, run: toggleEffects },
    { Icon: Scissors, label: "剪辑", enabled: hasAudio || hasVideo, run: () => {
      if (hasAudio && hasVideo) setModal("tracks");
      else editor.selectTrack(hasVideo ? "video" : "audio");
    } },
    { Icon: RectangleHorizontal, label: "背景", enabled: hasVideo, run: () => setModal("background") },
    { Icon: Blend, label: "滤镜", enabled: hasVideo, run: () => setModal("filter") },
  ];
  const clipActions = [
    { Icon: ChevronLeft, label: "返回", enabled: true, run: () => editor.setSelected(null) },
    { Icon: Scissors, label: "分割", enabled: !!selectedClip, run: editor.splitClip },
    { Icon: ScanLine, label: "截取", enabled: !!selectedClip, run: () => setModal("trim") },
    { Icon: Trash2, label: "删除", enabled: !!selectedClip, run: editor.deleteClip },
    ...(selection?.track === "audio" ? [
      { Icon: Volume2, label: "音量", enabled: hasAudio, run: () => setModal("volume") },
      { Icon: SlidersHorizontal, label: "音效", enabled: hasAudio, run: toggleEffects },
    ] : [
      { Icon: Blend, label: "滤镜", enabled: hasVideo, run: () => setModal("filter") },
    ]),
  ];

  return <div className="studio">
    <header className="titlebar">
      <div className="editor-project">
        <button type="button" className="project-back" aria-label="返回项目管理器" title="返回项目管理器"
          disabled={editor.loading || !!job} onClick={back}>
          <ChevronLeft size={21} aria-hidden="true" />
        </button>
        <div className="brand"><img src={brandIcon} alt="" /><strong title={project.name}>{project.name}</strong></div>
      </div>
      <div className="title-actions">
        <button type="button" className="mobile-source" disabled={disabled} aria-label="素材" onClick={() => setModal("materials")}>
          <FolderOpen size={19} aria-hidden="true" />
        </button>
        <button type="button" className="primary" disabled={disabled || (!hasAudio && !hasVideo)} onClick={() => setModal("export")}>导出</button>
      </div>
    </header>
    <input ref={file} type="file" hidden accept=".wav,.m4a,.mp4,.webm,.ogg,audio/wav,audio/mp4,video/mp4,video/webm,audio/ogg"
      onChange={event => {
        const selected = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (selected) void editor.importFile(selected);
      }} />
    {editor.engineError && <p className="notice error" role="alert">{editor.engineError}</p>}

    <main className="workspace">
      <section className="panel media" aria-labelledby="source-title">
        <h2 id="source-title">素材</h2>
        <div className="source-tools">
          {sourceControls.map(({ Icon, label, onClick }) => <button key={label} type="button" disabled={disabled} onClick={onClick}><Icon size={17} aria-hidden="true" /><span>{label}</span></button>)}
        </div>
        <MaterialList materials={editor.materials} activeId={media?.source.id} disabled={disabled}
          onOpen={id => void editor.openMaterial(id)} />
      </section>

      <Preview media={media} draft={draft} segment={editor.playback.current} nextSegment={editor.playback.next} position={position}
        disabled={disabled} onListen={() => void editor.listen()} onPause={editor.stopPreview} onEnd={editor.stopPreview}
        onSegmentEnd={() => void editor.nextPlaybackSegment()} onSeek={editor.jump} onStep={step}
        onPosition={editor.playback.setPosition} onError={editor.setMessage} canUndo={editor.canUndo} onUndo={editor.undo} />

      <div className="editing-area">
        <Timeline key={media?.source.id} media={media} draft={draft} position={position} selected={editor.selected} disabled={disabled}
          onSeek={editor.seek} onSelect={editor.selectClip} onStep={step} onClipEdit={editor.applyClipEdit} />

        <Effects draft={draft} visible={effects} disabled={disabled || !hasAudio}
          original={editor.original} onChange={editor.updateReverb} onCompare={editor.switchComparison} />
      </div>
    </main>
    <footer className="activity">
      {job ? <div className="job">
        <span role="status">{job.label} · {job.percent}%</span>
        <progress max={100} value={job.percent} aria-label={job.label} />
        {job.id && job.percent < 100 && <button type="button" onClick={() => {
          if (job.id) void cancelRender(job.id).catch(error => editor.setMessage(errorMessage(error)));
        }}>取消</button>}
      </div> : <span role="status">{editor.loading ? "正在打开 RawAudio" : editor.message}</span>}
    </footer>
    <nav className="editor-tools" data-track={selection?.track ?? "none"} aria-label={selection ? (selection.track === "audio" ? "音轨工具" : "画面轨工具") : "编辑工具"}>
      {(selection ? clipActions : globalActions).map(({ Icon, label, enabled, run }) =>
        <button key={label} type="button" disabled={disabled || !enabled} onClick={run}
          aria-controls={label === "音效" ? "effects-panel" : undefined} aria-expanded={label === "音效" ? effects : undefined}>
          <Icon aria-hidden="true" /><span>{label}</span>
        </button>)}
    </nav>

    {modal === "materials" && <MaterialsDialog materials={editor.materials} activeId={media?.source.id}
      onClose={() => setModal(null)} onOpen={id => { setModal(null); void editor.openMaterial(id); }}
      onImport={() => { setModal(null); requestAnimationFrame(() => file.current?.click()); }}
      onCapture={mode => { setModal(null); openCapture(mode); }} />}
    {modal === "tracks" && <TracksDialog onClose={() => setModal(null)}
      onPick={track => { editor.selectTrack(track); setModal(null); }} />}
    {(modal === "caption" || modal === "background" || modal === "filter") && draft && <VisualDialog
      mode={modal} visual={draft.visual} durationMs={duration(draft.videoClips)} positionMs={position}
      onClose={() => setModal(null)} onApply={visual => { editor.updateVisual(visual); setModal(null); }} />}
    {(modal === "audio" || modal === "video") && <CaptureDialog projectId={project.id} mode={modal}
      onClose={() => setModal(null)} onDone={source => { editor.install(source); setModal(null); }} />}
    {(modal === "trim" || modal === "volume") && selectedClip && <ClipDialog mode={modal} clip={selectedClip}
      onClose={() => setModal(null)} onApply={clip => {
        editor.updateClip(clip, modal === "trim" ? "已截取保留区间" : "片段音量已更新");
        setModal(null);
      }} />}
    {modal === "export" && media && <ExportDialog sourceName={media.source.name} audio={hasAudio} video={hasVideo}
      settings={settings} onClose={() => setModal(null)}
      onExport={(format, name, quality) => { setModal(null); void editor.exportMedia(format, name, quality); }} />}
  </div>;
}
