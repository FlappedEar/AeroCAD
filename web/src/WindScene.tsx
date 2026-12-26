// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState, type ReactNode } from "react";
import * as T from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { fetchMesh, type Project, type TunnelPlan } from "./api";

export function WindDialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current!.showModal(); }, []);
  return <dialog className="wind-dialog" ref={ref} aria-label={title} onClose={close}>
    <header><h2>{title}</h2><button onClick={close}>Close</button></header>
    {children}
  </dialog>;
}

export type Layer = {
  group: T.Group;
  bounds: T.Box3;
  tick?: (seconds: number) => void;
};

export function geometry(positions: Float32Array, indices: Uint32Array) {
  const mesh = new T.BufferGeometry();
  mesh.setAttribute("position", new T.BufferAttribute(positions, 3));
  mesh.setIndex(new T.BufferAttribute(indices, 1));
  return mesh;
}

// Draw both halves with exactly the same projection, target and pose. The camera survives
// colour and plane changes within a layer. Nothing renders while idle except on a control change.
export function WindScene({ layers, pose, flow }: { layers: Layer[]; pose: string; flow?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const fit = useRef<() => void>(() => {});
  const engine = useRef<{ update: (next: Layer[], key: string) => void } | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    const element = canvas.current!;
    let renderer: T.WebGLRenderer;
    try {
      renderer = new T.WebGLRenderer({ canvas: element, antialias: true, alpha: false });
    } catch { setUnavailable(true); return; }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.6));
    renderer.setScissorTest(true);
    const camera = new T.PerspectiveCamera(36, 1, 0.1, 1e6);
    camera.up.set(0, 0, 1);
    const controls = new OrbitControls(camera, element);
    let list: Layer[] = [], scenes: T.Scene[] = [], frame = 0, key = "";
    let w = 0, h = 0;
    function draw(ms: number) {
      frame = 0;
      if (!list.length) return;
      const span = w / list.length;
      scenes.forEach((scene, i) => {
        list[i]!.tick?.(ms / 1000);
        renderer.setViewport(span * i, 0, span, h);
        renderer.setScissor(span * i, 0, span, h);
        renderer.render(scene, camera);
      });
      if (list.some(layer => layer.tick)) request();
    }
    function request() { if (!frame) frame = requestAnimationFrame(draw); }
    function resize() {
      w = Math.max(1, element.clientWidth);
      h = Math.max(1, element.clientHeight);
      renderer.setSize(w, h, false);
      camera.aspect = w / Math.max(1, list.length) / h;
      camera.updateProjectionMatrix();
      request();
    }
    function reset() {
      const box = new T.Box3();
      list.forEach(layer => box.union(layer.bounds));
      if (box.isEmpty()) return;
      const radius = Math.max(0.01, box.getBoundingSphere(new T.Sphere()).radius);
      box.getCenter(controls.target);
      const distance = radius * 3.2 / Math.min(1, camera.aspect);
      camera.near = radius * 0.001;
      camera.far = distance * 100;
      camera.position.copy(controls.target).addScaledVector(new T.Vector3(1, -1.5, 0.78).normalize(), distance);
      controls.minDistance = radius * 0.01;
      controls.maxDistance = distance * 20;
      camera.updateProjectionMatrix();
      controls.update();
      request();
    }
    fit.current = reset;
    controls.addEventListener("change", request);
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    function release() {
      for (const scene of scenes) scene.traverse((obj) => {
        if (obj instanceof T.Mesh || obj instanceof T.Line || obj instanceof T.Points) {
          obj.geometry.dispose();
          for (const m of [obj.material].flat()) m.dispose();
          if (obj instanceof T.InstancedMesh) obj.dispose();
        }
      });
    }
    engine.current = { update(next, nextKey) {
      release();
      list = next;
      scenes = next.map(layer => {
        const scene = new T.Scene();
        scene.background = new T.Color(0x121e30);
        const light = new T.DirectionalLight(0xfffaff, 2.2);
        light.position.set(3, -4, 6);
        scene.add(layer.group, new T.HemisphereLight(0xffffff, 0xb9cce0, 1.65), light);
        return scene;
      });
      resize();
      if (list.length && key !== nextKey) {
        reset();
        key = nextKey;
      }
    }};
    return () => {
      observer.disconnect();
      controls.dispose();
      release();
      cancelAnimationFrame(frame);
      renderer.dispose();
      renderer.forceContextLoss();
      engine.current = null;
    };
  }, []);
  useEffect(() => engine.current?.update(layers, pose), [layers, pose]);
  return <div className="wind-stage" style={{ visibility: layers.length ? "visible" : "hidden" }}>
    {unavailable && <p role="alert">WebGL 2 is unavailable. Enable graphics acceleration to inspect fields.</p>}
    <canvas aria-label="Wind tunnel 3D" ref={canvas} onDoubleClick={() => fit.current()} />
    {flow && <div className="wind-direction">{flow}</div>}
    <button className="wind-fit" onClick={() => fit.current()}>Fit view</button>
    <div className="wind-hint">Drag to orbit · right drag to pan · scroll to zoom</div>
  </div>;
}

export function TunnelPreview({ project, plan, close }: { project: Project; plan: TunnelPlan; close: () => void }) {
  const [layers, setLayers] = useState<Layer[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    async function build() {
      const group = new T.Group();
      const p = plan.domainCorners.map(v => new T.Vector3(...v));
      const edges: T.Vector3[] = [];
      for (let i = 0; i < 8; ++i) for (const bit of [1, 2, 4])
        if (!(i & bit)) edges.push(p[i]!, p[i + bit]!);
      group.add(new T.LineSegments(new T.BufferGeometry().setFromPoints(edges),
        new T.LineBasicMaterial({ color: 0x7d9bb8 })));
      const face = (a: number, b: number, c: number, d: number, color: number) => {
        const geo = new T.BufferGeometry().setFromPoints([p[a]!, p[b]!, p[c]!, p[d]!]);
        geo.setIndex([0, 1, 2, 2, 1, 3]);
        group.add(new T.Mesh(geo, new T.MeshBasicMaterial({ color, transparent: true, opacity: 0.19,
          side: T.DoubleSide, depthWrite: false })));
      };
      face(0, 2, 4, 6, 0x0ae7d2);
      face(1, 3, 5, 7, 0xffac55);
      if (plan.settings.ground) face(0, 1, 2, 3, 0x8c9bbb);
      const dir = new T.Vector3(...plan.flowModel);
      const length = plan.domainSize[0] * 1000;
      for (const t of [0.2, 0.5, 0.8]) {
        const at = p[0]!.clone().lerp(p[2]!, t).addScaledVector(p[4]!.clone().sub(p[0]!), 0.5);
        group.add(new T.ArrowHelper(dir, at, length * 0.15, 0x48f5d6, length * 0.04, length * 0.015));
      }
      for (const member of plan.members) {
        const data = await fetchMesh(project.id, member.id, project.revision, 2, abort.signal, () => {});
        if (abort.signal.aborted) return;
        const geo = geometry(data.positions, data.indices);
        geo.computeVertexNormals();
        // The Web mesh buffer uses offsets from each member's own bounding box centre.
        const body = new T.Mesh(geo, new T.MeshStandardMaterial({ color: 0xd9e8ff, side: T.DoubleSide }));
        body.position.set(...data.layout.origin);
        group.add(body);
      }
      setLayers([{ group, bounds: new T.Box3().setFromPoints(p) }]);
    }
    build().catch(e => { if (!abort.signal.aborted) setError(e.message); });
    return () => abort.abort();
  }, [plan, project.id, project.revision]);
  const s = plan.settings;
  return <WindDialog title="Computational domain" close={close}>
    <div className="wind-info"><strong>{s.speed} m/s · {s.flowDirection} · yaw {s.yaw}° · incidence {s.incidence}°</strong>
      <span>{plan.domainSize.map(n => +n.toPrecision(4)).join(" × ")} m · {s.mesh} · {s.turbulenceModel}</span></div>
    {error ? <p role="alert">{error}</p> : layers.length ? <WindScene layers={layers} pose="tunnel" /> : <p>Loading geometry…</p>}
    <div className="wind-info"><strong>{plan.members.map(m => m.name).join(" + ")}</strong><span>Teal inlet · fixed velocity</span><span>Orange outlet · zero gauge pressure</span>
      <span>Slip far field · no-slip body · {s.ground ? s.groundMoving ? "moving road" : "fixed floor" : "free air"}</span>
      <span>{plan.wheels} rotating wheels</span></div>
    <p>{plan.backgroundCells.toLocaleString("en-US")} cells before refinement · base spacing {+(plan.baseCellSize * 1000).toPrecision(4)} mm
      · Aref {+plan.referenceArea.toPrecision(5)} m² · Lref {+plan.referenceLength.toPrecision(5)} m
      · Re (Lref) {+(s.speed * plan.referenceLength / s.kinematicViscosity).toPrecision(4)}
      · Dynamic pressure {+(0.5 * s.density * s.speed ** 2).toPrecision(4)} Pa
      · {s.fixedIterations ? "fixed budget of" : "up to"} {s.iterations} iterations</p>
    {plan.warnings.map(w => <p className="warning" key={w}>{w}</p>)}
  </WindDialog>;
}
