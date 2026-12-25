// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useMemo, useState } from "react";
import { flowField, type Run, type RunResults } from "./api";
import { decodeField, palette, samples, sceneFor, type Field, type Quantity, type Range } from "./flow";
import { WindDialog, WindScene } from "./WindScene";

export type Study = { run: Run; results: RunResults };

function useField(project: string, run: string, kind: string) {
  const [state, set] = useState<{ key: string; data?: Field; error?: string }>();
  const key = [project, run, kind].join("/");
  useEffect(() => {
    if (!kind || !run) return;
    const abort = new AbortController();
    flowField(project, run, kind, abort.signal).then(decodeField)
      .then(data => { if (!abort.signal.aborted) set({ key, data }); })
      .catch(e => { if (!abort.signal.aborted) set({ key, error: e.message }); });
    return () => abort.abort();
  }, [key, project, run, kind]);
  return state?.key === key ? state : undefined;
}

function measuredRange(arrays: Float32Array[], speed: boolean): Range {
  let peak = 0;
  for (const array of arrays) for (const value of array) peak = Math.max(peak, Math.abs(value));
  peak ||= 1;
  return [speed ? 0 : -peak, peak];
}

export function FlowView({ project, a, b, close }: { project: string; a: Study; b?: Study; close: () => void }) {
  const fields = a.results.fields!;
  const [mode, setMode] = useState("surface");
  const [unit, setUnit] = useState<Quantity>("Cp");
  const [index, setIndex] = useState(0);
  const [opacity, setOpacity] = useState(1);
  const [hidden, hide] = useState(false);
  const [vectors, setVectors] = useState(false);
  const [animate, setAnimate] = useState(false);
  const [manual, setManual] = useState<{ draft: [string, string]; range: Range; valid: boolean } | null>(null);
  const stack = fields.sections?.find(s => s.axis === mode);
  const plane = stack?.positions[index];
  const kind = plane?.kind ?? mode;
  const speed = mode !== "surface";
  const metric = speed ? "speed" : unit;
  const surfaceA = useField(project, a.run.id, "surface");
  const surfaceB = useField(project, b?.run.id ?? "", "surface");
  const overlay = useField(project, a.run.id, speed ? kind : "");
  const error = overlay?.error || surfaceA?.error || surfaceB?.error;
  const current = speed ? overlay?.data : surfaceA?.data;
  const other = surfaceB?.data;
  const data = useMemo(() => {
    if (!current || (b && !other)) return undefined;
    const entries = [{ field: current, study: a }, ...(b && other ? [{ field: other, study: b }] : [])];
    return entries.map(({ field, study }) => {
      const s = study.results.conditions?.settings ?? study.run.settings;
      return { field, study, values: samples(field, metric, 0.5 * s.density * s.speed ** 2) };
    });
  }, [a, b, current, other, metric]);
  const auto = useMemo(() => measuredRange(data?.flatMap(d => d.values ? [d.values] : []) ?? [], speed), [data, speed]);
  const [min, max] = manual?.range ?? auto;
  const valid = manual?.valid ?? true;
  function editScale(draft: [string, string]) {
    const low = Number(draft[0]), high = Number(draft[1]);
    const ok = !draft.includes("") && Number.isFinite(low) && Number.isFinite(high) && low < high;
    // A partially typed bound must not destroy the scene or mislabel the colours on screen.
    setManual({ draft, valid: ok, range: ok ? [low, high] : [min, max] });
  }
  const layers = useMemo(() => !surfaceA?.data || data?.some(d => !d.values) ? [] : data?.flatMap(d => d.values ? [sceneFor({
    field: d.field, values: d.values, speed, range: [min, max], freeStream: d.study.run.settings.speed,
    body: speed ? surfaceA.data : undefined, opacity: speed && hidden ? 0 : opacity, vectors, animate,
  })] : []) ?? [], [data, speed, surfaceA, min, max, opacity, hidden, vectors, animate]);
  const title = b ? "A/B · surface pressure" : "Flow inspection";
  function changeMode(value: string) {
    setMode(value);
    if (value === "surface" && !opacity) setOpacity(1);
    const s = fields.sections?.find(s => s.axis === value);
    setIndex(s ? Math.max(0, s.positions.findIndex(p => p.index === s.defaultIndex)) : 0);
    setManual(null);
    setAnimate(false);
  }
  const caption = (s: Study) => [s.run.variant?.name, s.run.label || s.run.part.name, "r" + s.run.revision, s.run.id].filter(Boolean).join(" · ");
  const setup = a.results.conditions?.settings ?? a.run.settings;
  const review = [a, b].some(s => s && (s.results.quality.status !== "ok" || s.results.quality.meshOk !== true ||
    s.results.quality.warnings.length || s.results.quality.alerts?.length));
  const scale = manual?.draft ?? [String(+min.toPrecision(5)), String(+max.toPrecision(5))];
  return <WindDialog title={title} close={close}>
    <div className="wind-info">
      <strong>{b && "A · "}{caption(a)}</strong>
      {b ? <strong>B · {caption(b)}</strong> : <span>OpenFOAM {a.run.openfoam} · {a.run.settings.speed} m/s · {a.run.settings.mesh}</span>}
    </div>
    <div className="wind-tools">
      {!b && <label>Layer<select value={mode} onChange={e => changeMode(e.target.value)}>
        <option value="surface">Surface pressure</option>
        {fields.sections?.map(s => <option value={s.axis} key={s.axis}>Speed · wind {s.axis.toUpperCase()} plane</option>)}
        {fields.streamlines && <option value="streamlines">Streamlines</option>}
      </select></label>}
      {!speed && <label>Quantity<select value={unit} onChange={e => { setUnit(e.target.value as Quantity); setManual(null); }}>
        <option value="Cp">Cp · dimensionless</option><option value="Pa">Gauge pressure · Pa</option>
      </select></label>}
      {stack && plane && <>
        <label>Plane · {+plane.mm.toPrecision(4)} mm from {mode === "x" ? "front" : mode === "y" ? "centre" : "bottom"}
          <input type="range" min={0} max={stack.positions.length - 1} value={index} onChange={e => setIndex(+e.target.value)} />
        </label>
        <label className="check"><input type="checkbox" checked={vectors} onChange={e => setVectors(e.target.checked)} />Velocity vectors</label>
      </>}
      {mode === "streamlines" && <button aria-pressed={animate} onClick={() => setAnimate(!animate)}>
        {animate ? "Pause particles" : "Animate particles"}</button>}
      {speed && <label className="check"><input type="checkbox" checked={hidden} onChange={e => hide(e.target.checked)} />Hide body</label>}
      <label>Body opacity<input type="range" min={speed ? 0 : 0.05} max={1} step={0.05} disabled={speed && hidden}
        value={opacity} onChange={e => setOpacity(+e.target.value)} /></label>
    </div>
    {error ? <p role="alert">{error}</p>
      : !data || !surfaceA?.data ? <p>Loading solver samples…</p>
      : layers.length !== data.length ? <p role="alert">This case has no samples of the requested quantity.</p>
      : null}
    <WindScene layers={layers} pose={[a.run.id, b?.run.id, mode].join("/")}
      flow={`Flow ${setup.flowDirection} · yaw ${setup.yaw}° · incidence ${setup.incidence}°`} />
    {layers.length > 0 && <div className="wind-tools">
      <label>Min<input type="number" step="any" value={scale[0]} aria-invalid={!valid} onChange={e => editScale([e.target.value, scale[1]])} /></label>
      <div className="wind-scale">
        <strong>{speed ? "Speed · m/s" : unit === "Pa" ? "p − p∞ · Pa" : "Cp"}</strong>
        <div style={{ background: "linear-gradient(to right," + palette(speed).join(",") + ")" }} />
        <span>{+min.toPrecision(4)}</span><span>{+(max / 2 + min / 2).toPrecision(4)}</span>
        <span>{+max.toPrecision(4)}</span>
      </div>
      <label>Max<input type="number" step="any" value={scale[1]} aria-invalid={!valid} onChange={e => editScale([scale[0], e.target.value])} /></label>
      <button onClick={() => setManual(null)}>Auto range</button>
    </div>}
    {!valid && <p role="alert" className="warning">Enter a minimum below the maximum. The map keeps the last valid range.</p>}
    <p className="muted">{data?.map(d => (d.field.points.length / 3).toLocaleString("en-US")).join(" / ")} samples ·
      {b ? " shared range and camera" : mode === "streamlines" ?
        " steady paths, time scaled to one body extent per second at inlet speed" :
        speed ? " solver planes cropped around the assembly" : " sampled on the solver wall"}
      {review && <span className="warning"> · Review numerical and geometry warnings.</span>}</p>
  </WindDialog>;
}
