// SPDX-License-Identifier: GPL-3.0-or-later
// The handles of the Move tool, as in the desktop application (TransformGizmo.qml): arrows move along an
// axis, rings turn about it, the square in the middle scales evenly. With Shift they snap to whole
// millimetres, 15 degrees and 5 percent.
import * as THREE from "three";
import type { Vec3 } from "./api";
import type { Placement } from "./placement";

export type Handle = `${"move" | "turn"}-${"x" | "y" | "z"}` | "scale";
type Point = readonly [number, number];

/** How the view shows the world. */
export type Eye = {
  pixel: (p: THREE.Vector3) => Point | null;
  /** Millimetres that a pixel covers at a point. */
  scaleAt: (p: THREE.Vector3) => number;
  sight: (x: number, y: number) => { origin: THREE.Vector3; direction: THREE.Vector3 };
};

const ARROW = 110; // pixels
const RING = 0.72 * ARROW;
const AXES = ["x", "y", "z"] as const;
const unit = (i: number) => new THREE.Vector3().setComponent(i % 3, 1);

export function toSegment([x, y]: Point, [ax, ay]: Point, [bx, by]: Point) {
  const [dx, dy] = [bx - ax, by - ay];
  const along = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - ax - along * dx, y - ay - along * dy);
}

/** Where a line passes the line of sight, in mm from `center`; null when it points at the eye. */
export function alongLine({ origin, direction }: ReturnType<Eye["sight"]>, center: THREE.Vector3, line: THREE.Vector3) {
  const from = center.clone().sub(origin);
  const slant = direction.dot(line);
  const spread = 1 - slant * slant;
  return spread < 1e-4 ? null : (slant * direction.dot(from) - from.dot(line)) / spread;
}

export class Gizmo {
  hovered: Handle | null = null;
  /** The drag that is going on: from where, and how far it has turned. */
  private grab: {
    handle: Handle; axis: number; start: Placement; x: number; y: number;
    center: THREE.Vector3; along: number; angle: number; turned: number;
    /** Of a ring that is seen from its side: where it runs in the picture, and pixels per radian. */
    tangent: { x: number; y: number; radius: number } | null;
  } | null = null;
  private said = "";
  private pointer: Point = [0, 0];

  constructor(private readonly eye: Eye) {}

  get dragging() {
    return this.grab !== null;
  }

  private layout(center: THREE.Vector3) {
    const middle = this.eye.pixel(center);
    if (!middle) return null;
    const mm = this.eye.scaleAt(center);
    const ends = AXES.map((_, i) => this.eye.pixel(unit(i).multiplyScalar(ARROW * mm).add(center)) ?? middle);
    const rings = AXES.map((_, i) =>
      Array.from({ length: 65 }, (_, k) => this.eye.pixel(this.onRing(center, mm, i, (k / 32) * Math.PI)) ?? middle));
    return { middle, ends, rings };
  }

  private onRing(center: THREE.Vector3, mm: number, axis: number, angle: number) {
    return new THREE.Vector3()
      .addScaledVector(unit(axis + 1), Math.cos(angle))
      .addScaledVector(unit(axis + 2), Math.sin(angle))
      .multiplyScalar(RING * mm)
      .add(center);
  }

  /** `reach` is how many pixels beside a handle still count: more for a finger. */
  handleAt(center: THREE.Vector3, at: Point, reach = 9): Handle | null {
    const seen = this.layout(center);
    if (!seen) return null;
    const { middle, ends, rings } = seen;
    if (Math.max(Math.abs(at[0] - middle[0]), Math.abs(at[1] - middle[1])) <= reach) return "scale";
    let best: { handle: Handle; far: number } | null = null;
    const offer = (handle: Handle, far: number, limit: number) => {
      if (far < limit && (!best || far < best.far)) best = { handle, far };
    };
    ends.forEach((end, i) => {
      if (Math.hypot(end[0] - middle[0], end[1] - middle[1]) > 12) offer(`move-${AXES[i]!}`, toSegment(at, middle, end), reach);
    });
    if (best) return (best as { handle: Handle }).handle;
    rings.forEach((ring, i) => {
      for (let k = 1; k < ring.length; ++k) offer(`turn-${AXES[i]!}`, toSegment(at, ring[k - 1]!, ring[k]!), reach - 2);
    });
    return best && (best as { handle: Handle }).handle;
  }

  begin(handle: Handle, center: THREE.Vector3, start: Placement, at: Point) {
    const axis = Math.max(0, AXES.findIndex((a) => handle.endsWith(`-${a}`)));
    this.pointer = at;
    this.said = "";
    this.grab = { handle, axis, start, x: at[0], y: at[1], center: center.clone(), along: 0, angle: 0, turned: 0, tangent: null };
    if (handle.startsWith("move")) this.grab.along = this.alongAxis(at) ?? 0;
    if (!handle.startsWith("turn")) return;
    const { direction } = this.eye.sight(...at);
    if (Math.abs(direction.getComponent(axis)) >= 0.25) this.grab.angle = this.angleAt(at) ?? 0;
    else this.grab.tangent = this.tangentAt(center, axis, at);
  }

  end() {
    this.grab = null;
  }

  private alongAxis(at: Point) {
    return alongLine(this.eye.sight(...at), this.grab!.center, unit(this.grab!.axis));
  }

  /** The angle on the plane of the ring. */
  private angleAt(at: Point) {
    const { axis, center } = this.grab!;
    const { origin, direction } = this.eye.sight(...at);
    const slope = direction.getComponent(axis);
    if (Math.abs(slope) < 0.05) return null;
    const hit = origin.clone().addScaledVector(direction, center.clone().sub(origin).getComponent(axis) / slope).sub(center);
    return Math.atan2(hit.dot(unit(axis + 2)), hit.dot(unit(axis + 1)));
  }

  /** How the near side of a ring runs in the picture where it was grabbed. */
  private tangentAt(center: THREE.Vector3, axis: number, [x, y]: Point) {
    const mm = this.eye.scaleAt(center);
    const { direction } = this.eye.sight(x, y);
    let best = { angle: 0, far: Infinity };
    for (let k = 0; k < 256; ++k) {
      const angle = (k / 128) * Math.PI;
      const point = this.onRing(center, mm, axis, angle);
      const seen = this.eye.pixel(point);
      if (!seen || point.sub(center).dot(direction) > 0) continue;
      const far = Math.hypot(seen[0] - x, seen[1] - y);
      if (far < best.far) best = { angle, far };
    }
    const [a, b] = [-1e-3, 1e-3].map((d) => this.eye.pixel(this.onRing(center, mm, axis, best.angle + d)) ?? [x, y]) as [Point, Point];
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    const length = Math.hypot(dx, dy) || 1;
    return { x: dx / length, y: dy / length, radius: Math.max(length / 2e-3, RING / 3) };
  }

  drag(at: Point, snap: boolean): Placement {
    const grab = this.grab!;
    const { handle, axis, start } = grab;
    this.pointer = at;
    const signed = (value: number, digits: number, what: string) => `${value >= 0 ? "+" : ""}${value.toFixed(digits)}${what}`;
    if (handle === "scale") {
      const factor = Math.exp(0.005 * (at[0] - grab.x - (at[1] - grab.y)));
      const scale = Math.min(1e6, Math.max(1e-6, snap ? Math.max(0.05, Math.round(start.scale * factor * 20) / 20) : start.scale * factor));
      this.said = `${(scale * 100).toFixed(0)} %`;
      return { ...start, scale };
    }
    if (handle.startsWith("move")) {
      const now = this.alongAxis(at);
      const far = now === null ? 0 : now - grab.along;
      const moved = snap ? Math.round(far) : far;
      this.said = signed(moved, snap ? 0 : 2, " mm");
      return { ...start, translate: start.translate.map((v, i) => (i === axis ? v + moved : v)) as Vec3 };
    }
    if (grab.tangent) {
      const { x, y, radius } = grab.tangent;
      grab.turned = ((at[0] - grab.x) * x + (at[1] - grab.y) * y) / radius;
    } else {
      const angle = this.angleAt(at) ?? grab.angle;
      // The short way round, so a drag around the ring goes on past half a turn.
      grab.turned += Math.atan2(Math.sin(angle - grab.angle), Math.cos(angle - grab.angle));
      grab.angle = angle;
    }
    const degrees = THREE.MathUtils.radToDeg(grab.turned);
    const turned = snap ? Math.round(degrees / 15) * 15 : degrees;
    this.said = signed(turned, snap ? 0 : 1, "°");
    const turn = new THREE.Quaternion().setFromAxisAngle(unit(axis), THREE.MathUtils.degToRad(turned));
    return { ...start, rotation: turn.multiply(start.rotation).normalize() };
  }

  shapes(center: THREE.Vector3): SVGElement[] {
    const seen = this.layout(center);
    if (!seen) return [];
    const { middle, ends, rings } = seen;
    const lit = this.grab?.handle ?? this.hovered;
    const group = (handle: Handle, ...shapes: SVGElement[]) => {
      const g = svg("g", { "data-handle": handle, class: `handle ${handle.slice(-1)}${lit === handle ? " lit" : ""}` });
      g.append(...shapes);
      return g;
    };
    const text = (points: readonly Point[]) => points.map((p) => p.map((v) => v.toFixed(1)).join()).join(" ");
    const all = rings.map((ring, i) => group(`turn-${AXES[i]!}`, svg("polyline", { points: text(ring) })));
    ends.forEach((end, i) => {
      const [dx, dy] = [end[0] - middle[0], end[1] - middle[1]];
      const length = Math.hypot(dx, dy);
      if (length <= 12) return; // it points at the eye
      const [ux, uy] = [dx / length, dy / length];
      const back = (far: number, side: number): Point => [end[0] - ux * far - uy * side, end[1] - uy * far + ux * side];
      const [x1, y1] = middle;
      const [x2, y2] = back(12, 0);
      const name = svg("text", { x: end[0] + ux * 12, y: end[1] + uy * 12 + 4 });
      name.textContent = AXES[i]!.toUpperCase();
      all.push(group(`move-${AXES[i]!}`, svg("line", { x1, y1, x2, y2 }), svg("polygon", { points: text([end, back(16, 7), back(16, -7)]) }), name));
    });
    all.push(group("scale", svg("rect", { x: middle[0] - 7, y: middle[1] - 7, width: 14, height: 14 })));
    if (this.grab && this.said) {
      const said = svg("text", { x: this.pointer[0] + 14, y: this.pointer[1] - 14, class: "said" });
      said.textContent = this.said;
      all.push(said);
    }
    return all;
  }
}

function svg(name: string, attributes: Record<string, string | number>) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, typeof value === "number" ? value.toFixed(1) : value);
  return element;
}
