// SPDX-License-Identifier: GPL-3.0-or-later
// Makes or edits a feature of the timeline, as the dialogs of the desktop application do (FeatureDialog.qml):
// the view shows the result while numbers are typed, OK makes it one step, Cancel leaves nothing behind.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  ApiError, fetchPreview, pickReference,
  type Command, type CommandResult, type FeatureCommand, type Plane, type Project, type Ray, type Reference, type Vec3,
} from "./api";
import { KINDS, missing, order, points, shownFields, startValues, typed, type Field, type Values } from "./features";
import { Icon } from "./icons";
import { curveAt, inside, onPlane, profileAt, toWorld, type Sketch, type SketchPlane, type Vec2 } from "./sketch";
import { useSketch } from "./SketchPanel";
import type { View } from "./view";

/** `sketch` is the one that a new feature starts with. */
export type Tool = { type: string; edit?: number; sketch?: number };
/** Fields that are filled by clicks. */
const PICKED = ["edge", "face", "bodies", "body", "profiles", "axis", "object"];
/** What an extrusion goes to, and the axis of a revolution. */
type To = { body: number | string; faces?: Reference[] } | { part: number };
type Axis = string | { line: number } | object;
const PREVIEW_MS = 200;

/** Shows what `command` would make. One question at a time: while the engine works on one, only the
 *  newest of those that follow counts. */
function usePreview(project: Project, command: FeatureCommand | null, view: RefObject<View | null>, held: RefObject<boolean>) {
  const [answer, setAnswer] = useState({ error: "", note: "", busy: false });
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
  return answer;
}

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
  const [values, setValues] = useState((): Values => {
    const start = startValues(type, edited, chosen);
    const drawn = kind.fields.some((f) => f.type === "sketch") && !edited;
    return drawn ? { ...start, sketch: sketches.find((s) => s.id === tool.sketch)?.id ?? sketches.at(-1)?.id } : start;
  });
  const [message, setMessage] = useState("");
  /** A part that a feature cannot change until it is a body. */
  const [foreign, setForeign] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const held = useRef(false);
  const fields = shownFields(type, values);
  const [picking, setPicking] = useState(() => {
    const picks = kind.fields.filter((f) => PICKED.includes(f.type));
    // The body comes with its first edge or face; two bodies are chosen one after the other.
    return (picks.find((f) => f.type !== "body" || (type === "combine" && values[f.key] === undefined)) ?? picks[0])?.key;
  });
  const target = fields.find((f) => f.type === "body")?.key;

  const lacks = missing(type, values);
  const command: FeatureCommand | null = lacks ? null : edit === undefined
    ? { action: "add_feature", feature: order(type, values) }
    : { action: "edit_feature", id: edit, feature: order(type, values) };
  const { error, note, busy: computing } = usePreview(project, command, view, held);

  const set = useCallback((key: string, value: unknown) => {
    setMessage("");
    setForeign(null);
    setValues((v) => ({ ...v, [key]: value }));
  }, []);

  const apply = async () => {
    if (!command || busy) return;
    held.current = true;
    setBusy(true);
    view.current?.acceptPreview(true);
    if (await onRun(command)) return onDone();
    view.current?.acceptPreview(false);
    held.current = false;
    setBusy(false);
  };

  const sketch = useSketch(project, (values.sketch as number | undefined) ?? null, setMessage);
  const opened = useRef<number | null>(null);
  useEffect(() => {
    if (!sketch || opened.current === sketch.id) return;
    opened.current = sketch.id;
    const made = edited?.params?.sketch === sketch.id ? edited.params : null;
    const all = sketch.profiles.map((_, i) => i);
    // Commands can name profiles by number, and mean all of them when they name none.
    const meant = made ? ((made.profiles as number[] | undefined) ?? all).filter((i) => i < all.length) : all.length === 1 ? all : [];
    setValues((v) => ({
      ...v,
      points: v.points ?? meant.map((i) => inside(sketch, i)),
      // As in the desktop application: what grows from a face of a body belongs to it.
      ...(edit === undefined && sketch.onFace && v.operation === "new_body" && { operation: "join" }),
    }));
  }, [sketch, edited, edit]);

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
  const pulled = type === "extrude" && base && fields.some((f) => f.key === "distance") && typeof distance === "number" && typeof from === "number";
  const arrow = JSON.stringify(pulled ? { base, plane: sketch.plane, value: (flip ? -1 : 1) * distance, from: (flip ? -1 : 1) * from } : null);
  useEffect(() => {
    const scene = view.current;
    const at = JSON.parse(arrow) as { base: Vec2; plane: SketchPlane; value: number; from: number } | null;
    scene?.showArrow(at && {
      base: toWorld(at.plane, at.base).map((v, i) => v + at.plane.normal[i]! * at.from) as Vec3,
      way: at.plane.normal,
      value: at.value,
      drag: (value) => {
        setMessage("");
        setValues((v) => ({ ...v, distance: Math.max(Math.abs(value), 0.01), flip: value < 0 || undefined }));
      },
    });
  }, [view, arrow]);
  useEffect(() => {
    const scene = view.current;
    return () => scene?.showArrow(null);
  }, [view]);

  const field = fields.find((f) => f.key === picking);
  const now = useRef({ project, values, section, sketch });
  now.current = { project, values, section, sketch };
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
      if (field.type === "profiles" || field.type === "axis") {
        if (!sketch) return;
        const at = onPlane(sketch.plane, ray.origin, ray.direction);
        if (field.type === "axis") {
          const lines = sketch.curves.filter((c) => c.kind === "line");
          const line = at && curveAt(lines, at, ray.tolerance / 8);
          return line === null ? setMessage("Click a line of the sketch.") : take({ line });
        }
        const profile = at && profileAt(sketch, at);
        if (profile === null) return setMessage("There is no closed area of the sketch here.");
        const old = (values.points ?? []) as Vec2[];
        const others = old.filter((p) => profileAt(sketch, p) !== profile);
        return take(others.length < old.length ? others : [...old, at]);
      }
      if (field.type === "object") {
        const { part, body, point } = await pickReference(project.id, project.revision, ray, section, "face", edit ?? null, []);
        return take(body === null ? { part } : { body, faces: [{ point }] });
      }
      const single = field.type === "edge" || field.type === "face";
      const list = (values[field.key] ?? []) as Reference[];
      const what = field.type === "edge" || field.type === "face" ? field.type : "body";
      const hit = await pickReference(project.id, project.revision, ray, section, what, edit ?? null, single ? list : []);
      if (hit.body === null) {
        setForeign(hit.part);
        return setMessage(`“${project.parts.find((p) => p.id === hit.part)?.name}” is not a body of the timeline yet.`);
      }
      const { body } = hit;
      let next: Values;
      if (field.type === "body") {
        next = { [field.key]: body };
        const tools = kind.fields.find((f) => f.type === "bodies");
        if (tools) setPicking(tools.key); // as in the desktop application
      } else if (field.type === "bodies") {
        if (body === values[target!]) return setMessage("This is the target. Click another body.");
        const bodies = (values[field.key] ?? []) as (number | string)[];
        const same = (b: number | string) => b === body || b === project.parts.find((p) => p.body === body)?.name;
        next = { [field.key]: bodies.some(same) ? bodies.filter((b) => !same(b)) : [...bodies, body] };
      } else {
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

  const marked = fields.flatMap((f) =>
    f.type === "edge" || f.type === "face" ? points(values[f.key])
      : f.type === "object" ? points((values[f.key] as { faces?: Reference[] } | undefined)?.faces) : []);
  const line = type === "revolve" && sketch && sketch.curves.find((c) => c.index === (values.axis as { line?: number } | undefined)?.line);
  const [start, end] = sketch && line ? line.points.map((p) => toWorld(sketch.plane, p)) : [];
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
      if (e.key !== "Escape" || (e.target instanceof HTMLElement && e.target.closest("dialog, [popover]"))) return;
      onClose();
      e.preventDefault();
      e.stopPropagation(); // the part stays selected
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const hint = field && "hint" in field ? `${field.hint}.` : "";
  const noSketch = !sketches.length && kind.fields.some((f) => f.type === "sketch");
  const status = noSketch ? "Draw a sketch with a closed outline first (Create, Sketch)." : message || error || (lacks ? hint || `${lacks.label} is needed.` : note || (computing ? "Computing…" : hint));
  const bodies = project.parts.filter((p) => p.body !== null);
  const known = new Map<number | string, string>(bodies.flatMap((p) => [[p.body!, p.name], [p.name, p.name]]));
  return (
    <aside className="panel" aria-label={kind.title}>
      <header>
        <h2>{edited ? `Edit ${edited.name}` : kind.title}</h2>
        <button className="tool" aria-label="Close" title="Close without a change (Esc)" onClick={onClose}><Icon name="close" /></button>
      </header>
      <form onSubmit={(e) => (e.preventDefault(), void apply())}>
        {fields.map((f) => (
          <Input key={f.key} field={f} value={values[f.key]} bodies={bodies.map((p) => [p.body!, p.name])} known={known}
            sketches={sketches.map((s) => [s.id, s.name])} sketch={sketch} parts={project.parts}
            picking={f.key === picking} onPicking={() => setPicking(f.key)}
            onChange={(value) => {
              set(f.key, value);
              // Points and lines belong to one sketch.
              if (f.type === "sketch") setValues((v) => ({ ...v, points: undefined, axis: typeof v.axis === "string" ? v.axis : undefined }));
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

function Input({ field, value, bodies, known, sketches, sketch, parts, picking, onPicking, onChange }: {
  field: Field;
  value: unknown;
  sketches: [number, string][];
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
          <select value={value as string} onChange={(e) => onChange(e.target.value)}>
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
    case "sketch":
      return (
        <label className="wide">
          {label}
          <select value={(value as number | undefined) ?? ""} onChange={(e) => onChange(Number(e.target.value))}>
            {!sketches.some(([id]) => id === value) && <option value="" disabled>{value === undefined ? "None yet" : "It is not there any more"}</option>}
            {sketches.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
      );
    case "axis": {
      const axis = value as Axis | undefined;
      const free = typeof axis === "object";
      return (
        <fieldset className="wide">
          <legend>{label}</legend>
          <div className="row">
            <select aria-label={label} value={free ? "free" : (axis ?? "")} onChange={(e) => onChange(e.target.value)}>
              {!axis && <option value="" disabled>None</option>}
              {free && <option value="free">{"line" in axis ? "Line of the sketch" : "Another axis"}</option>}
              {["X", "Y", "Z"].map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
            <button type="button" className="chosen" aria-pressed={picking} title={field.hint} onClick={onPicking}>Click a line</button>
          </div>
        </fieldset>
      );
    }
    case "object": {
      const to = value as To | undefined;
      const name = !to ? "Click in the view"
        : "part" in to ? (parts.find((p) => p.id === to.part)?.name ?? "It is not there any more")
          : `${to.faces ? "A face of " : ""}${known.get(to.body) ?? "a body that is not there any more"}`;
      return (
        <fieldset className="wide">
          <legend>{label}</legend>
          <div className="row">
            <button type="button" className="chosen" aria-pressed={picking} title={field.hint} onClick={onPicking}>{name}</button>
          </div>
        </fieldset>
      );
    }
    default: {
      const list = (value ?? []) as (number | string)[];
      const names = field.type === "bodies" ? list.map((b) => known.get(b) ?? "one that is not there any more").join(", ")
        : field.type === "profiles" && sketch ? `${list.length} of ${sketch.profiles.length} chosen` : `${list.length} chosen`;
      return (
        <fieldset className="wide">
          <legend>{label}</legend>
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
