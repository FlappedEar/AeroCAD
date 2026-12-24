// SPDX-License-Identifier: GPL-3.0-or-later
// Inspect > Deviation Map and Thickness Map, as in the desktop application: one part is coloured by its
// distance to another one, or by its wall thickness.
import { useEffect, useRef, useState, type RefObject } from "react";
import { ApiError, fetchHeat, type Heat, type HeatOrder, type Part, type Project } from "./api";
import { number } from "./App";
import { legend, type HeatKind, type Range } from "./heat";
import { Icon } from "./icons";
import type { View } from "./view";

export type HeatAt = HeatOrder & {
  /** The end of the scale of a deviation in mm; null: the largest one. */
  range: number | null;
  /** A new computation can retry the same geometry. A scale edit keeps this number. */
  attempt: number;
};
export type HeatResult = { layout: Heat["layout"] | null; range: Range; error: string };

const fixed = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 });

function scale(at: HeatAt, { stats }: Heat["layout"]): Range {
  if (at.kind === "thickness") return [stats.min, stats.max];
  const end = at.range ?? Math.max(Math.abs(stats.min), Math.abs(stats.max), 1e-6);
  return [-end, end];
}

/** Colours the part, also while another panel is open. `result` is null until the engine has answered. */
export function useHeat(project: Project | null, at: HeatAt | null, view: RefObject<View | null>): HeatResult | null {
  const [answer, setAnswer] = useState<{ heat: Heat | null; error: string } | null>(null);
  const latest = useRef(project);
  latest.current = project;
  const id = project?.id;
  const find = (part?: number) => project?.parts.find((p) => p.id === part);
  const reference = at?.kind === "deviation" ? at.reference : undefined;
  // Only another geometry needs another map, not another name or colour.
  const on = at && [find(at.part)?.geometry, reference === undefined ? "" : find(reference)?.geometry].map((g) => g ?? "gone").join();

  useEffect(() => {
    setAnswer(null);
    if (!at || !id) return;
    if (on!.includes("gone")) return setAnswer({ heat: null, error: "The part was deleted." });
    const abort = new AbortController();
    void (async () => {
      while (!abort.signal.aborted) {
        const { revision } = latest.current!;
        try {
          const heat = await fetchHeat(id, revision, at, abort.signal);
          return abort.signal.aborted || setAnswer({ heat, error: "" });
        } catch (e) {
          if (abort.signal.aborted) return;
          if (!(e instanceof ApiError && e.code === "stale_revision")) return setAnswer({ heat: null, error: (e as Error).message });
          // The next state of the project is on its way. With another geometry it ends this effect.
          while (latest.current!.revision === revision && !abort.signal.aborted) await new Promise((r) => setTimeout(r, 100));
        }
      }
    })();
    return () => abort.abort();
  }, [id, on, at?.attempt, at?.kind, at?.part, reference, at?.kind === "deviation" ? at.tolerance : 0]);

  const heat = answer?.heat ?? null;
  const range = heat && at ? scale(at, heat.layout) : null;
  useEffect(() => {
    const scene = view.current;
    scene?.showHeat(heat);
    return () => scene?.showHeat(null);
  }, [view, heat]);
  useEffect(() => {
    if (range && at) view.current?.colorHeat(at.kind, range);
  }, [view, heat, at?.kind, range?.[0], range?.[1]]);

  return answer && { layout: heat?.layout ?? null, range: range ?? [0, 0], error: answer.error };
}

/** The colour scale, next to the model. */
export function HeatLegend({ kind, result }: { kind: HeatKind; result: HeatResult | null }) {
  if (!result?.layout) return null;
  const [low, high] = result.range;
  const text = (v: number) => `${v > 0 && kind === "deviation" ? "+" : ""}${fixed(v)}`;
  // Red is up for a deviation outside, blue is up for a thick wall: high values are always at the top.
  return (
    <figure className="legend" aria-label="Colour scale">
      <figcaption>{kind === "deviation" ? "Deviation (mm)" : "Thickness (mm)"}</figcaption>
      <div style={{ background: legend(kind) }} />
      <p><span>{text(high)}</span><span>{text((low + high) / 2)}</span><span>{text(low)}</span></p>
    </figure>
  );
}

const solid = (part: Part) => part.kind !== "sketch" && part.triangles > 0;

export function HeatMap({ project, selected, at, result, onChange, onClose }: {
  project: Project;
  selected: number | null;
  at: HeatAt | null;
  result: HeatResult | null;
  onChange: (at: HeatAt | null) => void;
  onClose: () => void;
}) {
  const parts = project.parts.filter(solid);
  const [kind, setKind] = useState<HeatKind>(at?.kind ?? "deviation");
  // Nothing chosen: the selected part, or the first scan, is measured against the first exact body.
  const [chosenPart, setPart] = useState(at?.part ?? selected);
  const [chosenReference, setReference] = useState(at?.kind === "deviation" ? at.reference : null);
  const [tolerance, setTolerance] = useState(at?.kind === "deviation" ? at.tolerance : 0.1);
  const [range, setRange] = useState(at?.range ?? null);
  const part = parts.find((p) => p.id === chosenPart) ?? parts.find((p) => !p.exact) ?? parts[0];
  const others = parts.filter((p) => p !== part);
  const reference = others.find((p) => p.id === chosenReference) ?? others.find((p) => p.exact) ?? others[0];
  const deviation = kind === "deviation";
  const ready = part && (!deviation || (reference && tolerance > 0 && (range === null || range > 0)));

  const options = (list: Part[]) => list.map((p) => <option key={p.id} value={p.id}>{p.name}</option>);
  const stats = result?.layout?.stats;
  const within = result?.layout?.withinTolerance;
  return (
    <aside className="panel" aria-label="Heat map">
      <header>
        <h2>Heat map</h2>
        <button className="tool" aria-label="Close" title="Turn the heat map off" onClick={onClose}><Icon name="close" /></button>
      </header>
      <form onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        const attempt = (at?.attempt ?? 0) + 1;
        onChange(deviation
          ? { kind, part: part.id, reference: reference!.id, tolerance, range, attempt }
          : { kind, part: part.id, range: null, attempt });
      }}>
        <div className="choice" role="group" aria-label="Shows">
          <button type="button" className="tool" aria-pressed={deviation} onClick={() => setKind("deviation")}><Icon name="deviation" /> Deviation</button>
          <button type="button" className="tool" aria-pressed={!deviation} onClick={() => setKind("thickness")}><Icon name="thickness" /> Thickness</button>
        </div>
        <label className="wide">
          {deviation ? "Measured part" : "Part"}
          <select value={part?.id} onChange={(e) => setPart(Number(e.target.value))}>{options(parts)}</select>
        </label>
        {deviation && (
          <>
            <label className="wide">
              Compared with
              <select value={reference?.id} onChange={(e) => setReference(Number(e.target.value))}>{options(others)}</select>
            </label>
            <label>
              Tolerance ± (mm)
              <input type="number" step="any" min={0} value={Number.isNaN(tolerance) ? "" : tolerance}
                onChange={(e) => setTolerance(e.target.valueAsNumber)} />
            </label>
            <label>
              Scale ± (mm)
              <input type="number" step="any" min={0} placeholder="Automatic" value={range ?? ""}
                onChange={(e) => {
                  const next = Number.isNaN(e.target.valueAsNumber) ? null : e.target.valueAsNumber;
                  setRange(next);
                  // The colours need no new computation.
                  if (at?.kind === "deviation" && (next === null || next > 0)) onChange({ ...at, range: next });
                }} />
            </label>
          </>
        )}
        <button className="primary wide" disabled={!ready || (!!at && !result)}>Compute</button>
      </form>
      <p className={result?.error ? "error" : "muted"} role="status">
        {deviation && !others.length
          ? "A deviation needs a second part to compare with."
          : at && !result
            ? "Computing…"
            : result?.error || (at && !project.parts.find((p) => p.id === at.part)?.visible && "The coloured part is hidden.") || (deviation
              ? "Red: outside the other part. Blue: inside it."
              : "Red: thin walls. Blue: thick ones. Grey: no wall behind the surface.")}
      </p>
      {stats && (
        <dl aria-label="Result">
          <dt>Smallest</dt><dd>{fixed(stats.min)} mm</dd>
          <dt>Largest</dt><dd>{fixed(stats.max)} mm</dd>
          <dt>Mean</dt><dd>{fixed(stats.mean)} mm</dd>
          {at?.kind === "deviation" && <><dt>RMS</dt><dd>{fixed(stats.rms)} mm</dd></>}
          {at?.kind === "deviation" && within !== undefined && <><dt>Within ±{at.tolerance} mm</dt><dd>{within.toFixed(1)}%</dd></>}
          {result!.layout!.noValue > 0 && <><dt>Points without a value</dt><dd>{number(result!.layout!.noValue)}</dd></>}
        </dl>
      )}
      <p className="muted note">
        Computed on the original geometry, also while a preview is shown. The map stays while you use other tools and is
        computed again when a part changes; closing this panel turns it off.
      </p>
    </aside>
  );
}
