// SPDX-License-Identifier: GPL-3.0-or-later
// Scan tools, as in the desktop application (ScanPanel.qml): checks and repairs a mesh, sets its unit and
// scale and turns it onto the world axes. Every change is a command of the engine, so Undo takes it back.
import { useCallback, useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import {
  ApiError,
  checkMesh,
  measure,
  UNITS,
  type Command,
  type CommandResult,
  type MeshCheck,
  type Part,
  type Plane,
  type Project,
  type Vec3,
} from "./api";
import { number } from "./App";
import { Icon } from "./icons";
import type { View } from "./view";

const count = (n: number, one: string, many: string) => `${number(n)} ${n === 1 ? one : many}`;
const TARGETS = { xy: "XY (top)", xz: "XZ (front)", yz: "YZ (right)" };

/** Closed loops, with the longest (usually the outline of the scan), and edges that no loop closes. */
function boundaries(c: MeshCheck) {
  if (!c.boundaryEdges) return c.closed ? "0 (closed)" : "0";
  const chain = c.boundaryEdges - c.loopedBoundaryEdges;
  return [
    c.holes > 0 && `${number(c.holes)} (longest ${number(c.largestBoundaryEdges)} edges)`,
    chain > 0 && `${count(chain, "open edge", "open edges")} not forming a loop`,
  ].filter(Boolean).join(", ");
}

/** Only what changed, and why a boundary stayed open. */
function repaired(r: CommandResult, maxHoleEdges: number) {
  const done = [
    r.filledHoles && `filled ${count(r.filledHoles, "hole", "holes")}`,
    r.flippedTriangles && `flipped ${count(r.flippedTriangles, "triangle", "triangles")}`,
    r.removedDuplicates && `removed ${count(r.removedDuplicates, "duplicate", "duplicates")}`,
    r.removedDegenerate && `removed ${count(r.removedDegenerate, "degenerate triangle", "degenerate triangles")}`,
    r.mergedVertices && `merged ${count(r.mergedVertices, "vertex", "vertices")}`,
  ].filter(Boolean);
  return [
    done.length ? `Repaired: ${done.join(", ")}.` : "Repair: nothing to fix.",
    r.largeBoundaries &&
      `${count(r.largeBoundaries, "boundary", "boundaries")} longer than ${number(maxHoleEdges)} edges left open ` +
        "(for example the outline of the scan).",
    r.skippedHoles && `${count(r.skippedHoles, "hole", "holes")} could not be filled.`,
  ].filter(Boolean).join(" ");
}

type Picking = "calibrate" | "align" | null;

export function ScanTools({ project, part, section, view, onRun, onClose }: {
  project: Project;
  part: Part | undefined;
  section: Plane | null;
  view: RefObject<View | null>;
  onRun: (command: Command) => Promise<CommandResult | null>;
  onClose: () => void;
}) {
  const [check, setCheck] = useState<{ geometry: string; found: MeshCheck } | null>(null);
  const [checkError, setCheckError] = useState("");
  const [picking, setPicking] = useState<Picking>(null);
  const [points, setPoints] = useState<Vec3[]>([]);
  const [message, setMessage] = useState("");
  const [missed, setMissed] = useState("");
  const [busy, setBusy] = useState("");
  /** Answers to clicks of an earlier round are not points of this one. */
  const round = useRef(0);
  /** The geometry that is about to get another size or place. The view follows when the new one is there,
   *  which can be after the answer to the command. */
  const follow = useRef<string | null>(null);

  const id = part?.id;
  const geometry = part?.geometry;
  const editable = part?.kind === "imported";
  const mesh = editable && !part.exact;

  const pick = useCallback((what: Picking) => {
    ++round.current;
    setPicking(what);
    setPoints([]);
    setMissed("");
  }, []);

  // Points belong to the geometry they were picked on.
  useEffect(() => pick(null), [id, geometry, pick]);
  useEffect(() => setMessage(""), [id]);
  useEffect(() => {
    const moved = follow.current !== null && follow.current !== geometry;
    follow.current = null;
    if (moved) view.current?.fit();
  }, [geometry, view]);

  const checked = !!check && check.geometry === geometry;
  useEffect(() => {
    setCheckError("");
    if (id === undefined || geometry === undefined || checked) return;
    const abort = new AbortController();
    checkMesh(project.id, id, project.revision, abort.signal)
      .then((found) => !abort.signal.aborted && setCheck({ geometry, found }))
      .catch((e) => {
        // Stale: the next state of the project is on its way and asks again.
        if (abort.signal.aborted || (e instanceof ApiError && e.code === "stale_revision")) return;
        setCheckError((e as Error).message);
      });
    return () => abort.abort();
  }, [project.id, project.revision, id, geometry, checked]);

  useEffect(() => {
    const scene = view.current;
    if (!scene || !picking) return;
    scene.onPoint = async (ray) => {
      const turn = round.current;
      try {
        const { a } = await measure(project.id, project.revision, [{ ...ray, pick: "point" }], section);
        if (turn !== round.current) return;
        setMissed(a.part === id ? "" : "Click on the selected part");
        if (a.part === id)
          setPoints((old) => (picking === "calibrate" && old.length === 2 ? [a.point] : [...old, a.point].slice(0, 100)));
      } catch (e) {
        if (turn === round.current) setMissed((e as Error).message);
      }
    };
    return () => void (scene.onPoint = null);
  }, [view, picking, section, project.id, project.revision, id]);

  const measured = picking === "calibrate" && points.length === 2
    ? Math.hypot(...points[0]!.map((value, i) => value - points[1]![i]!))
    : 0;

  useEffect(() => {
    const scene = view.current;
    const [from, to] = points;
    const line = measured > 0 ? { from: from!, to: to!, text: `${measured.toFixed(3)} mm` } : undefined;
    scene?.mark({ points, line });
    return () => scene?.mark({ points: [] });
  }, [view, points, measured]);

  useEffect(() => {
    if (!picking) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || (e.target instanceof HTMLElement && e.target.closest("input, dialog, [popover]"))) return;
      e.stopPropagation(); // the part stays selected
      pick(null);
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [picking, pick]);

  const run = async (doing: string, command: Command, done: (result: CommandResult) => string, moves = false) => {
    setBusy(doing);
    setMessage("");
    follow.current = moves && geometry ? geometry : null;
    const result = await onRun(command);
    if (!result) follow.current = null;
    setBusy("");
    if (result) setMessage(done(result));
  };

  /** A form whose values make a command for the part. */
  const submit = (action: (values: FormData, part: number, form: HTMLFormElement) => void) =>
    (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (id !== undefined && !busy) action(new FormData(e.currentTarget), id, e.currentTarget);
    };

  const repair = submit((values, part) => {
    const maxHoleEdges = Number(values.get("holes"));
    const command: Command = { action: "repair", part, mergeDistance: Number(values.get("merge")), maxHoleEdges };
    void run("Repairing…", command, (r) => repaired(r, maxHoleEdges));
  });
  const convert = submit((values, part, form) => {
    const units = String(values.get("units"));
    // In mm afterwards: a second click must not scale again.
    void run("Converting…", { action: "convert_units", part, units }, (r) => {
      form.reset();
      return `Converted from ${units} to mm (scaled by ${r.factor}).`;
    }, true);
  });
  const calibrate = submit((values, part) => {
    const [a, b] = points;
    const command: Command = {
      action: "calibrate", part, a: a!, b: b!, distance: Number(values.get("distance")), units: String(values.get("units")),
    };
    void run("Scaling…", command, (r) => `Scaled by ${r.factor?.toFixed(6)}.`, true);
  });
  const align = submit((values, part) => {
    const command: Command = {
      action: "align", part, points, target: values.get("target") as keyof typeof TARGETS,
      flip: values.has("flip"), keepPosition: values.has("keep"),
    };
    void run("Aligning…", command, (r) => `Aligned. The points are ${r.fitRms?.toFixed(4)} mm (RMS) from a plane.`, true);
  });
  const move = submit((values, part) => {
    const translate = ["x", "y", "z"].map((axis) => Number(values.get(axis))) as Vec3;
    const angle = Number(values.get("angle"));
    if (!angle && !translate.some(Boolean)) return setMessage("Enter a distance or an angle.");
    void run("Moving…", { action: "move", part, translate, axis: values.get("axis") as "x" | "y" | "z", angle }, () => "Moved.");
  });
  const place = (onFloor: boolean) =>
    void run("Moving…", { action: "place", part: id!, onFloor },
      () => (onFloor ? "Centred, resting on the floor (Z = 0)." : "Centred on the origin."), true);

  const found = check?.found;
  const pickButton = (what: Picking, text: string) => (
    <button type="button" aria-pressed={picking === what} onClick={() => pick(picking === what ? null : what)}>
      {picking === what ? "Stop picking" : text}
    </button>
  );
  const status = busy || message;
  return (
    <aside className="panel" aria-label="Scan tools">
      <header>
        <h2>Scan tools</h2>
        <button className="tool" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
      </header>
      <p className="muted">
        {!part ? "Select an imported part in the list or in the view."
          : editable ? part.name : `${part.name} is made by the timeline and cannot be edited here.`}
      </p>
      {status && <p role="status" className="said">{status}</p>}
      {part && (
        <>
          <section aria-label="Mesh">
            <h2>Mesh</h2>
            {checkError && <p className="error" role="alert">{checkError}</p>}
            {!checked && !checkError && <p className="muted">Checking…</p>}
            {checked && found && (
              <dl>
                <dt>Triangles</dt><dd>{number(found.triangles)}</dd>
                <dt>Open boundaries</dt><dd>{boundaries(found)}</dd>
                <dt>Flipped edges</dt><dd>{number(found.inconsistentEdges)}</dd>
                <dt>Non-manifold edges</dt><dd>{number(found.nonManifoldEdges)}</dd>
                <dt>Duplicate triangles</dt><dd>{number(found.duplicateTriangles)}</dd>
                <dt>Degenerate triangles</dt><dd>{number(found.degenerateTriangles)}</dd>
                <dt>Shells</dt><dd>{number(found.components)}</dd>
              </dl>
            )}
          </section>

          <section aria-label="Repair">
            <h2>Repair</h2>
            {part.exact && <p className="muted">An exact CAD body needs no mesh repair.</p>}
            <fieldset disabled={!mesh || !!busy}>
              <form onSubmit={repair}>
                <label>
                  Merge distance (mm)
                  <input name="merge" type="number" min="0" max="1000" step="any" defaultValue="0" required />
                </label>
                <label>
                  Fill holes up to (edges)
                  <input name="holes" type="number" min="0" max="100000" defaultValue="200" required />
                </label>
                <button className="primary">Repair</button>
                <button type="button"
                  onClick={() => run("Flipping…", { action: "flip_normals", part: part.id }, () => "Normals flipped.")}>
                  Flip normals
                </button>
              </form>
            </fieldset>
            <p className="muted">Boundaries with more edges stay open, for example the outline of a scan of one side.</p>
          </section>

          <section aria-label="Units and scale">
            <h2>Units and scale</h2>
            <fieldset disabled={!editable || !!busy}>
              <form onSubmit={convert}>
                <label>
                  This part is in
                  <select name="units" defaultValue="" required>
                    <option value="" disabled>mm (no change)</option>
                    {Object.entries(UNITS).filter(([unit]) => unit !== "mm")
                      .map(([unit, name]) => <option key={unit} value={unit}>{name}</option>)}
                  </select>
                </label>
                <button className="low">Convert</button>
              </form>
              <form onSubmit={calibrate}>
                <p className="wide muted">Calibrate: pick two points of a known dimension and enter the true distance.</p>
                {pickButton("calibrate", "Pick 2 points")}
                <span className="low">
                  {measured > 0 ? `${measured.toFixed(3)} mm` : picking === "calibrate" ? `${points.length} of 2` : ""}
                </span>
                {picking === "calibrate" && missed && <p className="wide error" role="alert">{missed}</p>}
                {measured > 0 && (
                  <>
                    <label>
                      True distance
                      <input name="distance" type="number" min="0.000001" step="any" required autoFocus />
                    </label>
                    <label>
                      Unit
                      <select name="units" defaultValue="mm">
                        {Object.entries(UNITS).map(([unit, name]) => <option key={unit} value={unit}>{name}</option>)}
                      </select>
                    </label>
                    <button className="primary wide">Scale</button>
                  </>
                )}
              </form>
            </fieldset>
          </section>

          <section aria-label="Orient">
            <h2>Orient</h2>
            <fieldset disabled={!editable || !!busy}>
              <form onSubmit={align}>
                <p className="wide muted">
                  Pick 3 or more points on a flat area. It is turned onto the plane and moved to the origin.
                </p>
                {pickButton("align", "Pick points")}
                <span className="low">{picking === "align" ? count(points.length, "point", "points") : ""}</span>
                {picking === "align" && missed && <p className="wide error" role="alert">{missed}</p>}
                <label className="wide">
                  Plane
                  <select name="target">
                    {Object.entries(TARGETS).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
                  </select>
                </label>
                <label className="check"><input type="checkbox" name="flip" />Flip</label>
                <label className="check"><input type="checkbox" name="keep" />Rotate only</label>
                <button className="primary wide" disabled={picking !== "align" || points.length < 3}>Align</button>
              </form>
              <form onSubmit={(e) => e.preventDefault()}>
                <button type="button" onClick={() => place(true)}>Place on floor</button>
                <button type="button" onClick={() => place(false)}>Centre</button>
              </form>
            </fieldset>
          </section>
          <section aria-label="Move and rotate">
            <h2>Move and rotate</h2>
            <fieldset disabled={!editable || !!busy}>
              <form className="three" onSubmit={move}>
                {["x", "y", "z"].map((axis) => (
                  <label key={axis}>
                    {axis.toUpperCase()} (mm)
                    <input name={axis} type="number" step="any" defaultValue="0" required />
                  </label>
                ))}
                <label>
                  About
                  <select name="axis" defaultValue="z">
                    {["x", "y", "z"].map((axis) => <option key={axis} value={axis}>{axis.toUpperCase()}</option>)}
                  </select>
                </label>
                <label>
                  Angle (°)
                  <input name="angle" type="number" min="-360" max="360" step="any" defaultValue="0" required />
                </label>
                <button className="low">Move</button>
              </form>
            </fieldset>
            <p className="muted">Turned about the middle of the part, then moved by these distances.</p>
          </section>
          <p className="muted note">Calculated on the original geometry. Undo takes every step back.</p>
        </>
      )}
    </aside>
  );
}
