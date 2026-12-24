// SPDX-License-Identifier: GPL-3.0-or-later
// The 3D view: millimetres, Z up, front view looks along +Y. Navigation follows the desktop
// application (docs/ui.md): right drag orbits about the point under the pointer, Shift+right or
// middle drag pans, the wheel zooms towards the pointer, a double click fits.

import * as THREE from "three";
import { toCreasedNormals } from "three/addons/utils/BufferGeometryUtils.js";
import type { Bounds, Mesh } from "./api";

const ORBIT_PER_PIXEL = THREE.MathUtils.degToRad(0.3);
const ANIMATION_MS = 250;
const FOV = 40;
const UP = new THREE.Vector3(0, 0, 1);
/** From the model to the camera in the home view: from the front right, above. */
const HOME = new THREE.Vector3(Math.SQRT1_2, -Math.SQRT1_2, Math.tan(Math.PI / 6)).normalize();
/** Bigger meshes are scans: smooth shading, because their facets are only noise. */
const FLAT_LIMIT = 400_000;

type Shown = {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshLambertMaterial>;
  edges: THREE.LineSegments | null;
  pick: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  exact: boolean;
  triangles: number;
};
type Pose = { position: THREE.Vector3; rotation: THREE.Quaternion };
type Colors = Record<"body" | "mesh" | "selected" | "edge" | "gridMinor" | "gridMajor", THREE.Color>;

export class View {
  onPick: (part: number | null) => void = () => {};
  /** Called after every frame with the camera's rotation, for the axis triad. */
  onFrame: (rotation: THREE.Quaternion) => void = () => {};

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly pickScene = new THREE.Scene();
  private readonly pickTarget = new THREE.WebGLRenderTarget(1, 1, { type: THREE.FloatType });
  private readonly camera = new THREE.PerspectiveCamera(FOV);
  private readonly parts = new Map<number, Shown>();
  private grid: THREE.Group | null = null;
  private bounds = new THREE.Sphere(new THREE.Vector3(), 100);
  /** Distance used where the pointer is over nothing. */
  private focus = 300;
  private selected: number | null = null;
  private frame = 0;
  private animation = 0;
  private colors!: Colors;
  private readonly stop = new AbortController();

  constructor(private readonly host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    host.prepend(this.renderer.domElement); // under the overlays

    // Headlight: the lighting follows the view, so every side is readable.
    const light = new THREE.DirectionalLight(0xffffff, 2.4);
    light.position.set(-0.6, 0.8, 1);
    this.camera.add(light, light.target);
    const sky = new THREE.HemisphereLight(0xffffff, 0x8a939e, 0.9);
    sky.position.copy(UP);
    this.scene.add(this.camera, sky);

    this.readColors();
    this.setPose(this.homePose());
    const observer = new ResizeObserver(() => this.resize());
    observer.observe(host);
    this.stop.signal.addEventListener("abort", () => observer.disconnect());
    this.resize();
    this.listen();
  }

  dispose() {
    this.stop.abort();
    cancelAnimationFrame(this.frame);
    cancelAnimationFrame(this.animation);
    for (const id of [...this.parts.keys()]) this.removePart(id);
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  // --- contents -----------------------------------------------------------------------

  setPart(id: number, data: Mesh) {
    this.removePart(id);
    const { layout } = data;
    let geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
    geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
    const flat = !layout.exact && layout.sourceTriangles <= FLAT_LIMIT;
    if (layout.exact) geometry = toCreasedNormals(geometry, Math.PI / 6);
    else if (!flat) geometry.computeVertexNormals();

    // Scans are open surfaces, so both sides are drawn.
    const material = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, flatShading: flat });
    // Moves the surface back a little, so edges on it are not half hidden.
    if (layout.segmentCount) Object.assign(material, { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(...layout.origin);

    let edges: THREE.LineSegments | null = null;
    if (layout.segmentCount) {
      const lines = new THREE.BufferGeometry();
      lines.setAttribute("position", new THREE.BufferAttribute(data.segments, 3));
      edges = new THREE.LineSegments(lines, new THREE.LineBasicMaterial());
      edges.position.copy(mesh.position);
      this.scene.add(edges);
    }

    const pick = new THREE.Mesh(geometry, pickMaterial(id));
    pick.position.copy(mesh.position);
    this.scene.add(mesh);
    this.pickScene.add(pick);
    this.parts.set(id, { mesh, edges, pick, exact: layout.exact, triangles: layout.triangleCount });
    this.paint();
  }

  removePart(id: number) {
    const part = this.parts.get(id);
    if (!part) return;
    this.parts.delete(id);
    this.scene.remove(part.mesh);
    this.pickScene.remove(part.pick);
    part.mesh.geometry.dispose();
    part.mesh.material.dispose();
    part.pick.material.dispose();
    if (part.edges) {
      this.scene.remove(part.edges);
      part.edges.geometry.dispose();
      (part.edges.material as THREE.Material).dispose();
    }
    this.requestFrame();
  }

  setVisible(id: number, visible: boolean) {
    const part = this.parts.get(id);
    if (!part || part.mesh.visible === visible) return;
    part.mesh.visible = part.pick.visible = visible;
    if (part.edges) part.edges.visible = visible;
    this.requestFrame();
  }

  select(id: number | null) {
    this.selected = id;
    this.paint();
  }

  /** The extent of everything visible: the size of the grid and of the clipping range. */
  setBounds(bounds: Bounds | null) {
    this.bounds = sphere(bounds) ?? new THREE.Sphere(new THREE.Vector3(), 100);
    this.buildGrid();
    this.requestFrame();
  }

  readColors() {
    // Only a real colour property gives the colour that applies now: a custom one keeps `light-dark(…)`.
    const probe = this.host.appendChild(document.createElement("i"));
    const color = (name: string) => {
      probe.style.color = `var(${name})`;
      return new THREE.Color(getComputedStyle(probe).color);
    };
    this.colors = {
      body: color("--body"),
      mesh: color("--mesh"),
      selected: color("--selected"),
      edge: color("--edge"),
      gridMinor: color("--grid-minor"),
      gridMajor: color("--grid-major"),
    };
    probe.remove();
    this.buildGrid();
    this.paint();
  }

  private paint() {
    for (const [id, part] of this.parts) {
      const plain = part.exact ? this.colors.body : this.colors.mesh;
      part.mesh.material.color.copy(id === this.selected ? this.colors.selected : plain);
      if (part.edges) (part.edges.material as THREE.LineBasicMaterial).color.copy(this.colors.edge);
    }
    this.requestFrame();
  }

  /** A ground grid at Z = 0 around the model, with 1, 10, 100... mm between major lines. */
  private buildGrid() {
    this.grid?.traverse((o) => o instanceof THREE.LineSegments && (o.geometry.dispose(), o.material.dispose()));
    this.grid?.removeFromParent();
    this.grid = new THREE.Group();
    const { center, radius } = this.bounds;
    const major = 10 ** Math.ceil(Math.log10(Math.max(radius, 1) / 5));
    const half = Math.ceil((radius * 2) / major) * major;
    const cx = Math.round(center.x / major) * major;
    const cy = Math.round(center.y / major) * major;
    const add = (step: number, color: THREE.Color, skip: number) => {
      const points: number[] = [];
      for (let i = Math.round(-half / step); i <= Math.round(half / step); ++i) {
        if (skip && i % skip === 0) continue;
        const d = i * step;
        points.push(cx + d, cy - half, 0, cx + d, cy + half, 0, cx - half, cy + d, 0, cx + half, cy + d, 0);
      }
      const lines = new THREE.BufferGeometry();
      lines.setAttribute("position", new THREE.Float32BufferAttribute(points, 3));
      this.grid!.add(new THREE.LineSegments(lines, new THREE.LineBasicMaterial({ color })));
    };
    add(major / 10, this.colors.gridMinor, 10);
    add(major, this.colors.gridMajor, 0);
    this.scene.add(this.grid);
  }

  // --- camera -------------------------------------------------------------------------

  /** Fits the given bounds, or everything. `home` also turns to the start view. */
  fit(bounds: Bounds | null = null, home = false) {
    const target = sphere(bounds) ?? this.bounds;
    const pose = home ? this.homePose() : this.pose();
    const vertical = THREE.MathUtils.degToRad(FOV) / 2;
    const half = Math.min(vertical, Math.atan(Math.tan(vertical) * this.camera.aspect));
    const distance = (target.radius / Math.sin(half)) * 1.05;
    pose.position.copy(target.center).addScaledVector(forward(pose.rotation), -distance);
    this.focus = distance;
    this.animateTo(pose);
  }

  private homePose(): Pose {
    const matrix = new THREE.Matrix4().lookAt(HOME, new THREE.Vector3(), UP);
    const position = this.bounds.center.clone().addScaledVector(HOME, this.focus);
    return { position, rotation: new THREE.Quaternion().setFromRotationMatrix(matrix) };
  }

  private pose = (): Pose => ({
    position: this.camera.position.clone(),
    rotation: this.camera.quaternion.clone(),
  });

  private setPose(pose: Pose) {
    this.camera.position.copy(pose.position);
    this.camera.quaternion.copy(pose.rotation);
    this.requestFrame();
  }

  private animateTo(end: Pose) {
    cancelAnimationFrame(this.animation);
    const start = this.pose();
    const from = performance.now();
    const step = () => {
      const t = Math.min((performance.now() - from) / ANIMATION_MS, 1);
      const s = t * t * (3 - 2 * t);
      this.setPose({
        position: start.position.clone().lerp(end.position, s),
        rotation: start.rotation.clone().slerp(end.rotation, s),
      });
      if (t < 1) this.animation = requestAnimationFrame(step);
    };
    step();
  }

  private orbit(dx: number, dy: number, pivot: THREE.Vector3) {
    const { position, quaternion } = this.camera;
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion);
    // Upside down, a drag to the right must still turn the model to the right.
    const upright = new THREE.Vector3(0, 1, 0).applyQuaternion(quaternion).z >= 0 ? 1 : -1;
    const turn = new THREE.Quaternion()
      .setFromAxisAngle(UP, -dx * ORBIT_PER_PIXEL * upright)
      .multiply(new THREE.Quaternion().setFromAxisAngle(right, -dy * ORBIT_PER_PIXEL));
    position.sub(pivot).applyQuaternion(turn).add(pivot);
    quaternion.premultiply(turn).normalize();
    this.requestFrame();
  }

  private pan(dx: number, dy: number, pivot: THREE.Vector3) {
    const depth = pivot.clone().sub(this.camera.position).dot(forward(this.camera.quaternion));
    const perPixel = (2 * depth * Math.tan(THREE.MathUtils.degToRad(FOV) / 2)) / this.host.clientHeight;
    const move = new THREE.Vector3(-dx * perPixel, dy * perPixel, 0).applyQuaternion(this.camera.quaternion);
    this.camera.position.add(move);
    this.requestFrame();
  }

  private zoom(delta: number, pivot: THREE.Vector3) {
    this.camera.position.sub(pivot).multiplyScalar(1.0015 ** delta).add(pivot);
    this.focus = Math.max(pivot.distanceTo(this.camera.position), 0.01);
    this.requestFrame();
  }

  // --- picking ------------------------------------------------------------------------

  /** The visible part and point under a pixel. Draws one pixel with the part and its distance,
      which costs one frame at most, however many triangles there are. */
  private pick(x: number, y: number): { part: number | null; point: THREE.Vector3 } {
    const { clientWidth: width, clientHeight: height } = this.host;
    this.clip();
    this.camera.setViewOffset(width, height, x, y, 1, 1);
    this.renderer.setRenderTarget(this.pickTarget);
    this.renderer.clear();
    this.renderer.render(this.pickScene, this.camera);
    const pixel = new Float32Array(4);
    this.renderer.readRenderTargetPixels(this.pickTarget, 0, 0, 1, 1, pixel);
    this.renderer.setRenderTarget(null);
    this.camera.clearViewOffset();

    const [part = 0, depth = 0] = pixel;
    const ray = new THREE.Vector3((x / width) * 2 - 1, 1 - (y / height) * 2, 0.5)
      .unproject(this.camera)
      .sub(this.camera.position)
      .normalize();
    const along = part ? depth / ray.dot(forward(this.camera.quaternion)) : this.focus;
    return { part: part || null, point: ray.multiplyScalar(along).add(this.camera.position) };
  }

  private listen() {
    const element = this.renderer.domElement;
    const options = { signal: this.stop.signal };
    let drag: { button: number; x: number; y: number; moved: boolean; pivot: THREE.Vector3 } | null = null;
    let wheel: { x: number; y: number; time: number; pivot: THREE.Vector3 } | null = null;
    const at = (e: MouseEvent): [number, number] => {
      const box = element.getBoundingClientRect();
      return [e.clientX - box.left, e.clientY - box.top];
    };

    element.addEventListener("contextmenu", (e) => e.preventDefault(), options);
    element.addEventListener(
      "pointerdown",
      (e) => {
        if (drag) return;
        cancelAnimationFrame(this.animation);
        element.setPointerCapture(e.pointerId);
        const pivot = e.button === 0 ? new THREE.Vector3() : this.pick(...at(e)).point;
        drag = { button: e.button, x: e.clientX, y: e.clientY, moved: false, pivot };
        if (e.button === 1) e.preventDefault(); // no autoscroll
      },
      options,
    );
    element.addEventListener(
      "pointermove",
      (e) => {
        if (!drag) return;
        const dx = e.clientX - drag.x;
        const dy = e.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) < 4) return;
        drag.moved = true;
        drag.x = e.clientX;
        drag.y = e.clientY;
        if (drag.button === 0) return;
        const orbits = (drag.button === 2) !== e.shiftKey;
        if (orbits) this.orbit(dx, dy, drag.pivot);
        else this.pan(dx, dy, drag.pivot);
      },
      options,
    );
    element.addEventListener(
      "pointerup",
      (e) => {
        if (drag?.button !== e.button) return;
        if (e.button === 0 && !drag.moved) this.onPick(this.pick(...at(e)).part);
        drag = null;
      },
      options,
    );
    element.addEventListener("pointercancel", () => (drag = null), options);
    element.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const [x, y] = at(e);
        // One pick per gesture: the point under the pointer stays where it is while zooming.
        const same = wheel && Math.hypot(wheel.x - x, wheel.y - y) < 4 && e.timeStamp - wheel.time < 400;
        if (!same || !wheel) wheel = { x, y, time: 0, pivot: this.pick(x, y).point };
        wheel.time = e.timeStamp;
        const pixels = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 40 : e.deltaY;
        this.zoom(e.ctrlKey ? pixels * 8 : pixels * 1.2, wheel.pivot); // ctrlKey: trackpad pinch
      },
      { ...options, passive: false },
    );
    element.addEventListener("dblclick", (e) => this.fitPicked(this.pick(...at(e)).part), options);
    element.addEventListener("auxclick", (e) => e.button === 1 && e.detail === 2 && this.fit(), options);
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => this.readColors(), options);
  }

  private fitPicked(id: number | null) {
    const part = id === null ? undefined : this.parts.get(id);
    if (!part) return this.fit();
    const box = new THREE.Box3().setFromObject(part.mesh);
    this.fit({ min: box.min.toArray(), max: box.max.toArray(), size: box.getSize(new THREE.Vector3()).toArray() });
  }

  // --- drawing ------------------------------------------------------------------------

  private resize() {
    const { clientWidth: width, clientHeight: height } = this.host;
    if (!width || !height) return;
    this.renderer.setSize(width, height);
    this.camera.aspect = width / height;
    this.draw(); // now, or the resized canvas is empty for one frame
  }

  /** The clipping range follows the model, so depth stays precise for a bolt and for a car. */
  private clip() {
    const depth = this.bounds.center.clone().sub(this.camera.position).dot(forward(this.camera.quaternion));
    const reach = this.bounds.radius * 4; // the grid
    this.camera.far = Math.max(depth + reach, 1);
    this.camera.near = Math.max((depth - reach) * 0.98, this.camera.far * 1e-4);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
  }

  private requestFrame() {
    cancelAnimationFrame(this.frame);
    if (this.stop.signal.aborted) return; // disposing removes the parts, which would draw once more
    this.frame = requestAnimationFrame(() => this.draw());
  }

  private draw() {
    this.clip();
    this.renderer.render(this.scene, this.camera);
    this.onFrame(this.camera.quaternion);
    // For browser tests, which have no other way to see what the camera and the scene are.
    let triangles = 0;
    for (const p of this.parts.values()) if (p.mesh.visible) triangles += p.triangles;
    this.host.dataset.triangles = String(triangles);
    this.host.dataset.camera = [...this.camera.position.toArray(), ...this.camera.quaternion.toArray()]
      .map((v) => v.toFixed(4))
      .join(" ");
  }
}

const forward = (rotation: THREE.Quaternion) => new THREE.Vector3(0, 0, -1).applyQuaternion(rotation);

function sphere(bounds: Bounds | null) {
  if (!bounds) return null;
  const box = new THREE.Box3(new THREE.Vector3(...bounds.min), new THREE.Vector3(...bounds.max));
  const result = box.getBoundingSphere(new THREE.Sphere());
  result.radius = Math.max(result.radius, 0.1);
  return result;
}

const pickMaterial = (id: number) =>
  new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: { part: { value: id } },
    vertexShader: `varying float depth;
      void main() {
        vec4 p = modelViewMatrix * vec4(position, 1.0);
        depth = -p.z;
        gl_Position = projectionMatrix * p;
      }`,
    fragmentShader: `uniform float part; varying float depth;
      void main() { gl_FragColor = vec4(part, depth, 0.0, 1.0); }`,
  });
