// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { getSimulation, type Run } from "./api";
import { FlowView, type Study } from "./FlowView";
import { HistoryPlot } from "./HistoryPlot";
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

function values(s: Study): Record<string, Value> {
  const m = s.results.summary;
  return {
    "Drag (N)": m?.dragN, "Lift (N)": m?.liftN, "Downforce (N)": m?.liftN != null ? -m.liftN : null,
    "Side (N)": m?.sideN, Cd: m?.cd, Cl: m?.cl, Cs: m?.cs,
    "Pressure drag (N)": m?.pressureDragN, "Viscous drag (N)": m?.viscousDragN,
    "Mx (N m)": m?.momentsNm?.[0], "My (N m)": m?.momentsNm?.[1], "Mz (N m)": m?.momentsNm?.[2],
  };
}

function Comparison({ project, a, b, close }: { project: string; a: Study; b: Study; close: () => void }) {
  const [maps, setMaps] = useState(false);
  const mismatch = mismatches(a, b);
  const matched = mismatch.length === 0;
  const x = values(a), y = values(b);
  const rows = Object.entries(x).map(([name, from]) => {
    const to = y[name];
    const delta = matched && from != null && to != null ? to - from : null;
    const percent = delta != null && from != null && Math.abs(from) > 1e-12 ? 100 * delta / Math.abs(from) : null;
    return { name, from, to, delta, percent };
  });
  const repeat = matched && a.results.conditions?.geometryHash === b.results.conditions?.geometryHash;
  const review = [a, b].some(({ results: r }) => r.quality.status !== "ok" || r.quality.alerts?.length ||
    r.quality.warnings.length || r.quality.meshOk !== true);
  const notes = [
    matched ? "Matched conditions" + (review ? " · review warnings before interpreting the differences" : "")
      : "Incompatible conditions · " + mismatch.join(", "),
    ...(repeat ? ["Identical solver geometry. Differences estimate repeatability."] : []),
    ...[a, b].flatMap(({ results: r }, i) => [
      "Solver checks " + r.quality.status + " · mesh " + (r.quality.meshOk == null ? "unknown" :
        r.quality.meshOk ? "passed" : "failed"), ...r.quality.warnings, ...(r.quality.alerts ?? []),
      ...(r.finalResults?.reasons ?? []),
    ].map(note => (i ? "B · " : "A · ") + note)),
  ];
  if (matched) for (const k of ["dragN", "liftN", "sideN", "cd", "cl", "cs"] as const) {
    const ma = a.results.summary!, mb = b.results.summary!;
    const p = ma[k], q = mb[k], da = ma.spread?.[k], db = mb.spread?.[k];
    if (p != null && q != null && da != null && db != null && Math.abs(q - p) <= da + db)
      notes.push(k + " difference lies within the combined iteration swings.");
  }
  const limits = "Wind axes. Downforce = −lift. Right-hand moments about the saved origin. Percent = 100 × (B − A) / |A|. " +
    "Percent omitted for |A| ≤ 10⁻¹². Check repeatability and refine both meshes before interpreting a change. Component loads do not predict whole-car performance.";
  const exportReport = () => {
    const plain = (s: string) => s.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>|&]/g, "\\$&");
    const lines = ["# AeroCAD Web · wind tunnel", "", "A · " + plain(caption(a.run)), "", "B · " + plain(caption(b.run)), "",
      ...notes.map(n => "- " + plain(n)), "", limits, "", "| Quantity | A | B | B − A | % |", "|---|---:|---:|---:|---:|",
      ...rows.map(r => [r.name, fmt(r.from), fmt(r.to), signed(r.delta), signed(r.percent)].join(" | ")),
      "", "## Inputs, provenance and solver diagnostics", ""];
    for (const { run, results } of [a, b]) lines.push("    " + JSON.stringify({
      run, conditions: results.conditions, quality: results.quality, summary: results.summary,
    }, null, 2).replaceAll("\n", "\n    "), "");
    download("wind-tunnel-report.md", lines.join("\n"), "text/markdown");
  };
  return <WindDialog title="Aerodynamic comparison" close={close}>
    <div className="wind-info"><strong>A · {caption(a.run)}</strong><strong>B · {caption(b.run)}</strong></div>
    <div className="wind-report">
      <div>
        <p className={matched && !review ? "success" : "warning"}>{notes[0]}</p>
        <table><thead><tr>{["Quantity", "A", "B", "B − A", "Δ %"].map(k => <th key={k}>{k}</th>)}</tr></thead>
          <tbody>{rows.map(r => <tr key={r.name}><th>{r.name}</th><td>{fmt(r.from)}</td><td>{fmt(r.to)}</td>
            <td>{signed(r.delta)}</td><td>{signed(r.percent)}</td></tr>)}</tbody></table>
        <p className="muted">{limits}</p>
      </div>
      <div>
        <p>Solid A · dashed B · shared iteration and value scales</p>
        {a.results.history && <HistoryPlot history={a.results.history} other={b.results.history}
          provisional={[a, b].some(s => !s.results.summary || !s.results.finalResults?.available)} />}
        <details open={!matched || !!review}>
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
        ["Quantity,A,B,B-A,Percent,Run A,Run B,Review warnings", ...rows.map(r =>
          [r.name, r.from, r.to, r.delta, r.percent, a.run.id, b.run.id, review ? "yes" : "no"].join(","))].join("\r\n"),
        "text/csv")}>Download CSV</button>
      <button onClick={() => download("wind-tunnel.json", JSON.stringify({ a, b, rows, notes, limits }, null, 2),
        "application/json")}>Save results</button>
    </div>
    {maps && <FlowView project={project} a={a} b={b} close={() => setMaps(false)} />}
  </WindDialog>;
}

export function CompareRuns({ project, runs, onError }: { project: string; runs: Run[]; onError: (e: unknown) => void }) {
  const choices = runs.filter(r => r.state === "finished");
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [pair, setPair] = useState<[Study, Study]>();
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [project]);
  if (choices.length < 2) return null;
  const b = choices.find(r => r.id === second) ?? choices[0]!;
  const a = choices.find(r => r.id === first) ?? choices.find(r => r.id === b.match) ?? choices.find(r => r.id !== b.id)!;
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
      if (!abort.signal.aborted) setPair(studies);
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
    <button disabled={busy || a.id === b.id} onClick={compare}>{busy ? "Loading comparison…" : "Compare runs"}</button>
    {pair && <Comparison project={project} a={pair[0]} b={pair[1]} close={() => setPair(undefined)} />}
  </section>;
}
