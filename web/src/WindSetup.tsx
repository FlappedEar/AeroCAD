// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import type { Part, Project, Run, RunSettings, Solver } from "./api";

export function readSettings(form: FormData): RunSettings {
  const num = (key: string) => Number(form.get(key));
  const optional = (key: string) => form.get(key) ? num(key) : undefined;
  const floor = form.get("floor");
  const common = {
    label: String(form.get("label") ?? "").trim(),
    include: form.getAll("include").map(Number),
    match: String(form.get("match") || "") || undefined,
  };
  return {
    ...common,
    speed: num("speed") || 20,
    flowDirection: (form.get("flow") || "+Y") as RunSettings["flowDirection"],
    mesh: (form.get("mesh") || "coarse") as RunSettings["mesh"],
    iterations: num("iterations"),
    fixedIterations: form.has("fixedIterations"),
    yaw: num("yaw"), incidence: num("incidence"),
    ground: !!floor && floor !== "air", groundMoving: floor !== "fixed",
    groundHeight: optional("groundHeight"), rotatingWheels: form.has("wheels"),
    density: num("density") || 1.205, kinematicViscosity: num("nu") || 1.5e-5,
    turbulenceModel: (form.get("model") || "kOmegaSST") as RunSettings["turbulenceModel"],
    turbulenceIntensity: (num("intensity") || 1) / 100, viscosityRatio: num("ratio") || 10,
    referenceArea: optional("area"), referenceLength: optional("length"), domainScale: num("scale") || 1,
  };
}

export function physicalPart(part: Part) {
  return part.triangles > 0 && !["sketch", "plane", "axis"].includes(part.kind);
}

export function referenceProblem(run: Run, build: string, solver: Solver | null) {
  if (!run.variant || !run.members?.length) return "Legacy run without variant or body records";
  if (!run.build?.commit || !build) return "Build could not be verified";
  if (run.build.commit !== build) return "Different application build";
  if (!run.final) return "Missing final loads";
  if (!solver?.openfoam || run.openfoam !== solver.openfoam) return "Different or unavailable OpenFOAM version";
  if (solver.processes !== run.processes) return "Different process count";
  return "";
}

export function WindSetup({ project, part, runs, solver, build }: {
  project: Project; part?: Part; runs: Run[]; solver: Solver | null; build: string;
}) {
  const [floor, setFloor] = useState("air");
  const [wheels, setWheels] = useState(false);
  const [match, setMatch] = useState("");
  const [included, setIncluded] = useState<number[]>([]);
  const [mesh, setMesh] = useState("coarse");
  const [speed, setSpeed] = useState(20);
  const available = runs.filter(r => r.state === "finished" && r.settings);
  const choices = available.map(run => ({ run, reason: referenceProblem(run, build, solver) }));
  const unavailable = [...new Set(choices.map(c => c.reason).filter(Boolean))];
  const base = choices.find(c => c.run.id === match && !c.reason)?.run;
  const others = project.parts.filter(p => p.id !== part?.id && physicalPart(p));
  const count = others.filter(p => included.includes(p.id)).length;
  const variant = project.variants.items.find(v => v.id === project.variants.active);
  return <>
    <p className="wide muted">Variant {variant?.name} · revision {project.revision} · {part?.name || "Select a body"}</p>
    {part && others.length > 0 && <details className="wide">
      <summary>Include other bodies in forces{count > 0 && " · " + (count + 1) + " total"}</summary>
      {others.map(p => <label className="check" key={p.id}>
        <input type="checkbox" name="include" value={p.id} checked={included.includes(p.id)}
          disabled={count >= 32 && !included.includes(p.id)}
          onChange={e => setIncluded(e.target.checked ? [...included, p.id] : included.filter(id => id !== p.id))} />
        {p.name}
      </label>)}
      {count >= 32 && <p className="warning">At most 32 additional bodies.</p>}
      <p className="muted">Measure the assembly as one wall. Use sealed, non-overlapping solids.</p>
    </details>}
    {(available.length > 0 || match) && <label className="wide">Match conditions to
      <select name="match" value={match} onChange={e => setMatch(e.target.value)}>
        <option value="">New setup</option>
        {match && !available.some(r => r.id === match) && <option value={match} disabled>Reference unavailable</option>}
        {choices.map(({ run: r, reason }) => <option value={r.id} key={r.id} disabled={!!reason}>
          {r.variant?.name || "Legacy"} · {r.label || r.part.name} · {r.id}{reason && " · " + reason}
        </option>)}
      </select>
    </label>}
    {match && !base && <p role="alert" className="wide warning">Reference unavailable. Choose a new setup.</p>}
    {!!unavailable.length && <p className="wide warning" role="note">
      View only · {unavailable.join(" · ")}. Run a fresh A on this build to match conditions.
    </p>}
    {base && <p className="wide">Locked to {base.variant?.name} · {base.id} · {base.settings.speed} m/s · {base.settings.mesh}.
      Domain, axes, air, ground, reference values and solver controls come from this case.</p>}
    <fieldset className="wide wind-grid" disabled={!!base} hidden={!!base}>
      <label>Air speed (m/s)<input name="speed" type="number" min="0.1" max="150" step="any"
        defaultValue="20" required onChange={e => setSpeed(+e.target.value)} /></label>
      <label>Air flows towards<select name="flow" defaultValue="+Y">
        {["+X", "-X", "+Y", "-Y"].map(d => <option key={d}>{d}</option>)}
      </select></label>
      {speed >= 100 && <p className="wide warning">Near or above Mach 0.3. Incompressible results may be unreliable.</p>}
      <label>Yaw (°)<input name="yaw" type="number" min="-30" max="30" step="any" defaultValue="0" required /></label>
      <label>Incidence (°)<input name="incidence" disabled={floor !== "air"} type="number" min="-30" max="30" step="any"
        defaultValue="0" required key={floor} /></label>
      <p className="wide muted">Positive yaw turns left from above. Positive incidence tilts air up in free air.</p>
      <label className="wide">Lower boundary<select name="floor" value={floor} onChange={e => {
        setFloor(e.target.value); setWheels(false);
      }}><option value="air">Free air</option><option value="fixed">Fixed floor</option>
        <option value="road">Moving road</option></select></label>
      {floor !== "air" && <label className="wide">Floor Z (mm)<input type="number" step="any" name="groundHeight" min="-1000000" max="1000000"
        placeholder="Automatic" disabled={wheels} /></label>}
      {floor === "road" && <label className="wide check"><input name="wheels" type="checkbox" checked={wheels}
        onChange={e => setWheels(e.target.checked)} />Rotate detected wheels</label>}
      <label className="wide">Mesh<select name="mesh" value={mesh} onChange={e => setMesh(e.target.value)}>
        <option value="coarse">Coarse, for a first look</option><option value="medium">Medium</option>
        <option value="surface">Surface</option><option value="fine">Fine</option>
      </select></label>
      <label>Iterations<input name="iterations" type="number" min="1" max="5000" step="1"
        placeholder={mesh === "fine" ? "800" : mesh === "coarse" ? "300" : "500"} /></label>
      <label>Domain scale<input name="scale" type="number" min="1" max="2" step="any" defaultValue="1" required /></label>
      <label className="check wide"><input type="checkbox" name="fixedIterations" />Use all iterations</label>
      <p className="wide muted">For a drift check, disable early stopping. Allow more time and inspect the final residuals.</p>
      <details className="wide"><summary>Air, turbulence and references</summary>
        <div className="wind-grid">
          <label>ρ (kg/m³)<input type="number" name="density" min="0.1" max="5" step="any" defaultValue="1.205" required /></label>
          <label>ν (m²/s)<input type="number" name="nu" min="1e-7" max="0.001" step="any" defaultValue="0.000015" required /></label>
          <label className="wide">RANS model<select name="model"><option value="kOmegaSST">k–ω SST</option>
            <option value="kOmega">Standard k–ω</option></select></label>
          <label>Intensity (%)<input type="number" name="intensity" min="0.0001" max="50" step="any" defaultValue="1" required /></label>
          <label>νt / ν<input type="number" name="ratio" min="0.0001" max="1000" step="any" defaultValue="10" required /></label>
          <p className="wide muted">A stable force trace can depend on the turbulence model. Check k–ω results against SST.</p>
          <label>Area (m²)<input name="area" type="number" min="1e-10" max="10000" step="any" placeholder="Frontal" /></label>
          <label>Length (m)<input name="length" type="number" min="1e-8" max="1000" step="any" placeholder="Along flow" /></label>
        </div>
      </details>
      <p className="wide muted">Domain scale multiplies the clearances of 3 L upstream, 8 L downstream and 2.5 L on free sides.</p>
      <p className="wide muted">GMK solver limit · 8 GB RAM · 12 hours. {mesh === "fine" ?
        "Fine can exceed a million cells. Check resources first." : mesh === "surface" ?
        "Surface halves the target spacing on the body while keeping the Medium tunnel, wake and layer count." :
        "Refinement cost depends on curvature and gaps."}</p>
    </fieldset>
    <label className="wide">Label<input name="label" maxLength={80} /></label>
  </>;
}
