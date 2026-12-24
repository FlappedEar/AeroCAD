// SPDX-License-Identifier: GPL-3.0-or-later
// What can be done with one part: a right click on it in the view or in the list.
import { useLayoutEffect, useRef } from "react";
import type { Command, Part, Project } from "./api";
import { Icon } from "./icons";

/** The colours of the desktop application (AppearancePopup.qml). */
const COLORS = [
  "#c94f45", "#e8853d", "#e9c046", "#5aa65a", "#2ea89a", "#3f7fd9",
  "#7e5fcf", "#d7609f", "#8d6e5a", "#4a5560", "#eceff1",
];

export type MenuAt = { part: number; x: number; y: number };

export function PartMenu(props: {
  at: MenuAt;
  part: Part;
  project: Project;
  onRun: (command: Command) => void;
  onIsolate: (part: number) => void;
  onRename: () => void;
  onFit: () => void;
  onSurface: () => void;
  onMove: () => void;
  onClose: () => void;
}) {
  const { at, part, project } = props;
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = menu.current!;
    box.showPopover();
    box.style.left = `${Math.min(at.x, innerWidth - box.offsetWidth - 8)}px`;
    box.style.top = `${Math.min(at.y, innerHeight - box.offsetHeight - 8)}px`;
    box.querySelector("button")!.focus();
  }, [at]);
  const id = part.id;
  const alone = project.isolated === id;
  const item = (icon: string, label: string, action: () => void, hint = "") => (
    <button role="menuitem" className="tool" onClick={() => (props.onClose(), action())}>
      <Icon name={icon} /> {label} <kbd>{hint}</kbd>
    </button>
  );
  const move = (e: React.KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const all = [...menu.current!.querySelectorAll("button")];
    all.at((all.indexOf(document.activeElement as HTMLButtonElement) + step) % all.length)!.focus();
  };
  return (
    <div ref={menu} popover="auto" role="menu" aria-label={part.name} className="menu" onKeyDown={move}
      onContextMenu={(e) => e.preventDefault()}
      onToggle={(e) => e.newState === "closed" && props.onClose()}>
      {item(part.visible ? "hidden" : "visible", part.visible ? "Hide" : "Show", () =>
        props.onRun({ action: "set_visible", part: id, visible: !part.visible }), "V")}
      {alone
        ? item("visible", "Unisolate", () => props.onRun({ action: "unisolate" }))
        : item("isolate", "Isolate", () => props.onIsolate(id))}
      {item("fit-selection", "Zoom to part", props.onFit)}
      {item("rename", "Rename", props.onRename, "F2")}
      {item("duplicate", "Duplicate", () => props.onRun({ action: "duplicate", part: id }))}
      {part.kind === "imported" && item("move", "Move, turn, scale", props.onMove, "M")}
      {part.exact && item("surface", "Offset or thicken", props.onSurface)}
      {item("delete", "Delete", () => props.onRun({ action: "remove", part: id }), "Del")}
      <div className="swatches" role="group" aria-label="Colour">
        {["", ...COLORS].map((color) => (
          <button key={color} role="menuitemradio" aria-checked={part.color === color} title={color || "Default colour"}
            aria-label={color || "Default colour"} style={{ background: color || "var(--default-part)" }}
            onClick={() => {
              props.onClose();
              if (part.color !== color) props.onRun({ action: "set_color", part: id, color });
            }} />
        ))}
      </div>
    </div>
  );
}
