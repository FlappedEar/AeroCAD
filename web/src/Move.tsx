// SPDX-License-Identifier: GPL-3.0-or-later
// Moves, turns and scales a part with handles in the view or with numbers, as in the desktop application
// (TransformPanel.qml). The view shows it at once; Done makes it one step of the project.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { turnByFace, type Command, type CommandResult, type FaceTarget, type Part, type Plane, type Project, type Vec3 } from "./api";
import { Icon } from "./icons";
import { fromDegrees, fromTurn, isStill, STILL, toDegrees, toFeature, toTurn, unplaced, type Placement } from "./placement";
import type { View } from "./view";

/** What the editor asks before it saves or is left. */
export type Unapplied = { waiting: () => boolean; apply: () => Promise<boolean>; cancel: () => void };

const AXES = ["X", "Y", "Z"];
/** Imported parts and bodies of the timeline; not sketches and construction geometry. */
export const movable = (part: Part) => part.kind === "imported" || part.body !== null;

const FACES: Record<FaceTarget, { name: string; hint: string }> = {
  down: { name: "Lay on face", hint: "Click a face of the part: it is laid on the ground with that face" },
  front: { name: "Face front", hint: "Click a face of the part: it turns to the front, where the air of the wind tunnel comes from" },
};

export function Move({ project, part, section, view, unapplied, onPending, onRun, onClose }: {
  project: Project;
  part: Part | undefined;
  section: Plane | null;
  view: RefObject<View | null>;
  unapplied: RefObject<Unapplied | null>;
  onPending: (pending: boolean) => void;
  onRun: (command: Command) => Promise<CommandResult | null>;
  onClose: () => void;
}) {
  const [placement, setPlacement] = useState(STILL);
  const [picking, setPicking] = useState<FaceTarget | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const target = part && movable(part) && part.visible && part.bounds ? part : undefined;
  const id = target?.id;
  const geometry = target?.geometry;
  const center = target && (target.bounds!.min.map((v, i) => (v + target.bounds!.max[i]!) / 2) as Vec3);

  const now = useRef({ project, placement, center });
  now.current = { project, placement, center };
  const place = useCallback((next: Placement) => {
    now.current.placement = next;
    setPlacement(next);
    onPending(!isStill(next)); // update the toolbar in the same render as the fields
    setMessage("");
  }, [onPending]);

  /** One step of the project. The old mesh stays where it was put until the new one is there. */
  const apply = useCallback(
    async (part: number, geometry: string, pivot: Vec3) => {
      const { placement, project } = now.current;
      if (isStill(placement)) return true;
      place(STILL);
      const old = project.parts.find((p) => p.id === part);
      if (old?.geometry !== geometry) return false;
      const scene = view.current;
      scene?.settle(part, placement, pivot);
      setBusy(true);
      const done = await onRun(old.body === null ? { action: "move", part, ...toTurn(placement) }
        : { action: "add_feature", feature: toFeature(old.body, placement, pivot) });
      setBusy(false);
      if (!done) scene?.unsettle(part);
      else if (placement.scale !== 1) scene?.fit();
      return !!done;
    },
    [view, onRun, place],
  );

  const run = useRef(apply);
  run.current = apply;
  useEffect(() => {
    // Cleanup runs after the next selection has replaced now.current.center.
    const pivot = now.current.center;
    if (id === undefined || geometry === undefined || !pivot) return;
    unapplied.current = {
      waiting: () => !isStill(now.current.placement),
      apply: () => run.current(id, geometry, pivot),
      cancel: () => place(STILL),
    };
    // Another part, or the tool is left: applied, as in the desktop application.
    return () => {
      unapplied.current = null;
      const same = now.current.project.parts.find((p) => p.id === id)?.geometry === geometry;
      if (same) void run.current(id, geometry, pivot);
      else if (!isStill(now.current.placement)) {
        place(STILL);
        setMessage("The part was changed meanwhile, so the move was not applied.");
      }
      setPicking(null);
    };
  }, [id, geometry, unapplied, place]);

  const key = center?.join();
  useEffect(() => {
    const scene = view.current;
    if (id === undefined || !scene || busy) return;
    scene.onPlace = place;
    return () => {
      scene.onPlace = () => {};
      scene.place(null);
    };
  }, [view, id, busy, place]);
  useEffect(() => {
    if (id !== undefined && !busy) view.current?.place({ part: id, center: now.current.center!, at: placement, handles: !picking });
  }, [view, id, busy, key, placement, picking]);

  useEffect(() => {
    const scene = view.current;
    if (!scene || !picking || id === undefined) return;
    let ended = false;
    scene.onPoint = async (ray, hit) => {
      if (hit !== id) return setMessage("Click on the selected part.");
      const { placement, center } = now.current;
      try {
        const turn = await turnByFace(project.id, id, project.revision, picking, unplaced(ray, section, placement, center!), toTurn(placement));
        if (ended || now.current.placement !== placement) return;
        place(fromTurn(turn));
        setPicking(null);
      } catch (e) {
        if (!ended) setMessage((e as Error).message);
      }
    };
    return () => {
      ended = true;
      scene.onPoint = null;
    };
  }, [view, picking, section, project.id, project.revision, id, place]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const waiting = !isStill(now.current.placement);
      const undo = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !e.shiftKey;
      if (e.target instanceof HTMLElement && e.target.closest("dialog, [popover], [data-draft]")) return;
      if (e.key === "Escape") {
        if (picking) setPicking(null);
        else if (waiting) place(STILL);
        else onClose();
      } else if (undo && waiting) place(STILL); // it is not a step yet
      else return;
      e.preventDefault();
      e.stopPropagation(); // the part stays selected
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [picking, onClose, place]);

  const degrees = toDegrees(placement.rotation);
  const still = isStill(placement);
  useEffect(() => () => onPending(false), [onPending]);
  const change = (values: Vec3, i: number, value: number) => values.map((v, k) => (k === i ? value : v)) as Vec3;
  return (
    <aside className="panel" aria-label="Move">
      <header>
        <h2>Move, turn, scale</h2>
        <button className="tool" aria-label="Close" title="Close; what was moved is applied" onClick={onClose}><Icon name="close" /></button>
      </header>
      <p className="muted">
        {target ? `${target.name}. Drag the arrows, the rings or the square in the middle, with Shift in whole steps, or type values.`
          : !part ? "Select a part in the list or in the view."
          : !movable(part) ? `${part.name} cannot be moved. Edit it in the timeline instead.`
          : `${part.name} is hidden.`}
      </p>
      {target && (
        <fieldset disabled={busy}>
          <form className="three" onSubmit={(e) => e.preventDefault()}>
            {AXES.map((axis, i) => (
              <Value key={axis} label={`${axis} (mm)`} value={placement.translate[i]!} digits={3}
                onChange={(v) => place({ ...placement, translate: change(placement.translate, i, v) })} />
            ))}
            {AXES.map((axis, i) => (
              <Value key={axis} label={`Turn ${axis} (°)`} value={degrees[i]!} digits={2}
                onChange={(v) => place({ ...placement, rotation: fromDegrees(change(degrees, i, v)) })} />
            ))}
            <Value label="Scale (%)" value={placement.scale * 100} digits={4} valid={(v) => v >= 1e-4 && v <= 1e8}
              onChange={(v) => place({ ...placement, scale: v / 100 })} />
          </form>
          <form onSubmit={(e) => e.preventDefault()}>
            {(Object.keys(FACES) as FaceTarget[]).map((face) => (
              <button key={face} type="button" title={FACES[face].hint} aria-pressed={picking === face}
                onClick={() => setPicking(picking === face ? null : face)}>
                {FACES[face].name}
              </button>
            ))}
          </form>
          <p className={message ? "error" : "muted"} role="status">
            {message || (picking ? `${FACES[picking].hint}. Esc: back.` : busy ? "Moving…" : "")}
          </p>
          <form onSubmit={(e) => (e.preventDefault(), void apply(target.id, target.geometry, center!))}>
            <button type="button" disabled={still} title="Puts the part back (Esc)" onClick={() => place(STILL)}>Cancel</button>
            <button className="primary" disabled={still}>Done</button>
          </form>
        </fieldset>
      )}
      <p className="muted note">
        Turned about the middle of the part: X first, then Y, then Z. Done makes it one step that Undo takes back. Selecting
        another part, saving or closing this panel applies it as well. A body of the timeline gets a feature, which can be edited.
      </p>
    </aside>
  );
}

/** A number that counts while it is typed; one that makes no sense goes when the field is left. */
function Value({ label, value, digits, valid = () => true, onChange }: {
  label: string;
  value: number;
  digits: number;
  valid?: (value: number) => boolean;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  /** Every keystroke starts from what there was before the first one: "95" is not a change of "9". */
  const first = useRef(onChange);
  if (draft === null) first.current = onChange;
  return (
    <label>
      {label}
      <input type="number" step="any" value={draft ?? String(Number(value.toFixed(digits)) || 0)}
        onChange={(e) => {
          const typed = e.target.valueAsNumber;
          setDraft(e.target.value);
          if (Math.abs(typed) <= 1e8 && valid(typed)) first.current(typed);
        }}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        onBlur={() => setDraft(null)} />
    </label>
  );
}
