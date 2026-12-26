// SPDX-License-Identifier: GPL-3.0-or-later
// Starts a sketch on a plane or a face, and draws in it, as in the desktop application (SketchOverlay.qml).
// Every change is one step of the history. Leaving the panel finishes the sketch (Editor.tsx).
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { ApiError, fetchSketch, pickReference, type Command, type CommandResult, type Plane, type Project, type Ray, type SketchOn, type Vec3 } from "./api";
import { CONSTRAINTS, nameOf, placeOf, signOf, touched, valueOf, type ConstraintTool, type Kept } from "./constrain";
import { typed } from "./features";
import { Icon } from "./icons";
import { isForm, MODIFY, type ModifyTool } from "./modify";
import { Choose, Constrain, Corner, Draw, Form, FromBody, Piece, TangentCircle, type Bench, type Hand, type Overlay } from "./SketchTools";
import { pathsOf, TOOLS, type DrawTool, type Sketch, type Vec2 } from "./sketch";
import type { Drawing, View } from "./view";

/** A sketch as it is now; the one before stays until the next has arrived. */
export function useSketch(project: Project, id: number | null, onError: (message: string) => void) {
  const [sketch, setSketch] = useState<(Sketch & { revision: number }) | null>(null);
  const failed = useRef(onError);
  failed.current = onError;
  useEffect(() => {
    if (id === null) return setSketch(null);
    const abort = new AbortController();
    fetchSketch(project.id, id, project.revision, abort.signal)
      .then((found) => abort.signal.aborted || setSketch({ ...found, revision: project.revision }))
      .catch((e) => {
        // The next state of the project is on its way and loads it again.
        if (!abort.signal.aborted && !(e instanceof ApiError && e.code === "stale_revision")) failed.current((e as Error).message);
      });
    return () => abort.abort();
  }, [project.id, project.revision, id]);
  return sketch?.id === id ? sketch : null;
}

type Common = {
  project: Project;
  view: RefObject<View | null>;
  onRun: (command: Command, revision?: number) => Promise<CommandResult | null>;
  onClose: () => void;
};
/** These name curves or constraints by their number, which counts only for the sketch that is shown. */
const NUMBERED = ["trim_curve", "break_curve", "extend_curve", "remove_constraint", "edit_constraint", "delete_curves",
  "set_construction", "add_constraints", "move_point", "fillet_corner", "chamfer_corner"];
const numbered = (command: Command) => NUMBERED.includes(command.action) || ("curves" in command
  && command.curves.some((c) => typeof c === "number" || ("type" in c && c.type === "tangent_circle")));

/** Escape and the other keys of a panel, before the shortcuts of the window see them. */
function useKeys(handle: (e: KeyboardEvent, typing: boolean) => boolean) {
  const latest = useRef(handle);
  latest.current = handle;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { target } = e;
      if (e.metaKey || e.ctrlKey || e.altKey || (target instanceof HTMLElement && target.closest("dialog, [popover], [data-draft]"))) return;
      if (!latest.current(e, target instanceof HTMLElement && !!target.closest("input, select"))) return;
      e.preventDefault();
      e.stopPropagation();
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, []);
}

/** Where a new sketch goes. */
export function StartSketch({ project, section, view, onRun, onStarted, onClose }: Common & {
  section: Plane | null;
  onStarted: (sketch: number) => void;
}) {
  const [offset, setOffset] = useState("");
  const [across, setAcross] = useState(false);
  const [angle, setAngle] = useState("0");
  const [message, setMessage] = useState("");
  const busy = useRef(false);
  const request = useRef(0);
  const start = async (on: SketchOn) => {
    if (busy.current) return;
    const token = ++request.current;
    busy.current = true;
    const made = await onRun({ action: "create_sketch", on, ...(offset.trim() && { offset: typed(offset) }) });
    busy.current = false;
    if (token === request.current && made?.id !== undefined) onStarted(made.id);
  };
  const turned = Number(angle.replace(",", "."));
  const fin = across && { across, angle: Math.min(90, Math.max(-90, turned || 0)) };
  const now = useRef({ project, section, start, fin });
  now.current = { project, section, start, fin };
  useEffect(() => {
    const scene = view.current;
    if (!scene) return;
    scene.onPoint = async (ray: Ray) => {
      if (busy.current) return;
      const token = ++request.current;
      const { project, section, start, fin } = now.current;
      const current = () => token === request.current && project.id === now.current.project.id
        && project.revision === now.current.project.revision;
      setMessage("");
      try {
        const { body, part, point, plane, flat } = await pickReference(project.id, project.revision, ray, section, "sketch", null, []);
        if (!current()) return;
        if (plane !== undefined) return void start({ plane });
        // It faces the one who draws: a closed body has no one side, and the normals of a scan may point inwards.
        const facing = ray.direction.map((v) => -v) as Vec3;
        if (fin) return void start({ part, point, facing, ...fin });
        if (body !== null && flat) return void start({ body, point });
        void start({ part, point, facing });
      } catch (e) {
        if (current()) setMessage((e as Error).message);
      }
    };
    return () => {
      ++request.current;
      scene.onPoint = null;
    };
  }, [view]);
  useKeys((e) => e.key === "Escape" && (onClose(), true));
  const planes = project.timeline.features.filter((f) => f.type === "plane" && f.status === "ok");
  return (
    <aside className="panel" aria-label="Sketch">
      <header>
        <h2>New sketch</h2>
        <button className="tool" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
      </header>
      <form onSubmit={(e) => e.preventDefault()}>
        <label className="wide">
          Offset along the normal (mm)
          <input type="text" value={offset} placeholder="0" maxLength={200} autoComplete="off" onChange={(e) => setOffset(e.target.value)} />
        </label>
        <button type="button" className="wide" onClick={() => start("XY")}>XY (top)</button>
        <button type="button" className="wide" onClick={() => start("XZ")}>XZ (front)</button>
        <button type="button" className="wide" onClick={() => start("YZ")}>YZ (right)</button>
        {planes.map((p) => <button key={p.id} type="button" className="wide" onClick={() => start({ plane: p.id })}>{p.name}</button>)}
        {project.parts.filter((p) => p.selection && p.visible).map((p) => (
          <button key={p.id} type="button" className="wide" onClick={() => start({ part: p.id, useSelection: true, ...fin })}>Over the selected area of {p.name}</button>
        ))}
        <label className="wide check"><input type="checkbox" checked={across} onChange={(e) => setAcross(e.target.checked)} /> Across the surface, for a fin</label>
        {across && (
          <label className="wide">
            Angle (°, 0 is level)
            <input type="text" inputMode="decimal" value={angle} maxLength={10} autoComplete="off" onChange={(e) => setAngle(e.target.value)} />
          </label>
        )}
        <p className={message ? "wide error" : "wide muted"} role="status">
          {message || (across ? "Click where the fin stands. The sketch shows the line of the surface; draw the root a little below it."
            : "Choose a plane, or click what you want to draw on: a flat face, a scan or a curved part. Over those the sketch lies on the plane that fits best.")}
        </p>
      </form>
    </aside>
  );
}

type Tool = { group: "draw"; name: DrawTool } | { group: "constrain"; name: ConstraintTool } | { group: "modify"; name: ModifyTool };
const EVERY: (Tool & { title: string; icon: string; key?: string })[] = [
  ...(Object.keys(TOOLS) as DrawTool[]).map((name) => ({ group: "draw" as const, name, ...TOOLS[name] })),
  ...(Object.keys(CONSTRAINTS) as ConstraintTool[]).map((name) => ({ group: "constrain" as const, name, icon: name, ...CONSTRAINTS[name] })),
  ...(Object.keys(MODIFY) as ModifyTool[]).map((name) => ({ group: "modify" as const, name, ...MODIFY[name] })),
];
const GROUPS = { draw: "Sketch tools", constrain: "Constraints", modify: "Modify" };

export function DrawSketch({ project, id, section, view, onRun, onExtrude, onClose }: Common & {
  id: number;
  section: Plane | null;
  onExtrude: () => void;
}) {
  const feature = project.timeline.features.find((f) => f.id === id);
  const [failure, setFailure] = useState("");
  const sketch = useSketch(project, id, setFailure);
  const [tool, setTool] = useState<Tool | null>({ group: "draw", name: "line" });
  const [chosen, setChosen] = useState<number[]>([]);
  /** The constraint that is chosen, in the view or in the list. */
  const [held, setHeld] = useState<number | null>(null);
  const [overlay, setOverlay] = useState<Overlay>({});
  /** Curves that the engine is still working on. */
  const [sent, setSent] = useState<{ path: Vec2[]; done: boolean }[]>([]);
  const hand = useRef<Hand | null>(null);
  const memory = useRef(new Map<string, string>());

  const take = useCallback((next: Tool | null) => {
    setTool(next);
    setHeld(null);
    setOverlay({});
    if (next?.group !== "modify") setChosen([]);
  }, []);
  const before = useRef(sketch);
  useEffect(() => {
    const [old, now] = [before.current, sketch];
    before.current = sketch;
    setSent((all) => (all.some((s) => s.done) ? all.filter((s) => !s.done) : all));
    // The numbers may be those of others now. What is still the same stays chosen.
    const kept = (i: number) => JSON.stringify(old?.curves[i]) === JSON.stringify(now?.curves[i]);
    setChosen((all) => (all.every(kept) ? all : all.filter(kept)));
    if (old?.constraints.length !== now?.constraints.length) setHeld(null);
  }, [sketch]);

  const plane = JSON.stringify(sketch?.plane ?? null);
  useEffect(() => {
    const scene = view.current;
    if (!scene || plane === "null") return;
    scene.setBoard({
      plane: JSON.parse(plane),
      drags: () => !!hand.current?.drags?.(),
      move: (at, mm) => hand.current?.move?.(at, mm),
      click: (at, mm) => hand.current?.click?.(at, mm),
      grab: (at, reach) => !!hand.current?.grab?.(at, reach),
      drop: (at, mm) => hand.current?.drop?.(at, mm),
      label: (index) => !!hand.current?.label?.(index),
      open: () => !!hand.current?.open,
    });
    return () => scene.setBoard(null);
  }, [view, plane]);

  // Once, when the sketch is opened.
  useEffect(() => {
    if (plane === "null") return;
    const part = project.parts.find((p) => p.sketch === id);
    let bounds = part?.bounds ?? project.bounds;
    if (sketch?.over && !sketch.curves.length && project.bounds) {
      // Around the click, or all of it: what is drawn has to follow the shape there.
      const { point } = sketch.over;
      const reach = 0.35 * Math.hypot(...project.bounds.size) / 2;
      bounds = !point ? project.bounds : {
        min: point.map((v) => v - reach) as Vec3, max: point.map((v) => v + reach) as Vec3, size: [2 * reach, 2 * reach, 2 * reach],
      };
    }
    view.current?.face(JSON.parse(plane), bounds);
  }, [plane === "null"]);

  const drawing: Drawing = { paths: [], dots: [], said: overlay.said };
  if (sketch) {
    const { curves, constraints, degreesOfFreedom } = overlay.instead ?? sketch;
    const reach = Math.max(10, ...curves.flatMap((c) => c.points.flat().map(Math.abs)));
    drawing.paths.push({ points: [[0, 0], [reach, 0]], kind: "axis-x" }, { points: [[0, 0], [0, reach]], kind: "axis-y" });
    for (const points of sketch.surface) drawing.paths.push({ points, kind: "surface" });
    const picked = constraints.find((c) => c.index === held);
    const lit = new Set([...chosen, ...(overlay.lit ?? []), ...(picked ? touched(picked) : [])]);
    for (const curve of curves) {
      const kind = lit.has(curve.index) ? "lit" : curve.index >= sketch.curves.length ? "new"
        : curve.construction ? "construction" : degreesOfFreedom ? "" : "fixed";
      for (const points of pathsOf(curve)) drawing.paths.push({ points, kind });
      for (const [i, at] of curve.points.entries()) if (curve.kind !== "arc" || i !== 1) drawing.dots.push({ at, kind: "" });
    }
    for (const { path } of sent) drawing.paths.push({ points: path, kind: "new" });
    drawing.paths.push(...(overlay.paths ?? []));
    drawing.dots.push(...(overlay.dots ?? []));
    drawing.labels = constraints.flatMap((c) => {
      const at = placeOf(c, curves);
      return at ? [{ at, id: c.index, text: signOf(c), kind: `${c.value === undefined ? "" : "dimension"} ${c.index === held ? "lit" : ""}` }] : [];
    });
  }
  const drawn = JSON.stringify(drawing);
  useEffect(() => view.current?.sketch(JSON.parse(drawn)), [view, drawn, plane]);

  const run = (command: Command) => onRun(command, numbered(command) ? sketch?.revision : undefined);
  const removeHeld = (index: number) => void run({ action: "remove_constraint", sketch: id, index });
  const remove = () => {
    if (held !== null) return removeHeld(held);
    void run({ action: "delete_curves", sketch: id, curves: chosen });
    setChosen([]);
  };
  const construct = () => {
    const construction = !chosen.every((i) => sketch?.curves[i]?.construction);
    void run({ action: "set_construction", sketch: id, curves: chosen, construction });
  };

  useKeys((e, typing) => {
    if (hand.current?.key?.(e, typing)) return true;
    if (e.key === "Escape") {
      // One thing after another, as in the desktop application.
      if (tool) take(null);
      else if (chosen.length || held !== null) (setChosen([]), setHeld(null));
      else onClose();
      (document.activeElement as HTMLElement | null)?.blur();
      return true;
    }
    if (typing) return false;
    if (e.key === "Delete" || e.key === "Backspace") return ((chosen.length || held !== null) && remove(), true); // never a part
    const key = e.key.toUpperCase();
    if (key === "E") return (onExtrude(), true);
    if (key === "X") return (chosen.length && construct(), true);
    const next = EVERY.find((t) => t.key === key);
    return !!next && (take(next), true);
  });

  const gone = !feature;
  useEffect(() => {
    if (gone) onClose(); // undone or deleted
  }, [gone, onClose]);

  const bench: Bench | null = sketch && {
    project, id, sketch, section, view, hand, memory: memory.current, chosen, setChosen, setHeld, show: setOverlay,
    run,
    leave: () => take(null),
    async add({ curve, path }) {
      if (!curve) return true;
      const entry = { path, done: false };
      setSent((all) => [...all, entry]);
      const made = await onRun({ action: "add_curves", sketch: id, curves: [curve] });
      // Refused ones go now; the others when the sketch comes with them.
      if (made) entry.done = true;
      else setSent((all) => all.filter((s) => s !== entry));
      return !!made;
    },
  };
  const freedom = sketch && (sketch.curves.length ? (sketch.degreesOfFreedom ? `${sketch.degreesOfFreedom} ${sketch.degreesOfFreedom === 1 ? "degree" : "degrees"} of freedom` : "fully constrained") : "empty");
  return (
    <aside className="panel" aria-label="Sketch">
      <header>
        <h2>{feature?.name}</h2>
        <button className="tool" aria-label="Close" title="Finish the sketch (Esc)" onClick={onClose}><Icon name="close" /></button>
      </header>
      {(Object.keys(GROUPS) as Tool["group"][]).map((group) => (
        <div key={group} className="tools" role="toolbar" aria-label={GROUPS[group]}>
          {group === "draw" && (
            <button className="tool" aria-pressed={!tool} aria-label="Select" title="Select curves and drag points (Esc)" onClick={() => take(null)}><Icon name="select-click" /></button>
          )}
          {group === "modify" && (
            <button className="tool" aria-label="Construction" title="Construction or normal, for the chosen curves (X)" disabled={!chosen.length} onClick={construct}>
              <Icon name="construction" />
            </button>
          )}
          {EVERY.filter((t) => t.group === group).map((t) => (
            <button key={t.name} className="tool" aria-pressed={tool?.group === group && tool.name === t.name} aria-label={t.title}
              title={t.key ? `${t.title} (${t.key})` : t.title} onClick={() => take(t)}>
              <Icon name={t.icon} />
            </button>
          ))}
        </div>
      ))}
      {failure && <p className="error" role="alert">{failure}</p>}
      {!bench ? null
        : !tool ? <Choose bench={bench} held={held} />
        : tool.name === "circle_2tangent" || tool.name === "circle_3tangent" ? <TangentCircle key={tool.name} bench={bench} tool={tool.name} />
        : tool.group === "draw" ? <Draw key={tool.name} bench={bench} tool={tool.name} />
        : tool.group === "constrain" ? <Constrain key={tool.name} bench={bench} tool={tool.name} />
        : tool.name === "trim" || tool.name === "extend" || tool.name === "break" ? <Piece key={tool.name} bench={bench} tool={tool.name} />
        : tool.name === "fillet" || tool.name === "chamfer" ? <Corner key={tool.name} bench={bench} tool={tool.name} />
        : isForm(tool.name) ? <Form key={tool.name} bench={bench} tool={tool.name} />
        : <FromBody key={tool.name} bench={bench} tool={tool.name} />}
      <dl>
        <dt>Curves</dt><dd data-testid="curves">{sketch?.curves.length ?? "…"}</dd>
        <dt>Closed profiles</dt><dd data-testid="profiles">{sketch?.profiles.length ?? "…"}</dd>
        <dt>State</dt><dd data-testid="freedom">{freedom ?? "…"}</dd>
      </dl>
      {!!sketch?.constraints.length && (
        <ul className="constraints" aria-label="Constraints of the sketch">
          {sketch.constraints.map((c) => (
            <Row key={c.index} constraint={c} held={held === c.index}
              onHold={() => (take(null), setHeld(held === c.index ? null : c.index))}
              onEdit={(text) => (setHeld(null), void run({ action: "edit_constraint", sketch: id, index: c.index, value: typed(text) }))}
              onRemove={() => removeHeld(c.index)} />
          ))}
        </ul>
      )}
      <div className="row end">
        <button disabled={!chosen.length && held === null} onClick={remove}>Delete</button>
        <button disabled={!sketch?.profiles.length} title="Finish the sketch and extrude it (E)" onClick={onExtrude}>Extrude</button>
        <button className="primary" onClick={onClose}>Finish sketch</button>
      </div>
      <p className="muted note">
        Clicks snap to existing points, or else to the grid. Turning and zooming the view draw nothing. In mm; expressions count too.
      </p>
    </aside>
  );
}

/** A constraint in the list. The value of a dimension can be typed while it is chosen. */
function Row({ constraint, held, onHold, onEdit, onRemove }: {
  constraint: Kept;
  held: boolean;
  onHold: () => void;
  onEdit: (text: string) => void;
  onRemove: () => void;
}) {
  const row = useRef<HTMLLIElement>(null);
  const name = nameOf(constraint);
  useEffect(() => {
    if (!held) return;
    row.current?.scrollIntoView({ block: "nearest" });
    row.current?.querySelector("input")?.select();
  }, [held]);
  return (
    <li ref={row}>
      <button className="chosen" aria-pressed={held} onClick={onHold}>{name}</button>
      {held && constraint.value !== undefined ? (
        <form onSubmit={(e) => {
          e.preventDefault();
          const text = String(new FormData(e.currentTarget).get("value")).trim();
          if (text) onEdit(text);
        }}>
          <input name="value" className="wide" type="text" aria-label={`${name}: value`} defaultValue={constraint.value} maxLength={200} autoComplete="off" spellCheck={false} />
        </form>
      ) : <span>{valueOf(constraint)}</span>}
      <button className="tool" aria-label={`Remove ${name.toLowerCase()}`} onClick={onRemove}><Icon name="delete" /></button>
    </li>
  );
}
