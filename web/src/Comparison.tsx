// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { getSimulation, type Run } from "./api";
import { FlowView, type Study } from "./FlowView";
import { HistoryPlot } from "./HistoryPlot";
import { sensitivity } from "./sensitivity";
import { WindDialog } from "./WindScene";

type Value = number | undefined | null;
const fmt = (v: Value) => v == null ? "–" : String(+v.toPrecision(5));
const signed = (v: Value) => (v != null && v > 0 ? "+" : "") + fmt(v);
const caption = (r: Run) => [r.variant?.name || "Legacy", r.label || r.part.name, "r" + r.revision, r.id].join(" · ");

export function mismatches(a: Study, b: Study) {
  const x = a.results.conditions, y = b.results.conditions;
  if (a.run.state !== "finished" || b.run.state !== "finished" || !x || !y || !a.results.summary || !b.results.summary ||
      !a.results.finalResults?.available || !b.results.finalResults?.available) return ["Missing final results or conditions"];
  const differences: string[] = [];
  function check(name: string, from: unknown, to: unknown) {
    if (from == null || to == null || JSON.stringify(from) !== JSON.stringify(to)) differences.push(name);
  }
  for (const k of ["speed", "flowDirection", "yaw", "incidence", "density", "kinematicViscosity",
    "turbulenceIntensity", "viscosityRatio", "turbulenceModel", "mesh", "iterations", "ground",
    "groundMoving", "rotatingWheels", "domainScale"] as const) check(k, x.settings[k], y.settings[k]);
  for (const k of ["referenceArea", "referenceLength", "frame", "domain", "baseCellSize", "engine",
    "contextHash"] as const) check(k, x[k], y[k]);
  if (x.settings.ground && y.settings.ground && x.settings.groundHeight !== y.settings.groundHeight)
    differences.push("floor height");
  if (x.settings.preset || y.settings.preset) check("preset", x.settings.preset, y.settings.preset);
  check("stop policy", x.settings.fixedIterations ?? false, y.settings.fixedIterations ?? false);
  check("solver", a.run.openfoam, b.run.openfoam);
  check("processes", a.run.processes, b.run.processes);
  check("build", a.run.build?.commit, b.run.build?.commit);
  check("wheel settings", x.wheels, y.wheels);
  if (!x.geometryHash || !y.geometryHash) differences.push("missing surface identity");
  if (!a.run.variant || !b.run.variant || !a.run.members?.length || !b.run.members?.length)
    differences.push("missing variant provenance");
  return differences.map(name => name.replace(/[A-Z]/g, c => " " + c.toLowerCase()));
}

function download(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.download = name;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function exportStudy(s: Study) {
  download(s.run.id + ".json", JSON.stringify(s, null, 2), "application/json");
}

type Pair = [Study, Study];

export function controlProblem(pair: Pair, other: Pair) {
  if (new Set([...pair, ...other].map(s => s.run.id)).size !== 4 || other[1].run.match !== other[0].run.id)
    return "Choose an independent matched control pair.";
  const issues = mismatches(...other);
  for (const i of [0, 1] as const) {
    const s = pair[i], t = other[i];
    if (!s.results.conditions?.geometryHash || s.results.conditions.geometryHash !== t.results.conditions?.geometryHash ||
        s.run.variant?.id !== t.run.variant?.id) return "The control must repeat the same A and B geometries in order.";
    // Keep actual domain, background and budget fixed. Medium vs Surface
    // isolates body resolution. A same-mesh control measures repeatability.
    issues.push(...mismatches(s, t).filter(name => name !== "mesh"));
  }
  return issues.length ? "Control mismatch · " + [...new Set(issues)].join(", ") : "";
}

function Comparison({ project, pair, other, close }: {
  project: string; pair: Pair; other?: Pair; close: () => void;
}) {
  const [a, b] = pair;
  const [maps, setMaps] = useState(false);
  const mismatch = mismatches(a, b);
  const matched = mismatch.length === 0;
  const problem = matched && other ? controlProblem(pair, other) : "";
  const control = matched && !problem ? other : undefined;
  const rows = sensitivity(pair, control).map(row => matched ? row : {
    ...row, delta: null, percent: null, iteration: null, indicator: null, assessment: "Unavailable",
  });
  const sensitivityText = (row: typeof rows[number]) => row.assessment +
    (row.indicator == null ? "" : " · " + fmt(row.indicator));
  const studies = [...pair, ...(control ?? [])];
  const repeat = matched && a.results.conditions?.geometryHash === b.results.conditions?.geometryHash;
  const review = !!problem || studies.some(({ results: r }) => r.quality.status !== "ok" || r.quality.alerts?.length ||
    r.quality.warnings.length || r.quality.meshOk !== true);
  const notes = [
    matched ? "Matched conditions" + (review ? " · review warnings before interpreting the differences" : "")
      : "Incompatible conditions · " + mismatch.join(", "),
    ...(repeat ? ["Identical solver geometry. Differences estimate repeatability."] : []),
    ...(problem ? ["Control excluded · " + problem] : []),
    ...(control ? [(a.results.conditions!.settings.mesh === control[0].results.conditions!.settings.mesh ?
      "Repeatability" : "Mesh sensitivity") + " · control A " + caption(control[0].run) +
      " · control B " + caption(control[1].run)] : []),
    ...studies.flatMap(({ results: r }, i) => [
      "Solver checks " + r.quality.status + " · mesh " + (r.quality.meshOk == null ? "unknown" :
        r.quality.meshOk ? "passed" : "failed"), ...r.quality.warnings, ...(r.quality.alerts ?? []),
      ...(r.conditions?.settings.fixedIterations ? ["Fixed budget of " + r.conditions.settings.iterations + " iterations"] : []),
      ...(r.finalResults?.reasons ?? []),
    ].map(note => ["A", "B", "Control A", "Control B"][i] + " · " + note)),
  ];
  const limits = "Wind axes. Downforce = −lift. Right-hand moments about the saved origin. Percent = 100 × (B − A) / |A|. " +
    "Percent omitted if |A| ≤ 10⁻¹² or within A’s iteration variation. " +
    "Each indicator uses the larger of peak deviation and shift between the last two fifths. The pair adds A and B. " +
    "With a control, the screen adds the change in B − A to the larger pair indicator. " +
    "Unresolved means the difference lies within this screen. This is not a confidence interval. " +
    "Check repeatability and refine both meshes. Component loads do not predict whole-car performance.";
  const exportReport = () => {
    const plain = (s: string) => s.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>|&]/g, "\\$&");
    const lines = ["# AeroCAD Web · wind tunnel", "", "A · " + plain(caption(a.run)), "", "B · " + plain(caption(b.run)), "",
      ...notes.map(n => "- " + plain(n)), "", limits, "", "| Quantity | A | B | B − A | % | Sensitivity |", "|---|---:|---:|---:|---:|---|",
      ...rows.map(r => [r.name, fmt(r.from), fmt(r.to), signed(r.delta), signed(r.percent), sensitivityText(r)].join(" | ")),
      "", "## Inputs, provenance and solver diagnostics", ""];
    for (const { run, results } of studies) lines.push("    " + JSON.stringify({
      run, conditions: results.conditions, quality: results.quality, summary: results.summary,
    }, null, 2).replaceAll("\n", "\n    "), "");
    download("wind-tunnel-report.md", lines.join("\n"), "text/markdown");
  };
  return <WindDialog title="Aerodynamic comparison" close={close}>
    <div className="wind-info"><strong>A · {caption(a.run)}</strong><strong>B · {caption(b.run)}</strong></div>
    <div className="wind-report">
      <div>
        <p className={matched && !review ? "success" : "warning"}>{notes[0]}</p>
        {problem && <p className="warning">Control excluded · {problem}</p>}
        <div className="wind-numbers"><table><thead><tr>{["Quantity", "A", "B", "B − A", "Δ %", "Sensitivity"].map(k => <th key={k}>{k}</th>)}</tr></thead>
          <tbody>{rows.map(r => <tr key={r.name}><th>{r.name}</th><td>{fmt(r.from)}</td><td>{fmt(r.to)}</td>
            <td>{signed(r.delta)}</td><td>{signed(r.percent)}</td>
            <td className={r.assessment === "Unresolved" || r.assessment === "Sign reversal" ? "warning" : ""}>
              {sensitivityText(r)}</td></tr>)}</tbody></table></div>
        <p className="muted">{limits}</p>
      </div>
      <div>
        {a.results.history && b.results.history && <p>Solid A · dashed B · shared iteration and value scales</p>}
        {a.results.history && <HistoryPlot history={a.results.history} other={b.results.history}
          provisional={[a, b].some(s => !s.results.summary || !s.results.finalResults?.available)} />}
        <details open={!matched || !!review || !!control}>
          <summary>Checks and interpretation</summary>
          {notes.slice(1).map((note, i) => <p key={i}>{note}</p>)}
        </details>
      </div>
    </div>
    <div className="wind-tools">
      <button className="primary" disabled={!matched || !a.results.fields?.surface || !b.results.fields?.surface}
        onClick={() => setMaps(true)}>Compare pressure</button>
      <button onClick={exportReport}>Save report</button>
      <button disabled={!matched} onClick={() => download("wind-tunnel.csv",
        ["Quantity,A,B,B-A,Percent,Run A,Run B,Review warnings,Iteration,Control delta,Shift,Indicator,Assessment,Control A,Control B", ...rows.map(r =>
          [r.name, r.from, r.to, r.delta, r.percent, a.run.id, b.run.id, review ? "yes" : "no", r.iteration, r.other, r.shift,
            r.indicator, r.assessment, control?.[0].run.id, control?.[1].run.id].join(","))].join("\r\n"),
        "text/csv")}>Download CSV</button>
      <button onClick={() => download("wind-tunnel.json", JSON.stringify({ a, b, control, rows, notes, limits }, null, 2),
        "application/json")}>Save results</button>
    </div>
    {maps && <FlowView project={project} a={a} b={b} close={() => setMaps(false)} />}
  </WindDialog>;
}

export function CompareRuns({ project, runs, onError }: { project: string; runs: Run[]; onError: (e: unknown) => void }) {
  const choices = runs.filter(r => r.state === "finished");
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [selection, setSelection] = useState("");
  const [pair, setPair] = useState<{ primary: Pair; control?: Pair }>();
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [project]);
  if (choices.length < 2) return null;
  const b = choices.find(r => r.id === second) ?? choices[0]!;
  const a = choices.find(r => r.id === first) ?? choices.find(r => r.id === b.match) ?? choices.find(r => r.id !== b.id)!;
  const candidates = choices.filter(r => r.match && ![a.id, b.id].includes(r.id) &&
    ![a.id, b.id].includes(r.match) && choices.some(base => base.id === r.match));
  const check = candidates.find(r => r.id === selection);
  const compare = async () => {
    if (request.current) return;
    const abort = new AbortController();
    request.current = abort;
    // Pin implicit defaults before polling can insert a newer result.
    setFirst(a.id);
    setSecond(b.id);
    setBusy(true);
    try {
      const studies = await Promise.all([
        getSimulation(project, a.id, abort.signal), getSimulation(project, b.id, abort.signal),
      ]);
      const control = check && await Promise.all([
        getSimulation(project, check.match!, abort.signal), getSimulation(project, check.id, abort.signal),
      ]);
      if (!abort.signal.aborted) setPair({ primary: studies, control });
    } catch (e) {
      if (!abort.signal.aborted) onError(e);
    } finally {
      request.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  };
  const options = choices.map(r => <option key={r.id} value={r.id}>{caption(r)}</option>);
  return <section className="wind-compare" aria-label="Compare simulations">
    <label>Run A<select disabled={busy} value={a.id} onChange={e => setFirst(e.target.value)}>{options}</select></label>
    <label>Run B<select disabled={busy} value={b.id} onChange={e => setSecond(e.target.value)}>{options}</select></label>
    {candidates.length > 0 && <label>Control pair (optional)<select disabled={busy}
      value={check?.id ?? ""} onChange={e => setSelection(e.target.value)}>
      <option value="">No repeat or refinement</option>
      {candidates.map(r => <option key={r.id} value={r.id}>{r.settings.mesh} · {r.match} → {r.id}</option>)}
    </select></label>}
    <button disabled={busy || a.id === b.id} onClick={compare}>{busy ? "Loading comparison…" : "Compare runs"}</button>
    {pair && <Comparison project={project} pair={pair.primary} other={pair.control} close={() => setPair(undefined)} />}
  </section>;
}
