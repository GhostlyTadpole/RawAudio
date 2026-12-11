import { ChevronLeft, FolderOpen, Mic, Video } from "lucide-react";
import { useEffect, useImperativeHandle, useRef, useState } from "react";
import type { Ref } from "react";
import { CaptureDialog, ClipDialog, ExportDialog, LayerMaterialDialog, MaterialsDialog, TracksDialog, VisualDialog } from "./dialogs";
import { EditorToolbar } from "./EditorToolbar";
import type { EditorPanel, EditorToolDialog } from "./EditorToolbar";
import { Effects, MaterialList, Preview } from "./panels";
import { Timeline } from "./TimelinePanel";
import { cancelRender, errorMessage } from "./native";
import type { Project, Settings } from "./native";
import brandIcon from "./rawaudio.svg";
import { layerFor, minimumClipMs, stepFrame, trackClips, trackEnd, videoAt } from "./timeline";
import type { Track } from "./timeline";
import { useEditor } from "./useEditor";
import { closeWindow, WindowControls } from "./WindowControls";

type ModalName = "audio" | "video" | "export" | "materials" | EditorToolDialog;

export interface EditorNavigation {
  back: () => void;
}

export function App({ project, settings, onReturn, ref }: {
  project: Project; settings: Settings; onReturn: () => void; ref: Ref<EditorNavigation>;
}) {
  const editor = useEditor(project.id);
  const file = useRef<HTMLInputElement>(null);
  const importTrack = useRef<Track>(undefined);
  const [modal, setModal] = useState<ModalName | null>(null);
  const [adding, setAdding] = useState<Track | null>(null);
  const [panel, setPanel] = useState<EditorPanel | null>(null);
  const [freePlace, setFreePlace] = useState(false);
  const [snapClips, setSnapClips] = useState(true);
  const [effects, setEffects] = useState(false);
  const { document: media, draft, job } = editor;
  const disabled = editor.loading || !!job || !!editor.engineError;
  const position = editor.playPosition ?? draft?.positionMs ?? 0;
  const hasAudio = trackEnd(draft, "audio") > 0;
  const videoEnd = trackEnd(draft, "video");
  const hasVideo = videoEnd > 0;
  const selection = editor.selected;
  const selectedClip = draft && selection ? trackClips(draft, selection.track, selection.layerId)[selection.index] : undefined;
  const visiblePanel = selection ? panel === "add" ? null : panel : panel === "add" ? panel : null;

  function back() {
    if (!editor.loading && !job) void editor.leaveProject(onReturn);
  }

  function step(direction: -1 | 1) {
    const visible = draft && position <= videoEnd ? videoAt(draft, position) : null;
    const layer = layerFor(draft, visible?.layerId);
    const source = layer ? editor.materials.find(item => item.source.id === layer.sourceId)?.source : media?.source;
    const offset = layer?.offsetMs ?? 0;
    const next = offset + stepFrame(layer?.clips ?? draft?.videoClips ?? [], position - offset, source?.frameRate, direction);
    editor.seek(next === position && direction === -1 ? position - minimumClipMs("video", source?.frameRate) : next);
  }

  useImperativeHandle(ref, () => ({ back: () => visiblePanel ? setPanel(null) : back() }));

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

  function chooseFile(track?: Track) {
    importTrack.current = track;
    setModal(null);
    setAdding(null);
    requestAnimationFrame(() => file.current?.click());
  }

  function openTool(dialog: EditorToolDialog) {
    setPanel(null);
    if (dialog === "tracks" && (!draft?.clips.length || !draft.videoClips.length)) {
      editor.selectTrack(draft?.videoClips.length ? "video" : "audio");
    } else setModal(dialog);
  }

  return <div className="studio editor-studio">
    <header className="titlebar" data-tauri-drag-region>
      <div className="editor-project">
        <button type="button" className="project-back" aria-label="返回项目管理器" title="返回项目管理器"
          disabled={editor.loading || !!job} onClick={back}>
          <ChevronLeft size={21} aria-hidden="true" />
        </button>
        <div className="brand" data-tauri-drag-region><img src={brandIcon} alt="" /><strong title={project.name}>{project.name}</strong></div>
      </div>
      <div className="title-drag" data-tauri-drag-region />
      <div className="title-actions">
        <button type="button" className="mobile-source" disabled={disabled} aria-label="素材" onClick={() => setModal("materials")}>
          <FolderOpen size={19} aria-hidden="true" />
        </button>
        <button type="button" className="primary" disabled={disabled || (!hasAudio && !hasVideo)} onClick={() => setModal("export")}>导出</button>
        <WindowControls busy={editor.loading || !!job} onClose={() => void editor.leaveProject(closeWindow)} />
      </div>
    </header>
    <input ref={file} type="file" hidden accept=".wav,.m4a,.mp4,.webm,.ogg,audio/wav,audio/mp4,video/mp4,video/webm,audio/ogg"
      onChange={event => {
        const selected = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (selected) void editor.importFile(selected, importTrack.current);
        importTrack.current = undefined;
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

      <Preview media={media} materials={editor.materials} draft={draft} position={position}
        playing={editor.playback.playing} readPosition={editor.playback.readPosition} selected={selection} editingPicture={visiblePanel === "picture"}
        disabled={disabled} onListen={() => void editor.listen()} onSeek={editor.jump} onStep={step}
        onPosition={editor.playback.setPosition} canUndo={editor.canUndo}
        onSelectPicture={frame => {
          if (editor.playback.playing) editor.stopPreview();
          editor.setSelected({ track: "video", index: frame.index, layerId: frame.layerId });
          setPanel("picture");
        }}
        onUpdatePicture={(frame, picture) => editor.updateClip({ ...frame.clip, picture }, "已更新画面",
          { track: "video", index: frame.index, layerId: frame.layerId })}
        onClosePicture={() => setPanel(null)}
        onUndo={() => { setPanel(null); editor.undo(); }} />

      <div className="editing-area">
        <Timeline key={media?.source.id} media={media} materials={editor.materials} draft={draft} position={position} selected={selection} disabled={disabled}
          freePlace={freePlace} snapClips={snapClips}
          onSeek={editor.seek} onSelect={(track, index, id) => { setPanel(null); editor.selectClip(track, index, id); }}
          onDeselect={() => { setPanel(null); editor.setSelected(null); }} onStep={step} onClipEdit={(change, target) => {
            if (target.track !== selection?.track || target.layerId !== selection.layerId || target.index !== selection.index) setPanel(null);
            editor.applyClipEdit(change, target);
          }} />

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
    <EditorToolbar editor={editor} disabled={disabled} effects={effects} hasAudio={hasAudio} hasVideo={hasVideo} position={position}
      freePlace={freePlace} snapClips={snapClips} onFreePlace={() => setFreePlace(!freePlace)} onSnapClips={() => setSnapClips(!snapClips)}
      clip={selectedClip} panel={visiblePanel} onPanel={setPanel} onEffects={() => { setPanel(null); setEffects(!effects); }}
      onDialog={openTool} onAdd={track => { setPanel(null); setAdding(track); }} />

    {modal === "materials" && <MaterialsDialog materials={editor.materials} activeId={media?.source.id}
      onClose={() => setModal(null)} onOpen={id => { setModal(null); void editor.openMaterial(id); }}
      onImport={() => chooseFile()}
      onCapture={mode => { setModal(null); openCapture(mode); }} />}
    {adding && <LayerMaterialDialog track={adding} materials={editor.materials} onClose={() => setAdding(null)}
      onPick={material => { editor.addLayer(adding, material); setAdding(null); }} onImport={() => chooseFile(adding)} />}
    {modal === "tracks" && <TracksDialog onClose={() => setModal(null)}
      onPick={track => { editor.selectTrack(track); setModal(null); }} />}
    {(modal === "caption" || modal === "background" || modal === "filter") && draft && <VisualDialog
      mode={modal} visual={draft.visual} durationMs={videoEnd} positionMs={position}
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
