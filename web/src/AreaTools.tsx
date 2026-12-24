// SPDX-License-Identifier: GPL-3.0-or-later
// Selecting an area of a scan, as in the desktop application (SelectionToolbar.qml): smooth region,
// lasso and brush. The engine selects triangles of the original mesh; the browser only sends the path.
import { useEffect, useRef, useState, type RefObject } from "react";
import type { Command, CommandResult, FitOrder, Look, OnScreen, Part, Plane, Project, SelectionMode } from "./api";
import { number } from "./App";
import { Icon } from "./icons";
import type { View } from "./view";

type Tool = "region" | "lasso" | "brush";
const TOOLS: { tool: Tool; name: string; hint: string }[] = [
  { tool: "region", name: "Region", hint: "Click: selects the smooth surface up to sharp edges (1)" },
  { tool: "lasso", name: "Lasso", hint: "Drag: draw around the area (2)" },
  { tool: "brush", name: "Brush", hint: "Drag: paint the area; [ and ] change the size (3)" },
];
const MODES: { mode: SelectionMode; name: string }[] = [
  { mode: "replace", name: "New" },
  { mode: "add", name: "Add" },
  { mode: "subtract", name: "Remove" },
];

/** The engine fits one smooth surface to at most this many (kMaxSelectionFitTriangles in SurfaceCommands.cpp). */
const MOST = 200_000;

const two = (value: number) => Number(value.toPrecision(2));
const area = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const within = (value: number, low: number, high: number) => value >= low && value <= high; // false for NaN

export function AreaTools({ project, part, section, view, onRun, onFit, onSelect, onClose }: {
  project: Project;
  part: Part | undefined;
  section: Plane | null;
  view: RefObject<View | null>;
  onRun: (command: Command) => Promise<CommandResult | null>;
  onFit: (order: FitOrder) => void;
  onSelect: (part: number) => void;
  onClose: () => void;
}) {
  const [tool, setTool] = useState<Tool>("region");
  const [mode, setMode] = useState<SelectionMode>("replace");
  const [angle, setAngle] = useState(20);
  const [seedAngle, setSeedAngle] = useState(180);
  const [radius, setRadius] = useState(() => {
    const { size } = (part ?? project).bounds ?? { size: [100, 0, 0] };
    return Math.max(0.1, two(Math.hypot(...size) * 0.03));
  });
  const [connected, setConnected] = useState(true);
  const [through, setThrough] = useState(false);
  const [tolerance, setTolerance] = useState(0.25);
  const [crease, setCrease] = useState(30);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(0);

  // The lasso takes the selected part, or the only one there is to see.
  const visible = project.parts.filter((p) => p.visible);
  const subject = part ?? (visible.length === 1 ? visible[0] : undefined);

  const run = async (command: Command) => {
    setMessage("");
    setBusy((n) => n + 1);
    const result = await onRun(command);
    setBusy((n) => n - 1);
    if (result?.id !== undefined) onSelect(result.id);
  };

  const draw = (path: OnScreen[], look: Look) => {
    if (tool === "region") {
      if (!within(angle, 0, 180) || !within(seedAngle, 0, 180)) return setMessage("Angles are from 0 to 180°.");
      return void run({ action: "select_region", view: look, section, path, mode, maxAngle: angle, maxSeedAngle: seedAngle });
    }
    if (tool === "brush") return void run({ action: "select_brush", view: look, section, path, mode, radius, connected });
    if (!subject) return setMessage("Select a part first.");
    if (!subject.visible) return setMessage(`${subject.name} is hidden.`);
    void run({ action: "select_lasso", part: subject.id, view: look, polygon: path, mode, visibleOnly: !through });
    onSelect(subject.id);
  };
  const latest = useRef(draw);
  latest.current = draw;

  const size = within(radius, 1e-6, 1e6) ? radius : 0;
  useEffect(() => {
    const scene = view.current;
    if (tool === "brush" && !size) return;
    const kind = tool === "region" ? "click" : tool;
    scene?.setStroke({ kind, radius: size, done: (path, look) => latest.current(path, look) });
    return () => scene?.setStroke(null);
  }, [view, tool, size]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target instanceof HTMLElement && e.target.closest("input, select, dialog, [popover]")) return;
      const chosen = TOOLS[Number(e.key) - 1];
      if (chosen) setTool(chosen.tool);
      else if (tool === "brush" && e.key === "[") setRadius((r) => Math.max(0.05, two(r / 1.25)));
      else if (tool === "brush" && e.key === "]") setRadius((r) => two(Math.max(r, 0.04) * 1.25));
      else if (e.key === "Escape") onClose();
      else return;
      e.preventDefault();
      e.stopPropagation(); // the part stays selected
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [tool, onClose]);

  const chosen = subject?.selection;
  const working = project.task?.state === "running" || project.task?.state === "stopping";
  const ready = !!subject && !subject.exact && !working && within(tolerance, 1e-4, 1e3);
  const large = (chosen?.triangles ?? 0) > MOST;
  const change = (text: string, command: (id: number) => Command, needs = true) => (
    <button type="button" disabled={!subject || (needs && !chosen)} onClick={() => run(command(subject!.id))}>{text}</button>
  );
  return (
    <aside className="panel" aria-label="Select area">
      <header>
        <h2>Select area</h2>
        <button className="tool" aria-label="Close" title="Close (Esc)" onClick={onClose}><Icon name="close" /></button>
      </header>
      <form onSubmit={(e) => e.preventDefault()}>
        <div className="choice" role="group" aria-label="Tool">
          {TOOLS.map((t) => (
            <button key={t.tool} type="button" className="tool" title={t.hint} aria-pressed={tool === t.tool} onClick={() => setTool(t.tool)}>
              {t.name}
            </button>
          ))}
        </div>
        <div className="choice" role="group" aria-label="Mode">
          {MODES.map((m) => (
            <button key={m.mode} type="button" className="tool" aria-pressed={mode === m.mode} onClick={() => setMode(m.mode)}>{m.name}</button>
          ))}
        </div>
        {tool === "region" && (
          <>
            <label title="Largest angle between neighbouring triangles inside the region">
              Bend (°)
              <input type="number" min="0" max="180" value={Number.isNaN(angle) ? "" : angle} onChange={(e) => setAngle(e.target.valueAsNumber)} />
            </label>
            <label title="Largest angle to the triangle that was clicked; 180 is off">
              From click (°)
              <input type="number" min="0" max="180" value={Number.isNaN(seedAngle) ? "" : seedAngle}
                onChange={(e) => setSeedAngle(e.target.valueAsNumber)} />
            </label>
          </>
        )}
        {tool === "brush" && (
          <>
            <label>
              Radius (mm)
              <input type="number" min="0.05" step="any" value={Number.isNaN(radius) ? "" : radius} onChange={(e) => setRadius(e.target.valueAsNumber)} />
            </label>
            <label className="wide check" title="Paints only the surface under the brush, not through thin walls">
              <input type="checkbox" checked={connected} onChange={(e) => setConnected(e.target.checked)} />
              Connected surface only
            </label>
          </>
        )}
        {tool === "lasso" && (
          <label className="wide check" title="Also selects hidden triangles behind the visible surface">
            <input type="checkbox" checked={through} onChange={(e) => setThrough(e.target.checked)} />
            Select through
          </label>
        )}
      </form>
      <p className={message ? "error" : "muted"} role="status">
        {busy ? "Selecting…" : message || `${TOOLS.find((t) => t.tool === tool)!.hint}.`}
      </p>
      <section aria-label="Selected">
        <h2>Selected{subject && ` on ${subject.name}`}</h2>
        <dl>
          <dt>Triangles</dt><dd>{subject ? `${number(chosen?.triangles ?? 0)} of ${number(subject.triangles)}` : "none"}</dd>
          <dt>Area</dt><dd>{area(chosen?.area ?? 0)} mm²</dd>
        </dl>
        <form onSubmit={(e) => e.preventDefault()}>
          {change("Grow", (id) => ({ action: "grow_selection", part: id, steps: 1 }))}
          {change("Shrink", (id) => ({ action: "grow_selection", part: id, steps: -1 }))}
          {change("Invert", (id) => ({ action: "invert_selection", part: id }), false)}
          {change("Clear", (id) => ({ action: "clear_selection", part: id }))}
        </form>
      </section>
      <section aria-label="Fit">
        <h2>Fit a surface</h2>
        <form onSubmit={(e) => e.preventDefault()}>
          <label title="How far the surface may be from the scan. Less follows the scan more closely, but may be bumpier">
            Tolerance (mm)
            <input type="number" min="0.0001" step="any" value={Number.isNaN(tolerance) ? "" : tolerance}
              onChange={(e) => setTolerance(e.target.valueAsNumber)} />
          </label>
          <label title="Patches end where neighbouring triangles bend more than this">
            Crease (°)
            <input type="number" min="1" max="180" value={Number.isNaN(crease) ? "" : crease} onChange={(e) => setCrease(e.target.valueAsNumber)} />
          </label>
          <button type="button" className="primary" disabled={!ready || !chosen || large}
            title="One smooth exact surface on the selected area, as a new part. The scan is kept"
            onClick={() => onFit({ kind: "smooth", part: subject!.id, tolerance })}>
            Smooth surface
          </button>
          <button type="button" disabled={!ready || !within(crease, 1, 180)}
            title="Splits the area at its sharp edges, fits a surface to each patch and sews them together. A closed scan becomes a solid"
            onClick={() => onFit({ kind: "patches", part: subject!.id, tolerance, creaseAngle: crease })}>
            {chosen ? "Patches" : "Patches (all)"}
          </button>
        </form>
        {large && (
          <p className="warning">
            Too large for one smooth surface: {number(chosen!.triangles)} triangles, at most {number(MOST)}. Select a smaller area.
          </p>
        )}
      </section>
      <p className="muted note">
        Selected on the original geometry, also while a preview is shown. It is saved with the project, and Undo takes every step back.
      </p>
    </aside>
  );
}
