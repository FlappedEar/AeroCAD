// SPDX-License-Identifier: GPL-3.0-or-later
// The tools that change what a sketch has already, with the engine's names (`sketch.*`).
import type { SketchChange } from "./api";
import { pathsOf, type Drawn, type Vec2 } from "./sketch";

export type PieceTool = "trim" | "extend" | "break";
export type CornerTool = "fillet" | "chamfer";
export type FormTool = "offset" | "mirror" | "move" | "scale" | "circular_pattern" | "rectangular_pattern" | "stretch";
export type BodyTool = "project" | "intersect";
export type ModifyTool = PieceTool | CornerTool | FormTool | BodyTool;

export const MODIFY: Record<ModifyTool, { title: string; icon: string; key?: string }> = {
  trim: { title: "Trim", icon: "trim", key: "T" },
  extend: { title: "Extend", icon: "extend" },
  break: { title: "Break", icon: "break" },
  fillet: { title: "Fillet", icon: "fillet" },
  chamfer: { title: "Chamfer", icon: "chamfer" },
  offset: { title: "Offset", icon: "offset", key: "O" },
  mirror: { title: "Mirror", icon: "mirror" },
  move: { title: "Move/Copy", icon: "move", key: "M" },
  scale: { title: "Scale", icon: "scale" },
  stretch: { title: "Stretch", icon: "stretch" },
  circular_pattern: { title: "Circular pattern", icon: "circular-pattern" },
  rectangular_pattern: { title: "Rectangular pattern", icon: "pattern" },
  project: { title: "Project", icon: "project", key: "P" },
  intersect: { title: "Intersect", icon: "intersect" },
};

/** Without the sketch, which the panel knows. */
export type Order = SketchChange extends infer C ? (C extends SketchChange ? Omit<C, "sketch"> : never) : never;
export type Given = { curves: number[]; places: (Vec2 | null)[]; line: number | null; n: Record<string, number>; copy: boolean };
type Form = {
  /** Takes the chosen curves. */
  curves: boolean;
  /** What is clicked one after another. */
  places: { label: string; what: string }[];
  /** The last place completes the change; otherwise it waits for OK. */
  applies?: boolean;
  /** Numbers with what they start as. Whole ones count something. */
  fields: { name: string; label: string; start: string | ((size: Vec2) => string); whole?: boolean }[];
  copy?: boolean;
  hint?: string;
  /** Null while it would change nothing. */
  order: (given: Given) => Order | null;
};

const by = ([from, to]: (Vec2 | null | undefined)[], n: Record<string, number>) =>
  from && to ? { dx: tidy(to[0] - from[0]), dy: tidy(to[1] - from[1]) } : { dx: n.dx!, dy: n.dy! };
const tidy = (value: number) => Math.round(value * 1e6) / 1e6 || 0;
/** One and a half times the size, so the copies do not overlap. */
const apart = (size: number) => String(size > 0 ? Math.round(size * 150) / 100 : 10);

export const FORMS: Record<FormTool, Form> = {
  offset: {
    curves: true, places: [], fields: [{ name: "distance", label: "Distance (mm)", start: "5" }],
    hint: "More than 0 goes outwards, or to the left of an open chain.",
    order: ({ curves, n }) => (n.distance ? { action: "offset_curves", curves, distance: n.distance } : null),
  },
  mirror: {
    curves: true, places: [{ label: "Mirror line", what: "the mirror line" }], fields: [],
    order({ curves: all, line }) {
      const curves = all.filter((c) => c !== line);
      return line === null || !curves.length ? null : { action: "mirror_curves", curves, line };
    },
  },
  move: {
    curves: true, applies: true, copy: true,
    places: [{ label: "From", what: "a point to move from" }, { label: "To", what: "where it goes" }],
    fields: [
      { name: "dx", label: "Along x (mm)", start: "0" }, { name: "dy", label: "Along y (mm)", start: "0" },
      { name: "angle", label: "Turn (°)", start: "0" },
    ],
    order: ({ curves, places, n, copy }) => {
      const { dx, dy } = by(places, n);
      return dx || dy || n.angle ? { action: "move_curves", curves, dx, dy, angle: n.angle!, copy } : null;
    },
  },
  scale: {
    curves: true, places: [{ label: "Fixed point", what: "the point that stays, or leave it: the middle" }],
    fields: [{ name: "factor", label: "Factor", start: "1" }],
    order: ({ curves, places: [point], n }) =>
      n.factor! > 0 && n.factor !== 1 ? { action: "scale_curves", curves, factor: n.factor!, ...(point && { point }) } : null,
  },
  stretch: {
    curves: false, applies: true,
    places: [
      { label: "Corner", what: "a corner of the window" }, { label: "Opposite corner", what: "the opposite corner" },
      { label: "From", what: "a point to move from" }, { label: "To", what: "where it goes" },
    ],
    fields: [{ name: "dx", label: "Along x (mm)", start: "0" }, { name: "dy", label: "Along y (mm)", start: "0" }],
    hint: "Points in the window move; curves that cross its edge stretch.",
    order: ({ places: [a, b, ...way], n }) => {
      const { dx, dy } = by(way, n);
      return a && b && (dx || dy) ? { action: "stretch_sketch", window: [a, b], dx, dy } : null;
    },
  },
  circular_pattern: {
    curves: true, places: [{ label: "Centre", what: "the centre" }],
    fields: [{ name: "count", label: "Count", start: "3", whole: true }, { name: "angle", label: "Total angle (°)", start: "360" }],
    order: ({ curves, places: [center], n }) =>
      center && n.count! > 1 && n.angle ? { action: "circular_pattern", curves, center, count: n.count!, angle: n.angle } : null,
  },
  rectangular_pattern: {
    curves: true, places: [],
    fields: [
      { name: "count_x", label: "Count along x", start: "3", whole: true }, { name: "spacing_x", label: "Spacing x (mm)", start: ([w]) => apart(w) },
      { name: "count_y", label: "Count along y", start: "1", whole: true }, { name: "spacing_y", label: "Spacing y (mm)", start: ([, h]) => apart(h) },
      { name: "angle", label: "Direction (°)", start: "0" },
    ],
    order: ({ curves, n }) =>
      n.count_x! > 0 && n.count_y! > 0 && n.count_x! * n.count_y! > 1
        ? { action: "rectangular_pattern", curves, count_x: n.count_x!, spacing_x: n.spacing_x!, count_y: n.count_y!, spacing_y: n.spacing_y!, angle: n.angle! } : null,
  },
};

export const isForm = (tool: string): tool is FormTool => tool in FORMS;

/** Width and height of what is chosen. */
export function sizeOf(curves: Drawn[]): Vec2 {
  const points = curves.flatMap((c) => (c.kind === "point" ? c.points : pathsOf(c).flat()));
  return [0, 1].map((k) => {
    const all = points.map((p) => p[k]!);
    return all.length ? all.reduce((a, b) => Math.max(a, b)) - all.reduce((a, b) => Math.min(a, b)) : 0;
  }) as Vec2;
}

/** The size at a corner: the last one used, or less where the lines are short. */
export const cornerSize = (size: number, shortest: number) => (size > 0.4 * shortest ? Number((0.25 * shortest).toPrecision(2)) : size);
