// SPDX-License-Identifier: GPL-3.0-or-later
// Wind tunnel runs of the open project (docs/web/solver.md). They go on without this page.
import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  ApiError,
  cancelSimulation,
  checkMesh,
  getSimulation,
  listSimulations,
  simulationLog,
  startSimulation,
  type Part,
  type Project,
  type Run,
  type RunResults,
  type RunSettings,
  type Solver,
} from "./api";
import { HistoryPlot } from "./HistoryPlot";
import { Icon } from "./icons";

const ACTIVE = ["queued", "running", "stopping"];
const STATES: Record<Run["state"], [string, string]> = {
  queued: ["Waiting", "muted"],
  running: ["Running", ""],
  stopping: ["Stopping", "warning"],
  finished: ["Finished", "success"],
  failed: ["Failed", "error"],
  cancelled: ["Cancelled", "muted"],
  interrupted: ["Interrupted", "warning"],
};
const fixed = (value: number | null | undefined, digits: number) => (value == null ? "–" : value.toFixed(digits));
const duration = (seconds: number) =>
  seconds < 90 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`;

export function Simulations(props: {
  project: Project;
  part: Part | undefined;
  onClose: () => void;
  onError: (e: unknown) => void;
}) {
  const { project, part, onError } = props;
  const [solver, setSolver] = useState<Solver | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);

  // What makes a run useless is said before it is started, as in the desktop application.
  const [unclosed, setUnclosed] = useState<{ geometry: string; edges: number } | null>(null);
  const id = part?.id;
  const geometry = part?.geometry;
  useEffect(() => {
    if (id === undefined || geometry === undefined) return;
    const abort = new AbortController();
    checkMesh(project.id, id, project.revision, abort.signal)
      .then((found) => abort.signal.aborted || setUnclosed({ geometry, edges: found.closed ? 0 : found.boundaryEdges }))
      .catch(() => {}); // the run itself checks the part again
    return () => abort.abort();
  }, [project.id, project.revision, id, geometry]);
  const openEdges = unclosed?.geometry === geometry ? (unclosed?.edges ?? 0) : 0;

  const refresh = useCallback(async () => {
    const { solver, runs } = await listSimulations(project.id);
    setSolver(solver);
    setRuns(runs);
  }, [project.id]);

  const active = runs.some((r) => ACTIVE.includes(r.state));
  useEffect(() => {
    let timer = 0;
    let ended = false;
    const next = async () => {
      // A failed poll is repeated; the editor itself says when the connection is lost.
      await refresh().catch((e) => e instanceof ApiError && e.status === 401 && onError(e));
      if (!ended) timer = window.setTimeout(next, active ? 2000 : 10_000);
    };
    void next();
    return () => {
      ended = true;
      clearTimeout(timer);
    };
  }, [refresh, active, onError]);

  const start = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const settings: RunSettings = {
      speed: Number(form.get("speed")),
      flowDirection: String(form.get("flow")) as RunSettings["flowDirection"],
      mesh: String(form.get("mesh")) as RunSettings["mesh"],
      ground: form.has("ground"),
      iterations: Number(form.get("iterations") || 0),
      label: String(form.get("label")).trim(),
    };
    setStarting(true);
    try {
      const run = await startSimulation(project.id, project.revision, part!.id, settings);
      setWarnings(run.warnings ?? []);
      await refresh();
    } catch (e) {
      onError(e);
    } finally {
      setStarting(false);
    }
  };

  return (
    <aside className="panel" aria-label="Wind tunnel">
      <header>
        <h2>Wind tunnel</h2>
        <button className="tool" aria-label="Close wind tunnel" onClick={props.onClose}><Icon name="close" /></button>
      </header>
      {solver && (
        <p className={solver.available ? "muted" : "warning"} data-testid="solver">
          {solver.available
            ? `OpenFOAM ${solver.openfoam}, ${solver.processes} processes, one run at a time`
            : "The solver is not running. Runs that were started are kept."}
        </p>
      )}
      <form onSubmit={start}>
        <label>Air speed (m/s)<input name="speed" type="number" min="0.1" max="150" step="any" defaultValue="20" required /></label>
        <label>
          Air flows towards
          <select name="flow" defaultValue="+Y">
            {["+X", "-X", "+Y", "-Y"].map((d) => <option key={d}>{d}</option>)}
          </select>
        </label>
        <label className="wide">
          Mesh
          <select name="mesh" defaultValue="coarse">
            <option value="coarse">Coarse, for a first look</option>
            <option value="medium">Medium</option>
            <option value="fine">Fine</option>
          </select>
        </label>
        <label className="wide">Iterations<input name="iterations" type="number" min="1" max="5000" step="1" placeholder="automatic" /></label>
        <label className="wide">Label<input name="label" maxLength={80} /></label>
        <label className="check wide"><input name="ground" type="checkbox" /> Moving floor below the part</label>
        {part?.unlikelySize && (
          <p className="wide warning" role="note">
            An unlikely size: the longest side is {part.bounds!.size.reduce((a, b) => Math.max(a, b)).toPrecision(3)} mm. Correct the
            unit first (Scan tools); the run takes the size as it is.
          </p>
        )}
        {openEdges > 0 && (
          <p className="wide warning" role="note">
            The part is not closed ({openEdges.toLocaleString("en-US")} open edges). Around an open shell the forces depend on the
            mesh, not on the part. Close it first (Scan tools, Repair), or thicken a surface.
          </p>
        )}
        <button className="primary wide" disabled={!part || !solver?.available || starting}>
          {part ? `Run ${part.name}` : "Select a part to run"}
        </button>
      </form>
      {warnings.map((w) => <p key={w} className="warning" role="status">{w}</p>)}

      <h2>Runs</h2>
      {runs.length === 0 && <p className="muted">None yet</p>}
      <ul>
        {runs.map((run) => (
          <li key={run.id} data-testid="run" data-state={run.state}>
            <button className="name" aria-expanded={open === run.id} onClick={() => setOpen(open === run.id ? null : run.id)}>
              {run.label || run.part.name}
              <span className="muted"> {run.settings.speed} m/s, {run.settings.mesh}</span>
            </button>
            <span className={STATES[run.state][1]}>{STATES[run.state][0]}</span>
            {run.state === "running" && (
              <div className="wide">
                <progress max={1} value={run.progress} aria-label="Progress" />
                <span className="muted">
                  {run.stage}
                  {run.iteration > 0 && `, iteration ${run.iteration} of at most ${run.maxIterations}`}
                  {run.remainingSeconds != null && `, at most ${duration(run.remainingSeconds)} left`}
                </span>
              </div>
            )}
            {run.message && <p className="wide">{run.message}</p>}
            {run.final && (
              <p className="wide">
                Cd {fixed(run.final.cd, 3)}, Cl {fixed(run.final.cl, 3)}, drag {fixed(run.final.dragN, 2)} N, lift{" "}
                {fixed(run.final.liftN, 2)} N
              </p>
            )}
            {ACTIVE.includes(run.state) && (
              <button
                className="wide"
                disabled={run.state === "stopping"}
                onClick={() => cancelSimulation(project.id, run.id).then(refresh).catch(onError)}
              >
                Cancel run
              </button>
            )}
            {open === run.id && <Details key={run.state} project={project.id} run={run} onError={onError} />}
          </li>
        ))}
      </ul>
    </aside>
  );
}

function Details({ project, run, onError }: { project: string; run: Run; onError: (e: unknown) => void }) {
  const [results, setResults] = useState<RunResults | null>(null);
  const [log, setLog] = useState<string | null>(null);
  useEffect(() => {
    if (run.state !== "finished" && !(run.state === "running" && run.iteration > 0)) return;
    let current = true;
    getSimulation(project, run.id)
      .then((a) => { if (current) setResults(a.results); })
      .catch((e) => { if (current) onError(e); });
    return () => { current = false; };
  }, [project, run.id, run.state, run.iteration, onError]);
  const summary = run.state === "finished" ? results?.summary : null;
  const swing = (key: "cd" | "cl" | "cs" | "dragN" | "liftN" | "sideN", digits: number) =>
    summary && `${fixed(summary[key], digits)} ± ${fixed(summary.spread?.[key], digits)}`;
  return (
    <div className="wide">
      <dl>
        {summary && (
          <>
            <dt>Cd</dt><dd>{swing("cd", 3)}</dd>
            <dt>Cl</dt><dd>{swing("cl", 3)}</dd>
            {summary.cs != null && <><dt>Cs</dt><dd>{swing("cs", 3)}</dd></>}
            <dt>Drag</dt><dd>{swing("dragN", 2)} N</dd>
            <dt>Lift</dt><dd>{swing("liftN", 2)} N</dd>
            {summary.sideN != null && <><dt>Side force</dt><dd>{swing("sideN", 2)} N</dd></>}
            <dt>Reference area</dt><dd>{fixed(results?.conditions && results.conditions.referenceArea * 1e4, 1)} cm²</dd>
          </>
        )}
        {summary && <><dt>Checks</dt><dd data-testid="quality">{results?.quality.status}</dd></>}
        {results?.quality.cells && <><dt>Mesh cells</dt><dd>{results.quality.cells.toLocaleString("en-US")}</dd></>}
        <dt>Run</dt><dd>{run.id}</dd>
        <dt>Project revision</dt><dd>{run.revision}{!run.sourceInDocument && ", the part has changed since"}</dd>
        {run.openfoam && <><dt>OpenFOAM</dt><dd>{run.openfoam}, {run.processes} processes</dd></>}
        {run.started && run.ended && <><dt>Time</dt><dd>{duration(run.ended - run.started)}</dd></>}
        {!!run.peakMemoryBytes && <><dt>Memory</dt><dd>{fixed(run.peakMemoryBytes / 1e9, 2)} GB</dd></>}
        {!!run.diskBytes && <><dt>Files</dt><dd>{fixed(run.diskBytes / 1e6, 0)} MB</dd></>}
      </dl>
      {results?.history && <HistoryPlot history={results.history} provisional={run.state !== "finished"} />}
      {summary && results?.quality.warnings.map((w) => <p key={w} className="warning">{w}</p>)}
      {run.state === "finished" && (
        <p className="muted">
          ± shows the swing over the last 20% of the iterations. Compare only runs with the same settings, and
          repeat an important one with a finer mesh.
        </p>
      )}
      <button onClick={() => simulationLog(project, run.id).then(setLog).catch(onError)}>Show log</button>
      {log !== null && <pre tabIndex={0}>{log || "No log yet"}</pre>}
    </div>
  );
}
