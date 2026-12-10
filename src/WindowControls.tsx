import { getCurrentWindow } from "@tauri-apps/api/window";
import { Copy, Minus, Square, X } from "lucide-react";
import { useEffect, useState } from "react";
import { android } from "./native";

export function closeWindow() {
  void getCurrentWindow().close();
}

export function WindowControls({ onClose = closeWindow, busy = false }: { onClose?: () => void; busy?: boolean }) {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (android) return;
    const window = getCurrentWindow();
    let active = true;
    const update = () => void window.isMaximized().then(value => { if (active) setMaximized(value); }).catch(() => undefined);
    update();
    const unsubscribe = window.onResized(update).catch(() => undefined);
    return () => { active = false; void unsubscribe.then(stop => stop?.()); };
  }, []);

  if (android) return null;
  const window = getCurrentWindow();
  const toggleLabel = maximized ? "还原窗口" : "最大化";

  return <div className="window-controls" role="group" aria-label="窗口控制">
    <button type="button" title="最小化" aria-label="最小化" onClick={() => void window.minimize()}><Minus size={16} aria-hidden="true" /></button>
    <button type="button" title={toggleLabel} aria-label={toggleLabel} onClick={() => void window.toggleMaximize()}>
      {maximized ? <Copy size={14} aria-hidden="true" /> : <Square size={13} aria-hidden="true" />}
    </button>
    <button type="button" className="window-close" title="关闭窗口" aria-label="关闭窗口" disabled={busy} onClick={onClose}>
      <X size={17} aria-hidden="true" />
    </button>
  </div>;
}
