import { exit, onBackButtonPress } from "@tauri-apps/api/app";
import { ChevronDown, ChevronRight, Cloud, Folder, FolderPlus, Pencil, RefreshCw, Settings2 } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { App } from "./App";
import type { EditorNavigation } from "./App";
import { Dropdown } from "./Dropdown";
import { Modal } from "./dialogs";
import * as native from "./native";
import type { Project, Settings, Theme, UpdateStatus } from "./native";
import { PresetPicker } from "./panels";
import brandIcon from "./rawaudio.svg";
import { exportFormats, presetLabel, videoQualities } from "./timeline";
import { UpdateDialog } from "./UpdateDialog";
import { WebDavDialog } from "./WebDavDialog";
import { WindowControls } from "./WindowControls";

type ProjectForm = { mode: "create" } | { mode: "rename"; project: Project };

const themes: { id: Theme; label: string }[] = [
  { id: "amber", label: "琥珀" }, { id: "ocean", label: "海蓝" }, { id: "forest", label: "森林" },
  { id: "plum", label: "暮紫" }, { id: "rose", label: "玫瑰" }, { id: "light", label: "浅色" },
];

export function Projects() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [active, setActive] = useState<Project | null>(null);
  const [dialog, setDialog] = useState<ProjectForm | "settings" | "sync" | "update" | "exit" | null>(null);
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  const checkedAtStartup = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const editor = useRef<EditorNavigation>(null);
  const back = useEffectEvent(() => {
    const dropdown = document.querySelector<HTMLButtonElement>('.dropdown-trigger[aria-expanded="true"]');
    if (dropdown) {
      dropdown.click();
      dropdown.focus();
      return;
    }
    const currentDialog = document.querySelector<HTMLDialogElement>("dialog[open]");
    if (currentDialog) {
      currentDialog.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true }));
      return;
    }
    if (active) editor.current?.back();
    else {
      setError("");
      setDialog("exit");
    }
  });

  useEffect(() => {
    const listener = native.android ? onBackButtonPress(() => back()).catch(() => null) : null;
    function key(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      back();
    }
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      void listener?.then(subscription => subscription?.unregister()).catch(() => undefined);
    };
  }, []);

  async function refresh() {
    try {
      const [items, preferences] = await Promise.all([native.listProjects(), native.readSettings()]);
      setProjects(items);
      setSettings(preferences);
      return items;
    } catch (reason) {
      setError(native.errorMessage(reason));
      return null;
    }
  }

  useEffect(() => { void refresh(); }, []);
  useEffect(() => {
    if (settings) document.documentElement.dataset.theme = settings.theme;
  }, [settings?.theme]);
  useEffect(() => {
    if (!settings || checkedAtStartup.current) return;
    checkedAtStartup.current = true;
    if (settings.checkForUpdates) {
      void native.checkUpdate().then(status => {
        if (!status.available) return;
        setUpdate(status);
        setDialog(current => current ?? "update");
      }).catch(() => undefined);
    }
  }, [settings]);

  function goHome() {
    setActive(null);
    void refresh();
    requestAnimationFrame(() => heading.current?.focus());
  }

  async function submitName(form: ProjectForm, name: string) {
    setBusy(true);
    setError("");
    try {
      if (form.mode === "rename") {
        await native.renameProject(form.project.id, name);
        await refresh();
      } else {
        const id = await native.createProject(name);
        const items = await refresh();
        setActive(items?.find(project => project.id === id) ?? null);
      }
      setDialog(null);
    } catch (reason) {
      setError(native.errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  if (active && settings) return <App key={active.id} ref={editor} project={active} settings={settings} onReturn={goHome} />;
  return <div className="studio">
    <header className="titlebar" data-tauri-drag-region>
      <div className="brand" data-tauri-drag-region><img src={brandIcon} alt="" /><strong>RawAudio</strong></div>
      <div className="title-drag" data-tauri-drag-region />
      <div className="title-actions">
        <button type="button" className="header-icon" aria-label="检查更新"
          title={update?.available ? `可更新至 ${update.available.version}` : "检查更新"}
          onClick={() => setDialog("update")}><RefreshCw size={20} aria-hidden="true" /></button>
        <button type="button" className="header-icon" aria-label="WebDAV 同步" title="WebDAV 同步"
          onClick={() => setDialog("sync")}><Cloud size={20} aria-hidden="true" /></button>
        <button type="button" className="header-icon" aria-label="全局设置" title="全局设置" disabled={!settings}
          onClick={() => setDialog("settings")}><Settings2 size={20} aria-hidden="true" /></button>
        <WindowControls />
      </div>
    </header>
    <main className="project-home">
      <div className="project-heading">
        <h1 tabIndex={-1} ref={heading}>项目</h1>
        <button type="button" className="primary" disabled={!settings || busy} onClick={() => {
          setError(""); setDialog({ mode: "create" });
        }}><FolderPlus size={18} aria-hidden="true" />新建项目</button>
      </div>
      {error && !dialog && <p className="error" role="alert">{error}</p>}
      {settings && (projects.length ? <ul className="project-list">
        {projects.map(project => <li className="project-card" key={project.id}>
          <button type="button" className="project-open" onClick={() => setActive(project)}>
            <span className="dialog-icon"><Folder size={22} aria-hidden="true" /></span>
            <span className="project-label"><strong>{project.name}</strong>
              <small>{project.materialCount} 项素材 · {new Date(project.updatedAt).toLocaleDateString("zh-CN")}</small></span>
            <ChevronRight className="project-chevron" size={18} aria-hidden="true" />
          </button>
          <button type="button" className="project-rename" aria-label={`重命名 ${project.name}`} title="重命名"
            onClick={() => { setError(""); setDialog({ mode: "rename", project }); }}><Pencil size={17} aria-hidden="true" /></button>
        </li>)}
      </ul> : <div className="project-empty"><Folder size={34} aria-hidden="true" /><p>创建项目，开始导入或录制素材。</p></div>)}
    </main>
    {dialog && typeof dialog === "object" && <ProjectNameDialog key={dialog.mode} form={dialog} error={error}
      busy={busy} onSubmit={name => void submitName(dialog, name)} onClose={() => setDialog(null)} />}
    {dialog === "settings" && settings && <SettingsDialog settings={settings} onClose={() => setDialog(null)}
      onSave={next => { setSettings(next); setDialog(null); }} />}
    {dialog === "sync" && <WebDavDialog projects={projects} onClose={() => setDialog(null)} onSync={refresh} />}
    {dialog === "update" && <UpdateDialog initial={update} onClose={() => { setUpdate(null); setDialog(null); }} />}
    {dialog === "exit" && <Modal title="退出 RawAudio？" onClose={() => setDialog(null)}>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" onClick={() => setDialog(null)}>继续使用</button>
        <button type="button" className="primary" onClick={() => void exit().catch(reason => setError(native.errorMessage(reason)))}>退出</button>
      </div>
    </Modal>}
  </div>;
}

function ProjectNameDialog({ form, error, busy, onSubmit, onClose }: {
  form: ProjectForm; error: string; busy: boolean; onSubmit: (name: string) => void; onClose: () => void;
}) {
  const [name, setName] = useState(form.mode === "rename" ? form.project.name : "");
  return <Modal title={form.mode === "rename" ? "重命名项目" : "新建项目"} icon={<Folder size={22} />}
    locked={busy} onClose={onClose}>
    <form onSubmit={event => { event.preventDefault(); if (name.trim()) onSubmit(name.trim()); }}>
      <label htmlFor="project-name">名称</label>
      <input id="project-name" value={name} onChange={event => setName(event.currentTarget.value)}
        maxLength={80} required disabled={busy} autoFocus />
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" onClick={onClose} disabled={busy}>取消</button>
        <button type="submit" className="primary" disabled={busy || !name.trim()}>{form.mode === "rename" ? "保存" : "创建"}</button>
      </div>
    </form>
  </Modal>;
}

function SettingsDialog({ settings, onSave, onClose }: { settings: Settings; onSave: (next: Settings) => void; onClose: () => void }) {
  const [draft, setDraft] = useState(settings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function chooseTheme(theme: Theme) {
    document.documentElement.dataset.theme = theme;
    setDraft({ ...draft, theme });
  }
  function close() {
    document.documentElement.dataset.theme = settings.theme;
    onClose();
  }
  async function save() {
    setBusy(true);
    setError("");
    try {
      await native.writeSettings(draft);
      onSave(draft);
    } catch (reason) {
      setError(native.errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }
  return <Modal title="全局设置" icon={<Settings2 size={21} />} locked={busy} onClose={close}>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <fieldset className="theme-options">
        <legend>主题</legend>
        <div className="theme-grid">
          {themes.map(theme => <button key={theme.id} type="button" aria-pressed={draft.theme === theme.id}
            disabled={busy} onClick={() => chooseTheme(theme.id)}>
            <span className="theme-swatch" data-palette={theme.id} aria-hidden="true" />{theme.label}
          </button>)}
        </div>
      </fieldset>
      <details className="default-effect">
        <summary>
          <span>新素材默认音效</span>
          <small>{presetLabel(draft.defaultEffect.preset)}</small>
          <ChevronDown size={16} aria-hidden="true" />
        </summary>
        <PresetPicker value={draft.defaultEffect.preset} disabled={busy}
          onChange={preset => setDraft({ ...draft, defaultEffect: { ...draft.defaultEffect, preset } })} />
      </details>
      <div className="range-label"><label htmlFor="default-strength">默认效果强度</label><output>{draft.defaultEffect.strength}%</output></div>
      <input type="range" id="default-strength" min={0} max={100} value={draft.defaultEffect.strength} disabled={busy}
        onChange={event => setDraft({ ...draft, defaultEffect: { ...draft.defaultEffect, strength: event.currentTarget.valueAsNumber } })} />
      <Dropdown id="default-format" label="默认导出格式" value={draft.exportFormat ?? ""} disabled={busy}
        options={[{ id: "", label: "按素材自动选择" }, ...exportFormats]}
        onChange={value => setDraft({ ...draft, exportFormat: value || null })} />
      <Dropdown id="default-quality" label="默认视频画质" value={draft.videoQuality} disabled={busy}
        options={videoQualities} onChange={videoQuality => setDraft({ ...draft, videoQuality })} />
      <label className="settings-check">
        <input type="checkbox" checked={draft.checkForUpdates} disabled={busy}
          onChange={event => setDraft({ ...draft, checkForUpdates: event.currentTarget.checked })} />
        启动时自动检查更新
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" onClick={close} disabled={busy}>取消</button>
        <button type="submit" className="primary" disabled={busy}>保存设置</button>
      </div>
    </form>
  </Modal>;
}
