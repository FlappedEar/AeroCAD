// SPDX-License-Identifier: GPL-3.0-or-later
// The 3D view: millimetres, Z up, front view looks along +Y. Navigation follows the desktop
// application (docs/ui.md): drags orbit about the point under the pointer or pan (navigation.ts), the
// wheel zooms towards the pointer, a double click fits. One finger orbits, two pan and zoom.

import * as THREE from "three";
import { toCreasedNormals } from "three/addons/utils/BufferGeometryUtils.js";
import type { Bounds, Cut, Heat, Look, Mesh, OnScreen, Plane, Preview, Ray, Vec3 } from "./api";
import { alongLine, Gizmo, toSegment } from "./gizmo";
import { heatColors, type HeatKind, type Range } from "./heat";
import { dragMove, type Move, type Navigation } from "./navigation";
import { isStill, matrixOf, type Placement } from "./placement";
import { onPlane, toWorld, type Sketch, type SketchPlane, type Vec2 } from "./sketch";

const ORBIT_PER_PIXEL = THREE.MathUtils.degToRad(0.3);
const ZOOM_PER_PIXEL = 1.005;
const ANIMATION_MS = 250;
const FOV = 40;
const UP = new THREE.Vector3(0, 0, 1);
/** From the model to the camera in the home view: from the front right, above. */
const HOME: Vec3 = [Math.SQRT1_2, -Math.SQRT1_2, Math.tan(Math.PI / 6)];
/** How near to an edge or corner a click counts as on it. */
const SNAP_PIXELS = 8;
/** How much of the selection colour the part under the pointer takes. */
const HOVER_TINT = 0.35;
/** Bigger meshes are scans: smooth shading, because their facets are only noise. */
const FLAT_LIMIT = 400_000;

type Shown = {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshLambertMaterial>;
  edges: THREE.LineSegments | null;
  pick: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  exact: boolean;
  triangles: number;
  color: string;
  /** A sketch or construction geometry: one can look through it. */
  glass: boolean;
  /** Whether the project shows it; a preview can cover it. */
  shown: boolean;
  /** How far the drawn surface can be from the original one: about an edge of a reduced mesh. */
  error: number;
  /** Where a move put it that the server has applied, until the moved mesh is there. */
  settled: THREE.Matrix4;
  /** The coarse mesh that came first. Without a graphics card it is drawn while the view moves. */
  light: { geometry: THREE.BufferGeometry; triangles: number } | null;
};
type Selection = {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshLambertMaterial>;
  lift: { value: number }; error: number; triangles: number; settled: THREE.Matrix4;
};
/** What the Move tool holds. */
type Moving = { part: number; center: THREE.Vector3; at: Placement; handles: boolean };
/** A tool that draws with the left button; the radius is in mm. */
export type Stroke = {
  kind: "click" | "brush" | "lasso";
  radius: number;
  done: (path: OnScreen[], view: Look) => void;
};
/** Drawn over the model: points, and a line with its text. */
export type Line = { from: Vec3; to: Vec3; text: string };
export type Marks = { points: Vec3[]; line?: Line };
/** A plane that is drawn on: clicks and moves without a drag, and `mm` that a pixel covers there. */
export type Board = {
  plane: SketchPlane;
  /** Whether a drag with the left button stands for two clicks now. */
  drags: () => boolean;
  move: (at: Vec2, mm: number) => void;
  click: (at: Vec2, mm: number) => void;
  /** Takes hold of what is within `reach` mm; then `move` and `drop` follow the drag. */
  grab: (at: Vec2, reach: number) => boolean;
  /** Null when it goes back to where it was. */
  drop: (at: Vec2 | null, mm: number) => void;
  /** A click on a label; false when it counts as one on the board. */
  label: (id: number) => boolean;
  /** Clicks go to the parts for now. */
  open: () => boolean;
};
/** What is drawn on the board, over the model. */
export type Drawing = {
  paths: { points: Vec2[]; kind: string }[];
  dots: { at: Vec2; kind: string }[];
  /** Those at the same place are drawn beside each other. */
  labels?: { at: Vec2; text: string; id: number; kind: string }[];
  said?: { at: Vec2; text: string };
};
/** An arrow for a size: from `base` along `way`, `value` mm long. */
export type Arrow = { base: Vec3; way: Vec3; value: number; drag: (value: number) => void };
type Colors = Record<"body" | "mesh" | "sketch" | "selected" | "region" | "edge" | "cut" | "gridMinor" | "gridMajor", THREE.Color>;

/** How high a label is, in pixels. */
const LABEL = 16;

export class View {
  onPick: (part: number | null) => void = () => {};
  /** While a tool wants points, clicks go to it instead of selecting parts. */
  onPoint: ((ray: Ray, part: number | null) => void) | null = null;
  /** The handles of the Move tool were dragged. */
  onPlace: (next: Placement) => void = () => {};
  private moving: Moving | null = null;
  private readonly gizmo = new Gizmo({
    pixel: (p) => this.pixel(p),
    scaleAt: (p) => this.perPixel(this.depthOf(p)),
    sight: (x, y) => this.sight(x, y),
  });
  private stroke: Stroke | null = null;
  /** A right click without a drag; the position is in the window. */
  onMenu: (part: number, x: number, y: number) => void = () => {};
  /** Called after every frame with the camera's rotation, for the axis triad. */
  onFrame: (rotation: THREE.Quaternion) => void = () => {};
  private navigation: Pick<Navigation, "scheme" | "reverseZoom" | "reverseOrbit"> = { scheme: "fusion", reverseZoom: false, reverseOrbit: false };
  /** What a left drag does while a tool of the navigation bar is on. */
  private left: Move | null = null;
  private gridShown = true;

  /** Whether the processor draws. Every triangle costs time then. */
  private readonly software = drawnBySoftware();
  /** The view is held by a drag that turns, moves or zooms it. */
  private holding = false;
  private rest = 0;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly pickScene = new THREE.Scene();
  private readonly pickTarget = new THREE.WebGLRenderTarget(1, 1, { type: THREE.FloatType });
  /** Where the view looks from, in both projections. */
  private readonly camera = new THREE.PerspectiveCamera(FOV);
  private readonly parallel = new THREE.OrthographicCamera();
  private orthographic = false;
  /** The parallel projection shows things as big as the perspective one at this distance. */
  private size = 300;
  private readonly parts = new Map<number, Shown>();
  private readonly selections = new Map<number, Selection>();
  /** What a modelling tool would make, drawn in place of the parts that it changes or takes away. */
  private readonly previews = new Map<number, Shown & { geometry: string }>();
  private readonly covered = new Set<number>();
  /** The command was sent: what is shown stays until the project has it. */
  private accepted = false;
  /** Drawn in place of its part. */
  private heat: { part: number; mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshLambertMaterial>; values: Float32Array; error: number; settled: THREE.Matrix4 } | null = null;
  private grid: THREE.Group | null = null;
  private bounds = new THREE.Sphere(new THREE.Vector3(), 100);
  /** How much nearer to the eye sketches are drawn, in mm. */
  private above = { value: 0 };
  /** Distance used where the pointer is over nothing. */
  private focus = 300;
  private selected: number | null = null;
  private hovered: number | null = null;
  private frame = 0;
  private animation = 0;
  /** Where the running animation ends. */
  private goal: { rotation: THREE.Quaternion; target: THREE.Vector3; distance: number } | null = null;
  private colors!: Colors;
  private readonly stop = new AbortController();
  /** What every material is clipped by: the section, or nothing. */
  private clipping: THREE.Plane[] = [];
  private cutSurface: THREE.Group | null = null;
  /** The same surface for picking, in groups with the number of the part that was cut. */
  private cutPick: THREE.Mesh<THREE.BufferGeometry, THREE.Material[]> | null = null;
  private readonly marks = document.createElementNS(SVG, "svg");
  private marked: Marks = { points: [] };
  private board: Board | null = null;
  private drawing: Drawing = { paths: [], dots: [] };
  /** Where the labels have been drawn, in pixels. */
  private labels: { id: number; x: number; y: number; width: number }[] = [];
  private profiles: THREE.Group | null = null;
  private arrow: Arrow | null = null;
  /** How far beside its end the arrow was grabbed. */
  private pulled: number | null = null;
  /** Dimensions that stay in the view. */
  private kept: Line[] = [];

  constructor(private readonly host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: !this.software, alpha: true });
    this.renderer.localClippingEnabled = true;
    this.marks.classList.add("marks");
    host.prepend(this.renderer.domElement, this.marks); // under the overlays

    // Headlight: the lighting follows the view, so every side is readable.
    const light = new THREE.DirectionalLight(0xffffff, 2.4);
    light.position.set(-0.6, 0.8, 1);
    this.camera.add(light, light.target);
    const sky = new THREE.HemisphereLight(0xffffff, 0x8a939e, 0.9);
    sky.position.copy(UP);
    this.scene.add(this.camera, sky);

    this.readColors();
    this.fit(null, HOME);
    const observer = new ResizeObserver(() => this.resize());
    observer.observe(host);
    // A window that goes to another monitor keeps its size, but not its pixels. Safari cannot tell.
    try { observer.observe(this.renderer.domElement, { box: "device-pixel-content-box" }); } catch { /* at the next change of size */ }
    this.stop.signal.addEventListener("abort", () => observer.disconnect());
    this.resize();
    this.listen();
  }

  dispose() {
    this.stop.abort();
    cancelAnimationFrame(this.frame);
    clearTimeout(this.rest);
    this.halt();
    for (const id of [...this.parts.keys()]) this.removePart(id);
    for (const id of [...this.selections.keys()]) this.setSelection(id, null);
    this.showCut(null);
    this.showHeat(null);
    this.showProfiles(null);
    this.clearPreview();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
    this.marks.remove();
  }

  // --- contents -----------------------------------------------------------------------

  /** `finer`: the same geometry as the one drawn now, in more detail. */
  setPart(id: number, data: Mesh, color: string, glass = false, finer = false) {
    const light = finer && this.software ? this.takeLight(id, data.layout.origin) : null;
    this.removePart(id);
    const part = this.make(id, data, color, glass);
    if (light && light.triangles < part.triangles) part.light = light;
    else light?.geometry.dispose();
    this.parts.set(id, part);
    this.arrange(id);
  }

  /** What is drawn of a part while the view moves, taken from the part that goes. */
  private takeLight(id: number, origin: Vec3) {
    const part = this.parts.get(id);
    if (!part) return null;
    const [x, y, z] = part.mesh.position.clone().sub(new THREE.Vector3(...origin)).toArray();
    const light = part.light ?? { geometry: part.mesh.geometry, triangles: part.triangles };
    // The part must not take it along.
    if (part.light) part.light = null;
    else part.mesh.geometry = new THREE.BufferGeometry();
    light.geometry.translate(x, y, z); // each level is stored about its own middle
    return light;
  }

  /** After a part has been added. */
  private arrange(id: number) {
    this.cover(id);
    this.raise();
    this.putAll();
    this.clipParts();
    this.paint();
  }

  /** A sketch lies on the very surface it was drawn over, so it is drawn a little nearer to the eye. */
  private raise() {
    const errors = [...this.parts.values()].map((p) => (p.glass ? 0 : p.error));
    this.above.value = Math.max(this.bounds.radius * 1e-3, ...errors);
  }

  private make(id: number, data: Mesh, color: string, glass: boolean): Shown {
    const { layout } = data;
    const { geometry, material } = surface(data);
    // Moves the surface back a little, so edges on it are not half hidden.
    if (layout.segmentCount) Object.assign(material, { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    if (glass) lift(Object.assign(material, { transparent: true, opacity: 0.25, depthWrite: false }), this.above);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(...layout.origin);

    let edges: THREE.LineSegments | null = null;
    if (layout.segmentCount) {
      const lines = new THREE.BufferGeometry();
      lines.setAttribute("position", new THREE.BufferAttribute(data.segments, 3));
      edges = new THREE.LineSegments(lines, glass ? lift(new THREE.LineBasicMaterial(), this.above) : new THREE.LineBasicMaterial());
      edges.position.copy(mesh.position);
      this.scene.add(edges);
    }

    const pick = new THREE.Mesh(geometry, pickMaterial(id));
    pick.position.copy(mesh.position);
    this.scene.add(mesh);
    this.pickScene.add(pick);
    return {
      mesh, edges, pick, exact: layout.exact, triangles: layout.triangleCount, color, glass, shown: true,
      error: layout.reduced ? edgeLength(data) : 0, settled: new THREE.Matrix4(), light: null,
    };
  }

  removePart(id: number) {
    const part = this.parts.get(id);
    if (!part) return;
    this.parts.delete(id);
    this.discard(part);
    this.raise();
    this.requestFrame();
  }

  private discard(part: Shown) {
    this.scene.remove(part.mesh);
    this.pickScene.remove(part.pick);
    part.mesh.geometry.dispose();
    part.light?.geometry.dispose();
    part.mesh.material.dispose();
    part.pick.material.dispose();
    if (part.edges) {
      this.scene.remove(part.edges);
      part.edges.geometry.dispose();
      (part.edges.material as THREE.Material).dispose();
    }
  }

  /** Shows what a feature would make, or the project again. */
  showPreview(preview: Preview | null) {
    if (!preview && this.accepted) return;
    this.clearPreview();
    if (preview) {
      for (const data of preview.parts) {
        const { part, geometry, color, glass } = data.layout;
        const shown = this.make(part, data, color, glass);
        shown.mesh.geometry.computeBoundingSphere();
        this.previews.set(part, { ...shown, geometry });
        this.covered.add(part);
      }
      for (const id of preview.gone) this.covered.add(id);
      for (const id of this.covered) this.cover(id);
      this.clipParts();
    }
    this.host.dataset.preview = [...this.previews.values()].map((p) => p.triangles).join(" "); // for browser tests
    this.paint();
  }

  private clearPreview() {
    this.accepted = false;
    for (const part of this.previews.values()) this.discard(part);
    this.previews.clear();
    const covered = [...this.covered];
    this.covered.clear();
    for (const id of covered) this.cover(id);
  }

  /** The command behind the preview is on its way (or was refused): it stays until the project is there. */
  acceptPreview(yes: boolean) {
    this.accepted = yes;
  }

  /** The preview of a part becomes the part, when the project has got exactly that. */
  adoptPreview(id: number, geometry: string): number | null {
    const part = this.previews.get(id);
    if (part?.geometry !== geometry) return null;
    this.previews.delete(id);
    this.covered.delete(id);
    this.removePart(id);
    this.parts.set(id, part);
    this.arrange(id);
    return part.triangles;
  }

  /** The project has arrived, so nothing else has to stand in for it. */
  settlePreview() {
    if (!this.accepted) return;
    this.accepted = false;
    this.showPreview(null);
  }

  /** The selected area, drawn over its part. It stays when the part gets another level of detail. */
  setSelection(id: number, data: Mesh | null) {
    const old = this.selections.get(id);
    if (old) {
      this.selections.delete(id);
      old.mesh.removeFromParent();
      old.mesh.geometry.dispose();
      old.mesh.material.dispose();
    }
    if (data) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
      geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
      geometry.computeVertexNormals();
      const lift = { value: 0 };
      const mesh = new THREE.Mesh(geometry, regionMaterial(lift));
      mesh.position.set(...data.layout.origin);
      mesh.visible = false; // as its part, which may be hidden and not even loaded
      this.scene.add(mesh);
      const { triangleCount: triangles, sourceTriangles } = data.layout;
      this.selections.set(id, { mesh, lift, triangles, error: triangles < sourceTriangles ? edgeLength(data) : 0, settled: new THREE.Matrix4() });
      this.placeSelection(id);
      this.putAll();
    }
    this.clipParts();
    this.paint();
  }

  private placeSelection(id: number) {
    const [part, selection, heat] = [this.parts.get(id), this.selections.get(id), this.heat];
    if (!part) return;
    // The heat map takes the place of the surface, and the part keeps its edges.
    const hot = heat?.part === id;
    part.mesh.material.visible = !hot;
    if (hot) heat.mesh.visible = part.mesh.visible;
    if (!selection) return;
    selection.mesh.visible = part.mesh.visible;
    selection.lift.value = Math.max(hot ? heat.error : part.error, selection.error);
  }

  /** Draws a part with colours in place of its own one. They come with `colorHeat`. */
  showHeat(data: Heat | null) {
    const old = this.heat;
    if (!old && !data) return;
    this.heat = null;
    if (old) {
      old.mesh.removeFromParent();
      old.mesh.geometry.dispose();
      old.mesh.material.dispose();
      this.placeSelection(old.part);
    }
    if (data) {
      const { layout, values } = data;
      const plain = new THREE.BufferGeometry();
      plain.setAttribute("value", new THREE.BufferAttribute(values, 1));
      const { geometry, material } = surface(data, plain);
      Object.assign(material, { vertexColors: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.position.set(...layout.origin);
      mesh.visible = false; // as its part, which may not be loaded yet
      this.scene.add(mesh);
      const error = layout.triangleCount < layout.sourceTriangles ? edgeLength(data) : 0;
      this.heat = { part: layout.part, mesh, values: geometry.getAttribute("value").array as Float32Array, error, settled: new THREE.Matrix4() };
      this.placeSelection(layout.part);
      this.putAll();
    }
    this.host.dataset.heat = data ? String(data.layout.triangleCount) : ""; // for browser tests
    this.clipParts();
  }

  colorHeat(kind: HeatKind, range: Range) {
    if (!this.heat) return;
    this.heat.mesh.geometry.setAttribute("color", new THREE.BufferAttribute(heatColors(this.heat.values, kind, range), 3));
    this.requestFrame();
  }

  /** What moves with a part, besides the part. */
  private onto(part: number) {
    return [this.parts.get(part), this.selections.get(part), this.heat?.part === part ? this.heat : undefined];
  }

  /** Shows a part where the Move tool has put it, with handles to go on. Null ends the tool. */
  place(moving: { part: number; center: Vec3; at: Placement; handles: boolean } | null) {
    this.moving = moving && { ...moving, center: new THREE.Vector3(...moving.center) };
    if (!moving?.handles) this.gizmo.end();
    this.putAll();
  }

  /** The placement is on its way to the server. The mesh stays there until the new one arrives. */
  settle(part: number, at: Placement, center: Vec3) {
    const matrix = matrixOf(at, new THREE.Vector3(...center));
    for (const shown of this.onto(part)) shown?.settled.premultiply(matrix);
    this.kept = []; // they come again with the new state of the project
    this.putAll();
  }

  /** The server has refused it. */
  unsettle(part: number) {
    for (const shown of this.onto(part)) shown?.settled.identity();
    this.putAll();
  }

  /** Puts everything where it belongs now. */
  private putAll() {
    const { moving } = this;
    const moved = moving && matrixOf(moving.at, moving.center);
    const put = (id: number, settled: THREE.Matrix4, ...objects: (THREE.Object3D | null)[]) => {
      const matrix = moving?.part === id ? moved!.clone().multiply(settled) : settled;
      for (const o of objects) {
        if (!o) continue;
        o.matrixAutoUpdate = false;
        o.matrix.makeTranslation(o.position).premultiply(matrix);
        o.matrixWorldNeedsUpdate = true;
      }
    };
    for (const [id, { mesh, edges, pick, settled }] of this.parts) put(id, settled, mesh, edges, pick);
    for (const [id, { mesh, settled }] of this.selections) put(id, settled, mesh);
    if (this.heat) put(this.heat.part, this.heat.settled, this.heat.mesh);
    // The cut belongs to where the parts were.
    const still = !moving || isStill(moving.at);
    if (this.cutSurface) this.cutSurface.visible = still;
    if (this.cutPick) this.cutPick.visible = still;
    this.requestFrame();
  }

  /** Where the handles are. */
  private middle() {
    return this.moving!.center.clone().add(new THREE.Vector3(...this.moving!.at.translate));
  }

  /** Takes the left button for a tool, or gives it back. A stroke that is being drawn is dropped. */
  setStroke(stroke: Stroke | null) {
    this.stroke = stroke;
    this.path = null;
    this.brush = null;
    this.showCursor();
    if (stroke) this.hover(null);
    this.requestFrame();
  }

  /** The camera of this moment, for what was drawn on the screen. */
  private camera3d(): Look {
    const camera = this.clip();
    const { position, quaternion } = this.camera;
    const direction = forward(quaternion);
    const eye = position.clone();
    // A parallel view also shows what is beside and behind the eye.
    if (this.orthographic) eye.addScaledVector(direction, camera.near);
    const { clientWidth: width, clientHeight: height } = this.host;
    return {
      eye: eye.toArray(),
      forward: direction.toArray(),
      up: new THREE.Vector3(0, 1, 0).applyQuaternion(quaternion).toArray(),
      fov: FOV,
      aspect: width / height,
      orthographic: this.orthographic,
      height: this.perPixel(this.orthographic ? this.size : this.depth()) * height,
    };
  }

  /** Hides everything on the side the normal points to. */
  cut(plane: Plane | null) {
    this.clipping = plane
      ? [new THREE.Plane().setFromNormalAndCoplanarPoint(new THREE.Vector3(...plane.normal).negate(), new THREE.Vector3(...plane.origin))]
      : [];
    this.clipParts();
  }

  private clipParts() {
    for (const { mesh, edges, pick } of [...this.parts.values(), ...this.previews.values()])
      for (const o of [mesh, edges, pick]) if (o) (o.material as THREE.Material).clippingPlanes = this.clipping;
    for (const { mesh } of this.selections.values()) mesh.material.clippingPlanes = this.clipping;
    if (this.heat) this.heat.mesh.material.clippingPlanes = this.clipping;
    this.requestFrame();
  }

  /** The curves of the section and the surface inside the closed ones, from the engine. */
  showCut(data: Cut | null) {
    this.cutSurface?.traverse((o) => {
      if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments) (o.geometry.dispose(), o.material.dispose());
    });
    this.cutSurface?.removeFromParent();
    this.cutSurface = null;
    this.cutPick?.removeFromParent(); // its geometry is the one above
    this.cutPick?.material.forEach((m) => m.dispose());
    this.cutPick = null;
    if (data) {
      const surface = new THREE.BufferGeometry();
      surface.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
      surface.setIndex(new THREE.BufferAttribute(data.indices, 1));
      const lines = new THREE.BufferGeometry();
      lines.setAttribute("position", new THREE.BufferAttribute(data.segments, 3));
      this.cutSurface = new THREE.Group().add(
        new THREE.Mesh(surface, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 })),
        new THREE.LineSegments(lines, new THREE.LineBasicMaterial()),
      );
      this.cutSurface.position.set(...data.layout.origin);
      this.scene.add(this.cutSurface);
      let start = 0;
      for (const [i, { triangles }] of data.layout.parts.entries()) {
        surface.addGroup(start, triangles * 3, i);
        start += triangles * 3;
      }
      this.cutPick = new THREE.Mesh(surface, data.layout.parts.map(({ id }) => pickMaterial(id)));
      this.cutPick.position.copy(this.cutSurface.position);
      this.pickScene.add(this.cutPick);
      this.putAll();
    }
    this.host.dataset.cut = data ? `${data.layout.triangleCount} ${data.layout.segmentCount}` : ""; // for browser tests
    this.paint();
  }

  setVisible(id: number, visible: boolean) {
    const part = this.parts.get(id);
    if (!part || part.shown === visible) return;
    part.shown = visible;
    this.cover(id);
  }

  private cover(id: number) {
    const part = this.parts.get(id);
    if (!part) return;
    const visible = part.shown && !this.covered.has(id);
    part.mesh.visible = part.pick.visible = visible;
    if (part.edges) part.edges.visible = visible;
    this.placeSelection(id);
    this.requestFrame();
  }

  setColor(id: number, color: string) {
    const part = this.parts.get(id);
    if (!part || part.color === color) return;
    part.color = color;
    this.paint();
  }

  private hover(id: number | null) {
    if (this.hovered === id) return;
    this.hovered = id;
    this.host.dataset.hovered = id === null ? "" : String(id); // for browser tests
    this.showCursor();
    this.paint();
  }

  select(id: number | null) {
    this.selected = id;
    this.paint();
  }

  /** The extent of everything visible: the size of the grid and of the clipping range. */
  setBounds(bounds: Bounds | null) {
    this.bounds = sphere(bounds) ?? new THREE.Sphere(new THREE.Vector3(), 100);
    this.raise();
    this.buildGrid();
    this.requestFrame();
  }

  /** Replaces what is drawn over the model. */
  mark(marks: Marks) {
    this.marked = marks;
    this.requestFrame();
  }

  /** Dimensions that are drawn until others replace them. */
  keep(lines: Line[]) {
    this.kept = lines;
    this.requestFrame();
  }

  /** Gives clicks and moves to a sketch, instead of the parts. */
  setBoard(board: Board | null) {
    this.board = board;
    if (!board) this.drawing = { paths: [], dots: [] };
    this.hover(null);
    this.showCursor();
    this.requestFrame();
  }

  /** Replaces what is drawn on the board. */
  sketch(drawing: Drawing) {
    this.drawing = drawing;
    this.requestFrame();
  }

  /** Looks straight at a plane, at the parts within the bounds or at its origin. */
  face({ origin, normal, xDir, yDir }: SketchPlane, bounds: Bounds | null) {
    const basis = new THREE.Matrix4().makeBasis(...([xDir, yDir, normal].map((v) => new THREE.Vector3(...v)) as [THREE.Vector3, THREE.Vector3, THREE.Vector3]));
    const { center, radius } = sphere(bounds) ?? new THREE.Sphere(new THREE.Vector3(...origin), Math.min(this.bounds.radius, 100));
    this.moveTo(new THREE.Quaternion().setFromRotationMatrix(basis), center, (radius / Math.sin(THREE.MathUtils.degToRad(FOV) / 2)) * 1.3);
  }

  /** The closed areas of a sketch, seen through everything; those that are chosen stand out. */
  showProfiles(shown: { sketch: Sketch; chosen: number[] } | null) {
    this.profiles?.traverse((o) => o instanceof THREE.Mesh && (o.geometry.dispose(), o.material.dispose()));
    this.profiles?.removeFromParent();
    this.profiles = null;
    if (shown) {
      this.profiles = new THREE.Group();
      for (const [i, { layout, positions, indices }] of shown.sketch.profiles.entries()) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
        geometry.setIndex(new THREE.BufferAttribute(indices, 1));
        const opacity = shown.chosen.includes(i) ? 0.55 : 0.15;
        const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, transparent: true, opacity, depthTest: false, depthWrite: false });
        const mesh = new THREE.Mesh(geometry, material);
        mesh.position.set(...layout.origin);
        mesh.renderOrder = 1;
        this.profiles.add(mesh);
      }
      this.scene.add(this.profiles);
    }
    this.host.dataset.profiles = shown ? `${shown.chosen.length} of ${shown.sketch.profiles.length}` : ""; // for browser tests
    this.paint();
  }

  /** A handle for a size of the feature that is being made. */
  showArrow(arrow: Arrow | null) {
    this.arrow = arrow;
    if (!arrow) this.pulled = null;
    this.requestFrame();
  }

  /** The arrow in the picture: its base and its end, which keeps some length where the size is small. */
  private arrowAt() {
    if (!this.arrow) return null;
    const base = new THREE.Vector3(...this.arrow.base);
    const way = new THREE.Vector3(...this.arrow.way);
    const [from, to] = [this.pixel(base), this.pixel(base.clone().addScaledVector(way, this.arrow.value))];
    return from && to && { base, way, from, to };
  }

  /** Hands a click on a label over. */
  private labelAt([x, y]: [number, number]): boolean {
    const found = this.labels.find((l) => x >= l.x && x <= l.x + l.width && y >= l.y && y <= l.y + LABEL);
    return !!found && this.board!.label(found.id);
  }

  /** Where the line of sight through a pixel meets the board, and the size of a pixel there. */
  private onBoard(at: [number, number]): [Vec2, number] | null {
    const { origin, direction } = this.sight(...at);
    if (this.orthographic) origin.addScaledVector(direction, this.parallel.near);
    const point = this.board && onPlane(this.board.plane, origin.toArray(), direction.toArray());
    return point && [point, this.perPixel(this.depthOf(new THREE.Vector3(...toWorld(this.board!.plane, point))))];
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
      sketch: color("--sketch"),
      selected: color("--selected"),
      region: color("--region"),
      edge: color("--edge"),
      cut: color("--cut"),
      gridMinor: color("--grid-minor"),
      gridMajor: color("--grid-major"),
    };
    probe.remove();
    this.buildGrid();
    this.paint();
  }

  private paint() {
    for (const [id, part] of [...this.parts, ...this.previews]) {
      const color = part.mesh.material.color;
      if (id === this.selected) color.copy(this.colors.selected);
      else if (part.color) color.set(part.color);
      else color.copy(part.glass ? this.colors.sketch : part.exact ? this.colors.body : this.colors.mesh);
      if (id === this.hovered && id !== this.selected) color.lerp(this.colors.selected, HOVER_TINT);
      if (part.edges) (part.edges.material as THREE.LineBasicMaterial).color.copy(this.colors.edge);
    }
    for (const { mesh } of this.selections.values()) mesh.material.color.copy(this.colors.region);
    this.profiles?.traverse((o) => o instanceof THREE.Mesh && o.material.color.copy(this.colors.selected));
    const [surface, lines] = (this.cutSurface?.children ?? []) as [THREE.Mesh, THREE.LineSegments] | [];
    if (surface) (surface.material as THREE.MeshBasicMaterial).color.copy(this.colors.cut);
    if (lines) (lines.material as THREE.LineBasicMaterial).color.copy(this.colors.edge);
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
    this.grid.visible = this.gridShown;
    this.scene.add(this.grid);
  }

  // --- camera -------------------------------------------------------------------------

  /** Fits the given bounds, or everything. `from` also turns the view: the direction from the model to the camera. */
  fit(bounds: Bounds | null = null, from?: Vec3) {
    const target = sphere(bounds) ?? this.bounds;
    const vertical = THREE.MathUtils.degToRad(FOV) / 2;
    const half = Math.min(vertical, Math.atan(Math.tan(vertical) * this.camera.aspect));
    const rotation = from ? facing(from) : (this.goal?.rotation ?? this.camera.quaternion);
    this.moveTo(rotation, target.center, (target.radius / Math.sin(half)) * 1.05);
  }

  /** The start view, or the standard view of a side, edge or corner of the ViewCube. */
  look(from: Vec3 = HOME) {
    this.fit(null, from);
  }

  /** Changes the projection and keeps the size of the model. */
  project(orthographic: boolean) {
    if (this.orthographic === orthographic) return;
    const { position, quaternion } = this.camera;
    if (orthographic) this.size = this.depth();
    else position.addScaledVector(forward(quaternion), this.toMiddle() - this.size);
    this.orthographic = orthographic;
    this.requestFrame();
  }

  navigate(navigation: Navigation, left: Move | null) {
    this.navigation = navigation;
    this.left = left;
    this.gridShown = navigation.grid;
    if (this.grid) this.grid.visible = this.gridShown;
    this.gizmo.hovered = null;
    this.brush = null;
    this.hover(null);
    this.showCursor();
    this.requestFrame();
  }

  private showCursor() {
    this.host.style.cursor = this.left ? "move" : this.stroke || this.board ? "crosshair" : this.hovered === null ? "" : "pointer";
  }

  /** Turns by quarter turns: `right` shows more of the model's right side, `up` more of its top. */
  turn(right: number, up: number) {
    const quarter = Math.PI / 2;
    // A second turn starts from where the first one ends.
    const { rotation, target, distance } = this.goal ?? this.aim();
    this.moveTo(this.turning(rotation, right * quarter, -up * quarter).multiply(rotation), target, distance);
  }

  /** A drag on the ViewCube, in pixels. */
  drag(dx: number, dy: number) {
    this.halt();
    this.orbit(dx, dy, this.bounds.center);
  }

  /** Distance to the middle of the model along the view; negative when it is behind the eye. */
  private toMiddle() {
    return this.bounds.center.clone().sub(this.camera.position).dot(forward(this.camera.quaternion));
  }

  private depth() {
    return Math.max(this.toMiddle(), this.bounds.radius * 0.1);
  }

  /** What the view turns about: the middle of the picture at the depth of the model. */
  private aim() {
    const rotation = this.camera.quaternion.clone();
    const depth = this.depth();
    const target = forward(rotation).multiplyScalar(depth).add(this.camera.position);
    return { rotation, target, depth, distance: this.orthographic ? this.size : depth };
  }

  private halt() {
    cancelAnimationFrame(this.animation);
    this.goal = null;
  }

  /** Swings the camera about the model instead of taking the straight way through it. */
  private moveTo(rotation: THREE.Quaternion, target: THREE.Vector3, distance: number) {
    if (this.path || this.gizmo.dragging || this.pulled !== null) return; // a stroke belongs to the view it began in
    this.halt();
    const { position, quaternion } = this.camera;
    const start = this.aim();
    const end = { rotation: rotation.clone(), target: target.clone(), distance };
    this.goal = end;
    this.focus = distance;
    const from = performance.now();
    const step = () => {
      const t = Math.min((performance.now() - from) / ANIMATION_MS, 1);
      const s = t * t * (3 - 2 * t);
      quaternion.slerpQuaternions(start.rotation, end.rotation, s);
      position
        .lerpVectors(start.target, end.target, s)
        .addScaledVector(forward(quaternion), -THREE.MathUtils.lerp(start.depth, distance, s));
      this.size = THREE.MathUtils.lerp(start.distance, distance, s);
      this.requestFrame();
      if (t < 1) this.animation = requestAnimationFrame(step);
      else this.goal = null;
    };
    step();
  }

  /** The rotation of the camera for a turn about the vertical and then up or down, in radians. */
  private turning(quaternion: THREE.Quaternion, yaw: number, pitch: number) {
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion);
    // Upside down, a drag to the right must still turn the model to the right.
    const upright = new THREE.Vector3(0, 1, 0).applyQuaternion(quaternion).z >= -1e-6 ? 1 : -1;
    return new THREE.Quaternion()
      .setFromAxisAngle(UP, yaw * upright)
      .multiply(new THREE.Quaternion().setFromAxisAngle(right, pitch));
  }

  private orbit(dx: number, dy: number, pivot: THREE.Vector3) {
    const { position, quaternion } = this.camera;
    const turn = this.turning(quaternion, -dx * ORBIT_PER_PIXEL, -dy * ORBIT_PER_PIXEL);
    position.sub(pivot).applyQuaternion(turn).add(pivot);
    quaternion.premultiply(turn).normalize();
    this.requestFrame();
  }

  private pan(dx: number, dy: number, pivot: THREE.Vector3) {
    const depth = pivot.clone().sub(this.camera.position).dot(forward(this.camera.quaternion));
    const perPixel = this.perPixel(depth);
    const move = new THREE.Vector3(-dx * perPixel, dy * perPixel, 0).applyQuaternion(this.camera.quaternion);
    this.camera.position.add(move);
    this.requestFrame();
  }

  /** The pivot stays where it is on the screen; a factor below 1 brings it nearer. */
  private zoom(factor: number, pivot: THREE.Vector3) {
    this.halt();
    this.camera.position.sub(pivot).multiplyScalar(factor).add(pivot);
    this.size *= factor;
    this.focus = Math.max(pivot.distanceTo(this.camera.position), 0.01);
    this.requestFrame();
  }

  // --- picking ------------------------------------------------------------------------

  /** Draws one pixel with the part and its distance, which costs one frame at most, however many
      triangles there are. */
  private drawPick(x: number, y: number) {
    const camera = this.clip();
    camera.setViewOffset(this.host.clientWidth, this.host.clientHeight, x, y, 1, 1);
    this.renderer.setRenderTarget(this.pickTarget);
    this.renderer.clear();
    this.renderer.render(this.pickScene, camera);
    this.renderer.setRenderTarget(null);
    camera.clearViewOffset();
  }

  /** The line of sight through a pixel. */
  private sight(x: number, y: number) {
    const { clientWidth: width, clientHeight: height } = this.host;
    const { position, quaternion } = this.camera;
    if (this.orthographic) {
      const scale = this.perPixel(this.size);
      const aside = new THREE.Vector3((x - width / 2) * scale, (height / 2 - y) * scale, 0).applyQuaternion(quaternion);
      return { origin: aside.add(position), direction: forward(quaternion) };
    }
    const direction = new THREE.Vector3((x / width) * 2 - 1, 1 - (y / height) * 2, 0.5).unproject(this.camera).sub(position);
    return { origin: position.clone(), direction: direction.normalize() };
  }

  /** The visible part and point under a pixel. */
  private pick(x: number, y: number): { part: number | null; point: THREE.Vector3 } {
    this.drawPick(x, y);
    const pixel = new Float32Array(4);
    this.renderer.readRenderTargetPixels(this.pickTarget, 0, 0, 1, 1, pixel);
    const [part = 0, depth = 0] = pixel;
    const { origin, direction } = this.sight(x, y);
    const nothing = this.orthographic ? this.depth() : this.focus;
    const along = part ? depth / direction.dot(forward(this.camera.quaternion)) : nothing;
    return { part: part || null, point: origin.addScaledVector(direction, along) };
  }

  private depthOf(point: THREE.Vector3) {
    return point.clone().sub(this.camera.position).dot(forward(this.camera.quaternion));
  }

  /** Where a point is in the picture; null when it is behind the eye. */
  private pixel(point: THREE.Vector3): [number, number] | null {
    const camera = this.orthographic ? this.parallel : this.camera;
    if (!this.orthographic && this.depthOf(point) <= camera.near) return null;
    const { x, y } = point.clone().project(camera);
    return [((x + 1) / 2) * this.host.clientWidth, ((1 - y) / 2) * this.host.clientHeight];
  }

  private ray(x: number, y: number, point: THREE.Vector3): Ray {
    const depth = this.depthOf(point);
    const tolerance = Math.max(SNAP_PIXELS * this.perPixel(depth), 1e-6);
    const { origin, direction } = this.sight(x, y);
    // A parallel view also shows what is beside and behind the eye.
    if (this.orthographic) origin.addScaledVector(direction, this.parallel.near);
    return { origin: origin.toArray(), direction: direction.toArray(), tolerance };
  }

  /** Millimetres that one pixel covers at a depth. */
  private perPixel(depth: number) {
    if (this.orthographic) depth = this.size;
    return (2 * depth * Math.tan(THREE.MathUtils.degToRad(FOV) / 2)) / this.host.clientHeight;
  }

  /** Follows the pointer without ever waiting for the graphics card: one pick at a time, and the
      newest position next. */
  private readonly track = (() => {
    let next: [number, number] | null = null;
    let busy = false;
    const pixel = new Float32Array(4);
    const run = async () => {
      busy = true;
      while (next) {
        const [x, y] = next;
        next = null;
        // Which part it is, the coarse mesh tells as well. A click asks the full one.
        if (this.software) this.lightly(() => this.drawPick(x, y));
        else this.drawPick(x, y);
        await this.renderer.readRenderTargetPixelsAsync(this.pickTarget, 0, 0, 1, 1, pixel).catch(() => pixel.fill(0));
        if (this.stop.signal.aborted) return;
        if (!this.over) continue;
        if (this.left || this.board) continue; // the left button does not pick now
        if (!this.stroke) this.hover(pixel[0] || null);
        else if (this.stroke.kind === "brush") this.showBrush(x, y, pixel[0] ? pixel[1]! : null);
      }
      busy = false;
    };
    return (at: [number, number] | null) => {
      next = at;
      this.over = !!at;
      if (!at) this.hover(null);
      else if (!busy) void run();
    };
  })();
  /** The circle of the brush, as big as it paints at this depth. */
  private showBrush(x: number, y: number, depth: number | null) {
    this.brush = depth === null || !this.stroke ? null : { x, y, radius: this.stroke.radius / this.perPixel(depth) };
    this.drawMarks(this.clip());
  }
  private brush: { x: number; y: number; radius: number } | null = null;
  /** The stroke that is being drawn, in pixels. */
  private path: [number, number][] | null = null;

  /** Ends the stroke and hands it over, brush strokes with points close enough to leave no gaps. */
  private finishStroke() {
    const [stroke, path] = [this.stroke, this.path];
    this.path = null;
    this.drawMarks(this.clip());
    if (!stroke || !path || (stroke.kind === "lasso" && path.length < 3)) return;
    let points = path;
    if (stroke.kind === "brush") {
      const length = path.slice(1).reduce((sum, [x, y], i) => sum + Math.hypot(x - path[i]![0], y - path[i]![1]), 0);
      const step = Math.max((this.brush?.radius ?? 8) / 4, length / 2000, 1);
      points = [path[0]!];
      for (const [i, [x, y]] of path.slice(1).entries()) {
        const [fromX, fromY] = path[i]!;
        const count = Math.ceil(Math.hypot(x - fromX, y - fromY) / step);
        for (let k = 1; k <= count; ++k) points.push([fromX + ((x - fromX) * k) / count, fromY + ((y - fromY) * k) / count]);
      }
    }
    // Never more than the server takes.
    const every = Math.ceil(points.length / 4000);
    const { clientWidth: width, clientHeight: height } = this.host;
    stroke.done(points.filter((_, i) => i % every === 0).map(([x, y]) => [x / width, y / height]), this.camera3d());
  }

  /** The pointer is over the view and holds no button. */
  private over = false;

  private listen() {
    const element = this.renderer.domElement;
    const options = { signal: this.stop.signal };
    // three.js brings everything back but does not draw, and the canvas is empty.
    element.addEventListener("webglcontextrestored", () => this.resize(), options);
    type Drag = { button: number; x: number; y: number; pivot: THREE.Vector3 | null; move: Move | null };
    let drag: Drag | null = null;
    /** The left button is drawing on the board. */
    let drawn = false;
    /** It holds something of the drawing, and has moved it. */
    let held: "still" | "moved" | null = null;
    const board = (what: "move" | "click" | "drop", at: [number, number]) => {
      const found = this.onBoard(at);
      if (found) this.board![what](...found);
      else if (what === "drop") this.board!.drop(null, 0);
    };
    const letGo = () => {
      if (held) this.board?.drop(null, 0);
      held = null;
    };
    /** Two fingers: their middle and distance, and the point between them. */
    let pinch: { x: number; y: number; apart: number; pivot: THREE.Vector3 } | null = null;
    const fingers = new Map<number, [number, number]>();
    const between = () => {
      const [[ax, ay], [bx, by]] = [...fingers.values()] as [[number, number], [number, number]];
      return { x: (ax + bx) / 2, y: (ay + by) / 2, apart: Math.max(Math.hypot(ax - bx, ay - by), 1) };
    };
    let wheel: { x: number; y: number; time: number; pivot: THREE.Vector3 } | null = null;
    const at = (e: MouseEvent): [number, number] => {
      const box = element.getBoundingClientRect();
      return [e.clientX - box.left, e.clientY - box.top];
    };

    element.addEventListener("contextmenu", (e) => e.preventDefault(), options);
    element.addEventListener(
      "pointerdown",
      (e) => {
        const touch = e.pointerType === "touch";
        if (touch) {
          fingers.set(e.pointerId, at(e));
          if (fingers.size === 2) {
            const { x, y, apart } = between();
            this.halt();
            pinch = { x, y, apart, pivot: this.pick(x, y).point };
            drag = null;
            this.release();
            letGo();
            this.path = null;
            this.pulled = null;
            this.gizmo.end();
          }
        }
        if (drag || fingers.size > 1) return;
        element.setPointerCapture(e.pointerId);
        this.track(null);
        const left = e.button === 0 && !this.left; // for tools
        drawn = false;
        const on = left && this.board && !this.board.open() ? this.onBoard(at(e)) : null;
        held = on && this.board!.grab(on[0], on[1] * (touch ? 22 : 10)) ? "still" : null;
        const arrow = left && this.arrowAt();
        if (arrow && toSegment(at(e), arrow.from, arrow.to) <= (touch ? 22 : 9)) {
          this.halt();
          this.pulled = this.arrow!.value - (alongLine(this.sight(...at(e)), arrow.base, arrow.way) ?? this.arrow!.value);
        }
        if (left && this.moving?.handles) {
          const middle = this.middle();
          const handle = this.gizmo.handleAt(middle, at(e), touch ? 22 : 9);
          if (handle) {
            this.halt();
            this.gizmo.begin(handle, middle, this.moving.at, at(e));
          }
        }
        drag = { button: e.button, x: e.clientX, y: e.clientY, pivot: null, move: touch ? (this.left ?? "orbit") : null };
        if (left && this.stroke && this.stroke.kind !== "click") {
          this.halt(); // the whole path is seen from one place
          const start = at(e);
          this.path = [start];
          if (this.stroke.kind === "brush") {
            const { part, point } = this.pick(...start);
            const depth = point.sub(this.camera.position).dot(forward(this.camera.quaternion));
            this.showBrush(...start, part === null ? null : depth);
          }
        }
        if (e.button === 1) e.preventDefault(); // no autoscroll
      },
      options,
    );
    element.addEventListener(
      "pointermove",
      (e) => {
        if (fingers.has(e.pointerId)) fingers.set(e.pointerId, at(e));
        if (drag && e.pointerType === "mouse" && !e.buttons) cancel(e);
        if (pinch && fingers.size === 2) {
          const now = between();
          this.zoom(pinch.apart / now.apart, pinch.pivot);
          this.pan(now.x - pinch.x, now.y - pinch.y, pinch.pivot);
          Object.assign(pinch, now);
          return;
        }
        if (drag && this.gizmo.dragging) {
          if (this.moving) this.onPlace(this.gizmo.drag(at(e), e.shiftKey));
          return;
        }
        if (drag && this.pulled !== null) {
          const arrow = this.arrowAt();
          const along = arrow && alongLine(this.sight(...at(e)), arrow.base, arrow.way);
          if (along !== null) this.arrow!.drag(Math.round((along + this.pulled) * 1e4) / 1e4);
          return;
        }
        if (drag && held) {
          if (held === "still" && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) return;
          held = "moved";
          return board("move", at(e));
        }
        if (this.board && !this.board.open() && e.pointerType !== "touch" && (!drag || drawn)) return board("move", at(e));
        if (!drag && this.arrow && !this.left && e.pointerType !== "touch") {
          const arrow = this.arrowAt();
          if (arrow && toSegment(at(e), arrow.from, arrow.to) <= 9) {
            this.track(null);
            this.host.style.cursor = "grab";
            return;
          }
          this.showCursor();
        }
        if (!drag && e.pointerType !== "touch" && this.moving?.handles && !this.left) {
          const over = this.gizmo.handleAt(this.middle(), at(e));
          if (over !== this.gizmo.hovered) this.requestFrame();
          this.gizmo.hovered = over;
          if (over) {
            this.track(null);
            this.host.style.cursor = "grab";
            return;
          }
          this.showCursor();
        }
        if (!drag) return e.pointerType === "touch" ? undefined : this.track(at(e));
        if (this.path) {
          const [x, y] = at(e);
          this.path.push([x, y]);
          if (this.brush) Object.assign(this.brush, { x, y });
          return this.drawMarks(this.clip());
        }
        const dx = e.clientX - drag.x;
        const dy = e.clientY - drag.y;
        if (!drag.pivot) {
          if (Math.hypot(dx, dy) < 4) return;
          if (this.board?.drags() && drag.button === 0 && !drag.move && !this.left) {
            if (Math.hypot(dx, dy) < 8) return;
            const [x, y] = at(e);
            board("click", [x - dx, y - dy]);
            drawn = true;
            return board("move", at(e));
          }
          drag.move ??= dragMove(this.navigation.scheme, drag.button, e, this.left);
          // Only now: a click must not stop the camera half way to a view.
          if (drag.move) this.halt();
          const [x, y] = at(e);
          drag.pivot = this.pick(x - dx, y - dy).point;
          this.holding = true;
        }
        drag.x = e.clientX;
        drag.y = e.clientY;
        const { reverseOrbit, reverseZoom } = this.navigation;
        if (drag.move === "orbit") this.orbit(reverseOrbit ? -dx : dx, reverseOrbit ? -dy : dy, drag.pivot);
        else if (drag.move === "pan") this.pan(dx, dy, drag.pivot);
        else if (drag.move === "zoom") this.zoom(ZOOM_PER_PIXEL ** (reverseZoom ? -dy : dy), drag.pivot);
      },
      options,
    );
    element.addEventListener(
      "pointerup",
      (e) => {
        fingers.delete(e.pointerId);
        // The finger that stays does nothing until it is lifted too: it would turn the view by accident.
        if (!fingers.size) pinch = null;
        // A mouse tells only that its last button was released, and that may be another one.
        if (drag && drag.button !== e.button && e.pointerType === "mouse") return cancel(e);
        if (drag?.button !== e.button) return;
        const { pivot } = drag;
        drag = null;
        this.release();
        if (this.gizmo.dragging) {
          this.gizmo.end();
          return this.requestFrame();
        }
        if (this.pulled !== null) {
          this.pulled = null;
          return this.requestFrame();
        }
        if (this.board && held === "moved") {
          held = null;
          return board("drop", at(e));
        }
        letGo();
        if (this.board && !this.board.open()) {
          // Whatever has moved the view draws nothing.
          if (e.button === 0 && (drawn || !pivot) && !this.labelAt(at(e))) board("click", at(e));
          drawn = false;
          return;
        }
        if (this.path) return this.finishStroke();
        if (e.button === 0 && !pivot && this.stroke?.kind === "click") {
          this.path = [at(e)];
          return this.finishStroke();
        }
        if (e.button === 0 && this.stroke) return;
        if (pivot || e.button === 1) return;
        const { part, point } = this.pick(...at(e));
        if (e.button === 0 && this.onPoint) return this.onPoint(this.ray(...at(e), point), part);
        if (e.button === 0) this.onPick(part);
        else if (part !== null) this.onMenu(part, e.clientX, e.clientY);
      },
      options,
    );
    const cancel = (e: PointerEvent) => {
      fingers.delete(e.pointerId);
      if (!fingers.size) pinch = null;
      drag = null;
      this.release();
      letGo();
      this.path = null;
      this.pulled = null;
      this.gizmo.end();
      this.requestFrame();
    };
    const leave = () => {
      this.track(null);
      if (this.path || !this.brush) return;
      this.brush = null;
      this.drawMarks(this.clip());
    };
    element.addEventListener("pointercancel", cancel, options);
    element.addEventListener("pointerleave", leave, options);
    element.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        if (this.path || this.gizmo.dragging) return;
        const [x, y] = at(e);
        // One pick per gesture: the point under the pointer stays where it is while zooming.
        const same = wheel && Math.hypot(wheel.x - x, wheel.y - y) < 4 && e.timeStamp - wheel.time < 400;
        if (!same || !wheel) wheel = { x, y, time: 0, pivot: this.pick(x, y).point };
        wheel.time = e.timeStamp;
        const pixels = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 40 : e.deltaY;
        const reversed = this.navigation.reverseZoom && !e.ctrlKey ? -1 : 1; // two fingers always hold what is under them
        this.zoom(1.0015 ** (e.ctrlKey ? pixels * 8 : pixels * 1.2 * reversed), wheel.pivot); // ctrlKey: trackpad pinch
      },
      { ...options, passive: false },
    );
    element.addEventListener("dblclick", (e) => this.onPoint || this.stroke || this.board || this.gizmo.hovered || this.fitPicked(this.pick(...at(e)).part), options);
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
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); // another one after a zoom of the browser
    this.renderer.setSize(width, height);
    this.camera.aspect = width / height;
    this.draw(); // now, or the resized canvas is empty for one frame
  }

  /** The camera to draw with. Its range follows the model, so depth stays precise for a bolt and for a car. */
  private clip(): THREE.PerspectiveCamera | THREE.OrthographicCamera {
    const depth = this.toMiddle();
    const { at } = this.moving ?? {};
    const moved = at ? Math.hypot(...at.translate) + this.bounds.radius * at.scale : 0;
    let reach = Math.max(this.bounds.radius * 4, moved * 1.5); // the grid, and a part that is being moved away
    for (const { mesh } of this.previews.values()) {
      const { center, radius } = mesh.geometry.boundingSphere!;
      reach = Math.max(reach, center.clone().add(mesh.position).distanceTo(this.bounds.center) + radius);
    }
    this.camera.far = Math.max(depth + reach, 1);
    this.camera.near = Math.max((depth - reach) * 0.98, this.camera.far * 1e-4);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    if (!this.orthographic) return this.camera;
    const { clientWidth: width, clientHeight: height } = this.host;
    const scale = this.perPixel(this.size) / 2;
    const [right, top] = [width * scale, height * scale];
    Object.assign(this.parallel, { left: -right, right, top, bottom: -top, near: depth - reach, far: depth + reach });
    this.parallel.position.copy(this.camera.position);
    this.parallel.quaternion.copy(this.camera.quaternion);
    this.parallel.updateProjectionMatrix();
    this.parallel.updateMatrixWorld();
    return this.parallel;
  }

  /** The drag that moved the view is over: the full picture comes. */
  private release() {
    if (!this.holding) return;
    this.holding = false;
    this.requestFrame();
  }

  private requestFrame() {
    cancelAnimationFrame(this.frame);
    if (this.stop.signal.aborted) return; // disposing removes the parts, which would draw once more
    this.frame = requestAnimationFrame(() => this.draw());
  }

  /** In front of the model and always the same size, so a measurement inside a part stays readable. */
  private drawMarks(camera: THREE.Camera & { near: number }) {
    const { points, line } = this.marked;
    // A part on the move takes its dimensions along only once the server has measured them again.
    const kept = !this.moving || isStill(this.moving.at) ? this.kept : [];
    if (!points.length && !line && !kept.length && !this.moving && !this.board && !this.arrow && !this.path && !this.brush && !this.marks.childElementCount) return;
    const { clientWidth: width, clientHeight: height } = this.host;
    const seen = (p: Vec3) => new THREE.Vector3(...p).applyMatrix4(camera.matrixWorldInverse);
    const pixel = (p: THREE.Vector3) => {
      const { x, y } = p.clone().applyMatrix4(camera.projectionMatrix);
      return [((x + 1) / 2) * width, ((1 - y) / 2) * height] as const;
    };
    const limit = -camera.near;
    const shapes: SVGElement[] = [];
    if (this.path) {
      const drawn = shape(this.brush ? "polyline" : "polygon", this.brush ? { "stroke-width": this.brush.radius * 2 } : {});
      drawn.setAttribute("points", this.path.concat(this.path.slice(-1)).map((p) => p.join()).join(" "));
      if (this.brush || this.stroke?.kind === "lasso") shapes.push(drawn);
    }
    if (this.brush) shapes.push(shape("circle", { cx: this.brush.x, cy: this.brush.y, r: this.brush.radius }));
    if (this.brush) shapes.at(-1)!.classList.add("brush");
    if (this.board) {
      const { plane } = this.board;
      const place = (p: Vec2) => {
        const at = seen(toWorld(plane, p));
        return at.z <= limit ? pixel(at) : null;
      };
      // In the dark theme a light curve on a light model needs an edge; all of them are below all curves.
      for (const below of [true, false]) for (const { points, kind } of this.drawing.paths) {
        if (below && kind.startsWith("axis")) continue;
        const drawn = shape("polyline", {});
        // What is behind the eye is left out.
        drawn.setAttribute("points", points.flatMap((p) => place(p)?.map((v) => v.toFixed(1)).join() ?? []).join(" "));
        drawn.setAttribute("class", below ? "casing" : `curve ${kind}`);
        shapes.push(drawn);
      }
      for (const { at, kind } of this.drawing.dots) {
        const [cx, cy] = place(at) ?? [];
        if (cx === undefined || cy === undefined) continue;
        shapes.push(shape("circle", { cx, cy, r: kind === "snapped" ? 6 : 3 }));
        shapes.at(-1)!.setAttribute("class", `on-board ${kind}`);
      }
      this.labels = [];
      const beside = new Map<string, number>();
      for (const { at, text, id, kind } of this.drawing.labels ?? []) {
        const [px, py] = place(at) ?? [];
        if (px === undefined || py === undefined) continue;
        const spot = `${Math.round(px / 6)} ${Math.round(py / 6)}`;
        const x = px + 6 + (beside.get(spot) ?? 0);
        const [y, width] = [py - LABEL - 4, text.length * 7 + 8];
        beside.set(spot, x + width + 2 - px - 6);
        this.labels.push({ id, x, y, width });
        const group = shape("g", {});
        group.setAttribute("class", `label ${kind}`);
        group.append(shape("rect", { x, y, width, height: LABEL, rx: 3 }), shape("text", { x: x + width / 2, y: y + 12 }, text));
        shapes.push(group);
      }
      const { said } = this.drawing;
      const [x, y] = (said && place(said.at)) ?? [];
      if (x !== undefined && y !== undefined) {
        shapes.push(shape("text", { x: x + 14, y: y - 14 }, said!.text));
        shapes.at(-1)!.classList.add("said");
      }
      const [ox, oy] = place([0, 0]) ?? [NaN, NaN];
      const mm = this.perPixel(this.depthOf(new THREE.Vector3(...plane.origin)));
      this.host.dataset.board = [ox, oy, mm].map((v) => v.toFixed(5)).join(" "); // for browser tests
    }
    const arrow = this.arrowAt();
    if (arrow) {
      const [[x1, y1], [x2, y2]] = [arrow.from, arrow.to];
      const length = Math.hypot(x2 - x1, y2 - y1);
      const [ux, uy] = length > 1e-3 ? [(x2 - x1) / length, (y2 - y1) / length] : [0, -1];
      const head = shape("polygon", {});
      const corner = (far: number, side: number) => `${(x2 - ux * far - uy * side).toFixed(1)},${(y2 - uy * far + ux * side).toFixed(1)}`;
      head.setAttribute("points", [corner(-8, 0), corner(6, 8), corner(6, -8)].join(" "));
      const group = shape("g", {});
      group.setAttribute("class", this.pulled === null ? "size" : "size lit");
      group.append(shape("line", { x1, y1, x2, y2 }), head);
      shapes.push(group);
    }
    const draw = (line: Line, name = "") => {
      const ends = [seen(line.from), seen(line.to)] as const;
      const [a, b] = ends;
      if (a.z <= limit || b.z <= limit) {
        // The end behind the eye moves along the line to where the view begins.
        for (const [end, other] of [[a, b], [b, a]] as const)
          if (end.z > limit) end.lerp(other, (end.z - limit) / (end.z - other.z));
        const [[x1, y1], [x2, y2]] = [pixel(a), pixel(b)];
        const drawn = [shape("line", { x1, y1, x2, y2 }), shape("text", { x: (x1 + x2) / 2, y: (y1 + y2) / 2 - 8 }, line.text)];
        if (name) for (const s of drawn) s.classList.add(name);
        shapes.push(...drawn);
      }
    };
    for (const l of kept) draw(l, "kept");
    if (line) draw(line);
    for (const p of [...kept.flatMap(({ from, to }) => [from, to]), ...points].map(seen))
      if (p.z <= limit) shapes.push(shape("circle", { cx: pixel(p)[0], cy: pixel(p)[1], r: 4 }));
    if (this.moving?.handles) shapes.push(...this.gizmo.shapes(this.middle()));
    this.marks.replaceChildren(...shapes);
  }

  /** Does something with the coarse meshes in place of the full ones. */
  private lightly(act: () => void) {
    const parts = [...this.parts.values()].filter((p) => p.light);
    const full = parts.map((p) => p.mesh.geometry);
    for (const { mesh, pick, light } of parts) mesh.geometry = pick.geometry = light!.geometry;
    act();
    parts.forEach(({ mesh, pick }, i) => { mesh.geometry = pick.geometry = full[i]!; });
  }

  /** Whether the view moves and must not wait for every triangle. The next still picture has them all. */
  private hurried(looks: string) {
    if (!this.software || ![...this.parts.values()].some((p) => p.light && p.mesh.visible)) return false;
    const moved = looks !== this.host.dataset.camera;
    if (!moved && !this.holding) return false;
    clearTimeout(this.rest);
    if (!this.holding) this.rest = window.setTimeout(() => this.requestFrame(), 250);
    return true;
  }

  private draw() {
    const camera = this.clip();
    const looks = [...this.camera.position.toArray(), ...this.camera.quaternion.toArray()].map((v) => v.toFixed(4)).join(" ");
    const hurried = this.hurried(looks);
    const render = () => this.renderer.render(this.scene, camera);
    if (hurried) this.lightly(render);
    else render();
    this.onFrame(this.camera.quaternion);
    this.drawMarks(camera);
    // For browser tests, which have no other way to see what the camera and the scene are.
    let triangles = 0;
    for (const p of [...this.parts.values(), ...this.previews.values()]) if (p.mesh.visible) triangles += p.triangles;
    this.host.dataset.triangles = String(triangles);
    this.host.dataset.hurried = String(hurried);
    let area = 0;
    for (const s of this.selections.values()) if (s.mesh.visible) area += s.triangles;
    this.host.dataset.area = String(area);
    this.host.dataset.scale = this.perPixel(this.toMiddle()).toFixed(5);
    this.host.dataset.camera = looks;
  }
}

const SVG = "http://www.w3.org/2000/svg";

function shape(name: string, attributes: Record<string, number>, text = "") {
  const element = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value.toFixed(1));
  element.textContent = text;
  return element;
}

/** Whether the processor draws instead of a graphics card. Smooth edges make it several times slower there. */
function drawnBySoftware() {
  const gl = document.createElement("canvas").getContext("webgl2");
  const names = gl?.getExtension("WEBGL_debug_renderer_info");
  const name = gl && names ? String(gl.getParameter(names.UNMASKED_RENDERER_WEBGL)) : "";
  gl?.getExtension("WEBGL_lose_context")?.loseContext(); // a page has only a few
  return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
}

/** What a part is drawn with. `geometry` can bring more attributes. */
function surface({ layout, positions, indices }: Mesh, geometry = new THREE.BufferGeometry()) {
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  const flat = !layout.exact && layout.sourceTriangles <= FLAT_LIMIT;
  if (layout.exact) geometry = toCreasedNormals(geometry, Math.PI / 6);
  else if (!flat) geometry.computeVertexNormals();
  // Scans are open surfaces, so both sides are drawn.
  return { geometry, material: new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, flatShading: flat }) };
}

/** The rotation of a camera that looks at the model from a direction, upright. */
function facing(from: Vec3) {
  const direction = new THREE.Vector3(...from);
  const pole = Math.hypot(from[0], from[1]) < 1e-6;
  const up = pole ? new THREE.Vector3(0, Math.sign(from[2]), 0) : UP; // Top: the front is below
  const matrix = new THREE.Matrix4().lookAt(direction, new THREE.Vector3(), up);
  return new THREE.Quaternion().setFromRotationMatrix(matrix);
}

const forward = (rotation: THREE.Quaternion) => new THREE.Vector3(0, 0, -1).applyQuaternion(rotation);

function sphere(bounds: Bounds | null) {
  if (!bounds) return null;
  const box = new THREE.Box3(new THREE.Vector3(...bounds.min), new THREE.Vector3(...bounds.max));
  const result = box.getBoundingSphere(new THREE.Sphere());
  result.radius = Math.max(result.radius, 0.1);
  return result;
}

/** The mean length of an edge, from a sample. */
function edgeLength({ positions, indices }: Mesh) {
  const step = 3 * Math.max(1, Math.floor(indices.length / 3 / 2000));
  const corner = (i: number) => new THREE.Vector3().fromArray(positions, indices[i]! * 3);
  let [sum, count] = [0, 0];
  for (let i = 0; i < indices.length; i += step, ++count) sum += corner(i).distanceTo(corner(i + 1));
  return count ? sum / count : 0;
}

/** Drawn where it is, but `by` mm nearer to the eye: a reduced surface below can lie in front of the original one. */
function lift<M extends THREE.Material>(material: M, by: { value: number }) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.lift = by;
    shader.vertexShader = `uniform float lift;\n${shader.vertexShader}`.replace(
      "#include <project_vertex>",
      `#include <project_vertex>
      vec4 lifted = projectionMatrix * vec4(mvPosition.xy, mvPosition.z + lift, 1.0);
      gl_Position.z = lifted.z / lifted.w * gl_Position.w;`,
    );
  };
  return material;
}

const regionMaterial = (by: { value: number }) =>
  lift(new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }), by);

const pickMaterial = (id: number) =>
  new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    clipping: true,
    uniforms: { part: { value: id } },
    vertexShader: `varying float depth;
      #include <clipping_planes_pars_vertex>
      void main() {
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        depth = -mvPosition.z;
        gl_Position = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
      }`,
    fragmentShader: `uniform float part; varying float depth;
      #include <clipping_planes_pars_fragment>
      void main() {
        #include <clipping_planes_fragment>
        gl_FragColor = vec4(part, depth, 0.0, 1.0); }`,
  });
