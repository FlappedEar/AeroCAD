// SPDX-License-Identifier: GPL-3.0-or-later
// Inspect > Section Analysis, as in the desktop application. The graphics card cuts at once; the curves,
// the filled surface and the numbers come from the engine as soon as the plane rests.
import { useEffect, useMemo, useState, type RefObject } from "react";
import { ApiError, fetchSection, type Cut, type Plane, type Project, type SectionPart, type Vec3 } from "./api";
import { Icon } from "./icons";
import type { View } from "./view";

/** The coordinate that stays the same on the plane, and the half that is cut away: the section faces the
    matching standard view. */
const PLANES = {
  xz: { name: "XZ (front)", axis: 1, sign: -1 },
  yz: { name: "YZ (right)", axis: 0, sign: 1 },
  xy: { name: "XY (top)", axis: 2, sign: 1 },
};
export type SectionAt = { plane: keyof typeof PLANES; offset: number; flip: boolean };

const fixed = (value: number) =>
  value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function range(project: Project, plane: SectionAt["plane"]): [number, number] {
  const { axis } = PLANES[plane];
  if (!project.bounds) return [-1, 1];
  const [low, high] = [project.bounds.min[axis]!, project.bounds.max[axis]!];
  const margin = Math.max((high - low) * 0.02, 0.01);
  return [low - margin, high + margin];
}

const middle = ([low, high]: [number, number]) => Number(((low + high) / 2).toFixed(2));

export const newSection = (project: Project, plane: SectionAt["plane"] = "xz"): SectionAt => ({
  plane,
  offset: middle(range(project, plane)),
  flip: false,
});

export type SectionResult = { parts: SectionPart[]; error: string };

/** Cuts the view, also while another panel is open. `result` is null until the engine has answered. */
export function useSection(project: Project | null, at: SectionAt | null, view: RefObject<View | null>) {
  const [result, setResult] = useState<SectionResult | null>(null);
  const plane = useMemo((): Plane | null => {
    if (!at) return null;
    const { axis, sign } = PLANES[at.plane];
    const along = (value: number) => [0, 1, 2].map((i) => (i === axis ? value : 0)) as Vec3;
    return { origin: along(at.offset), normal: along(at.flip ? -sign : sign) };
  }, [at]);
  const id = project?.id;
  const revision = project?.revision;

  useEffect(() => {
    const scene = view.current;
    if (!scene) return;
    scene.cut(plane);
    scene.showCut(null); // the surface of another place would float in the view
    setResult(null);
    if (!plane || id === undefined || revision === undefined) return;
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const cut: Cut = await fetchSection(id, revision, plane, abort.signal);
        if (abort.signal.aborted) return;
        scene.showCut(cut);
        setResult({ parts: cut.layout.parts, error: "" });
      } catch (e) {
        // Stale: the next state of the project is on its way and cuts again.
        if (abort.signal.aborted || (e instanceof ApiError && e.code === "stale_revision")) return;
        setResult({ parts: [], error: (e as Error).message });
      }
    }, 60);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [view, plane, id, revision]);

  return { plane, result };
}

export function Section({ project, at, result, onChange, onClose }: {
  project: Project;
  at: SectionAt;
  result: SectionResult | null;
  onChange: (at: SectionAt) => void;
  onClose: () => void;
}) {
  const [low, high] = range(project, at.plane);
  const axis = "XYZ"[PLANES[at.plane].axis]!;
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <aside className="panel" aria-label="Section">
      <header>
        <h2>Section</h2>
        <button className="tool" aria-label="Close" title="Turn the section off" onClick={onClose}><Icon name="close" /></button>
      </header>
      <form onSubmit={(e) => e.preventDefault()}>
        <label>
          Plane
          <select value={at.plane} onChange={(e) => onChange({ ...newSection(project, e.target.value as SectionAt["plane"]), flip: at.flip })}>
            {Object.entries(PLANES).map(([value, { name }]) => <option key={value} value={value}>{name}</option>)}
          </select>
        </label>
        <label>
          {axis} (mm)
          <input type="number" step="any" value={draft ?? at.offset} onBlur={() => setDraft(null)}
            onChange={(e) => {
              setDraft(e.target.value);
              if (Number.isFinite(e.target.valueAsNumber)) onChange({ ...at, offset: e.target.valueAsNumber });
            }} />
        </label>
        <input className="wide" type="range" aria-label="Position" min={low} max={high} step={(high - low) / 1000}
          value={at.offset} onChange={(e) => onChange({ ...at, offset: Number(e.target.valueAsNumber.toFixed(2)) })} />
        <label className="wide check">
          <input type="checkbox" checked={at.flip} onChange={(e) => onChange({ ...at, flip: e.target.checked })} />
          Show the other half
        </label>
      </form>
      <p className={result?.error ? "error" : "muted"} role="status">
        {!result ? "Cutting…" : result.error || (result.parts.length ? "" : "The plane does not cut a visible part.")}
      </p>
      {result?.parts.map((cut) => {
        const open = cut.curves - cut.closed;
        return (
          <section key={cut.id} aria-label={project.parts.find((p) => p.id === cut.id)?.name}>
            <h2>{project.parts.find((p) => p.id === cut.id)?.name}</h2>
            <dl>
              <dt>Area</dt><dd>{cut.closed ? `${fixed(cut.area)} mm²` : "none (open surface)"}</dd>
              <dt>Length of the cut</dt><dd>{fixed(cut.length)} mm</dd>
              {cut.closed > 0 && open > 0 && <><dt>Open curves</dt><dd>{open}</dd></>}
            </dl>
          </section>
        );
      })}
      <p className="muted note">Cut from the original geometry. The section stays while you measure; closing this panel turns it off.</p>
    </aside>
  );
}
