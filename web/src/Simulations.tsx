// SPDX-License-Identifier: GPL-3.0-or-later
// Wind tunnel runs of the open project (docs/web/solver.md). They go on without this page.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import {
  ApiError,
  cancelSimulation,
  tunnelCheck,
  getSimulation,
  listSimulations,
  simulationLog,
  runningBuild,
  startSimulation,
  type Part,
  type Project,
  type Run,
  type RunResults,
  planSimulation,
  type TunnelPlan,
  type Solver,
} from "./api";
import { CompareRuns, exportStudy } from "./Comparison";
import { FlowView } from "./FlowView";
import { RunChecks } from "./RunChecks";
import { HistoryPlot } from "./HistoryPlot";
import { physicalPart, readSettings, referenceProblem, WindSetup } from "./WindSetup";
import { TunnelPreview } from "./WindScene";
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
  const { project, onError } = props;
  const part = props.part && physicalPart(props.part) ? props.part : undefined;
  const [solver, setSolver] = useState<Solver | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [preview, setPreview] = useState<TunnelPlan | null>(null);
  const [build, setBuild] = useState("");
  const planning = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  const latestPoll = useRef(0);
  const [starting, setStarting] = useState(false);
  const [submitted, setSubmitted] = useState<Run>();
  const [invalid, setInvalid] = useState("");
  const [pollFailed, setPollFailed] = useState(false);
  const records = useRef<HTMLHeadingElement>(null);

  // What makes a run useless is said before it is started, as in the desktop application.
  const [unclosed, setUnclosed] = useState<{ geometry: string; edges: number; problems: string[] } | null>(null);
  const id = part?.id;
  const geometry = part?.geometry;
  useEffect(() => {
    if (id === undefined || geometry === undefined) return;
    const abort = new AbortController();
    tunnelCheck(project.id, id, project.revision, abort.signal)
      .then((found) => abort.signal.aborted || setUnclosed({ geometry, edges: found.boundaryEdges, problems: found.problems }))
      .catch(() => {}); // the run itself checks the part again
    return () => abort.abort();
  }, [project.id, project.revision, id, geometry]);
  const openEdges = unclosed?.geometry === geometry ? (unclosed?.edges ?? 0) : 0;

  const discardPlan = useCallback(() => {
    planning.current?.abort();
    planning.current = null;
    setPreview(null);
    if (!submitting.current) setStarting(false);
  }, []);

  useLayoutEffect(() => {
    discardPlan();
    setSubmitted(undefined);
    setInvalid("");
    return () => planning.current?.abort();
  }, [project.id, project.variants.active, project.revision, id, discardPlan]);

  const hasReferences = runs.some(r => r.state === "finished" && r.variant && r.members?.length);
  useEffect(() => {
    if (!hasReferences) return;
    const abort = new AbortController();
    runningBuild(abort.signal).then(commit => {
      if (!abort.signal.aborted) setBuild(commit);
    }).catch(() => {}); // Without build evidence the run remains view-only.
    return () => abort.abort();
  }, [hasReferences]);

  const refresh = useCallback(async () => {
    const poll = ++latestPoll.current;
    try {
      const result = await listSimulations(project.id);
      if (poll !== latestPoll.current) return;
      setSolver(result.solver);
      setRuns(result.runs);
      setPollFailed(false);
    } catch (error) {
      if (poll === latestPoll.current) {
        setPollFailed(true);
        if (error instanceof ApiError && error.status === 401) onError(error);
      }
    }
  }, [project.id, onError]);

  const active = runs.some((r) => ACTIVE.includes(r.state));
  useEffect(() => {
    let timer = 0;
    let ended = false;
    const next = async () => {
      await refresh();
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
    if (!part || submitting.current || planning.current) return;
    const selector = e.currentTarget.querySelector<HTMLSelectElement>("select[name=match]");
    // FormData omits a disabled option. Never silently turn a revoked match into a new setup.
    if (selector?.selectedOptions[0]?.disabled) return;
    const form = new FormData(e.currentTarget);
    const settings = readSettings(form);
    const inspect = (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "preview";
    const request = new AbortController();
    if (inspect) planning.current = request;
    else submitting.current = true;
    setStarting(true);
    try {
      if (settings.match) {
        const base = runs.find(r => r.id === settings.match);
        const commit = await runningBuild(request.signal);
        if (request.signal.aborted) return;
        setBuild(commit);
        if (!base || referenceProblem(base, commit, solver))
          throw new Error("Reference unavailable. Select New setup or choose a compatible run.");
      }
      if (inspect) {
        const plan = await planSimulation(project.id, project.revision, part.id, settings, request.signal);
        if (!request.signal.aborted) setPreview(plan);
      } else {
        const run = await startSimulation(project.id, project.revision, part.id, settings);
        setSubmitted(run);
        setRuns(current => [run, ...current.filter(r => r.id !== run.id)]);
        await refresh();
      }
    } catch (e) {
      if (!request.signal.aborted) onError(e);
    } finally {
      if (!inspect) submitting.current = false;
      if (!request.signal.aborted) {
        planning.current = null;
        setStarting(false);
      }
    }
  };

  return (
    <aside className="panel" aria-label="Wind tunnel">
      <header>
        <h2>Wind tunnel</h2>
        {!!runs.length && <button className="tool" onClick={() => {
          records.current?.focus();
          records.current?.scrollIntoView({ block: "start" });
        }}>Runs ({runs.length}) ↓</button>}
        <button className="tool" aria-label="Close wind tunnel" onClick={props.onClose}><Icon name="close" /></button>
      </header>
      {pollFailed && <p role="alert" className="warning">Could not refresh runs. Status may be out of date.
        <button onClick={refresh}>Retry</button></p>}
      {solver && !pollFailed && (
        <p className={solver.available ? "muted" : "warning"} data-testid="solver">
          {solver.available
            ? `OpenFOAM ${solver.openfoam}, ${solver.processes} processes, one run at a time`
            : "The solver is not running. Runs that were started are kept."}
        </p>
      )}
      <form onSubmit={start} aria-busy={starting} inert={starting && submitting.current}
        onChange={() => { discardPlan(); setInvalid(""); }}
        onInvalid={event => {
          const field = event.target;
          if (!(field instanceof HTMLInputElement)) return;
          const details = field.closest("details");
          if (details) details.open = true;
          setInvalid(field.labels?.[0]?.textContent + " · " + field.validationMessage);
        }}>
        <WindSetup key={project.variants.active + "-" + part?.id} project={project} part={part} runs={runs} build={build} solver={solver} />
        {part?.unlikelySize && (
          <p className="wide warning" role="note">
            An unlikely size: the longest side is {part.bounds!.size.reduce((a, b) => Math.max(a, b)).toPrecision(3)} mm. Correct the
            unit first (Scan tools); the run takes the size as it is.
          </p>
        )}
        {unclosed?.geometry === geometry && !openEdges && unclosed?.problems.map(p =>
          <p className="warning wide" key={p}>{p}</p>)}
        {openEdges > 0 && (
          <p className="wide warning" role="note">
            The part is not closed ({openEdges.toLocaleString("en-US")} open edges). Around an open shell the forces depend on the
            mesh, not on the part. Close it first (Scan tools, Repair), or thicken a surface.
          </p>
        )}
        {invalid && <p className="wide wind-validation error" role="alert">{invalid}</p>}
        <button className="wide" type="submit" value="preview" disabled={!part || starting}>Preview domain</button>
        <button className="primary wide" disabled={!part || !solver?.available || starting || pollFailed}>
          {part ? `Run ${part.name}` : "Select a part to run"}
        </button>
      </form>
      {preview && <TunnelPreview project={project} plan={preview} close={() => setPreview(null)} />}
      {submitted?.warnings?.map(w => <p key={w} className="warning" role="status">
        {submitted.variant?.name} · {submitted.label || submitted.part.name} · r{submitted.revision} — {w}
      </p>)}

      <h2 ref={records} tabIndex={-1}>Runs</h2>
      <CompareRuns project={project.id} runs={runs} onError={onError} />
      {!pollFailed && runs.length === 0 && <p className="muted">{solver ? "None yet" : "Loading runs…"}</p>}
      <ul>
        {runs.map((run) => (
          <li key={run.id} data-testid="run" data-state={run.state}>
            <div className="wide run-id">
              <strong>{run.variant?.name || "Legacy"} · r{run.revision}</strong>
              <span className="muted">{run.id}</span>
            </div>
            <button className="name" title={run.label || run.part.name} aria-expanded={open === run.id} onClick={() => setOpen(open === run.id ? null : run.id)}>
              {run.label || run.part.name}
              <span className="muted"> {run.settings.speed} m/s, {run.settings.mesh}</span>
            </button>
            {run.state === "finished" && !run.final
              ? <span className="wide warning">Finished without final loads</span>
              : <span className={STATES[run.state][1]}>{STATES[run.state][0]}</span>}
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
  const [flow, setFlow] = useState(false);
  const [results, setResults] = useState<RunResults | null>(null);
  const [log, setLog] = useState<string | null>(null);
  useEffect(() => {
    if (run.state !== "finished" && run.state !== "failed" && !(run.state === "running" && run.iteration > 0)) return;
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
      {summary && results?.fields?.surface && <>
        <button onClick={() => setFlow(true)}>Inspect flow</button>
        {flow && <FlowView project={project} a={{run, results}} close={() => setFlow(false)} />}
      </>}
      {results?.history && <HistoryPlot history={results.history}
        provisional={!summary || !results.finalResults?.available} />}
      {results && <RunChecks run={run} results={results} />}
      {summary && (
        <p className="muted">
          ± shows the swing over the last 20% of the iterations. Compare only runs with the same settings, and
          repeat an important one with a finer mesh.
        </p>
      )}
      {results && <button onClick={() => exportStudy({run, results})}>Save run</button>}
      <button onClick={() => simulationLog(project, run.id).then(setLog).catch(onError)}>Show log</button>
      {log !== null && <pre tabIndex={0}>{log || "No log yet"}</pre>}
    </div>
  );
}
