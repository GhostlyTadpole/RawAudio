import { Check, ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

interface DropdownProps<Value extends string> {
  id: string;
  label: string;
  value: Value;
  options: readonly { id: Value; label: string }[];
  disabled?: boolean;
  placeholder?: string;
  onChange: (value: Value) => void;
}

export function Dropdown<Value extends string>({ id, label, value, options, disabled, placeholder, onChange }: DropdownProps<Value>) {
  const [open, setOpen] = useState(false);
  const [focusIndex, setFocusIndex] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const expanded = open && !disabled && options.length > 0;
  const selected = options.findIndex(option => option.id === value);

  useEffect(() => {
    if (expanded) list.current?.querySelectorAll("button")[focusIndex]?.focus();
  }, [expanded, focusIndex]);

  function pick(option: Value) {
    setOpen(false);
    trigger.current?.focus();
    if (option !== value) onChange(option);
  }

  function show(index: number) {
    setFocusIndex(index);
    setOpen(true);
  }

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && expanded) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) && !disabled && options.length) {
      event.preventDefault();
      const last = options.length - 1;
      const next = event.key === "Home" ? 0 : event.key === "End" ? last
        : expanded ? Math.max(0, Math.min(last, focusIndex + (event.key === "ArrowDown" ? 1 : -1)))
        : selected >= 0 ? selected : event.key === "ArrowDown" ? 0 : last;
      show(next);
    }
  }

  return <div className="dropdown" onKeyDown={keyboard} onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    <label id={id + "-label"} htmlFor={id}>{label}</label>
    <button ref={trigger} id={id} type="button" className="dropdown-trigger"
      aria-labelledby={id + "-label " + id + "-value"} aria-haspopup="listbox" aria-expanded={expanded}
      aria-controls={id + "-list"} disabled={disabled || !options.length} onClick={() => {
        if (expanded) setOpen(false);
        else show(Math.max(0, selected));
      }}>
      <span id={id + "-value"}>{options[selected]?.label ?? placeholder ?? "请选择"}</span>
      <ChevronDown size={16} aria-hidden="true" />
    </button>
    {expanded && <div className="dropdown-options" id={id + "-list"} role="listbox" aria-labelledby={id + "-label"} ref={list}>
      {options.map(option => <button key={option.id} type="button" role="option" tabIndex={-1}
        aria-selected={option.id === value} onClick={() => pick(option.id)}>
        <span>{option.label}</span>{option.id === value && <Check size={16} aria-hidden="true" />}
      </button>)}
    </div>}
  </div>;
}
