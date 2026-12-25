// SPDX-License-Identifier: GPL-3.0-or-later
// Makes or edits a feature of the timeline, as the dialogs of the desktop application do (FeatureDialog.qml):
// the view shows the result while numbers are typed, OK makes it one step, Cancel leaves nothing behind.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  ApiError, fetchPreview, pickReference,
  type Command, type CommandResult, type Feature, type FeatureCommand, type Plane, type Project, type Ray, type Reference, type Vec3,
  type Preview, type Wanted,
} from "./api";
import { KINDS, missing, order, points, shownFields, startValues, typed, type Field, type Values } from "./features";
import { Icon } from "./icons";
import { curveAt, inside, onPlane, profileAt, toWorld, type Sketch, type SketchPlane, type Vec2 } from "./sketch";
import { useSketch } from "./SketchPanel";
import type { View } from "./view";

/** `sketch` is the one that a new feature starts with. */
export type Tool = { type: string; edit?: number; sketch?: number };
/** Fields that are filled by clicks. */
const PICKED = ["edge", "face", "bodies", "body", "profiles", "axis", "object", "plane", "spot"];
type On = { body: number | string; point?: Vec3 };
/** Bodies, and parts that are none. */
type Tools = (number | string | { part: number })[];
/** What an extrusion goes to. */
type To = { body: number | string; faces?: Reference[] } | { part: number } | { plane: PlaneOf };
type PlaneOf = string | { plane: number | string } | On | object;
type Axis = string | { line: number } | { feature: number | string } | { edge: On } | { face: On } | object;
const PREVIEW_MS = 200;

/** Shows what `command` would make. One question at a time: while the engine works on one, only the
 *  newest of those that follow counts. */
function usePreview(project: Project, command: FeatureCommand | null, view: RefObject<View | null>, held: RefObject<boolean>) {
  const [answer, setAnswer] = useState({ error: "", note: "", busy: false });
  const [pulled, setPulled] = useState<Preview["pulled"]>(null);
  const wanted = useRef({ command, revision: project.revision });
  wanted.current = { command, revision: project.revision };
  const asking = useRef(false);
  const ended = useRef(false);
  const key = command && JSON.stringify(command);

  const ask = useCallback(async () => {
    if (asking.current || ended.current || held.current) return;
    const { command, revision } = wanted.current;
    if (!command) return;
    asking.current = true;
    const about = JSON.stringify(command);
    let next = { error: "", note: "", busy: false };
    let shown = null;
    try {
      shown = await fetchPreview(project.id, revision, command);
      const { broken, warnings } = shown;
      const lost = broken.length ? [`${broken.join(", ")} cannot follow this change.`] : [];
      next = { ...next, note: [...lost, ...warnings].join(" ") };
    } catch (e) {
      // The new state of the project is on its way and asks again.
      if (!(e instanceof ApiError && e.code === "stale_revision")) next = { ...next, error: (e as Error).message };
    }
    asking.current = false;
    if (ended.current || held.current) return;
    const now = wanted.current;
    if (JSON.stringify(now.command) !== about || now.revision !== revision) return void ask();
    view.current?.showPreview(shown);
    if (shown) setPulled(shown.pulled); // a size that does not fit can be pulled back
    setAnswer(next);
  }, [project.id, view, held]);

  useEffect(() => {
    if (!key) {
      view.current?.showPreview(null);
      return setAnswer({ error: "", note: "", busy: false });
    }
    setAnswer((a) => ({ ...a, busy: true }));
    const timer = setTimeout(ask, PREVIEW_MS);
    return () => clearTimeout(timer);
  }, [key, project.revision, ask, view]);

  useEffect(() => {
    ended.current = false;
    return () => {
      ended.current = true;
      view.current?.showPreview(null);
    };
  }, [view]);
  return { ...answer, pulled };
}

/** What the arrow of a feature changes, when it is a number. Only the distance of a pulled face has a sign. */
const PULLED = (type: string, values: Values) =>
  type === "fillet" && !values.full_round ? "radius" : type === "shell" ? "thickness" : type === "press_pull" ? "distance"
    : type === "chamfer" && (values.type ?? "equal_distance") === "equal_distance" ? "distance" : null;

export function FeatureDialog({ project, tool, chosen, section, view, onRun, onDone, onClose }: {
  project: Project;
  tool: Tool;
  /** The body that is selected when the dialog opens. */
  chosen: number | null;
  section: Plane | null;
  view: RefObject<View | null>;
  onRun: (command: Command) => Promise<CommandResult | null>;
  /** The feature has been made. */
  onDone: () => void;
  onClose: () => void;
}) {
  const { type, edit } = tool;
  const kind = KINDS[type]!;
  const edited = project.timeline.features.find((f) => f.id === edit);
  const own = project.timeline.features.findIndex((f) => f.id === edit);
  const sketches = project.timeline.features.filter((f, i) => f.type === "sketch" && f.status === "ok" && (own < 0 || i < own));
  const profiled = kind.fields.some((f) => f.type === "profiles");
  /** Outlines on a surface: none given means all of them, also those that are drawn later. */
  const outlined = kind.fields.some((f) => f.type === "profiles" && f.listed);
  const [values, setValues] = useState((): Values => {
    const start = startValues(type, edited, chosen);
    if (edited) return start;
    if (type === "trim_by_sketch") {
      const exact = project.parts.filter((p) => p.exact && (p.kind === "body" || p.kind === "imported"));
      start.id = (exact.find((p) => chosen !== null && p.body === chosen) ?? exact.at(-1))?.id;
    }
    const sketch = sketches.find((s) => s.id === tool.sketch)?.id ?? sketches.at(-1)?.id;
    if (kind.fields.some((f) => f.type === "sketch")) return { ...start, sketch };
    return sketch !== undefined && kind.fields.some((f) => f.type === "path") ? { ...start, path: { sketch } } : start;
  });
  const [message, setMessage] = useState("");
  /** A part that a feature cannot change until it is a body. */
  const [foreign, setForeign] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const held = useRef(false);
  const fields = shownFields(type, values);
  const [picking, setPicking] = useState(() => {
    const picks = fields.filter((f) => PICKED.includes(f.type));
    // The body comes with its first edge or face; two bodies are chosen one after the other.
    const sole = !picks.some((f) => ["edge", "face", "spot"].includes(f.type));
    return (picks.find((f) => values[f.key] === undefined && (f.type !== "body" || sole)) ?? picks.find((f) => f.type !== "body") ?? picks[0])?.key;
  });
  const target = fields.find((f) => f.type === "body")?.key;

  const lacks = missing(type, values);
  const sketch = useSketch(project, (profiled && (values.sketch as number | undefined)) || null, setMessage);
  // An unrelated sketch edit can leave just the chosen outlines. Changing thickness
  // must not turn a stored selection into "all", which would also take future outlines.
  const [pickedOutlines, setPickedOutlines] = useState(false);
  const keepSelection = !pickedOutlines && (edited?.params?.points || edited?.params?.profiles);
  const every = outlined && !keepSelection && !!sketch && sketch.profiles.every((_, i) =>
    ((values.points ?? []) as Vec2[]).some((p) => profileAt(sketch, p) === i));
  const ordered = every ? { ...values, points: undefined } : values;
  const command: FeatureCommand | null = lacks ? null : edit === undefined
    ? { action: "add_feature", feature: order(type, ordered) }
    : { action: "edit_feature", id: edit, feature: order(type, ordered) };
  const { error, note, busy: computing, pulled: place } = usePreview(project, command, view, held);

  const set = useCallback((key: string, value: unknown) => {
    setMessage("");
    setForeign(null);
    setValues((v) => ({ ...v, [key]: value }));
  }, []);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  const apply = async () => {
    if (!command || busy) return;
    held.current = true;
    setBusy(true);
    view.current?.acceptPreview(true);
    if (await onRun(command)) return mounted.current ? onDone() : undefined; // another panel may be open by now
    view.current?.acceptPreview(false);
    held.current = false;
    setBusy(false);
  };

  const opened = useRef<number | null>(null);
  useEffect(() => {
    if (!sketch || opened.current === sketch.id) return;
    opened.current = sketch.id;
    const made = edited?.params?.sketch === sketch.id ? edited.params : null;
    const all = sketch.profiles.map((_, i) => i);
    // Commands can name profiles by number, and mean all of them when they name none.
    const meant = made ? ((made.profiles as number[] | undefined) ?? all).filter((i) => i < all.length) : outlined || all.length === 1 ? all : [];
    setValues((v) => ({
      ...v,
      points: v.points ?? meant.map((i) => inside(sketch, i)),
      // As in the desktop application: what grows from a face of a body belongs to it.
      ...(edit === undefined && sketch.onFace && v.operation === "new_body" && { operation: "join" }),
    }));
  }, [sketch, edited, edit, outlined]);

  const inSketch = JSON.stringify(sketch ? values.points ?? [] : null);
  useEffect(() => {
    const scene = view.current;
    if (!sketch) return;
    const chosen = (JSON.parse(inSketch) as Vec2[]).flatMap((p) => profileAt(sketch, p) ?? []);
    scene?.showProfiles({ sketch, chosen });
    return () => scene?.showProfiles(null);
  }, [view, sketch, inSketch]);

  // The arrow of an extrusion starts at the first profile and follows its distance.
  const base = sketch && (values.points as Vec2[] | undefined)?.[0];
  const { distance, start_offset: from = 0, flip } = values;
  const size = PULLED(type, values);
  const picks = (size && place && (type === "press_pull" || type === "shell" ? values.faces : values.edges)) as unknown[] | null | undefined;
  const sized = size && picks?.length && typeof values[size] === "number" ? { ...place, value: values[size], size } : null;
  const pulled = type === "extrude" && base && fields.some((f) => f.key === "distance") && typeof distance === "number" && typeof from === "number";
  const arrow = JSON.stringify(sized ?? (pulled ? { base, plane: sketch.plane, value: (flip ? -1 : 1) * distance, from: (flip ? -1 : 1) * from } : null));
  useEffect(() => {
    const scene = view.current;
    type Sized = { base: Vec3; way: Vec3; value: number; size: string };
    const at = JSON.parse(arrow) as Sized | { base: Vec2; plane: SketchPlane; value: number; from: number } | null;
    if (at && "size" in at)
      return scene?.showArrow({
        ...at,
        drag: (value) => {
          setMessage("");
          const signed = at.size === "distance" && type === "press_pull";
          setValues((v) => ({ ...v, [at.size]: signed ? (Math.abs(value) < 0.01 ? 0.01 : value) : Math.max(value, 0.01) }));
        },
      });
    scene?.showArrow(at && {
      base: toWorld(at.plane, at.base).map((v, i) => v + at.plane.normal[i]! * at.from) as Vec3,
      way: at.plane.normal,
      value: at.value,
      drag: (value) => {
        setMessage("");
        setValues((v) => ({ ...v, distance: Math.max(Math.abs(value), 0.01), flip: value < 0 || undefined }));
      },
    });
  }, [view, arrow, type]);
  useEffect(() => {
    const scene = view.current;
    return () => scene?.showArrow(null);
  }, [view]);

  const field = fields.find((f) => f.key === picking);
  const now = useRef({ project, values, section, sketch });
  now.current = { project, values, section, sketch };
  const nameOf = (part: number) => project.parts.find((p) => p.id === part)?.name;
  /** Clicks count one after another: whether one adds or removes depends on the one before. */
  const clicks = useRef(Promise.resolve());
  useEffect(() => {
    const scene = view.current;
    if (!scene || !field) return;
    const click = async (ray: Ray) => {
      const { project, values, section, sketch } = now.current;
      const take = (value: unknown) => {
        setMessage("");
        setForeign(null);
        now.current.values = { ...values, [field.key]: value };
        setValues(now.current.values);
      };
      /** Takes the only value of the field, and goes on to the next one that is still empty. */
      const settle = (next: Values) => {
        setMessage("");
        setForeign(null);
        now.current.values = { ...values, ...next };
        setValues(now.current.values);
        const after = shownFields(type, now.current.values).find((f) => PICKED.includes(f.type) && !f.optional && now.current.values[f.key] === undefined);
        if (after) setPicking(after.key);
      };
      const ask = (what: Wanted, among: Reference[] = []) => pickReference(project.id, project.revision, ray, section, what, edit ?? null, among);
      const refuse = (part: number) => {
        setForeign(part);
        setMessage(`“${nameOf(part)}” is not a body of the timeline yet.`);
      };
      if (field.type === "profiles") {
        if (!sketch) return;
        const at = onPlane(sketch.plane, ray.origin, ray.direction);
        const profile = at && profileAt(sketch, at);
        if (profile === null) return setMessage("There is no closed area of the sketch here.");
        // A point that is in no outline any more is dropped with the first new choice: nothing shows it.
        const old = ((values.points ?? []) as Vec2[]).filter((p) => profileAt(sketch, p) !== null);
        const others = old.filter((p) => profileAt(sketch, p) !== profile);
        setPickedOutlines(true);
        return take(others.length < old.length ? others : [...old, at]);
      }
      if (field.type === "axis") {
        const at = sketch && onPlane(sketch.plane, ray.origin, ray.direction);
        const line = at && curveAt(sketch.curves.filter((c) => c.kind === "line"), at, ray.tolerance / 8);
        if (line !== null) return settle({ [field.key]: { line } });
        const { part, axis, on } = await ask("axis");
        if (!axis) return refuse(part);
        if (field.fixed && !("feature" in axis)) return setMessage(`${field.hint}, or choose one.`);
        return settle({ [field.key]: field.kept && on ? on : axis });
      }
      if (field.type === "object") {
        const { part, body, point, plane } = await ask(field.planes ? "target" : "face");
        return settle({ [field.key]: plane !== undefined ? { plane: { plane } } : body === null ? { part } : { body, faces: [{ point }] } });
      }
      if (field.type === "plane") {
        const { part, body, point, plane } = await ask(field.curved ? "face" : "plane");
        if (plane === undefined && body === null) return refuse(part);
        return settle({ [field.key]: plane !== undefined ? { plane } : { body, point } });
      }
      if (field.type === "spot") {
        const { part, body, point } = await ask(field.of === "face" ? "plane" : "face");
        if (body === null) return project.parts.some((p) => p.id === part && p.kind === "plane") ? setMessage(`${field.hint}.`) : refuse(part);
        return settle({ [target!]: body, [field.key]: field.of === "face" ? { point } : point });
      }
      const single = field.type === "edge" || field.type === "face";
      const list = (values[field.key] ?? []) as Reference[];
      const what = field.type === "edge" || field.type === "face" ? field.type : "body";
      const hit = await ask(what, single ? list : []);
      if (field.type === "bodies") {
        if (hit.body === null && !field.parts) return refuse(hit.part);
        if (hit.body !== null && target && hit.body === values[target]) return setMessage("This is the target. Click another body.");
        const tools = (values[field.key] ?? []) as Tools;
        const same = (t: Tools[0]) => typeof t === "object" ? t.part === hit.part && hit.body === null
          : hit.body !== null && (t === hit.body || t === nameOf(hit.part));
        return take(tools.some(same) ? tools.filter((t) => !same(t)) : [...tools, hit.body ?? { part: hit.part }]);
      }
      if (hit.body === null) return refuse(hit.part);
      const { body } = hit;
      if (field.type === "body") return settle({ [field.key]: body });
      let next: Values;
      {
        const owner = values[target!];
        const mine = owner === body || owner === project.parts.find((p) => p.body === body)?.name;
        const same = new Set(mine ? hit.same : []);
        const kept = mine ? list.filter((_, i) => !same.has(i)) : [];
        next = { [target!]: mine ? owner : body, [field.key]: same.size ? kept : [...kept, { point: hit.point }] };
      }
      setMessage("");
      setForeign(null);
      now.current.values = { ...values, ...next };
      setValues(now.current.values);
    };
    let ended = false;
    scene.onPoint = (ray) => {
      clicks.current = clicks.current.then(async () => {
        if (ended || held.current) return;
        await click(ray).catch((e: Error) => setMessage(e.message));
      });
    };
    return () => {
      ended = true;
      scene.onPoint = null;
    };
  }, [view, field?.key, field?.type, kind, target, edit]);

  const marked = fields.flatMap((f) => (f.type === "spot" && f.of === "point" && values[f.key] ? [values[f.key] as Vec3]
    : ["edge", "face", "object", "plane", "spot", "axis"].includes(f.type) ? points(values[f.key]) : []))
    .filter((p) => p.every((n) => typeof n === "number"));
  const [start, end] = axisLine(fields.map((f) => (f.type === "axis" ? values[f.key] : null)).find((v) => typeof v === "object" && v !== null), sketch, project);
  const marks = JSON.stringify({ points: marked, ...(start && end && { line: { from: start, to: end, text: "Axis" } }) });
  useEffect(() => {
    const scene = view.current;
    scene?.mark(JSON.parse(marks));
    return () => scene?.mark({ points: [] });
  }, [view, marks]);

  const gone = edit !== undefined && !edited;
  useEffect(() => {
    if (gone) onClose(); // deleted or undone meanwhile
  }, [gone, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const on = e.target instanceof HTMLElement ? e.target : null;
      if (on?.closest("dialog, [popover], [data-draft]")) return;
      // The part is not what the keys are for now, and a feature has its own in the timeline.
      const erases = (e.key === "Delete" || e.key === "Backspace") && !on?.closest("input, select, .timeline");
      if (e.key !== "Escape" && !erases) return;
      if (e.key === "Escape") onClose();
      e.preventDefault();
      e.stopPropagation(); // the part stays selected
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const hint = field && "hint" in field ? `${field.hint}.` : "";
  const noSketch = !sketches.length && fields.some((f) => ["sketch", "path", "sections"].includes(f.type));
  const status = noSketch ? `Draw a sketch${profiled || type === "loft" ? " with a closed outline" : ""} first (Create, Sketch).` : message || error || (lacks ? hint || `${lacks.label} is needed.` : note || (computing ? "Computing…" : hint));
  const bodies = project.parts.filter((p) => p.body !== null);
  const known = new Map<number | string, string>(bodies.flatMap((p) => [[p.body!, p.name], [p.name, p.name]]));
  const made = (type: string) => project.timeline.features.filter((f, i) => f.type === type && f.status === "ok" && (own < 0 || i < own));
  return (
    <aside className="panel" aria-label={kind.title}>
      <header>
        <h2>{edited ? `Edit ${edited.name}` : kind.title}</h2>
        <button className="tool" aria-label="Close" title="Close without a change (Esc)" onClick={onClose}><Icon name="close" /></button>
      </header>
      {tool.type === "part_on_surface" && (
        <p className="muted">Use a sketch over the surface. Choose the closed outlines to include. Ridge and taper need a scan.</p>
      )}
      {tool.type === "trim_by_sketch" && (
        <p className="muted">Project a closed sketch onto an exact surface. Fit a surface first if you have a mesh.</p>
      )}
      {tool.type === "fin_on_surface" && (
        <p className="muted">Sketch across the surface. Draw a closed profile with its root crossing the surface line.</p>
      )}
      <form onSubmit={(e) => (e.preventDefault(), void apply())}>
        {fields.map((f) => (
          <Input key={f.key} field={f} value={values[f.key]} bodies={bodies.map((p) => [p.body!, p.name])} known={known}
            sketches={sketches} planes={made("plane")} axes={made("axis")} sketch={sketch} parts={project.parts}
            picking={f.key === picking} onPicking={() => setPicking(f.key)}
            onChange={(value) => {
              set(f.key, value);
              if (f.type === "profiles" || f.type === "sketch") setPickedOutlines(true);
              // Points and lines belong to one sketch.
              if (f.type === "sketch") setValues((v) => ({ ...v, points: undefined, sketch_points: undefined, ...(typeof v.axis === "object" && "line" in v.axis! && { axis: undefined }) }));
            }} />
        ))}
        <p className={`wide ${message || error ? "error" : note && !lacks ? "warning" : "muted"}`} role="status">{status}</p>
        {foreign !== null && (
          <button type="button" className="wide" onClick={() => (setForeign(null), setMessage(""), void onRun({ action: "convert_to_body", part: foreign }))}
            title="One step of its own; the imported part is hidden">
            Convert it to a body
          </button>
        )}
        <button type="button" onClick={onClose}>Cancel</button>
        <button className="primary" disabled={!command || busy}>OK</button>
      </form>
      <p className="muted note">
        In mm and degrees. Expressions count too, such as 2 * 3 or 1 in. Nothing is changed before OK.
      </p>
    </aside>
  );
}

/** Where the chosen axis is drawn. */
function axisLine(axis: unknown, sketch: Sketch | null, { bounds }: Project): Vec3[] {
  if (!axis) return [];
  const { line, origin, direction } = axis as { line?: number; origin?: Vec3; direction?: Vec3 };
  if (line !== undefined) return sketch?.curves.find((c) => c.index === line)?.points.map((p) => toWorld(sketch.plane, p)) ?? [];
  if (![origin, direction].every((v) => v?.every((n) => typeof n === "number"))) return [];
  const middle = bounds ? bounds.min.map((v, i) => (v + bounds.max[i]!) / 2) : [0, 0, 0];
  const half = bounds ? Math.hypot(...bounds.size) / 2 : 50;
  const size = Math.hypot(...direction!);
  // As far along as the model is, on both sides of what is nearest to its middle.
  const along = direction!.reduce((sum, d, i) => sum + (d / size) * (middle[i]! - origin![i]!), 0);
  return [along - half, along + half].map((t) => origin!.map((v, i) => v + (direction![i]! / size) * t) as Vec3);
}

const LOST = "It is not there any more";

function Input({ field, value, bodies, known, sketches, planes, axes, sketch, parts, picking, onPicking, onChange }: {
  field: Field;
  value: unknown;
  sketches: Feature[];
  planes: Feature[];
  axes: Feature[];
  sketch: Sketch | null;
  parts: Project["parts"];
  bodies: [number, string][];
  known: Map<number | string, string>;
  picking: boolean;
  onPicking: () => void;
  onChange: (value: unknown) => void;
}) {
  const { label } = field;
  switch (field.type) {
    case "surface":
      return (
        <label className="wide">{label}
          <select value={Number(value ?? 0)} onChange={(e) => onChange(Number(e.target.value))}>
            <option value={0} disabled>Choose a fitted surface</option>
            {parts.filter((p) => p.exact && (p.kind === "body" || p.kind === "imported")).map((p) =>
              <option value={p.id} key={p.id}>{p.name} · #{p.id}</option>)}
          </select>
        </label>
      );
    case "flag":
      return (
        <label className="wide check">
          <input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked || undefined)} /> {label}
        </label>
      );
    case "choice":
      return (
        <label className="wide">
          {label}
          <select value={typeof value === "string" ? value : "other"} onChange={(e) => onChange(e.target.value)}>
            {typeof value !== "string" && <option value="other">As it was made</option>}
            {Object.entries(field.options).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </label>
      );
    case "number":
      return <label className="wide">{label}<Expression value={value} onChange={onChange} /></label>;
    case "place":
      return (
        <fieldset className="wide">
          <legend>{label}</legend>
          <div className="row">
            {["X", "Y", "Z"].map((axis, i) => (
              <Expression key={axis} label={`${label} ${axis}`} value={(value as unknown[])[i]}
                onChange={(v) => onChange((value as unknown[]).map((old, k) => (k === i ? v : old)))} />
            ))}
          </div>
        </fieldset>
      );
    case "body": {
      const given = value as number | string | undefined;
      const known = bodies.find(([id, name]) => id === given || name === given);
      return (
        <label className="wide">
          {label}
          <select value={known?.[0] ?? ""} onFocus={onPicking} onChange={(e) => onChange(Number(e.target.value))}>
            {!known && <option value="" disabled>{given === undefined ? "Click it, or choose" : "It is not there any more"}</option>}
            {bodies.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
      );
    }
    case "path":
    case "sketch": {
      const given = field.type === "path" ? (value as { sketch?: number } | undefined)?.sketch : (value as number | undefined);
      return (
        <label className="wide">
          {label}
          <select value={given ?? ""} onChange={(e) => onChange(field.type === "path" ? { sketch: Number(e.target.value) } : Number(e.target.value))}>
            {!sketches.some(({ id }) => id === given) && <option value="" disabled>{given === undefined ? "None yet" : LOST}</option>}
            {sketches.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
      );
    }
    case "sections": {
      const list = (value ?? []) as (number | { sketch?: number })[];
      const at = (id: number) => list.findIndex((s) => s === id || (typeof s === "object" && s.sketch === id));
      return (
        <fieldset className="wide">
          <legend>{label}</legend>
          {sketches.map(({ id, name }) => (
            <label key={id} className="check">
              <input type="checkbox" checked={at(id) >= 0} onChange={(e) => onChange(e.target.checked ? [...list, id] : list.filter((_, i) => i !== at(id)))} />
              {" "}{name}{at(id) >= 0 && ` (${at(id) + 1})`}
            </label>
          ))}
        </fieldset>
      );
    }
    case "plane": {
      const plane = value as PlaneOf | undefined;
      const on = typeof plane === "object" && "body" in plane ? `Face of ${known.get(plane.body) ?? "a body that is not there any more"}` : null;
      const feature = typeof plane === "object" && "plane" in plane ? planes.find((p) => p.id === plane.plane || p.name === plane.plane) : null;
      if (field.curved) return <Clicked label={label} text={on} title={field.hint} picking={picking} onPicking={onPicking} />;
      const free = typeof plane === "object" && !feature;
      const named = typeof plane === "string" && !["XY", "XZ", "YZ"].includes(plane);
      return (
        <fieldset className="wide">
          <legend>{label}</legend>
          <div className="row">
            <select aria-label={label} value={feature ? feature.id : free ? "free" : named ? "named" : ((plane as string | undefined) ?? "")}
              onChange={({ target: { value } }) => onChange(["XY", "XZ", "YZ"].includes(value) ? value : { plane: Number(value) })}>
              {!plane && <option value="" disabled>None yet</option>}
              {named && <option value="named" disabled>{plane}</option>}
              {free && <option value="free">{on ?? ("plane" in plane ? LOST : "Another plane")}</option>}
              {["XY", "XZ", "YZ"].map((p) => <option key={p} value={p}>{p}</option>)}
              {planes.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
            <button type="button" className="chosen" aria-label={`Click the ${label.toLowerCase()}`} aria-pressed={picking} title={field.hint} onClick={onPicking}>Click it</button>
          </div>
        </fieldset>
      );
    }
    case "spot":
      return <Clicked label={label} text={value ? "Chosen" : null} title={field.hint} picking={picking} onPicking={onPicking} />;
    case "axis": {
      const axis = value as Axis | undefined;
      const feature = typeof axis === "object" && "feature" in axis ? axes.find((a) => a.id === axis.feature || a.name === axis.feature) : null;
      const free = typeof axis === "object" && !feature;
      const what = !free ? "" : "line" in axis ? "Line of the sketch" : "edge" in axis ? `Edge of ${known.get(axis.edge.body) ?? "a lost body"}`
        : "face" in axis ? `Face of ${known.get(axis.face.body) ?? "a lost body"}` : "feature" in axis ? LOST : "Another axis";
      return (
        <fieldset className="wide">
          <legend>{label}</legend>
          <div className="row">
            <select aria-label={label} value={feature ? feature.id : free ? "free" : ((axis as string | undefined) ?? "")}
              onChange={({ target: { value } }) => onChange(["X", "Y", "Z"].includes(value) ? value : { feature: Number(value) })}>
              {!axis && <option value="" disabled>None</option>}
              {free && <option value="free">{what}</option>}
              {["X", "Y", "Z"].map((a) => <option key={a} value={a}>{a}</option>)}
              {axes.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
            <button type="button" className="chosen" aria-pressed={picking} title={field.hint} onClick={onPicking}>Click a line</button>
          </div>
        </fieldset>
      );
    }
    case "object": {
      const to = value as To | undefined;
      const plane = to && "plane" in to ? to.plane : null;
      const name = !to ? null
        : plane ? (typeof plane === "string" ? plane : "plane" in plane ? (planes.find((p) => p.id === plane.plane || p.name === plane.plane)?.name ?? LOST) : "A plane")
          : "part" in to ? (parts.find((p) => p.id === to.part)?.name ?? LOST)
            : `${"faces" in to ? "A face of " : ""}${known.get((to as On).body) ?? "a body that is not there any more"}`;
      return <Clicked label={label} text={name} title={field.hint} picking={picking} onPicking={onPicking} />;
    }
    default: {
      const list = (value ?? []) as Tools;
      const within = field.type === "profiles" && sketch ? (list as unknown as Vec2[]).flatMap((p) => profileAt(sketch, p) ?? []) : [];
      const names = field.type === "bodies"
        ? list.map((b) => (typeof b === "object" ? parts.find((p) => p.id === b.part)?.name : known.get(b)) ?? "one that is not there any more").join(", ")
        : field.type === "profiles" && sketch ? `${new Set(within).size} of ${sketch.profiles.length} chosen` : `${list.length} chosen`;
      return (
        <fieldset className="wide">
          <legend>{label}</legend>
          {field.type === "profiles" && field.listed && sketch && sketch.profiles.length > 1 && (
            <div className="constraints">
              {sketch.profiles.map(({ layout }, i) => <label key={i} className="check">
                <input type="checkbox" checked={within.includes(i)} onChange={(e) =>
                  onChange([ // without points that are in no outline any more
                    ...(list as unknown as Vec2[]).filter((p) => ![i, null].includes(profileAt(sketch, p))),
                    ...(e.target.checked ? [inside(sketch, i)] : []),
                  ])} />
                Outline {i + 1} · {layout.area.toFixed(2)} mm²
              </label>)}
            </div>
          )}
          <div className="row">
            <button type="button" className="chosen" aria-pressed={picking} title={field.hint} onClick={onPicking}>
              {list.length ? names : "Click in the view"}
            </button>
            <button type="button" className="tool" aria-label={`Clear ${label.toLowerCase()}`} title="Clear" disabled={!list.length}
              onClick={() => onChange([])}><Icon name="close" /></button>
          </div>
        </fieldset>
      );
    }
  }
}

/** What a click has chosen. */
function Clicked({ label, text, title, picking, onPicking }: { label: string; text: string | null; title: string; picking: boolean; onPicking: () => void }) {
  return (
    <fieldset className="wide">
      <legend>{label}</legend>
      <div className="row">
        <button type="button" className="chosen" aria-pressed={picking} title={title} onClick={onPicking}>{text ?? "Click in the view"}</button>
      </div>
    </fieldset>
  );
}

/** A number or an expression. It counts while it is typed. */
function Expression({ value, label, onChange }: { value: unknown; label?: string; onChange: (value: number | string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input type="text" inputMode="text" autoComplete="off" spellCheck={false} maxLength={200} aria-label={label}
      value={draft ?? String(value ?? "")}
      onFocus={(e) => e.target.select()}
      onChange={(e) => (setDraft(e.target.value), onChange(typed(e.target.value)))}
      onBlur={() => setDraft(null)} />
  );
}
