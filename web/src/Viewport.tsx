// SPDX-License-Identifier: GPL-3.0-or-later
// Connects the 3D view with the project: loads the meshes of visible parts, coarse first.
import { useEffect, useRef, useState, type RefObject } from "react";
import { ApiError, fetchMesh, fetchSelection, type Part, type Project } from "./api";
import { bytes, number } from "./App";
import { HeatLegend, type HeatResult } from "./HeatMap";
import type { HeatKind } from "./heat";
import { dimensionLines } from "./Measure";
import type { Move, Navigation } from "./navigation";
import { NavigationBar } from "./NavigationBar";
import { View } from "./view";
import { turnCube, ViewCube } from "./ViewCube";

/** Levels of detail to load one after another, by the size of the part (see the gateway's LEVELS). */
function levels(part: Part, full: boolean, drawn: boolean): number[] {
  if (part.exact || part.triangles <= 400_000) return [0];
  const best = full || part.triangles <= 1_500_000 ? 0 : 1;
  return drawn ? [best] : [2, best];
}

type Loaded = { geometry: string; full: boolean; drawn: boolean; abort: AbortController };
export type Detail = { shown: number; source: number };

export function Viewport(props: {
  project: Project;
  selected: number | null;
  onSelect: (id: number | null) => void;
  onMenu: (at: { part: number; x: number; y: number }) => void;
  onError: (message: string) => void;
  view: RefObject<View | null>;
  navigation: Navigation;
  onNavigate: (change: Partial<Navigation>) => void;
  heat: { kind: HeatKind; result: HeatResult | null } | null;
}) {
  const { project, selected, view, navigation } = props;
  const host = useRef<HTMLDivElement>(null);
  const cube = useRef<HTMLDivElement>(null);
  const loaded = useRef(new Map<number, Loaded>());
  /** The project had parts when it was last shown. */
  const filled = useRef(false);
  const design = useRef(project.variants.active);
  /** The selected areas that are drawn or on their way: which part, and which selection of it. */
  const areas = useRef(new Map<number, { key: string; abort: AbortController }>());
  const current = useRef(props);
  current.current = props;
  const [full, setFull] = useState(false);
  const [loading, setLoading] = useState(0);
  const [overtaken, setOvertaken] = useState(0);
  /** What arrived and what is expected of the meshes that are on their way, by part. */
  const transfers = useRef(new Map<number, [received: number, total: number]>());
  const [transfer, setTransfer] = useState("");
  const [detail, setDetail] = useState<ReadonlyMap<number, Detail>>(new Map());
  const [unsupported, setUnsupported] = useState(false);
  const [left, setLeft] = useState<Move | null>(null);

  useEffect(() => {
    const entries = loaded.current;
    const chosen = areas.current;
    try {
      view.current = new View(host.current!);
    } catch {
      setUnsupported(true);
      return;
    }
    view.current.onPick = (id) => current.current.onSelect(id);
    view.current.onMenu = (part, x, y) => current.current.onMenu({ part, x, y });
    // React may have taken the cube away already when the last picture is drawn.
    view.current.onFrame = (rotation) => void (cube.current && turnCube(cube.current, rotation));
    return () => {
      for (const entry of entries.values()) entry.abort.abort();
      entries.clear();
      for (const entry of chosen.values()) entry.abort.abort();
      chosen.clear();
      filled.current = false;
      view.current?.dispose();
      view.current = null;
    };
  }, [view]);

  useEffect(() => {
    const scene = view.current;
    if (!scene) return;
    scene.setBounds(project.bounds);
    // Not whether meshes are loaded: a change that comes quickly after another one drops them for a moment.
    if (design.current === project.variants.active && !filled.current && project.parts.length) scene.look();
    design.current = project.variants.active;
    filled.current = project.parts.length > 0;

    for (const [id, entry] of loaded.current) {
      const part = project.parts.find((p) => p.id === id);
      if (part?.geometry === entry.geometry && entry.full === full) continue;
      entry.abort.abort();
      loaded.current.delete(id);
      if (part?.geometry === entry.geometry && entry.drawn) void load(part, true);
      else if (!part) {
        scene.removePart(id);
        setDetail((d) => without(d, id));
      }
    }
    for (const part of project.parts) {
      scene.setVisible(part.id, part.visible);
      scene.setColor(part.id, part.color);
      if (!part.visible || loaded.current.has(part.id)) continue;
      const shown = scene.adoptPreview(part.id, part.geometry);
      if (shown === null) void load(part, false);
      else {
        loaded.current.set(part.id, { geometry: part.geometry, full, drawn: true, abort: new AbortController() });
        scene.setColor(part.id, part.color);
        setDetail((d) => new Map(d).set(part.id, { shown, source: part.triangles }));
      }
    }
    scene.settlePreview();

    async function load(part: Part, drawn: boolean) {
      const abort = new AbortController();
      const entry: Loaded = { geometry: part.geometry, full, drawn, abort };
      loaded.current.set(part.id, entry);
      setLoading((n) => n + 1);
      const progress = (received: number, total: number) => {
        if (abort.signal.aborted) return;
        transfers.current.set(part.id, [received, total]);
        const all = [...transfers.current.values()];
        const [done, size] = [0, 1].map((i) => all.reduce((sum, t) => sum + t[i]!, 0));
        setTransfer(`${bytes(done!)} of ${bytes(size!)}`); // the text changes rarely, so React draws rarely
      };
      try {
        for (const level of levels(part, full, drawn)) {
          const mesh = await fetchMesh(project.id, part.id, part.geometry, level, abort.signal, progress);
          if (abort.signal.aborted) return;
          const now = current.current.project.parts.find((p) => p.id === part.id);
          scene!.setPart(part.id, mesh, now?.color ?? "", ["sketch", "plane", "axis"].includes(part.kind), entry.drawn);
          entry.drawn = true;
          scene!.setVisible(part.id, now?.visible ?? false);
          setDetail((d) => new Map(d).set(part.id, { shown: mesh.layout.triangleCount, source: part.triangles }));
        }
      } catch (e) {
        if (abort.signal.aborted) return;
        loaded.current.delete(part.id);
        // Stale: the next state of the project is on its way and loads the part again.
        if (e instanceof ApiError && e.code === "stale_revision") return;
        current.current.onError(`${part.name} cannot be shown: ${(e as Error).message}`);
      } finally {
        if (loaded.current.get(part.id) === entry || !loaded.current.has(part.id)) transfers.current.delete(part.id);
        if (!transfers.current.size) setTransfer("");
        setLoading((n) => n - 1);
      }
    }
  }, [project, full, view]);

  useEffect(() => {
    const scene = view.current;
    if (!scene) return;
    const wanted = new Map(project.parts.map((p) => [p.id, p.selection && `${p.geometry} ${p.selection.digest}`]));
    for (const [id, entry] of areas.current) {
      if (wanted.get(id) === entry.key) continue;
      entry.abort.abort();
      areas.current.delete(id);
      if (!wanted.get(id)) scene.setSelection(id, null);
    }
    for (const [id, key] of wanted) {
      if (!key || areas.current.has(id)) continue;
      const abort = new AbortController();
      const { revision } = project;
      areas.current.set(id, { key, abort });
      fetchSelection(project.id, id, revision, abort.signal)
        .then((mesh) => abort.signal.aborted || scene.setSelection(id, mesh))
        .catch((e) => {
          if (abort.signal.aborted) return;
          areas.current.delete(id);
          if (e instanceof ApiError && e.code === "stale_revision") {
            // The next state of the project loads it again. If it has come already, it saw this request.
            if (current.current.project.revision !== revision) setOvertaken((n) => n + 1);
            return;
          }
          current.current.onError(`The selected area cannot be shown: ${(e as Error).message}`);
        });
    }
  }, [project, view, overtaken]);

  useEffect(() => view.current?.select(selected), [selected, view]);
  useEffect(() => view.current?.keep(dimensionLines(project)), [project, view]);
  useEffect(() => {
    if (!view.current) return;
    view.current.project(navigation.orthographic);
    view.current.navigate(navigation, left);
  }, [navigation, left, view]);

  const visible = project.parts.filter((p) => p.visible);
  const shown = visible.reduce((sum, p) => sum + (detail.get(p.id)?.shown ?? 0), 0);
  const source = visible.reduce((sum, p) => sum + p.triangles, 0);
  const reduced = visible.some((p) => (detail.get(p.id)?.shown ?? p.triangles) < p.triangles);
  return (
    <div className="viewport" ref={host} data-testid="viewport" data-loading={loading}>
      {unsupported && (
        <p className="hint" role="alert">This browser cannot draw 3D graphics (WebGL 2). Turn on hardware acceleration.</p>
      )}
      {!project.parts.length && <p className="hint">Import a scan or a CAD file, or drop it here.</p>}
      <div className="overlay">
        {loading > 0 && <span className="chip">Loading geometry… {transfer}</span>}
        {reduced && (
          <span className="chip" data-testid="reduced">
            Preview: {number(shown)} of {number(source)} triangles. Calculations use all of them.
            {!full && <button onClick={() => setFull(true)}>Show full detail</button>}
          </span>
        )}
        {full && !reduced && loading === 0 && visible.some((p) => !p.exact && p.triangles > 1_500_000) && (
          <span className="chip">
            All {number(source)} triangles are drawn.
            <button onClick={() => setFull(false)}>Show less detail</button>
          </span>
        )}
      </div>
      {props.heat && <HeatLegend {...props.heat} />}
      <NavigationBar view={view} left={left} onLeft={setLeft} navigation={navigation} onNavigate={props.onNavigate}
        selected={project.parts.find((p) => p.id === selected && p.visible)?.bounds ?? null} />
      <ViewCube view={view} cube={cube} />
    </div>
  );
}

function without(map: ReadonlyMap<number, Detail>, id: number) {
  const copy = new Map(map);
  copy.delete(id);
  return copy;
}
