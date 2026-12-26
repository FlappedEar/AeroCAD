// SPDX-License-Identifier: GPL-3.0-or-later
// Inspect > Measure, as in the desktop application: click one or two things in the view.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { measure, type Command, type CommandResult, type Dimension, type Measured, type Measurement, type Pick, type Plane, type Project, type Shows, type Vec3 } from "./api";
import { Icon } from "./icons";
import type { Line, Marks, View } from "./view";

const FILTERS = { auto: "Face, edge, corner or point", point: "Point", body: "Whole part" };
const fixed = (value: number) =>
  value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const mm = (value: number) => `${fixed(value)} mm`;

function marks({ a, b, pointA, pointB, distance, thickness }: Measurement): Marks {
  if (pointA && pointB) return { points: [pointA, pointB], line: { from: pointA, to: pointB, text: mm(distance!) } };
  if (thickness) {
    const { pointA: from, pointB: to, value } = thickness;
    return { points: [from, to], line: { from, to, text: `t ${mm(value)}` } };
  }
  return { points: [a.point, ...(b ? [b.point] : [])] };
}

const NAMES: Record<Shows, string> = {
  distance: "Distance", angle: "Angle", thickness: "Wall thickness", radius: "Radius", length: "Length",
};
const PREFIX: Record<Shows, string> = { distance: "", angle: "", thickness: "t ", radius: "R ", length: "L " };
const label = ({ show, value }: Dimension) =>
  value === undefined ? "not found" : show === "angle" ? `${fixed(value)}°` : `${PREFIX[show]}${mm(value)}`;

/** Over the parts that are left, a dimension of a hidden one would look like theirs. */
const hidden = (d: Dimension, parts: Project["parts"]) => d.parts.some((id) => parts.some((p) => p.id === id && !p.visible));

/** What can be measured now on parts that are shown, as it is drawn. */
export const dimensionLines = ({ dimensions, parts }: Project): Line[] =>
  dimensions.flatMap((d) => (d.pointA && d.pointB && !hidden(d, parts) ? [{ from: d.pointA, to: d.pointB, text: label(d) }] : []));

/** What "Keep in view" keeps, as in the desktop application. */
function keeps({ a, b, distance, thickness }: Measurement): Shows | null {
  if (b) return distance === undefined ? null : "distance";
  return thickness ? "thickness" : a.radius !== undefined ? "radius" : a.length !== undefined ? "length" : null;
}

export function Measure({ project, section, view, onRun, onClose }: {
  project: Project;
  section: Plane | null;
  view: RefObject<View | null>;
  onRun: (command: Command) => Promise<CommandResult | null>;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState<Pick["pick"]>("auto");
  const [picks, setPicks] = useState<Pick[]>([]);
  const [result, setResult] = useState<Measurement | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  /** Clicks are measured one after another: what one hit decides what the next one means. */
  const clicks = useRef(Promise.resolve());
  const waiting = useRef(0);
  const held = useRef<Pick[]>([]);
  /** Clicks from before the last Clear do not count. */
  const round = useRef(0);

  const clear = useCallback(() => {
    ++round.current;
    waiting.current = 0;
    held.current = [];
    setPicks([]);
    setResult(null);
    setMessage("");
    setBusy(false);
  }, []);

  // Never an old value next to new geometry, and a moved section gives a click another meaning.
  useEffect(clear, [project.revision, section, clear]);

  useEffect(() => {
    const scene = view.current;
    if (!scene) return;
    scene.onPoint = (ray) => {
      const mine = round.current;
      ++waiting.current;
      setBusy(true);
      clicks.current = clicks.current.then(async () => {
        if (mine !== round.current) return;
        const next = [...(held.current.length === 1 ? held.current : []), { ...ray, pick: filter }];
        setMessage("");
        try {
          const answer = await measure(project.id, project.revision, next, section);
          if (mine !== round.current) return;
          held.current = next;
          setPicks(next);
          setResult(answer);
        } catch (e) {
          if (mine !== round.current) return;
          setMessage((e as Error).message);
        }
        if (!--waiting.current) setBusy(false);
      });
    };
    return () => void (scene.onPoint = null);
  }, [view, filter, section, project.id, project.revision]);

  useEffect(() => {
    const scene = view.current;
    scene?.mark(result ? marks(result) : { points: [] });
    return () => scene?.mark({ points: [] });
  }, [view, result]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || (e.target instanceof HTMLElement && e.target.closest("input, dialog, [popover]"))) return;
      if (picks.length || busy) clear();
      else onClose();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [picks, busy, clear, onClose]);

  const show = result && keeps(result);
  const keep = (what: Shows) => void onRun({ action: "keep_dimension", picks, section, show: what });
  const hint = !picks.length
    ? "Click something in the view."
    : picks.length === 1
      ? "Click a second thing for the distance."
      : "The next click starts again.";
  return (
    <aside className="panel" aria-label="Measure">
      <header>
        <h2>Measure</h2>
        <button className="tool" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
      </header>
      <form onSubmit={(e) => e.preventDefault()}>
        <label className="wide">
          Pick
          <select value={filter} onChange={(e) => setFilter(e.target.value as Pick["pick"])}>
            {Object.entries(FILTERS).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select>
        </label>
      </form>
      <p className={message ? "error" : "muted"} role="status">{busy ? "Measuring…" : message || hint}</p>
      {result && <Result result={result} />}
      {result && (
        <div className="row">
          {show && <button className="primary" onClick={() => keep(show)} title="It follows its parts and is saved with the project">Keep in view</button>}
          {result.angle !== undefined && <button onClick={() => keep("angle")}>Keep angle</button>}
          <button onClick={clear}>Clear</button>
        </div>
      )}
      {project.dimensions.length > 0 && (
        <section aria-label="In the view">
          <h2>In the view</h2>
          <ul>
            {project.dimensions.map((d) => (
              <li key={d.id}>
                <span className={d.error ? "error" : ""} title={d.error}>{NAMES[d.show]}: {label(d)}{hidden(d, project.parts) && " · part hidden"}</span>
                <button className="tool" aria-label={`Remove ${NAMES[d.show]} ${label(d)}`} title="Remove from the view"
                  onClick={() => onRun({ action: "remove_dimension", dimension: d.id })}><Icon name="close" /></button>
              </li>
            ))}
          </ul>
          {project.dimensions.length > 1 && <button onClick={() => onRun({ action: "remove_dimensions" })}>Remove all</button>}
        </section>
      )}
      <p className="muted note">Measured on the original geometry, also while a preview is shown.</p>
    </aside>
  );
}

const Row = ({ name, value }: { name: string; value: string }) => <><dt>{name}</dt><dd>{value}</dd></>;

function Result({ result }: { result: Measurement }) {
  const { a, b, distance, delta, angle, thickness, interference, interferenceVolume } = result;
  return (
    <>
      {distance !== undefined && (
        <dl aria-label="Result">
          <Row name="Distance" value={mm(distance)} />
          {delta?.map((d, i) => <Row key={i} name={`Δ${"XYZ"[i]}`} value={mm(d)} />)}
          {angle !== undefined && <Row name="Angle" value={`${fixed(angle)}°`} />}
          {typeof interference === "boolean" && (
            <Row name="Overlap" value={interference ? `${fixed(interferenceVolume ?? 0)} mm³` : "none"} />
          )}
        </dl>
      )}
      {thickness && <dl aria-label="Result"><Row name="Wall thickness" value={mm(thickness.value)} /></dl>}
      <Selection name="First" item={a} />
      {b && <Selection name="Second" item={b} />}
    </>
  );
}

const place = (p: Vec3) => p.map(fixed).join(", ");

function Selection({ name, item }: { name: string; item: Measured }) {
  const { kind, type, partName, point, radius, length, area, volume } = item;
  return (
    <section aria-label={name}>
      <h2>{name}: {type && type !== kind ? `${kind} (${type})` : kind}</h2>
      <dl>
        <Row name="Part" value={partName ?? "On the section"} />
        {kind === "point" && <Row name="X, Y, Z" value={place(point)} />}
        {radius !== undefined && <Row name="Radius" value={mm(radius)} />}
        {length !== undefined && <Row name="Length" value={mm(length)} />}
        {area !== undefined && <Row name="Area" value={`${fixed(area)} mm²`} />}
        {volume !== undefined && <Row name="Volume" value={`${fixed(volume)} mm³`} />}
      </dl>
    </section>
  );
}
