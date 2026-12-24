// SPDX-License-Identifier: GPL-3.0-or-later
// Connects the 3D view with the project: loads the meshes of visible parts, coarse first.
import { useEffect, useRef, useState, type RefObject } from "react";
import { Quaternion, Vector3 } from "three";
import { ApiError, fetchMesh, type Part, type Project } from "./api";
import { number } from "./App";
import { View } from "./view";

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
  onError: (message: string) => void;
  view: RefObject<View | null>;
}) {
  const { project, selected, view } = props;
  const host = useRef<HTMLDivElement>(null);
  const triad = useRef<SVGSVGElement>(null);
  const loaded = useRef(new Map<number, Loaded>());
  const current = useRef(props);
  current.current = props;
  const [full, setFull] = useState(false);
  const [loading, setLoading] = useState(0);
  const [detail, setDetail] = useState<ReadonlyMap<number, Detail>>(new Map());
  const [unsupported, setUnsupported] = useState(false);

  useEffect(() => {
    const entries = loaded.current;
    try {
      view.current = new View(host.current!);
    } catch {
      setUnsupported(true);
      return;
    }
    view.current.onPick = (id) => current.current.onSelect(id);
    view.current.onFrame = (rotation) => drawTriad(triad.current!, rotation);
    return () => {
      for (const entry of entries.values()) entry.abort.abort();
      entries.clear();
      view.current?.dispose();
      view.current = null;
    };
  }, [view]);

  useEffect(() => {
    const scene = view.current;
    if (!scene) return;
    const wasEmpty = loaded.current.size === 0;
    scene.setBounds(project.bounds);
    if (wasEmpty && project.parts.length) scene.fit(null, true);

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
      if (part.visible && !loaded.current.has(part.id)) void load(part, false);
    }

    async function load(part: Part, drawn: boolean) {
      const abort = new AbortController();
      const entry: Loaded = { geometry: part.geometry, full, drawn, abort };
      loaded.current.set(part.id, entry);
      setLoading((n) => n + 1);
      try {
        for (const level of levels(part, full, drawn)) {
          const mesh = await fetchMesh(project.id, part.id, current.current.project.revision, level, abort.signal);
          if (abort.signal.aborted) return;
          scene!.setPart(part.id, mesh);
          entry.drawn = true;
          const now = current.current.project.parts.find((p) => p.id === part.id);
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
        setLoading((n) => n - 1);
      }
    }
  }, [project, full, view]);

  useEffect(() => view.current?.select(selected), [selected, view]);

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
        {loading > 0 && <span className="chip">Loading geometry…</span>}
        {reduced && (
          <span className="chip" data-testid="reduced">
            Preview: {number(shown)} of {number(source)} triangles. Calculations use all of them.
            {!full && <button onClick={() => setFull(true)}>Show full detail</button>}
          </span>
        )}
      </div>
      <svg className="triad" ref={triad} viewBox="-40 -40 80 80" aria-hidden>
        {["x", "y", "z"].map((axis) => (
          <g key={axis} className={axis}>
            <line />
            <text textAnchor="middle" dominantBaseline="central">{axis.toUpperCase()}</text>
          </g>
        ))}
      </svg>
    </div>
  );
}

function without(map: ReadonlyMap<number, Detail>, id: number) {
  const copy = new Map(map);
  copy.delete(id);
  return copy;
}

function drawTriad(svg: SVGSVGElement, rotation: Quaternion) {
  const toView = rotation.clone().invert();
  const axes = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)];
  axes.forEach((axis, i) => {
    const { x, y } = axis.applyQuaternion(toView);
    const [line, text] = svg.children[i]!.children;
    line!.setAttribute("x2", String(x * 24));
    line!.setAttribute("y2", String(-y * 24));
    text!.setAttribute("x", String(x * 32));
    text!.setAttribute("y", String(-y * 32));
  });
}
