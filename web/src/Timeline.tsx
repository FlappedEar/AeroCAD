// SPDX-License-Identifier: GPL-3.0-or-later
// The features in the order in which they are made, as in the desktop application (TimelineBar.qml): a double
// click edits one, dragging moves it, and the marker rolls back what comes after it.
import { useRef, useState, type PointerEvent } from "react";
import type { Command, Feature, Project } from "./api";
import { featureIcon } from "./features";
import { Icon } from "./icons";
import { Item, Popup, type At } from "./Popup";

/** What is dragged (null: the marker), and the gap where it would go: 0 is before the first feature. */
type Drag = { feature: number | null; x: number; slot: number | null };

const describe = ({ error, warnings, status, type }: Feature) =>
  error || warnings.join("\n") || `${type.replaceAll("_", " ")} · ${status.replace("_", " ")}`;

export function Timeline({ project, editing, onRun, onEdit }: {
  project: Project;
  editing: number | undefined;
  onRun: (command: Command) => void;
  onEdit: (feature: Feature) => void;
}) {
  const { features, marker } = project.timeline;
  const list = useRef<HTMLOListElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [menu, setMenu] = useState<(At & { feature: number }) | null>(null);
  const [renaming, setRenaming] = useState<number | null>(null);
  const chosen = features.find((f) => f.id === menu?.feature);
  const setMarker = (position: number) => onRun({ action: "set_marker", position });

  const slotAt = (x: number) => {
    const chips = [...list.current!.querySelectorAll("[data-chip]")];
    const at = chips.findIndex((c) => x < c.getBoundingClientRect().left + c.getBoundingClientRect().width / 2);
    return at < 0 ? chips.length : at;
  };
  const start = (e: PointerEvent, feature: number | null) => {
    if (e.button === 0) setDrag({ feature, x: e.clientX, slot: null });
  };
  const move = (e: PointerEvent) => {
    if (drag && !(e.buttons & 1)) return setDrag(null); // released where the list did not see it
    if (!drag || (drag.slot === null && Math.abs(e.clientX - drag.x) < 6)) return;
    list.current!.setPointerCapture(e.pointerId);
    const { left, right } = list.current!.getBoundingClientRect();
    if (e.clientX < left + 24) list.current!.scrollLeft -= 24;
    if (e.clientX > right - 24) list.current!.scrollLeft += 24;
    setDrag({ ...drag, slot: slotAt(e.clientX) });
  };
  const drop = () => {
    setDrag(null);
    if (!drag || drag.slot === null) return;
    if (drag.feature === null) return drag.slot === marker ? undefined : setMarker(drag.slot);
    const from = features.findIndex((f) => f.id === drag.feature);
    const position = drag.slot > from ? drag.slot - 1 : drag.slot;
    if (from >= 0 && position !== from) onRun({ action: "move_feature", id: drag.feature, position });
  };

  const gap = (slot: number) => (
    <>
      {drag?.slot === slot && <li className={drag.feature === null ? "marker" : "marker thin"} aria-hidden />}
      {marker === slot && features.length > 0 && (
        <li className={drag?.feature === null && drag.slot !== null ? "marker faded" : "marker"} role="separator" title="Drag to roll back or forward"
          data-testid="marker" onPointerDown={(e) => start(e, null)} />
      )}
    </>
  );
  const button = (icon: string, label: string, to: number) => (
    <button className="tool" aria-label={label} title={label} disabled={to < 0 || to > features.length || to === marker} onClick={() => setMarker(to)}>
      <Icon name={icon} />
    </button>
  );
  return (
    <section className="timeline" aria-label="Timeline">
      {button("timeline-start", "Roll back everything", 0)}
      {button("timeline-back", "One step back", marker - 1)}
      {button("chevron-right", "One step forward", marker + 1)}
      {button("timeline-end", "Go to the end", features.length)}
      <ol ref={list} onPointerMove={move} onPointerUp={drop} onPointerCancel={() => setDrag(null)}>
        {!features.length && <li className="muted">Create a sketch, a box, a cylinder or a sphere to start modelling, or convert an imported part to a body.</li>}
        {features.map((f, i) => (
          <Chip key={f.id} feature={f} before={gap(i)} editing={f.id === editing} dragged={f.id === drag?.feature && drag.slot !== null}
            renaming={f.id === renaming}
            onPress={(e) => start(e, f.id)}
            onEdit={() => onEdit(f)}
            onMenu={(x, y) => setMenu({ feature: f.id, x, y })}
            onRename={() => setRenaming(f.id)}
            onNamed={(name) => {
              setRenaming(null);
              if (name && name !== f.name) onRun({ action: "rename_feature", id: f.id, name });
            }}
            onDelete={() => onRun({ action: "delete_feature", id: f.id })} />
        ))}
        {gap(features.length)}
      </ol>
      {menu && chosen && (
        <Popup at={menu} label={chosen.name} onClose={() => setMenu(null)}>
          <Item icon="tool" label="Edit" hint="Enter" disabled={!chosen.params && chosen.type !== "sketch"}
            title={chosen.params || chosen.type === "sketch" ? undefined : "This kind of feature can be edited in the desktop application"}
            onClick={() => (setMenu(null), onEdit(chosen))} />
          <Item icon="rename" label="Rename" hint="F2" onClick={() => (setMenu(null), setRenaming(chosen.id))} />
          <Item icon={chosen.suppressed ? "visible" : "hidden"} label={chosen.suppressed ? "Unsuppress" : "Suppress"}
            onClick={() => (setMenu(null), onRun({ action: "suppress_feature", id: chosen.id, suppressed: !chosen.suppressed }))} />
          <Item icon="timeline-back" label="Roll back to here"
            onClick={() => (setMenu(null), setMarker(features.indexOf(chosen) + 1))} />
          <Item icon="delete" label="Delete" hint="Del" onClick={() => (setMenu(null), onRun({ action: "delete_feature", id: chosen.id }))} />
        </Popup>
      )}
    </section>
  );
}

function Chip({ feature, before, editing, dragged, renaming, onPress, onEdit, onMenu, onRename, onNamed, onDelete }: {
  feature: Feature;
  before: React.ReactNode;
  editing: boolean;
  dragged: boolean;
  renaming: boolean;
  onPress: (e: PointerEvent) => void;
  onEdit: () => void;
  onMenu: (x: number, y: number) => void;
  onRename: () => void;
  onNamed: (name: string | null) => void;
  onDelete: () => void;
}) {
  const cancelled = useRef(false);
  const { status, warnings, name, type } = feature;
  const warn = status === "error" || warnings.length > 0;
  return (
    <>
      {before}
      <li data-chip data-status={status} className={dragged ? "faded" : undefined}>
        {renaming ? (
          <input aria-label="Feature name" data-draft defaultValue={name} maxLength={200} autoFocus
            onFocus={(e) => ((cancelled.current = false), e.target.select())}
            onKeyDown={(e) => {
              if (e.key === "Escape") cancelled.current = true;
              if (e.key === "Escape" || e.key === "Enter") e.currentTarget.blur();
            }}
            onBlur={(e) => onNamed(cancelled.current ? null : e.target.value.trim())} />
        ) : (
          <button className="tool" aria-current={editing || undefined} title={describe(feature)}
            onPointerDown={onPress} onDoubleClick={onEdit}
            onContextMenu={(e) => {
              e.preventDefault();
              const { left, top } = e.currentTarget.getBoundingClientRect();
              onMenu(e.clientX || left, e.clientY || top);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") onEdit();
              else if (e.key === "F2") onRename();
              else if (e.key === "Delete" || e.key === "Backspace") onDelete();
              else return;
              e.preventDefault();
              e.stopPropagation(); // not the selected part
            }}>
            <Icon name={warn ? "warning" : featureIcon(type)} /> {name}
          </button>
        )}
      </li>
    </>
  );
}
