// SPDX-License-Identifier: GPL-3.0-or-later
// Starts a sketch on a plane or a face, and draws in it, as in the desktop application (SketchOverlay.qml).
// Every curve is one step of the history. Leaving the panel finishes the sketch (Editor.tsx).
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  ApiError, evaluate, fetchSketch, pickReference,
  type Command, type CommandResult, type Plane, type Project, type Ray, type SketchOn, type Value,
} from "./api";
import { typed } from "./features";
import { Icon } from "./icons";
import {
  anchorsOf, build, curveAt, DRAGGED, endAt, pathsOf, place, same, snap, TOOLS,
  type Built, type DrawTool, type Placed, type Size, type Sketch, type Vec2,
} from "./sketch";
import type { Drawing, View } from "./view";

/** A sketch as it is now; the one before stays until the next has arrived. */
export function useSketch(project: Project, id: number | null, onError: (message: string) => void) {
  const [sketch, setSketch] = useState<Sketch | null>(null);
  const failed = useRef(onError);
  failed.current = onError;
  useEffect(() => {
    if (id === null) return setSketch(null);
    const abort = new AbortController();
    fetchSketch(project.id, id, project.revision, abort.signal)
      .then((found) => abort.signal.aborted || setSketch(found))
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
  onRun: (command: Command) => Promise<CommandResult | null>;
  onClose: () => void;
};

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
  const [message, setMessage] = useState("");
  const busy = useRef(false);
  const start = async (on: SketchOn) => {
    if (busy.current) return;
    busy.current = true;
    const made = await onRun({ action: "create_sketch", on, ...(offset.trim() && { offset: typed(offset) }) });
    busy.current = false;
    if (made?.id !== undefined) onStarted(made.id);
  };
  const now = useRef({ project, section, start });
  now.current = { project, section, start };
  useEffect(() => {
    const scene = view.current;
    if (!scene) return;
    scene.onPoint = async (ray: Ray) => {
      const { project, section, start } = now.current;
      try {
        const { body, part, point } = await pickReference(project.id, project.revision, ray, section, "face", null, []);
        if (body !== null) return void start({ body, point });
        setMessage(`“${project.parts.find((p) => p.id === part)?.name}” is not a body of the timeline. Choose a plane, or convert it to a body.`);
      } catch (e) {
        setMessage((e as Error).message);
      }
    };
    return () => void (scene.onPoint = null);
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
        <p className={message ? "wide error" : "wide muted"} role="status">{message || "Choose a plane, or click a flat face of a body."}</p>
      </form>
    </aside>
  );
}

const SELECT = "Click curves to choose them, or take a tool.";

export function DrawSketch({ project, id, view, onRun, onExtrude, onClose }: Common & { id: number; onExtrude: () => void }) {
  const feature = project.timeline.features.find((f) => f.id === id);
  const [message, setMessage] = useState("");
  const sketch = useSketch(project, id, setMessage);
  const [tool, setTool] = useState<DrawTool | null>("line");
  const [placed, setPlaced] = useState<Placed[]>([]);
  const [pointer, setPointer] = useState<{ at: Vec2; point: boolean } | null>(null);
  const [chosen, setChosen] = useState<number[]>([]);
  const [texts, setTexts] = useState<string[]>([]);
  const [sides, setSides] = useState(6);
  /** Curves that the engine is still working on. */
  const [sent, setSent] = useState<{ path: Vec2[]; done: boolean }[]>([]);
  /** The points of a chain of lines, before the engine has told them. */
  const chain = useRef<Vec2[]>([]);
  /** Values of the expressions that have been typed. */
  const values = useRef(new Map<string, number>());
  const [, valued] = useState(0);
  const first = useRef<HTMLInputElement>(null);

  const labels = (tool && TOOLS[tool].sizes[Math.min(placed.length, TOOLS[tool].sizes.length - 1)]) || [];
  const sizeOf = (text = ""): Size | null => {
    const given: Value = typed(text);
    if (given === "") return null;
    const mm = typeof given === "number" ? given : values.current.get(given);
    return mm === undefined ? null : { given, mm };
  };
  const sizes = () => labels.map((_, i) => sizeOf(texts[i]));

  const reset = useCallback(() => {
    setPlaced([]);
    setTexts([]);
    chain.current = [];
  }, []);
  const take = (next: DrawTool | null) => {
    reset();
    setMessage("");
    setChosen([]);
    setTool(next);
  };

  const add = async ({ curve, path }: Built) => {
    if (!curve) return;
    const entry = { path, done: false };
    setSent((all) => [...all, entry]);
    const made = await onRun({ action: "add_curves", sketch: id, curves: [curve] });
    // Refused ones go now; the others when the sketch comes with them.
    if (made) entry.done = true;
    else (setSent((all) => all.filter((s) => s !== entry)), reset());
  };
  useEffect(() => {
    setSent((all) => (all.some((s) => s.done) ? all.filter((s) => !s.done) : all));
    setChosen([]); // the numbers of the curves may be others now
  }, [sketch]);

  /** A click, or Enter after a size was typed: `on` is an existing point. */
  const step = (at: Vec2, on: boolean) => {
    if (!tool || !sketch) return;
    setMessage("");
    const { clicks } = TOOLS[tool];
    if (tool === "tangent_arc" && !placed.length && !endAt(sketch.curves, at)) return setMessage("Click the end of a line or an arc.");
    const next = place(tool, placed, at, sizes());
    if (tool === "spline") {
      const last = placed.at(-1)?.at;
      const all = [...placed, next];
      if (last && same(last, next.at)) return finishSpline();
      if (all.length > 3 && same(placed[0]!.at, next.at)) {
        void add(build(tool, all, { sides, curves: sketch.curves })!);
        return reset();
      }
      return setPlaced(all);
    }
    const all = [...placed, next];
    setTexts([]);
    if (all.length < clicks.length) {
      // Twice the same place would leave nothing to draw.
      if (placed.length && same(placed.at(-1)!.at, next.at)) return;
      if (tool === "line") chain.current = [next.at];
      return setPlaced(all);
    }
    const built = build(tool, all, { sides, curves: sketch.curves });
    if (!built) return setMessage("This has no size. Click somewhere else.");
    void add(built);
    if (tool !== "line") return reset();
    if (on) return reset(); // the chain has met something
    chain.current.push(next.at);
    setPlaced([{ at: next.at, sizes: [] }]);
  };

  const finishSpline = () => {
    if (placed.length >= 2) void add(build("spline", placed, { sides, curves: [] })!);
    reset();
  };

  /** Enter in a size field: what is typed counts, also when its value is not known yet. */
  const enter = async () => {
    if (!placed.length) return;
    try {
      await Promise.all(texts.map(value));
    } catch (e) {
      return setMessage((e as Error).message);
    }
    if (sizes().some((s) => s && !(s.mm > 0))) return setMessage("A size must be more than 0.");
    const from = placed.at(-1)!.at;
    step(pointer?.at ?? [from[0] + 1, from[1] + 1], false);
    (document.activeElement as HTMLElement | null)?.blur();
  };
  const value = async (text: string) => {
    const given = typed(text);
    if (typeof given === "number" || given === "" || values.current.has(given)) return;
    values.current.set(given, await evaluate(project.id, project.revision, given));
    valued((n) => n + 1);
  };
  const type = (i: number, text: string) => {
    setTexts((all) => labels.map((_, k) => (k === i ? text : (all[k] ?? ""))));
    setMessage("");
    value(text).catch(() => {}); // it may not be complete yet
  };

  const remove = () => {
    void onRun({ action: "delete_curves", sketch: id, curves: chosen });
    setChosen([]);
  };

  const now = useRef({ tool, sketch, placed, step, setChosen });
  now.current = { tool, sketch, placed, step, setChosen };
  const plane = JSON.stringify(sketch?.plane ?? null);
  useEffect(() => {
    const scene = view.current;
    if (!scene || plane === "null") return;
    const snapped = (at: Vec2, mm: number) => {
      const { sketch, placed } = now.current;
      return snap(at, [...anchorsOf(sketch!.curves), ...chain.current, ...placed.map((p) => p.at)], mm);
    };
    scene.setBoard({
      plane: JSON.parse(plane),
      drags: () => !!now.current.tool && DRAGGED.includes(now.current.tool) && !now.current.placed.length,
      move: (at, mm) => setPointer(now.current.tool ? snapped(at, mm) : null),
      click: (at, mm) => {
        const { tool, sketch, step, setChosen } = now.current;
        if (tool) {
          const { at: to, point } = snapped(at, mm);
          setPointer({ at: to, point });
          return step(to, point);
        }
        const hit = curveAt(sketch!.curves, at, mm);
        setChosen((all) => (hit === null ? [] : all.includes(hit) ? all.filter((c) => c !== hit) : [...all, hit]));
      },
    });
    return () => scene.setBoard(null);
  }, [view, plane]);

  // Once, when the sketch is opened.
  useEffect(() => {
    if (plane === "null") return;
    const part = project.parts.find((p) => p.kind === "sketch" && p.name === feature?.name);
    view.current?.face(JSON.parse(plane), part?.bounds ?? null);
  }, [plane === "null"]);

  const waiting = tool && pointer && sketch && (placed.length || tool === "point")
    ? build(tool, [...placed, place(tool, placed, pointer.at, sizes())], { sides, curves: sketch.curves }) : null;
  const drawing: Drawing = { paths: [], dots: [] };
  if (sketch) {
    const { curves, degreesOfFreedom } = sketch;
    const reach = Math.max(10, ...curves.flatMap((c) => c.points.flat().map(Math.abs)));
    drawing.paths.push({ points: [[0, 0], [reach, 0]], kind: "axis-x" }, { points: [[0, 0], [0, reach]], kind: "axis-y" });
    for (const curve of curves) {
      const kind = chosen.includes(curve.index) ? "lit" : curve.construction ? "construction" : degreesOfFreedom ? "" : "fixed";
      for (const points of pathsOf(curve)) drawing.paths.push({ points, kind });
      for (const [i, at] of curve.points.entries()) if (curve.kind !== "arc" || i !== 1) drawing.dots.push({ at, kind: "" });
    }
    for (const { path } of sent) drawing.paths.push({ points: path, kind: "new" });
    if (waiting) drawing.paths.push({ points: waiting.path, kind: "new" });
    for (const { at } of placed) drawing.dots.push({ at, kind: "new" });
    if (tool && pointer) {
      drawing.dots.push({ at: pointer.at, kind: pointer.point ? "snapped" : "grid" });
      if (waiting?.said) drawing.said = { at: pointer.at, text: waiting.said };
    }
  }
  const drawn = JSON.stringify(drawing);
  useEffect(() => view.current?.sketch(JSON.parse(drawn)), [view, drawn, plane]);

  useKeys((e, typing) => {
    if (e.key === "Escape") {
      // One thing after another, as in the desktop application.
      if (placed.length) tool === "spline" ? finishSpline() : reset();
      else if (tool) take(null);
      else if (chosen.length) setChosen([]);
      else onClose();
      (document.activeElement as HTMLElement | null)?.blur();
      return true;
    }
    if (typing) return false;
    if (e.key === "Enter" && tool === "spline" && placed.length) return (finishSpline(), true);
    if (e.key === "Delete" || e.key === "Backspace") return (chosen.length && remove(), true); // never a part
    if (labels.length && /^[0-9.(]$/.test(e.key)) {
      first.current?.focus(); // and there the key is typed
      return false;
    }
    const key = e.key.toUpperCase();
    if (key === "E") return (onExtrude(), true);
    const next = (Object.keys(TOOLS) as DrawTool[]).find((t) => TOOLS[t].key === key);
    return !!next && (take(next), true);
  });

  const gone = !feature;
  useEffect(() => {
    if (gone) onClose(); // undone or deleted
  }, [gone, onClose]);

  const wants = tool && TOOLS[tool].clicks[Math.min(placed.length, TOOLS[tool].clicks.length - 1)];
  const freedom = sketch && (sketch.curves.length ? (sketch.degreesOfFreedom ? `${sketch.degreesOfFreedom} degrees of freedom` : "fully constrained") : "empty");
  return (
    <aside className="panel" aria-label="Sketch">
      <header>
        <h2>{feature?.name}</h2>
        <button className="tool" aria-label="Close" title="Finish the sketch (Esc)" onClick={onClose}><Icon name="close" /></button>
      </header>
      <div className="tools" role="toolbar" aria-label="Sketch tools">
        <button className="tool" aria-pressed={!tool} aria-label="Select" title="Select curves (Esc)" onClick={() => take(null)}><Icon name="select-click" /></button>
        {(Object.entries(TOOLS) as [DrawTool, (typeof TOOLS)[DrawTool]][]).map(([name, { title, icon, key }]) => (
          <button key={name} className="tool" aria-pressed={tool === name} aria-label={title} title={key ? `${title} (${key})` : title} onClick={() => take(name)}>
            <Icon name={icon} />
          </button>
        ))}
      </div>
      <form onSubmit={(e) => (e.preventDefault(), void enter())}>
        {tool === "polygon" && (
          <label className="wide">
            Sides
            <input type="number" min={3} max={200} value={sides}
              onChange={(e) => setSides(Math.min(200, Math.max(3, Math.round(Number(e.target.value)) || 3)))} />
          </label>
        )}
        {labels.map((label, i) => (
          <label key={label} className={labels.length > 1 ? "" : "wide"}>
            {label}
            <input ref={i ? undefined : first} type="text" value={texts[i] ?? ""} maxLength={200} autoComplete="off" spellCheck={false}
              placeholder="as drawn" onChange={(e) => type(i, e.target.value)} />
          </label>
        ))}
        <p className={message ? "wide error" : "wide muted"} role="status">
          {message || (tool ? `${TOOLS[tool].title}: click ${wants}.` : chosen.length ? `${chosen.length} chosen. Delete removes them.` : SELECT)}
          {!message && labels.length > 0 && " Or type the size and press Enter."}
        </p>
        <button hidden />
      </form>
      <dl>
        <dt>Curves</dt><dd data-testid="curves">{sketch?.curves.length ?? "…"}</dd>
        <dt>Closed profiles</dt><dd data-testid="profiles">{sketch?.profiles.length ?? "…"}</dd>
        <dt>State</dt><dd>{freedom ?? "…"}</dd>
      </dl>
      <div className="row end">
        <button disabled={!chosen.length} onClick={remove}>Delete</button>
        <button disabled={!sketch?.profiles.length} title="Finish the sketch and extrude it (E)" onClick={onExtrude}>Extrude</button>
        <button className="primary" onClick={onClose}>Finish sketch</button>
      </div>
      <p className="muted note">
        Clicks snap to existing points, or else to the grid. Turning and zooming the view draw nothing. In mm; expressions count too.
      </p>
    </aside>
  );
}
