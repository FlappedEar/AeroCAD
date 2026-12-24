// SPDX-License-Identifier: GPL-3.0-or-later
// Constraints and dimensions of a sketch, by the rules of the desktop application (SketchConstraintLayer.qml):
// what the clicks of a tool make, and how the constraints are shown.
import { curveAt, distance, leftOf, same, type Drawn, type Vec2 } from "./sketch";
import type { Value } from "./api";

export type CurvePoint = { curve: number; point: "start" | "end" | "center" | "axis" | "apex" | "fit"; index?: number };
export type PointRef = "origin" | CurvePoint;
type Rule =
  | "coincident" | "horizontal" | "vertical" | "parallel" | "perpendicular" | "collinear" | "tangent" | "equal"
  | "concentric" | "midpoint" | "symmetric" | "fix";
export type Constraint = {
  type: Rule | "point_on_curve" | "distance" | "horizontal_distance" | "vertical_distance" | "length" | "radius" | "diameter"
    | "angle" | "major_radius" | "minor_radius";
  curve?: number;
  curves?: number[];
  point?: PointRef;
  points?: PointRef[];
  value?: Value;
};
/** One that the sketch has. `resolved` is the value of a dimension in mm or degrees. */
export type Kept = Constraint & { index: number; resolved?: number };
export type ConstraintTool = "dimension" | Rule;

/** `clicks` are what the tool asks for one after another. */
export const CONSTRAINTS: Record<ConstraintTool, { title: string; key?: string; clicks: string[] }> = {
  dimension: { title: "Dimension", key: "D", clicks: ["a line, a circle, an arc, an ellipse or a point", "a second line or point"] },
  coincident: { title: "Coincident", clicks: ["a point", "a point or a curve"] },
  horizontal: { title: "Horizontal", clicks: ["a line, an ellipse or a point", "a second point"] },
  vertical: { title: "Vertical", clicks: ["a line, an ellipse or a point", "a second point"] },
  parallel: { title: "Parallel", clicks: ["a line", "a second line"] },
  perpendicular: { title: "Perpendicular", clicks: ["a line", "a second line"] },
  collinear: { title: "Collinear", clicks: ["a line", "a second line"] },
  tangent: { title: "Tangent", clicks: ["a line or an arc", "an arc or a circle"] },
  equal: { title: "Equal", clicks: ["a line, a circle, an arc or an ellipse", "a second one of its kind"] },
  concentric: { title: "Concentric", clicks: ["a circle or an arc", "a second one"] },
  midpoint: { title: "Midpoint", clicks: ["a point", "a line"] },
  symmetric: { title: "Symmetric", clicks: ["a point, a line, a circle or an arc", "a second one of its kind", "the symmetry line"] },
  fix: { title: "Fix", clicks: ["a point or a curve"] },
};

/** A point or a curve that was clicked, and where. */
export type Pick = { at: Vec2 } & ({ point: PointRef; curve?: undefined } | { curve: number; point?: undefined });

/** The points that a constraint can hold, and that can be dragged. */
export function pointsOf(curves: Drawn[]): { ref: CurvePoint; at: Vec2 }[] {
  return curves.flatMap(({ index: curve, kind, points, center }) => {
    const named = (point: CurvePoint["point"], at: Vec2 | undefined, index?: number) =>
      at ? [{ ref: { curve, point, ...(index !== undefined && { index }) }, at }] : [];
    const [first, last] = [points[0], points.at(-1)];
    switch (kind) {
      case "point": return named("start", first);
      case "circle": return named("center", first);
      case "ellipse": return [...named("center", first), ...named("end", points[1])];
      case "elliptical_arc": return [...named("start", first), ...named("end", points[3]), ...named("center", points[1])];
      case "conic": return [...named("start", first), ...named("end", points[2]), ...named("apex", points[1])];
      case "arc": return [...named("start", first), ...named("end", last), ...named("center", center)];
      case "text": return [...named("start", first), ...named("end", points[1])];
      default: return [...named("start", first), ...named("end", last), ...points.slice(1, -1).flatMap((p, i) => named("fit", p, i + 1))];
    }
  });
}

/** The nearest of some places within `reach`. */
export function nearest<T extends { at: Vec2 }>(places: T[], at: Vec2, reach: number): T | null {
  let best: { place: T; far: number } | null = null;
  for (const place of places) {
    const far = distance(place.at, at);
    if (far <= reach && (!best || far < best.far)) best = { place, far };
  }
  return best && best.place;
}

const round = (kind?: Drawn["kind"]) => kind === "circle" || kind === "arc";
const oval = (kind?: Drawn["kind"]) => kind === "ellipse" || kind === "elliptical_arc";
const line = (kind?: Drawn["kind"]) => kind === "line";

/** What lies under the pointer and fits the next click of a tool. Points win over curves. */
export function pickFor(tool: ConstraintTool, picks: Pick[], curves: Drawn[], at: Vec2, mm: number): Pick | null {
  const [a] = picks;
  const n = picks.length;
  const points = tool === "symmetric" ? !n || (n === 1 && !!a!.point)
    : tool === "midpoint" ? !n : ["dimension", "coincident", "horizontal", "vertical", "fix"].includes(tool);
  if (points) {
    // Of two points at the same place, the second click means the other one.
    const chosen = picks.map((p) => JSON.stringify(p.point));
    const all: { ref: PointRef; at: Vec2 }[] = [...pointsOf(curves), { ref: "origin", at: [0, 0] }];
    const found = nearest(all.filter((p) => !chosen.includes(JSON.stringify(p.ref))), at, 8 * mm);
    if (found) return { point: found.ref, at: found.at };
  }
  if ((tool === "coincident" || tool === "midpoint") ? n !== 1 : tool === "symmetric" && n === 1 && !!a!.point) return null;
  const curve = curveAt(curves, at, mm);
  return curve === null ? null : { curve, at };
}

/** The dimension of what was clicked and its size now. */
function dimensionOf(picks: Pick[], curves: Drawn[]): { made: Constraint; size: number } | null {
  const [a, b] = picks as [Pick, Pick | undefined];
  const of = (pick: Pick) => curves.find((c) => c.index === pick.curve);
  if (!b) {
    const c = of(a);
    if (!c) return null;
    const curve = c.index;
    if (line(c.kind)) return { made: { type: "length", curve }, size: distance(c.points[0]!, c.points[1]!) };
    if (c.kind === "circle") return { made: { type: "diameter", curve }, size: 2 * c.radius! };
    if (c.kind === "arc") return { made: { type: "radius", curve }, size: distance(c.points[0]!, c.center!) };
    if (!oval(c.kind)) return null;
    // Of the axis whose end is nearer.
    const end = c.points[c.kind === "ellipse" ? 1 : 2]!;
    const across = Math.abs(leftOf(c.center!, end, a.at));
    const along = Math.sqrt(Math.max(0, distance(c.center!, a.at) ** 2 - across ** 2));
    return along / c.majorRadius! >= across / Math.max(1e-9, c.minorRadius!)
      ? { made: { type: "major_radius", curve }, size: c.majorRadius! } : { made: { type: "minor_radius", curve }, size: c.minorRadius! };
  }
  if (a.point && b.point) return { made: { type: "distance", points: [a.point, b.point] }, size: distance(a.at, b.at) };
  const [p, q] = [a, b].map(of);
  if (p && q) {
    if (!line(p.kind) || !line(q.kind) || p === q) return null;
    const [u, v] = [p, q].map(({ points: [from, to] }) => [to![0] - from![0], to![1] - from![1]] as Vec2) as [Vec2, Vec2];
    const angle = Math.abs(Math.atan2(u[0] * v[1] - u[1] * v[0], u[0] * v[0] + u[1] * v[1])) * (180 / Math.PI);
    return { made: { type: "angle", curves: [p.index, q.index] }, size: angle };
  }
  const [c, point] = [p ?? q!, a.point ? a : b];
  if (!line(c.kind)) return null;
  return { made: { type: "distance", point: point.point!, curve: c.index }, size: Math.abs(leftOf(c.points[0]!, c.points[1]!, point.at)) };
}

/** What a click leads to: more to click, or a constraint; with a `size` it waits for its value, and another
 *  click can still make it a different dimension. */
export function click(tool: ConstraintTool, before: Pick[], pick: Pick, curves: Drawn[]): { picks: Pick[]; made?: Constraint; size?: number } {
  const picks = [...before, pick];
  const nothing = { picks: [] };
  const kinds = picks.map((p) => curves.find((c) => c.index === p.curve)?.kind);
  const [a, b, c] = picks as [Pick, Pick | undefined, Pick | undefined];
  const both = (fits: (kind?: Drawn["kind"]) => boolean) => fits(kinds[0]) && fits(kinds[1]);
  const point = b && [a, b].find((p) => p.point)?.point;
  const curve = b && [a, b].find((p) => p.point === undefined)?.curve;
  switch (tool) {
    case "dimension": {
      const found = dimensionOf(picks, curves);
      return { picks: b ? [] : picks, ...found };
    }
    case "fix":
      return { picks: [], made: a.point ? { type: "fix", points: [a.point] } : { type: "fix", curves: [a.curve!] } };
    case "horizontal":
    case "vertical":
      if (pick.point === undefined)
        return !before.length && (line(kinds[0]) || oval(kinds[0])) ? { picks: [], made: { type: tool, curve: pick.curve } } : { picks: before };
      return b ? { picks: [], made: { type: tool, points: [a.point!, b.point!] } } : { picks };
    case "coincident":
      if (!b) return { picks };
      if (a.point && b.point) return { picks: [], made: { type: "coincident", points: [a.point, b.point] } };
      return point && curve !== undefined ? { picks: [], made: { type: "point_on_curve", point, curve } } : nothing;
    case "midpoint":
      if (!b) return { picks };
      return line(kinds[1]) ? { picks: [], made: { type: "midpoint", point: a.point!, curve: b.curve! } } : { picks: before };
    case "symmetric": {
      if (!b) return { picks };
      const fits = a.point ? !!b.point && JSON.stringify(a.point) !== JSON.stringify(b.point)
        : a.curve !== b.curve && kinds[0] === kinds[1] && (line(kinds[0]) || round(kinds[0]));
      if (!fits) return { picks: before };
      if (!c) return { picks };
      if (!line(kinds[2]) || c.curve === a.curve || c.curve === b.curve) return { picks: before };
      return { picks: [], made: { type: "symmetric", curve: c.curve, ...(a.point ? { points: [a.point, b.point!] } : { curves: [a.curve!, b.curve!] }) } };
    }
    default: {
      if (!b) return { picks };
      const conic = kinds.indexOf("conic");
      const fits = a.curve !== b.curve && (
        tool === "equal" ? both(line) || both(round) || both(oval)
          : tool === "concentric" ? both(round)
            : tool !== "tangent" ? both(line)
              // A conic only with a line, at the end that is nearer.
              : conic >= 0 ? line(kinds[1 - conic]) : round(kinds[0]) || round(kinds[1]));
      return fits ? { picks: [], made: { type: tool, curves: [a.curve!, b.curve!] } } : { picks: before };
    }
  }
}

const NAMES: Partial<Record<Constraint["type"], string>> = {
  point_on_curve: "Point on curve", distance: "Distance", horizontal_distance: "Horizontal distance", vertical_distance: "Vertical distance",
  length: "Length", radius: "Radius", diameter: "Diameter", angle: "Angle", major_radius: "Major radius", minor_radius: "Minor radius",
};
export const nameOf = ({ type }: Constraint) => NAMES[type] ?? CONSTRAINTS[type as ConstraintTool].title;

const SIGNS: Partial<Record<Constraint["type"], string>> = {
  horizontal: "H", vertical: "V", parallel: "∥", perpendicular: "⊥", collinear: "≡", tangent: "T", equal: "=", concentric: "◎",
  coincident: "o", point_on_curve: "o", midpoint: "M", symmetric: "⇋", fix: "⚓", diameter: "⌀", radius: "R", major_radius: "Ra ", minor_radius: "Rb ", angle: "∠",
};
/** The value of a dimension, after its expression. */
export function valueOf({ type, value, resolved }: Kept) {
  if (value === undefined) return "";
  const size = resolved === undefined ? "?" : `${resolved.toFixed(2)}${type === "angle" ? "°" : ""}`;
  return typeof value === "string" ? `${value} = ${size}` : size;
}
export const signOf = (constraint: Kept) => (SIGNS[constraint.type] ?? "") + valueOf(constraint);

const curvesOf = ({ curve, curves = [] }: Constraint) => (curve === undefined ? curves : [...curves, curve]);
/** The curves that a constraint is about, also by their points. */
export function touched(constraint: Constraint): number[] {
  const points = [constraint.point, ...(constraint.points ?? [])];
  return [...curvesOf(constraint), ...points.flatMap((p) => (p && p !== "origin" ? [p.curve] : []))];
}

function middleOf({ kind, points, radius, samples }: Drawn): Vec2 {
  if (kind === "line") return [(points[0]![0] + points[1]![0]) / 2, (points[0]![1] + points[1]![1]) / 2];
  if (kind === "circle") return [points[0]![0] + radius! * Math.SQRT1_2, points[0]![1] + radius! * Math.SQRT1_2];
  if (kind === "text") return points[0]!;
  if (samples && kind !== "spline") return samples[Math.floor(samples.length / (kind === "ellipse" ? 8 : 2))]!;
  return points[Math.floor(points.length / 2)]!;
}

/** Where a constraint is shown. */
export function placeOf(constraint: Constraint, curves: Drawn[]): Vec2 | null {
  const at = (ref: PointRef): Vec2 | null => {
    if (ref === "origin") return [0, 0];
    const curve = curves.find((c) => c.index === ref.curve);
    if (curve?.kind === "point") return curve.points[0]!;
    if (ref.point === "fit") return curve?.points[ref.index ?? 0] ?? null;
    return pointsOf(curve ? [curve] : []).find((p) => p.ref.point === ref.point)?.at ?? null;
  };
  const points = constraint.points ?? (constraint.point ? [constraint.point] : []);
  const [curve] = curvesOf(constraint);
  if (points.length && (curve === undefined || constraint.type === "coincident")) {
    const [a, b] = [at(points[0]!), points[1] ? at(points[1]) : null];
    return a && b && constraint.value !== undefined ? [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] : a;
  }
  const found = curves.find((c) => c.index === curve);
  return found ? middleOf(found) : null;
}

/** Two lines that meet at a point, and the length of the shorter one. */
export function cornerAt(curves: Drawn[], at: Vec2, reach: number) {
  const point = nearest(pointsOf(curves), at, reach);
  if (!point) return null;
  const all = curves.filter(({ kind, points }) => line(kind) && points.some((p) => same(p, point.at)));
  // Where a chamfer has left construction lines, the other two count.
  const lines = all.length === 2 ? all : all.filter((c) => !c.construction);
  if (lines.length !== 2) return null;
  return { at: point.at, lines: lines.map((c) => c.index), shortest: Math.min(...lines.map(({ points }) => distance(points[0]!, points[1]!))) };
}
