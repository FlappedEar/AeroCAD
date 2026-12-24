// SPDX-License-Identifier: GPL-3.0-or-later
// The features that can be made and edited here, with the fields of their dialogs: those of the desktop
// application (FeatureDialog.qml). The gateway accepts the same ones (features.py).
import type { Feature, FeatureOrder, Reference } from "./api";

export type Values = Record<string, unknown>;
export type Field = {
  key: string;
  label: string;
  /** Without a value. */
  optional?: boolean;
  init?: unknown;
  showIf?: (values: Values) => boolean;
} & (
  | { type: "number" | "place" | "flag" | "body" }
  | { type: "choice"; options: Record<string, string> }
  /** Chosen in the view; edges and faces belong to the field `body`. */
  | { type: "edge" | "face" | "bodies"; hint: string }
  | { type: "sketch" }
  /** Closed areas of the field `sketch`, as points in them; a line of it, or a world axis; and what an extrusion goes to. */
  | { type: "profiles" | "axis" | "object"; hint: string }
);
export type Kind = { title: string; menu: "Create" | "Modify"; fields: Field[] };

const OPERATIONS = { new_body: "New body", join: "Join", cut: "Cut", intersect: "Intersect" };
const operation: Field = { key: "operation", type: "choice", label: "Operation", init: "new_body", options: OPERATIONS };
const { new_body: _, ...changes } = OPERATIONS;
const body: Field = { key: "body", type: "body", label: "Body" };

const sketched: Field[] = [
  { key: "sketch", type: "sketch", label: "Sketch" },
  { key: "points", type: "profiles", label: "Profiles", hint: "Click closed areas of the sketch" },
];
/** Extents with a distance. */
const measured = ({ extent }: Values) => ["one_side", "symmetric", "two_sides"].includes(extent as string);

export const KINDS: Record<string, Kind> = {
  extrude: { title: "Extrude", menu: "Create", fields: [
    ...sketched,
    { key: "extent", type: "choice", label: "Extent", init: "one_side", options: {
      one_side: "One side", symmetric: "Symmetric", two_sides: "Two sides", to_object: "To an object", all: "Through all", all_two_sides: "Through all, both ways",
    } },
    { key: "distance", type: "number", label: "Distance", init: 10, showIf: (v) => measured(v) },
    { key: "distance2", type: "number", label: "Distance 2", init: 10, showIf: (v) => v.extent === "two_sides" },
    { key: "to", type: "object", label: "Object", hint: "Click the face or the part to go to", showIf: (v) => v.extent === "to_object" },
    { key: "start_offset", type: "number", label: "Start offset (empty: 0)", optional: true },
    { key: "taper", type: "number", label: "Taper angle (°, empty: 0)", optional: true, showIf: (v) => measured(v) },
    { key: "flip", type: "flag", label: "Flip the direction" },
    operation,
  ] },
  revolve: { title: "Revolve", menu: "Create", fields: [
    ...sketched,
    { key: "axis", type: "axis", label: "Axis", hint: "Click a line of the sketch, or choose an axis" },
    { key: "extent", type: "choice", label: "Extent", init: "one_side", options: { one_side: "One side", symmetric: "Symmetric", two_sides: "Two sides" } },
    { key: "angle", type: "number", label: "Angle (°)", init: 360 },
    { key: "angle2", type: "number", label: "Angle 2 (°)", init: 90, showIf: (v) => v.extent === "two_sides" },
    operation,
  ] },
  box: { title: "Box", menu: "Create", fields: [
    { key: "corner", type: "place", label: "Corner", init: [0, 0, 0] },
    { key: "size", type: "place", label: "Size", init: [20, 20, 20] },
    operation,
  ] },
  cylinder: { title: "Cylinder", menu: "Create", fields: [
    { key: "center", type: "place", label: "Base centre", init: [0, 0, 0] },
    { key: "diameter", type: "number", label: "Diameter", init: 20 },
    { key: "height", type: "number", label: "Height", init: 20 },
    operation,
  ] },
  sphere: { title: "Sphere", menu: "Create", fields: [
    { key: "center", type: "place", label: "Centre", init: [0, 0, 0] },
    { key: "diameter", type: "number", label: "Diameter", init: 20 },
    operation,
  ] },
  fillet: { title: "Fillet", menu: "Modify", fields: [
    body,
    { key: "edges", type: "edge", label: "Edges", hint: "Click near the edges of a body" },
    { key: "full_round", type: "flag", label: "Full round (the two edges of a narrow face)" },
    { key: "radius", type: "number", label: "Radius", init: 1, showIf: (v) => !v.full_round },
    { key: "radius_end", type: "number", label: "End radius (empty: the same)", optional: true, showIf: (v) => !v.full_round },
  ] },
  chamfer: { title: "Chamfer", menu: "Modify", fields: [
    body,
    { key: "edges", type: "edge", label: "Edges", hint: "Click near the edges of a body" },
    { key: "type", type: "choice", label: "Chamfer type", init: "equal_distance",
      options: { equal_distance: "Equal distance", two_distances: "Two distances", distance_angle: "Distance and angle" } },
    { key: "distance", type: "number", label: "Distance", init: 1 },
    { key: "distance2", type: "number", label: "Distance 2", init: 1, showIf: (v) => v.type === "two_distances" },
    { key: "angle", type: "number", label: "Angle (°)", init: 45, showIf: (v) => v.type === "distance_angle" },
    { key: "flip", type: "flag", label: "Flip", showIf: (v) => v.type !== "equal_distance" },
  ] },
  shell: { title: "Shell", menu: "Modify", fields: [
    body,
    { key: "faces", type: "face", label: "Faces to remove", optional: true, hint: "Click the faces to open; none makes a closed hollow" },
    { key: "thickness", type: "number", label: "Wall thickness", init: 1 },
  ] },
  combine: { title: "Combine", menu: "Modify", fields: [
    { key: "target", type: "body", label: "Target body" },
    { key: "tools", type: "bodies", label: "Tool bodies", hint: "Click the bodies that change the target" },
    { key: "operation", type: "choice", label: "Operation", init: "join", options: changes },
    { key: "keepTools", type: "flag", label: "Keep the tools" },
  ] },
};

/** The icon of a feature, also of those that only the desktop application can edit (Theme.qml). */
export function featureIcon(type: string) {
  const others: Record<string, string> = {
    base_body: "mesh-to-body", rectangular_pattern: "pattern", path_pattern: "pattern", circular_pattern: "circular-pattern",
    part_on_surface: "surface", fin_on_surface: "surface", fit_selection: "surface", fit_regions: "surface",
    press_pull: "extrude", split: "section", split_face: "section", trim_by_sketch: "section", replace_face: "grow",
    boundary_fill: "combine", align: "move", delete_faces: "delete", draft: "shell", offset_surface: "plane",
    thicken_surface: "thickness",
  };
  const same = ["sketch", "torus", "hole", "sweep", "loft", "mirror", "pattern", "pipe", "rib", "coil",
    "thread", "scale", "plane", "axis", "move"];
  return others[type] ?? (type in KINDS || same.includes(type) ? type : "tool");
}

const shownFields = (type: string, values: Values) => KINDS[type]!.fields.filter((f) => !f.showIf || f.showIf(values));

/** What a dialog starts with: the feature that is edited, or the defaults. */
export function startValues(type: string, feature: Feature | undefined, chosen: number | null): Values {
  const values: Values = {};
  for (const { key, init, type: kind } of KINDS[type]!.fields) {
    if (init !== undefined && !feature) values[key] = init;
    if (kind === "body" && chosen !== null) values[key] = chosen;
  }
  if (!feature) return values;
  const { radius, profiles, ...params } = feature.params!; // profiles by number become points (FeatureDialog.tsx)
  if (type === "revolve") params.axis ??= "Z";
  // A cylinder can be made with a radius by a command.
  if (type === "cylinder" && radius !== undefined) return { ...params, diameter: typeof radius === "number" ? 2 * radius : `2 * (${radius})` };
  const saved = radius === undefined ? params : { ...params, radius };
  for (const { key, init } of KINDS[type]!.fields) if (saved[key] === undefined && init !== undefined) values[key] = init;
  return { ...values, ...saved };
}

const empty = (value: unknown) =>
  value === undefined || value === "" || (Array.isArray(value) && (!value.length || value.some((v) => v === "")));

/** The first field without a value that the feature needs. */
export const missing = (type: string, values: Values): Field | undefined =>
  shownFields(type, values).find((f) => !f.optional && f.type !== "flag" && empty(values[f.key]));

export function order(type: string, values: Values): FeatureOrder {
  const params: Values = {};
  for (const { key } of shownFields(type, values)) if (!empty(values[key])) params[key] = values[key];
  // What was set elsewhere and has no field here stays.
  for (const key of Object.keys(values)) if (!KINDS[type]!.fields.some((f) => f.key === key)) params[key] = values[key];
  return { type, params };
}

/** "12.5" is a number, and "width / 2" an expression. */
export const typed = (text: string) => (text.trim() === "" || Number.isNaN(Number(text)) ? text.trim() : Number(text));

export const points = (references: unknown) =>
  ((references ?? []) as Reference[]).flatMap((r) => (typeof r === "object" ? [r.point] : []));
export { shownFields };
