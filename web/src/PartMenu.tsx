// SPDX-License-Identifier: GPL-3.0-or-later
// What can be done with one part: a right click on it in the view or in the list.
import type { Command, Part, Project } from "./api";
import { movable } from "./Move";
import { Item, Popup } from "./Popup";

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
  const id = part.id;
  const alone = project.isolated === id;
  const item = (icon: string, label: string, action: () => void, hint = "") => (
    <Item icon={icon} label={label} hint={hint} onClick={() => (props.onClose(), action())} />
  );
  return (
    <Popup at={at} label={part.name} onClose={props.onClose}>
      {item(part.visible ? "hidden" : "visible", part.visible ? "Hide" : "Show", () =>
        props.onRun({ action: "set_visible", part: id, visible: !part.visible }), "V")}
      {alone
        ? item("visible", "Unisolate", () => props.onRun({ action: "unisolate" }))
        : item("isolate", "Isolate", () => props.onIsolate(id))}
      {item("fit-selection", "Zoom to part", props.onFit)}
      {item("rename", "Rename", props.onRename, "F2")}
      {item("duplicate", "Duplicate", () => props.onRun({ action: "duplicate", part: id }))}
      {movable(part) && item("move", "Move, turn, scale", props.onMove, "M")}
      {part.kind === "imported" && item("mesh-to-body", "Convert to body", () => props.onRun({ action: "convert_to_body", part: id }))}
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
    </Popup>
  );
}
