// SPDX-License-Identifier: GPL-3.0-or-later
// Drawing in the plane of a sketch, by the rules of the desktop application (SketchOverlay.qml): what the clicks
// of a tool make, what it looks like until the engine has it, and what a click snaps to.
import type { Curve, Mesh, MeshLayout, Value, Vec3 } from "./api";
import type { Kept } from "./constrain";

export type Vec2 = [number, number];
export type SketchPlane = { origin: Vec3; normal: Vec3; xDir: Vec3; yDir: Vec3 };
/** A curve as the engine has solved it. An arc is start, a point on it and end. */
export type Drawn = {
  index: number;
  kind: "line" | "arc" | "circle" | "spline" | "point" | "ellipse" | "elliptical_arc" | "conic" | "text";
  points: Vec2[];
  construction: boolean;
  center?: Vec2;
  radius?: number;
  majorRadius?: number;
  minorRadius?: number;
  samples?: Vec2[];
  outlines?: Vec2[][];
};
export type Solved = { curves: Drawn[]; constraints: Kept[]; degreesOfFreedom: number };
export type Sketch = Solved & {
  id: number;
  plane: SketchPlane;
  /** It lies on a face of a body. */
  onFace: boolean;
  /** Closed areas: the smallest ones that the curves bound. */
  profiles: Mesh<MeshLayout & { area: number; centroid: Vec2 }>[];
};

/** What was typed, and its value in mm. */
export type Size = { given: Value; mm: number };
/** A click, or where the pointer is, with the sizes typed for it. */
export type Placed = { at: Vec2; sizes: (Size | null)[] };
export type DrawTool =
  | "line" | "rectangle" | "center_rectangle" | "rectangle_3point" | "circle" | "circle_2point" | "circle_3point"
  | "arc" | "center_arc" | "tangent_arc" | "polygon" | "slot" | "ellipse" | "spline" | "point";

/** `clicks` are what the tool asks for one after another; the sizes that can be typed belong to the click at
 *  the same place in the list. */
export const TOOLS: Record<DrawTool, { title: string; icon: string; clicks: string[]; sizes: string[][]; key?: string }> = {
  line: { title: "Line", icon: "line", key: "L", clicks: ["the start", "the next point; an existing one or Esc ends the chain"], sizes: [[], ["Length"]] },
  rectangle: { title: "Rectangle", icon: "rectangle", key: "R", clicks: ["a corner", "the opposite corner"], sizes: [[], ["Width", "Height"]] },
  center_rectangle: { title: "Center rectangle", icon: "center-rectangle", clicks: ["the centre", "a corner"], sizes: [[], ["Width", "Height"]] },
  rectangle_3point: { title: "3-point rectangle", icon: "rectangle-3point", clicks: ["one end of a side", "the other end of it", "the far side"], sizes: [[], ["Length"], ["Height"]] },
  circle: { title: "Circle", icon: "circle", key: "C", clicks: ["the centre", "a point on the circle"], sizes: [[], ["Diameter"]] },
  circle_2point: { title: "2-point circle", icon: "circle-2point", clicks: ["one end of a diameter", "the other end"], sizes: [[], ["Diameter"]] },
  circle_3point: { title: "3-point circle", icon: "circle-3point", clicks: ["a point on the circle", "a second one", "a third one"], sizes: [[], [], []] },
  arc: { title: "3-point arc", icon: "arc", clicks: ["the start", "the end", "a point on the arc"], sizes: [[], [], []] },
  center_arc: { title: "Center arc", icon: "center-arc", clicks: ["the centre", "the start", "the end, counter-clockwise"], sizes: [[], ["Radius"], []] },
  tangent_arc: { title: "Tangent arc", icon: "tangent-arc", clicks: ["an end of a line or an arc", "the end of the arc"], sizes: [[], []] },
  polygon: { title: "Polygon", icon: "polygon", clicks: ["the centre", "a corner"], sizes: [[], ["Radius"]] },
  slot: { title: "Slot", icon: "slot", clicks: ["the centre of one end", "the centre of the other end", "the width"], sizes: [[], ["Length"], ["Width"]] },
  ellipse: { title: "Ellipse", icon: "ellipse", clicks: ["the centre", "the end of the major axis", "the minor radius"], sizes: [[], ["Major radius"], ["Minor radius"]] },
  spline: { title: "Spline", icon: "spline", clicks: ["the first point", "the next point; the first one closes it, Enter or a second click ends it"], sizes: [[], []] },
  point: { title: "Point", icon: "point", clicks: ["where it goes"], sizes: [[]] },
};
/** Tools whose two points can also be the two ends of a drag. */
export const DRAGGED: DrawTool[] = ["rectangle", "center_rectangle", "circle", "circle_2point", "polygon"];

const { PI, abs, atan2, cos, hypot, sin, sqrt } = Math;
const DEGREES = 180 / PI;
/** No digits below what a file or a constraint can tell apart. */
const round = (value: number) => Math.round(value * 1e6) / 1e6 || 0;
const rounded = ([x, y]: Vec2): Vec2 => [round(x), round(y)];
export const distance = (a: Vec2, b: Vec2) => hypot(b[0] - a[0], b[1] - a[1]);
export const same = (a: Vec2, b: Vec2) => distance(a, b) < 1e-6;
/** How far `p` lies to the left of the line from `a` to `b`. */
export const leftOf = (a: Vec2, b: Vec2, p: Vec2) =>
  ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / (distance(a, b) || 1);

function arcPath(center: Vec2, radius: number, from = 0, sweep = 2 * PI): Vec2[] {
  const steps = Math.max(8, Math.ceil(abs(sweep) / (PI / 48)));
  return Array.from({ length: steps + 1 }, (_, i) => {
    const angle = from + (sweep * i) / steps;
    return [center[0] + radius * cos(angle), center[1] + radius * sin(angle)];
  });
}

function circleThrough(a: Vec2, b: Vec2, c: Vec2) {
  const [bx, by, cx, cy] = [b[0] - a[0], b[1] - a[1], c[0] - a[0], c[1] - a[1]];
  const twice = 2 * (bx * cy - by * cx);
  if (abs(twice) < 1e-9 * hypot(bx, by) * hypot(cx, cy) || !twice) return null;
  const [bb, cc] = [bx * bx + by * by, cx * cx + cy * cy];
  const [x, y] = [(cy * bb - by * cc) / twice, (bx * cc - cx * bb) / twice];
  return { center: [a[0] + x, a[1] + y] as Vec2, radius: hypot(x, y) };
}

const turnLeft = (angle: number) => ((angle % (2 * PI)) + 2 * PI) % (2 * PI);

function arcThrough(start: Vec2, through: Vec2, end: Vec2): Vec2[] {
  const circle = circleThrough(start, through, end);
  if (!circle) return [start, end];
  const angle = (p: Vec2) => atan2(p[1] - circle.center[1], p[0] - circle.center[0]);
  const all = turnLeft(angle(end) - angle(start));
  const sweep = turnLeft(angle(through) - angle(start)) < all ? all : all - 2 * PI;
  return arcPath(circle.center, circle.radius, angle(start), sweep);
}

/** The end of a line or an arc at a point, and which way it goes on from there. */
export function endAt(curves: Drawn[], at: Vec2) {
  for (const { index, kind, points, center } of curves) {
    if (kind !== "line" && !(kind === "arc" && center)) continue;
    const [first, last] = [points[0]!, points.at(-1)!];
    const point = same(last, at) ? "end" as const : same(first, at) ? "start" as const : null;
    if (!point) continue;
    let way: Vec2 = [last[0] - first[0], last[1] - first[1]];
    if (kind === "arc") {
      const left = leftOf(first, last, points[1]!) < 0 ? 1 : -1; // counter-clockwise when it bulges to the right
      const end = point === "end" ? last : first;
      way = [-(end[1] - center![1]) * left, (end[0] - center![0]) * left];
    }
    return { curve: index, point, way: point === "end" ? way : [-way[0], -way[1]] as Vec2 };
  }
  return null;
}

function tangentPath(from: Vec2, way: Vec2, end: Vec2): Vec2[] | null {
  const length = hypot(...way);
  const normal: Vec2 = [-way[1] / length, way[0] / length];
  const [dx, dy] = [end[0] - from[0], end[1] - from[1]];
  const side = normal[0] * dx + normal[1] * dy;
  if (abs(side) < 1e-9 * hypot(dx, dy) || !side) return null;
  const k = (dx * dx + dy * dy) / (2 * side);
  const center: Vec2 = [from[0] + normal[0] * k, from[1] + normal[1] * k];
  const start = atan2(from[1] - center[1], from[0] - center[0]);
  const all = turnLeft(atan2(end[1] - center[1], end[0] - center[0]) - start);
  return arcPath(center, abs(k), start, side > 0 ? all : all - 2 * PI);
}

/** Near what the engine draws through the points (centripetal Catmull-Rom). */
function splinePath(points: Vec2[], closed: boolean): Vec2[] {
  const n = points.length;
  if (n < 3) return points;
  const at = (i: number) => (closed ? points[(i + n) % n]! : points[Math.max(0, Math.min(n - 1, i))]!);
  const knot = (a: Vec2, b: Vec2) => Math.max(1e-9, sqrt(distance(a, b)));
  const mix = (a: Vec2, b: Vec2, from: number, to: number, t: number): Vec2 =>
    [0, 1].map((k) => (a[k]! * (to - t) + b[k]! * (t - from)) / (to - from)) as Vec2;
  const out: Vec2[] = [];
  for (let i = 0; i < (closed ? n : n - 1); ++i) {
    const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    const t1 = knot(p0, p1);
    const t2 = t1 + knot(p1, p2);
    const t3 = t2 + knot(p2, p3);
    for (let k = 0; k < 16; ++k) {
      const t = t1 + ((t2 - t1) * k) / 16;
      const [a, b, c] = [mix(p0, p1, 0, t1, t), mix(p1, p2, t1, t2, t), mix(p2, p3, t2, t3, t)];
      out.push(mix(mix(a, b, 0, t2, t), mix(b, c, t1, t3, t), t1, t2, t));
    }
  }
  return [...out, at(closed ? 0 : n - 1)];
}

/** The lines that show a curve. */
export function pathsOf({ kind, points, center, radius, samples, outlines }: Pick<Drawn, "kind" | "points" | "center" | "radius" | "samples" | "outlines">): Vec2[][] {
  if (outlines?.length) return outlines;
  if (samples?.length) return [samples];
  if (kind === "circle") return [arcPath(center ?? points[0]!, radius!)];
  if (kind === "arc") return [arcThrough(points[0]!, points[1]!, points[2]!)];
  return kind === "point" ? [] : [points];
}

/** What a click snaps to. */
export function anchorsOf(curves: Drawn[]): Vec2[] {
  const all: Vec2[] = [[0, 0]];
  for (const { kind, points, center } of curves) {
    all.push(...points.filter((_, i) => kind !== "arc" || i !== 1));
    if (center) all.push(center);
  }
  return all;
}

/** Steps of 1, 2 or 5 that are at least 12 pixels wide. */
export function gridStep(mm: number) {
  const least = 12 * mm;
  const decade = 10 ** Math.floor(Math.log10(least));
  return decade * [1, 2, 5, 10].find((k) => k * decade >= least * (1 - 1e-9))!;
}

/** An existing point within 10 pixels, or else the grid. `mm` is what one pixel covers. */
export function snap(at: Vec2, anchors: Vec2[], mm: number): { at: Vec2; point: boolean } {
  let best: { at: Vec2; far: number } | null = null;
  for (const anchor of anchors) {
    const far = distance(at, anchor);
    if (far <= 10 * mm && (!best || far < best.far)) best = { at: anchor, far };
  }
  if (best) return { at: best.at, point: true };
  const step = gridStep(mm);
  return { at: rounded([Math.round(at[0] / step) * step, Math.round(at[1] / step) * step]), point: false };
}

/** The curve under a point, within 8 pixels. */
export function curveAt(curves: Drawn[], at: Vec2, mm: number): number | null {
  let best: { index: number; far: number } | null = null;
  for (const curve of curves) {
    const paths = curve.kind === "point" ? [curve.points] : pathsOf(curve);
    for (const path of paths)
      for (let i = 0; i < path.length; ++i) {
        const [a, b] = [path[i]!, path[i + 1] ?? path[i]!];
        const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
        const along = Math.min(1, Math.max(0, ((at[0] - a[0]) * dx + (at[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
        const far = distance(at, [a[0] + dx * along, a[1] + dy * along]);
        if (far <= 8 * mm && (!best || far < best.far)) best = { index: curve.index, far };
      }
  }
  return best && best.index;
}

/** Where a click goes when a size was typed for it: that far from the point before, towards the pointer. */
export function place(tool: DrawTool, placed: Placed[], pointer: Vec2, sizes: (Size | null)[]): Placed {
  const [size] = sizes;
  const before = placed.at(-1)?.at;
  if (!before || !size || placed.length !== 1 || TOOLS[tool].sizes[1]!.length !== 1) return { at: pointer, sizes };
  const far = distance(before, pointer);
  const way = far < 1e-9 ? [1, 0] : [(pointer[0] - before[0]) / far, (pointer[1] - before[1]) / far];
  const reach = tool === "circle" ? size.mm / 2 : size.mm;
  return { at: rounded([before[0] + way[0]! * reach, before[1] + way[1]! * reach]), sizes };
}

/** `curve` is null while more clicks are needed. */
export type Built = { curve: Curve | null; path: Vec2[]; said: string };
const text = (mm: number) => mm.toLocaleString("en-US", { maximumFractionDigits: 2, useGrouping: false });

/** The curve that the clicks make when the last of them is the pointer; null when it would be nothing. */
export function build(tool: DrawTool, placed: Placed[], options: { sides: number; curves: Drawn[] }): Built | null {
  const [a, b, c] = placed.map((p) => p.at) as [Vec2, Vec2 | undefined, Vec2 | undefined];
  const typed = placed.map((p) => p.sizes[0]);
  if (tool === "point") return { curve: { type: "point", at: a }, path: [], said: `${text(a[0])}, ${text(a[1])}` };
  if (!b || placed.some(({ sizes }) => sizes.some((s) => s && !(s.mm > 0)))) return null;
  const far = distance(a, b);
  if (tool !== "rectangle" && tool !== "center_rectangle" && far < 1e-9) return null;
  const line = { curve: null, path: [a, b], said: `${text(far)} mm` };
  switch (tool) {
    case "line":
      return { ...line, curve: { type: "line", start: a, end: b } };
    case "rectangle":
    case "center_rectangle": {
      const middle = tool === "center_rectangle";
      const [width, height] = [0, 1].map((k): Size => {
        const drawn = round(abs(b[k]! - a[k]!) * (middle ? 2 : 1));
        return placed[1]!.sizes[k] ?? { given: drawn, mm: drawn };
      }) as [Size, Size];
      if (!(width.mm > 1e-9 && height.mm > 1e-9)) return null;
      // The first corner stays where it was clicked.
      const corner = rounded([width, height].map(({ mm }, k) => a[k]! - (middle ? mm / 2 : b[k]! < a[k]! ? mm : 0)) as Vec2);
      const [x, y, r, t] = [corner[0], corner[1], corner[0] + width.mm, corner[1] + height.mm];
      const size = { width: width.given, height: height.given };
      return {
        curve: middle ? { type: "center_rectangle", center: a, ...size } : { type: "rectangle", corner, ...size },
        path: [[x, y], [r, y], [r, t], [x, t], [x, y]], said: `${text(width.mm)} × ${text(height.mm)} mm`,
      };
    }
    case "rectangle_3point": {
      if (!c) return line;
      const side = leftOf(a, b, c);
      const size = placed[2]!.sizes[0];
      const height = size ? (side < 0 ? -size.mm : size.mm) : round(side);
      if (abs(height) < 1e-9) return null;
      const off: Vec2 = [(-(b[1] - a[1]) / far) * height, ((b[0] - a[0]) / far) * height];
      const [d, e]: Vec2[] = [[b[0] + off[0], b[1] + off[1]], [a[0] + off[0], a[1] + off[1]]];
      return {
        curve: { type: "three_point_rectangle", start: a, end: b, height: !size ? height : side < 0 ? against(size.given) : size.given },
        path: [a, b, d!, e!, a], said: `${text(far)} × ${text(abs(height))} mm`,
      };
    }
    case "circle":
    case "circle_2point": {
      const center = tool === "circle" ? a : rounded([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
      const diameter = typed[1] ?? { given: round(tool === "circle" ? 2 * far : far), mm: tool === "circle" ? 2 * far : far };
      return { curve: { type: "circle", center, diameter: diameter.given }, path: arcPath(center, diameter.mm / 2), said: `⌀ ${text(diameter.mm)} mm` };
    }
    case "circle_3point": {
      const circle = c && circleThrough(a, b, c);
      if (!circle) return c ? null : line;
      return {
        curve: { type: "circle", center: rounded(circle.center), diameter: round(2 * circle.radius) },
        path: arcPath(circle.center, circle.radius), said: `⌀ ${text(2 * circle.radius)} mm`,
      };
    }
    case "arc": {
      const circle = c && circleThrough(a, c, b);
      if (!circle) return c ? null : line;
      return { curve: { type: "arc", start: a, through: c, end: b }, path: arcThrough(a, c, b), said: `R ${text(circle.radius)} mm` };
    }
    case "center_arc": {
      if (!c) return { curve: null, path: arcPath(a, far), said: `R ${text(far)} mm` };
      const [from, to] = [b, c].map((p) => atan2(p[1] - a[1], p[0] - a[0])) as [number, number];
      const sweep = turnLeft(to - from);
      if (sweep < 1e-6 || distance(a, c) < 1e-9) return null;
      return {
        curve: { type: "center_arc", center: a, radius: typed[1]?.given ?? round(far), startAngle: round(from * DEGREES), endAngle: round(to * DEGREES) },
        path: arcPath(a, far, from, sweep), said: `${text(sweep * DEGREES)}°`,
      };
    }
    case "tangent_arc": {
      const from = endAt(options.curves, a);
      const path = from && tangentPath(a, from.way, b);
      if (!path) return null;
      return { curve: { type: "tangent_arc", from: { curve: from.curve, point: from.point }, end: b }, path, said: "" };
    }
    case "polygon": {
      const from = atan2(b[1] - a[1], b[0] - a[0]);
      const { sides } = options;
      return {
        curve: { type: "polygon", center: a, radius: typed[1]?.given ?? round(far), sides, angle: round(from * DEGREES) },
        path: Array.from({ length: sides + 1 }, (_, i) => [a[0] + far * cos(from + (2 * PI * i) / sides), a[1] + far * sin(from + (2 * PI * i) / sides)]),
        said: `R ${text(far)} mm`,
      };
    }
    case "slot": {
      if (!c) return line;
      const width = typed[2] ?? { given: round(2 * abs(leftOf(a, b, c))), mm: 2 * abs(leftOf(a, b, c)) };
      if (width.mm < 1e-9) return null;
      const way = atan2(b[1] - a[1], b[0] - a[0]);
      const ends = [...arcPath(b, width.mm / 2, way - PI / 2, PI), ...arcPath(a, width.mm / 2, way + PI / 2, PI)];
      return { curve: { type: "slot", start: a, end: b, width: width.given }, path: [...ends, ends[0]!], said: `${text(width.mm)} mm` };
    }
    case "ellipse": {
      if (!c) return line;
      const minor = typed[2] ?? { given: round(abs(leftOf(a, b, c))), mm: abs(leftOf(a, b, c)) };
      if (minor.mm < 1e-9) return null;
      const way = atan2(b[1] - a[1], b[0] - a[0]);
      return {
        curve: { type: "ellipse", center: a, major_radius: typed[1]?.given ?? round(far), minor_radius: minor.given, angle: round(way * DEGREES) },
        path: arcPath([0, 0], 1).map(([x, y]) =>
          [a[0] + x * far * cos(way) - y * minor.mm * sin(way), a[1] + x * far * sin(way) + y * minor.mm * cos(way)]),
        said: `${text(far)} × ${text(minor.mm)} mm`,
      };
    }
    case "spline": {
      const points = placed.map((p) => p.at);
      const closed = points.length > 3 && same(points[0]!, points.at(-1)!);
      if (closed) points.pop();
      return { curve: { type: "spline", points, closed }, path: splinePath(points, closed), said: "" };
    }
  }
}

const against = (value: Value): Value => (typeof value === "number" ? -value : `-(${value})`);

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

export function toLocal({ origin, xDir, yDir }: SketchPlane, p: Vec3): Vec2 {
  const d = minus(p, origin);
  return [dot(d, xDir), dot(d, yDir)];
}

export const toWorld = ({ origin, xDir, yDir }: SketchPlane, [u, v]: Vec2): Vec3 =>
  origin.map((o, i) => o + xDir[i]! * u + yDir[i]! * v) as Vec3;

/** Where a line of sight meets the plane; null when that is behind the eye or the plane is seen from its edge. */
export function onPlane(plane: SketchPlane, origin: Vec3, direction: Vec3): Vec2 | null {
  const slope = dot(direction, plane.normal);
  const far = dot(minus(plane.origin, origin), plane.normal) / slope;
  if (abs(slope) < 0.02 || !(far > 0)) return null;
  return toLocal(plane, origin.map((o, i) => o + direction[i]! * far) as Vec3);
}

type Profile = Sketch["profiles"][number];
type Corners = [Vec2, Vec2, Vec2];
function* trianglesOf(plane: SketchPlane, { layout, positions, indices }: Profile): Generator<Corners> {
  const corner = (i: number) => {
    const at = indices[i]! * 3;
    return toLocal(plane, [0, 1, 2].map((k) => positions[at + k]! + layout.origin[k]!) as Vec3);
  };
  for (let i = 0; i < indices.length; i += 3) yield [corner(i), corner(i + 1), corner(i + 2)];
}

/** The profile that a point of the plane lies in. */
export function profileAt({ plane, profiles }: Sketch, at: Vec2): number | null {
  const found = profiles.findIndex((profile) => {
    for (const [a, b, c] of trianglesOf(plane, profile)) {
      const sides = [leftOf(a, b, at), leftOf(b, c, at), leftOf(c, a, at)];
      if (sides.every((s) => s >= 0) || sides.every((s) => s <= 0)) return true;
    }
    return false;
  });
  return found < 0 ? null : found;
}

/** A point well inside a profile, which a centroid need not be. */
export function inside({ plane, profiles }: Sketch, index: number): Vec2 {
  let best: { at: Vec2; area: number } = { at: profiles[index]!.layout.centroid, area: -1 };
  for (const [a, b, c] of trianglesOf(plane, profiles[index]!)) {
    const area = abs(leftOf(a, b, c)) * distance(a, b);
    if (area > best.area) best = { at: [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3], area };
  }
  return rounded(best.at);
}
