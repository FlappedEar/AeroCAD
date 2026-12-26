// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import type { Run, RunResults } from "./api";

const fmt = (n: number | null | undefined) => n == null || !Number.isFinite(n) ? "–" : (+n.toPrecision(4)).toString();
const percent = (n: number | null) => n == null ? "–" : fmt(100 * n) + "%";

function ResidualPlot({ data }: { data: NonNullable<RunResults["residuals"]> }) {
  const keys = ["p", "Ux", "Uy", "Uz", "k", "omega"].filter(k => data[k]?.length);
  const [field, setField] = useState("p");
  const key = keys.includes(field) ? field : keys[0];
  if (!key || !data.iteration?.length) return <p className="warning">No residual samples.</p>;
  const points = data.iteration.flatMap((t, i) => {
    const v = data[key]?.[i];
    return t == null || v == null || v <= 0 ? [] : [{ t, v, y: Math.log10(v), i }];
  });
  const first = points[0], last = points.at(-1);
  const lo = Math.floor(Math.min(...points.map(p => p.y), -5));
  const hi = Math.ceil(Math.max(...points.map(p => p.y), -1));
  const x = (n: number) => 55 + 225 * (n - first!.t) / Math.max(1, last!.t - first!.t);
  const y = (n: number) => 12 + 96 * (hi - n) / (hi - lo);
  return <section className="history-plot" aria-label="Convergence">
    <label>Initial residual · log scale<select value={key} onChange={e => setField(e.target.value)}>
      {keys.map(k => <option key={k}>{k}</option>)}
    </select></label>
    {first && last && <svg viewBox="0 0 296 136" role="img" aria-label={key + " residual by iteration"}>
      {[lo, Math.floor((lo + hi) / 2), hi].map(n => <g key={n}>
        <line x1="55" x2="280" y1={y(n)} y2={y(n)} /><text x="50" y={y(n) + 4} textAnchor="end">1e{n}</text>
      </g>)}
      <path d={points.map((p, i) => (points[i-1]?.i === p.i - 1 ? "L" : "M") + x(p.t) + "," + y(p.y)).join(" ")} />
      <text x="55" y="130">{first.t}</text><text x="280" y="130" textAnchor="end">{last.t}</text>
    </svg>}
    <span>Last sample · {fmt(data[key]?.at(-1))}</span>
    {points.length < data.iteration.length && <span className="warning">Zero, invalid or missing values leave gaps.</span>}
  </section>;
}

export function RunChecks({ run, results }: { run: Run; results: RunResults }) {
  const { quality: q, summary, conditions: c, residuals } = results;
  const complete = run.state === "finished" && !!summary;
  const pass = complete && q.status === "ok" && q.meshOk === true && !q.alerts?.length && !q.warnings?.length;
  return <section className="run-checks" aria-label="Numerical checks">
    <p className={pass ? "success" : "warning"}>{!complete ? "No final loads" : pass ?
      "Numerical checks passed. Verify mesh sensitivity." : "Review required before interpreting loads."}</p>
    {!complete && results.finalResults?.reasons.map(r => <p key={r}>{r}</p>)}
    {q.alerts?.map(a => <p className="warning" key={a}>{a}</p>)}
    {q.warnings?.map(w => <p className="warning" key={w}>{w}</p>)}
    <dl>
      <dt>checkMesh</dt><dd>{q.meshOk == null ? "Missing" : q.meshOk ? "Passed" : q.failedMeshChecks + " failed"}</dd>
      <dt>Stop criterion</dt><dd>{c?.settings.fixedIterations ? "Fixed budget" : q.solverConverged ?
        "Residuals" : q.forcesSettled ? "Settled forces" : "Unconfirmed"}</dd>
      <dt>Continuity</dt><dd>{fmt(q.continuityError)}</dd>
      {c && <>
        <dt>Reference area</dt><dd>{fmt(c.referenceArea)} m²</dd>
        <dt>Reference length</dt><dd>{fmt(c.referenceLength)} m</dd>
        <dt>Re (Lref)</dt><dd>{fmt(c.settings.speed * c.referenceLength / c.settings.kinematicViscosity)}</dd>
        <dt>Dynamic pressure</dt><dd>{fmt(0.5 * c.settings.density * c.settings.speed ** 2)} Pa</dd>
      </>}
      <dt>Cd band / drift</dt><dd>{percent(q.cdFluctuation)} / {percent(q.cdDrift)}</dd>
      {Object.entries(q.stationarity ?? {}).map(([axis, w]) => <span key={axis} style={{ display: "contents" }}>
        <dt>{axis} peak / shift</dt><dd>{fmt(w.peak)} / {fmt(w.shift)}</dd>
      </span>)}
      {summary && <><dt>Downforce</dt><dd>{fmt(-summary.liftN)} N</dd></>}
      {summary?.momentsNm?.map((n, i) => <span key={i} style={{ display: "contents" }}>
        <dt>{["Roll Mx", "Pitch My", "Yaw Mz"][i]}</dt><dd>{fmt(n)} N·m</dd>
      </span>)}
    </dl>
    {q.stationarity && <p className="muted">Peak is the largest deviation from the last fifth’s mean.
      Shift compares the last two fifths. Neither measures mesh error.</p>}
    <p className="muted">Wind axes · +X along flow, +Y left, +Z normal towards model up. Downforce is −lift.
      {c?.frame && " Right-hand moments about model (" + c.frame.origin.map(fmt).join(", ") + ") mm."}</p>
    <details>
      <summary>Inputs and solver evidence</summary>
      <p>{run.variant?.name || "Legacy run"} · revision {run.revision}</p>
      {run.members?.map(m => <p key={m.id}>{m.name} · {m.geometry}</p>)}
      {c && <p>{c.settings.speed} m/s · {c.settings.flowDirection} · yaw {c.settings.yaw}° · incidence {c.settings.incidence}°
        · {c.settings.mesh} · {c.settings.turbulenceModel} · {c.settings.density} kg/m³ · {c.settings.kinematicViscosity} m²/s
        · intensity {percent(c.settings.turbulenceIntensity)} · νt/ν {fmt(c.settings.viscosityRatio)}</p>}
      {Object.entries(q.yPlus ?? {}).map(([patch, y]) =>
        <p key={patch}>{patch} y+ · min {fmt(y.min)} · mean {fmt(y.mean)} · max {fmt(y.max)}</p>)}
      {Object.entries(q.prismLayers ?? {}).map(([patch, l]) =>
        <p key={patch}>{patch} · {fmt(l.mean)} mean prism layers · {l.requested} requested · {l.faces} faces</p>)}
      <dl>{Object.entries(q.checks ?? {}).map(([key, value]) => <span key={key} style={{ display: "contents" }}>
        <dt>{key}</dt><dd>{value}</dd></span>)}</dl>
      {!!q.meshLog?.length && <pre>{q.meshLog.join("\n")}</pre>}
    </details>
    {residuals && <ResidualPlot data={residuals} />}
  </section>;
}
