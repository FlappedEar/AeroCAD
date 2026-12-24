// SPDX-License-Identifier: GPL-3.0-or-later
// A menu at a place in the window. It closes when something else is clicked, or with Escape.
import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { Icon } from "./icons";

export type At = { x: number; y: number };

export function Popup({ at, label, onClose, children }: { at: At; label: string; onClose: () => void; children: ReactNode }) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = menu.current!;
    box.showPopover();
    box.style.left = `${Math.max(8, Math.min(at.x, innerWidth - box.offsetWidth - 8))}px`;
    box.style.top = `${Math.max(8, Math.min(at.y, innerHeight - box.offsetHeight - 8))}px`;
    box.querySelector<HTMLButtonElement>("button:enabled")?.focus();
  }, [at]);
  const move = (e: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const all = [...menu.current!.querySelectorAll<HTMLButtonElement>("button:enabled")];
    all.at((all.indexOf(document.activeElement as HTMLButtonElement) + step) % all.length)!.focus();
  };
  return (
    <div ref={menu} popover="auto" role="menu" aria-label={label} className="menu" onKeyDown={move}
      onContextMenu={(e) => e.preventDefault()}
      onToggle={(e) => e.newState === "closed" && onClose()}>
      {children}
    </div>
  );
}

export function Item({ icon, label, hint = "", title, disabled, onClick }: {
  icon: string; label: string; hint?: string; title?: string; disabled?: boolean; onClick: () => void;
}) {
  return (
    <button role="menuitem" className="tool" title={title} disabled={disabled} onClick={onClick}>
      <Icon name={icon} /> {label} <kbd>{hint}</kbd>
    </button>
  );
}
