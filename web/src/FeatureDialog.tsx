// SPDX-License-Identifier: GPL-3.0-or-later
// Makes or edits a feature of the timeline, as the dialogs of the desktop application do (FeatureDialog.qml):
// the view shows the result while numbers are typed, OK makes it one step, Cancel leaves nothing behind.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  ApiError, fetchPreview, pickReference,
  type Command, type CommandResult, type FeatureCommand, type Plane, type Project, type Ray, type Reference,
} from "./api";
import { KINDS, missing, order, points, shownFields, startValues, typed, type Field, type Values } from "./features";
import { Icon } from "./icons";
import type { View } from "./view";

export type Tool = { type: string; edit?: number };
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
  const [values, setValues] = useState(() => startValues(type, edited, chosen));
  const [message, setMessage] = useState("");
  /** A part that a feature cannot change until it is a body. */
  const [foreign, setForeign] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const held = useRef(false);
  const fields = shownFields(type, values);
  const [picking, setPicking] = useState(() => {
    const picks = kind.fields.filter((f) => ["edge", "face", "bodies", "body"].includes(f.type));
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

  const field = fields.find((f) => f.key === picking);
  const now = useRef({ project, values, section });
  now.current = { project, values, section };
  /** Clicks count one after another: whether one adds or removes depends on the one before. */
  const clicks = useRef(Promise.resolve());
  useEffect(() => {
    const scene = view.current;
    if (!scene || !field) return;
    const click = async (ray: Ray) => {
      const { project, values, section } = now.current;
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

  const marked = fields.flatMap((f) => (f.type === "edge" || f.type === "face" ? points(values[f.key]) : []));
  const marks = JSON.stringify(marked);
  useEffect(() => {
    const scene = view.current;
    scene?.mark({ points: JSON.parse(marks) });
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
  const status = message || error || (lacks ? hint || `${lacks.label} is needed.` : note || (computing ? "Computing…" : hint));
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
            picking={f.key === picking} onPicking={() => setPicking(f.key)} onChange={(value) => set(f.key, value)} />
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

function Input({ field, value, bodies, known, picking, onPicking, onChange }: {
  field: Field;
  value: unknown;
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
    default: {
      const list = (value ?? []) as (number | string)[];
      const names = field.type === "bodies" ? list.map((b) => known.get(b) ?? "one that is not there any more").join(", ") : `${list.length} chosen`;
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
