// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import type { RunHistory } from "./api";

const labels = {
  dragN: "Drag (N)", liftN: "Lift (N)", sideN: "Side force (N)",
  cd: "Cd", cl: "Cl", cs: "Cs",
};
type Metric = keyof typeof labels;
const metrics = Object.keys(labels) as Metric[];
const tick = (v: number) => Number(v.toPrecision(4)).toString();

// OpenFOAM writes forces and coefficients on separate grids. A missing sample
// breaks the line, so gaps in one file cannot be filled by the other.
function samples(history: RunHistory, metric: Metric) {
  const values = history[metric];
  const times = history[metric.endsWith("N") ? "forceIteration" : "iteration"];
  return (times ?? []).flatMap((t, i) => {
    const value = values?.[i];
    return t != null && value != null && Number.isFinite(t) && Number.isFinite(value)
      ? [{ t, value, i }] : [];
  });
}

export function HistoryPlot({ history, provisional, other }: {
  history: RunHistory; provisional: boolean; other?: RunHistory;
}) {
  const [selected, setSelected] = useState<Metric>("dragN");
  const [at, setAt] = useState<number | null>(null);
  const available = metrics.filter((key) => samples(history, key).length > 0);
  const metric = available.includes(selected) ? selected : available[0];
  if (!metric) return <p className="muted">No force or coefficient samples yet.</p>;
  const series = samples(history, metric);
  const alternate = other ? samples(other, metric) : [];
  const all = [...series, ...alternate];
  const first = Math.min(...all.map(p => p.t));
  const last = Math.max(...all.map(p => p.t));
  const lo = Math.min(...all.map((p) => p.value));
  const hi = Math.max(...all.map((p) => p.value));
  const x = (t: number) => first === last ? 174 : 64 + (t - first) * 220 / (last - first);
  const y = (v: number) => lo === hi ? 62 : 110 - (v - lo) * 96 / (hi - lo);
  const nearest = (t: number) => series.reduce((a, b) => Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a);
  const current = at === null ? series.at(-1)! : nearest(at);
  const unit = metric.endsWith("N") ? " N" : "";
  const reading = `Iteration ${current.t} · ${tick(current.value)}${unit}`;
  const name = labels[metric];
  return (
    <section className="history-plot" aria-label="Iteration history">
      <label>{provisional ? "Provisional history" : "Iteration history"}
        <select value={metric} onChange={(e) => { setSelected(e.target.value as Metric); setAt(null); }}>
          {available.map((key) => <option value={key} key={key}>{labels[key]}</option>)}
        </select>
      </label>
      <svg viewBox="0 0 296 136" role="img" aria-label={`${name} by iteration`}
        onPointerMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          const fraction = ((e.clientX - box.left) * 296 / box.width - 64) / 220;
          setAt(nearest(first + fraction * (last - first)).t);
        }}>
        {(lo === hi ? [lo] : [lo, ...(lo < 0 && hi > 0 && y(0) > 28 && y(0) < 96 ? [0] : []), hi]).map((v) =>
          <g key={v}>
            <line x1="64" x2="284" y1={y(v)} y2={y(v)} />
            <text x="60" y={y(v) + 4} textAnchor="end">{tick(v)}</text>
          </g>)}
        <text x="64" y="130">{first}</text>
        {first !== last && <text x="284" y="130" textAnchor="end">{last}</text>}
        <path d={series.map((p, i) =>
          `${series[i - 1]?.i === p.i - 1 ? "L" : "M"}${x(p.t)},${y(p.value)}`).join(" ")} />
        {alternate.length > 0 && <path style={{ stroke: "#d97b20", strokeDasharray: "4 2" }}
          d={alternate.map((p, i) => (alternate[i-1]?.i === p.i-1 ? "L" : "M") + x(p.t) + "," + y(p.value)).join(" ")} />}
        {series.map((p) => <circle key={p.i} cx={x(p.t)} cy={y(p.value)} r={p === current ? 4 : 1.4} />)}
      </svg>
      <input type="range" min={0} max={series.length - 1} step={1} value={series.indexOf(current)}
        aria-label="History sample" aria-valuetext={reading}
        onChange={(e) => setAt(series[Number(e.target.value)]!.t)} />
      <div className="row">
        <output>{other ? "A · " : ""}{reading}
          {other && " · B " + (alternate.some(p => p.t === current.t)
            ? tick(alternate.find(p => p.t === current.t)!.value) + unit : "no sample at this iteration")}</output>
        <button type="button" onClick={() => setAt(null)}>Latest</button>
      </div>
    </section>
  );
}
