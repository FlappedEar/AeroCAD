// SPDX-License-Identifier: GPL-3.0-or-later
// The features that can be made and edited here, with the fields of their dialogs: those of the desktop
// application (FeatureDialog.qml). The gateway accepts the same ones (features.py).
import type { Feature, FeatureOrder, Vec3 } from "./api";

export type Values = Record<string, unknown>;
export type Field = {
  key: string;
  label: string;
  /** Without a value. */
  optional?: boolean;
  init?: unknown;
  /** What the engine takes for a feature that was saved without this, where that is not `init`. */
  absent?: unknown;
  /** Only of the dialog: the engine knows it from the other values. */
  local?: boolean;
  showIf?: (values: Values) => boolean;
} & (
  | { type: "number" | "place" | "flag" | "body" }
  | { type: "choice"; options: Record<string, string> }
  /** Chosen in the view; edges and faces belong to the field `body`. */
  | { type: "edge" | "face"; hint: string }
  /** With `parts`, solids, surfaces and scans that are no bodies count too. */
  | { type: "bodies"; hint: string; parts?: boolean }
  | { type: "sketch" }
  | { type: "surface" }
  /** All curves of a sketch, and sketches one after another. */
  | { type: "path" | "sections" }
  /** Closed areas of the field `sketch`, as points in them. */
  | { type: "profiles"; hint: string; listed?: true }
  /** A world or construction axis, or the line that was clicked. `kept`: with the edge or face that it belongs
   *  to, so that it follows the body. `fixed`: only an axis with a name. */
  | { type: "axis"; hint: string; kept?: boolean; fixed?: boolean }
  /** What something goes to: a face, a part or, with `planes`, a construction plane. */
  | { type: "object"; hint: string; planes?: boolean }
  /** A world or construction plane, or a flat face. `curved`: a round face instead, where it was clicked. */
  | { type: "plane"; hint: string; curved?: boolean }
  /** One place on the field `body`: the point itself, or the face there. */
  | { type: "spot"; hint: string; of: "point" | "face" }
);
export type Menu = "Create" | "Modify" | "Construct";
export type Kind = {
  title: string;
  /** Without one it can only be edited. */
  menu?: Menu;
  /** The engine's type, where one has several dialogs. */
  type?: string;
  fields: Field[];
  /** From the engine's parameters to the values of the fields, and back. */
  read?: (params: Values) => Values;
  write?: (params: Values, values: Values) => Values;
};

const OPERATIONS = { new_body: "New body", join: "Join", cut: "Cut", intersect: "Intersect" };
const operation: Field = { key: "operation", type: "choice", label: "Operation", init: "new_body", options: OPERATIONS };
const { new_body: _, ...changes } = OPERATIONS;
const copies: Field = { key: "operation", type: "choice", label: "Operation", init: "join", options: { join: "Join", new_body: "New body" } };
const body: Field = { key: "body", type: "body", label: "Body" };
const WORLD = { X: "X", Y: "Y", Z: "Z" };
const LINE = "Click an edge, a round face or a construction axis";
const PLANE = "Click a flat face or a construction plane, or choose a plane";
const section: Field = { key: "section", type: "choice", label: "Section", init: "circular", options: { circular: "Circular", square: "Square" } };
const handedness: Field = { key: "handedness", type: "choice", label: "Handedness", init: "right", options: { right: "Right", left: "Left" } };
const path: Field = { key: "path", type: "path", label: "Path sketch" };

const sketched: Field[] = [
  { key: "sketch", type: "sketch", label: "Sketch" },
  { key: "points", type: "profiles", label: "Profiles", hint: "Click closed areas of the sketch" },
];
const outlines: Field = { key: "points", type: "profiles", listed: true, label: "Closed outlines", hint: "Click areas in the view to include or exclude them" };
/** Extents with a distance. */
const measured = ({ extent }: Values) => ["one_side", "symmetric", "two_sides"].includes(extent as string);
/** An expression counts as something else than the number. */
const not = (key: string, value: number) => (v: Values) => v[key] !== undefined && v[key] !== "" && Number(v[key]) !== value;

const walls: Field[] = [
  { key: "path", type: "path", label: "Curve sketch" },
  { key: "thickness", type: "number", label: "Thickness", init: 3 },
  { key: "extent", type: "choice", label: "Extent", init: "distance", options: { distance: "Distance", to_object: "To the next body" } },
  { key: "depth", type: "number", label: "Height", init: 10, showIf: (v) => v.extent !== "to_object" },
  { key: "to", type: "object", label: "Next body", hint: "Click the face or the part that it grows up to", showIf: (v) => v.extent === "to_object" },
  { key: "direction", type: "choice", label: "Direction", init: "normal", options: { normal: "Normal to the sketch", parallel: "Along the sketch plane" } },
  { key: "flip", type: "flag", label: "Flip the side" },
  operation,
];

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
    { key: "axis", type: "axis", label: "Axis", absent: "Z", hint: "Click a line of the sketch, an edge, a round face or a construction axis" },
    { key: "extent", type: "choice", label: "Extent", init: "one_side", options: { one_side: "One side", symmetric: "Symmetric", two_sides: "Two sides" } },
    { key: "angle", type: "number", label: "Angle (°)", init: 360 },
    { key: "angle2", type: "number", label: "Angle 2 (°)", init: 90, showIf: (v) => v.extent === "two_sides" },
    operation,
  ] },
  sweep: { title: "Sweep", menu: "Create", fields: [
    { ...sketched[0]!, label: "Profile sketch" },
    sketched[1]!,
    path,
    { key: "orientation", type: "choice", label: "Orientation", init: "perpendicular", options: { perpendicular: "Perpendicular", parallel: "Parallel" } },
    { key: "twist", type: "number", label: "Twist angle (°, empty: 0)", optional: true },
    { key: "end_scale", type: "number", label: "Size at the end (empty: 1)", optional: true },
    operation,
  ] },
  loft: { title: "Loft", menu: "Create", fields: [
    { key: "sections", type: "sections", label: "Sketches, in this order" },
    { key: "ruled", type: "flag", label: "Straight between the profiles" },
    operation,
  ] },
  trim_by_sketch: { title: "Trim surface", menu: "Modify", fields: [
    { key: "id", type: "surface", label: "Exact surface" },
    sketched[0]!, outlines,
    { key: "keep", type: "choice", label: "Keep", init: "inside", options: { inside: "Inside", outside: "Outside" } },
    { key: "extent", type: "choice", label: "Surface extent", init: "extend", local: true,
      options: { extend: "Extend to the outlines", bounded: "Keep the existing boundary" } },
  ], read: ({ extend, ...p }) => ({ ...p, extent: extend === false ? "bounded" : "extend" }),
    write: (p, v) => ({ ...p, extend: v.extent === "extend" }) },
  part_on_surface: { title: "Part on surface", menu: "Create", fields: [
    { ...sketched[0]!, label: "Surface sketch" }, outlines,
    { key: "thickness", type: "number", label: "Thickness", init: 2 },
    { key: "side", type: "choice", label: "Side", init: "outside", absent: "inside", options: { inside: "Inside", outside: "Outside", both: "Both" } },
    { key: "thickness_end", type: "number", label: "End thickness (0 keeps it constant)", init: 0 },
    { key: "ridge_height", type: "number", label: "Ridge height", init: 0 },
    { key: "ridge_position", type: "number", label: "Crest position (0–1)", init: 0.5, showIf: not("ridge_height", 0) },
    { key: "ridge_width", type: "number", label: "Ridge width (0 spans the part)", init: 0, showIf: not("ridge_height", 0) },
    { key: "fade_in", type: "number", label: "Fade in", init: 0, showIf: not("ridge_height", 0) },
    { key: "fade_out", type: "number", label: "Fade out", init: 0, showIf: not("ridge_height", 0) },
    { key: "along", type: "choice", label: "Ridge and taper along", init: "auto",
      options: { auto: "Longer side", x: "Sketch X", y: "Sketch Y" },
      showIf: (v) => not("ridge_height", 0)(v) || not("thickness_end", 0)(v) },
  ] },
  fin_on_surface: { title: "Fin on surface", menu: "Create", fields: [
    { ...sketched[0]!, label: "Fin sketch" }, outlines,
    { key: "thickness", type: "number", label: "Thickness", init: 2 },
    { key: "rootFillet", type: "number", label: "Root fillet", init: 0 },
    { key: "count", type: "number", label: "Count (1–20)", init: 1 },
    { key: "spacing", type: "number", label: "Spacing", init: 40, showIf: not("count", 1) },
    { key: "mirror", type: "flag", label: "Mirror fins" },
    { key: "mirrorPlane", type: "choice", label: "Mirror plane", init: "auto",
      options: { auto: "Scan symmetry", yz: "YZ", xz: "XZ", xy: "XY" }, showIf: (v) => !!v.mirror },
  ] },
  rib: { title: "Rib", menu: "Create", fields: walls },
  web: { title: "Web", menu: "Create", type: "rib", fields: walls },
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
  ], read: fromRadius },
  sphere: { title: "Sphere", menu: "Create", fields: [
    { key: "center", type: "place", label: "Centre", init: [0, 0, 0] },
    { key: "diameter", type: "number", label: "Diameter", init: 20 },
    operation,
  ] },
  torus: { title: "Torus", menu: "Create", fields: [
    { key: "center", type: "place", label: "Centre", init: [0, 0, 0] },
    { key: "diameter", type: "number", label: "Ring diameter", init: 40 },
    { key: "tube_diameter", type: "number", label: "Tube diameter", init: 10 },
    operation,
  ] },
  coil: { title: "Coil", menu: "Create", fields: [
    { key: "diameter", type: "number", label: "Outer diameter", init: 30 },
    { key: "section_size", type: "number", label: "Wire diameter (square: side)", init: 4 },
    { key: "by", type: "choice", label: "Size by", init: "pitch", local: true, options: {
      pitch: "Revolutions and pitch", height: "Revolutions and height", both: "Height and pitch",
    } },
    { key: "revolutions", type: "number", label: "Revolutions", init: 5, showIf: (v) => v.by !== "both" },
    { key: "pitch", type: "number", label: "Pitch", init: 8, showIf: (v) => v.by !== "height" },
    { key: "height", type: "number", label: "Height", init: 40, showIf: (v) => v.by !== "pitch" },
    { key: "axis", type: "axis", label: "Axis", init: "Z", hint: `${LINE}; the coil starts on it` },
    section,
    handedness,
    operation,
  ], read: (p) => ({ ...p, by: p.height === undefined ? "pitch" : p.revolutions === undefined ? "both" : "height" }) },
  pipe: { title: "Pipe", menu: "Create", fields: [
    path,
    section,
    { key: "diameter", type: "number", label: "Outer diameter (square: side)", init: 10 },
    { key: "thickness", type: "number", label: "Wall thickness (empty: solid)", optional: true },
    operation,
  ], read: fromRadius },
  hole: { title: "Hole", menu: "Create", fields: [
    body,
    { key: "placement", type: "choice", label: "Placement", init: "face", local: true, options: { face: "Where a face is clicked", sketch: "At the points of a sketch" } },
    { key: "point", type: "spot", label: "Position", of: "point", hint: "Click a flat face", showIf: (v) => v.placement !== "sketch" },
    { key: "sketch", type: "sketch", label: "Sketch with points", showIf: (v) => v.placement === "sketch" },
    { key: "diameter", type: "number", label: "Diameter", init: 5 },
    { key: "depth", type: "number", label: "Depth (empty: through all)", optional: true },
    { key: "hole_type", type: "choice", label: "Hole type", init: "simple", options: { simple: "Simple", counterbore: "Counterbore", countersink: "Countersink" } },
    { key: "cbore_diameter", type: "number", label: "Counterbore diameter", init: 10, showIf: (v) => v.hole_type === "counterbore" },
    { key: "cbore_depth", type: "number", label: "Counterbore depth", init: 3, showIf: (v) => v.hole_type === "counterbore" },
    { key: "csink_diameter", type: "number", label: "Countersink diameter", init: 10, showIf: (v) => v.hole_type === "countersink" },
    { key: "csink_angle", type: "number", label: "Countersink angle (°)", init: 90, showIf: (v) => v.hole_type === "countersink" },
    { key: "flip", type: "flag", label: "Flip the direction", showIf: (v) => v.placement === "sketch" },
  ], read: ({ through, deletedSketchPoints, on: _, ...p }) => ({ // the engine keeps the note of the face itself
    ...p, placement: p.sketch === undefined ? "face" : "sketch",
    ...(through === true && { depth: undefined }),
    // Some of the chosen points are gone: all that are left, as after another choice of the sketch.
    ...(deletedSketchPoints === true && { sketch_points: undefined }),
  }), write: (p) => (p.sketch === undefined ? { ...p, sketch_points: undefined } : p) },
  thread: { title: "Thread", menu: "Create", fields: [
    body,
    { key: "faces", type: "face", label: "Round faces", hint: "Click the cylinder or the hole to thread" },
    { key: "pitch", type: "number", label: "Pitch", init: 1.5 },
    { key: "depth", type: "number", label: "Depth (empty: by the pitch)", optional: true },
    { key: "length", type: "number", label: "Length (empty: the whole face)", optional: true },
    handedness,
    { key: "flip", type: "flag", label: "Start at the other end" },
  ] },
  mirror: { title: "Mirror", menu: "Create", fields: [
    body,
    { key: "plane", type: "plane", label: "Mirror plane", init: "YZ", hint: PLANE },
    { key: "offset", type: "number", label: "Plane offset (empty: 0)", optional: true },
    copies,
  ] },
  rectangular_pattern: { title: "Rectangular pattern", menu: "Create", fields: [
    body,
    { key: "direction", type: "choice", label: "Direction", init: "X", options: WORLD },
    { key: "count", type: "number", label: "Quantity", init: 3 },
    { key: "spacing", type: "number", label: "Spacing", init: 30 },
    { key: "direction2", type: "choice", label: "Direction 2", init: "Y", options: WORLD },
    { key: "count2", type: "number", label: "Quantity 2", init: 1 },
    { key: "spacing2", type: "number", label: "Spacing 2", init: 30, showIf: not("count2", 1) },
    copies,
  ] },
  circular_pattern: { title: "Circular pattern", menu: "Create", fields: [
    body,
    { key: "axis", type: "axis", label: "Axis", init: "Z", hint: LINE },
    { key: "count", type: "number", label: "Quantity", init: 6 },
    { key: "angle", type: "number", label: "Total angle (°)", init: 360 },
    copies,
  ] },
  path_pattern: { title: "Pattern on path", menu: "Create", fields: [
    body,
    path,
    { key: "count", type: "number", label: "Quantity", init: 4 },
    { key: "distance_type", type: "choice", label: "Distance is", init: "extent", options: { extent: "That of all together", spacing: "Between two of them" } },
    { key: "distance", type: "number", label: "Distance (empty: the whole path)", optional: true },
    { key: "orientation", type: "choice", label: "Orientation", init: "identical", options: { identical: "Identical", path_direction: "Turned with the path" } },
    { key: "flip", type: "flag", label: "Start at the other end" },
    copies,
  ] },
  boundary_fill: { title: "Boundary fill", menu: "Create", fields: [
    { key: "tools", type: "bodies", label: "Tool bodies", hint: "Click the bodies and surfaces around the space", parts: true },
    { key: "removeTools", type: "flag", label: "Remove the tools" },
  ] },
  press_pull: { title: "Press pull", menu: "Modify", fields: [
    body,
    { key: "faces", type: "face", label: "Faces", hint: "Click the faces to move" },
    { key: "distance", type: "number", label: "Distance (negative: inwards)", init: 5 },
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
  draft: { title: "Draft", menu: "Modify", fields: [
    body,
    { key: "faces", type: "face", label: "Faces to tilt", hint: "Click the side faces" },
    { key: "plane", type: "plane", label: "Fixed plane", init: "XY", hint: PLANE },
    { key: "angle", type: "number", label: "Angle (°, negative: outwards)", init: 3 },
  ] },
  scale: { title: "Scale", menu: "Modify", fields: [
    body,
    { key: "each", type: "flag", label: "Another factor along each axis", local: true },
    { key: "factor", type: "number", label: "Factor", init: 1, showIf: (v) => !v.each },
    { key: "factor_x", type: "number", label: "Factor along X", init: 1, showIf: (v) => !!v.each },
    { key: "factor_y", type: "number", label: "Factor along Y", init: 1, showIf: (v) => !!v.each },
    { key: "factor_z", type: "number", label: "Factor along Z", init: 1, showIf: (v) => !!v.each },
  ], read: (p) => ({ ...p, each: ["factor_x", "factor_y", "factor_z"].some((k) => p[k] !== undefined) || undefined }) },
  combine: { title: "Combine", menu: "Modify", fields: [
    { key: "target", type: "body", label: "Target body" },
    { key: "tools", type: "bodies", label: "Tool bodies", hint: "Click the bodies, surfaces or scans that change the target", parts: true },
    { key: "operation", type: "choice", label: "Operation", init: "join", options: changes },
    { key: "flip", type: "flag", label: "The other side (of a surface or a scan)", showIf: (v) => !!v.flip || listed(v.tools).some((t) => typeof t === "object") },
    { key: "keepTools", type: "flag", label: "Keep the tools", showIf: (v) => !listed(v.tools).length || listed(v.tools).some((t) => typeof t !== "object") },
  ] },
  split: { title: "Split body", menu: "Modify", fields: [
    body,
    { key: "plane", type: "plane", label: "Splitting plane", init: "YZ", hint: PLANE },
    { key: "offset", type: "number", label: "Offset (empty: 0)", optional: true },
  ] },
  split_face: { title: "Split face", menu: "Modify", fields: [
    body,
    { key: "faces", type: "face", label: "Faces to split", hint: "Click the faces that the plane cuts" },
    { key: "plane", type: "plane", label: "Splitting plane", init: "YZ", hint: PLANE },
    { key: "offset", type: "number", label: "Offset (empty: 0)", optional: true },
  ] },
  replace_face: { title: "Replace face", menu: "Modify", fields: [
    body,
    { key: "faces", type: "face", label: "Faces to replace", hint: "Click the flat faces that move" },
    { key: "to", type: "object", label: "Replace with", hint: "Click a face, a part or a construction plane", planes: true },
  ] },
  delete_faces: { title: "Delete face", menu: "Modify", fields: [
    body,
    { key: "faces", type: "face", label: "Faces to delete", hint: "Click every face of the hole, the fillet or the boss" },
  ] },
  move: { title: "Move body", menu: "Modify", fields: [
    body,
    { key: "translate", type: "place", label: "Move by", init: [0, 0, 0] },
    { key: "axis", type: "axis", label: "Turn about", init: "Z", fixed: true, hint: "Click a construction axis" },
    { key: "angle", type: "number", label: "Angle (°)", init: 0 },
    { key: "scale", type: "number", label: "Scale (factor)", init: 1 },
    { key: "copy", type: "flag", label: "Make a copy" },
  ] },
  align: { title: "Align", menu: "Modify", fields: [
    { ...body, label: "Body to move" } as Field,
    { key: "face", type: "spot", label: "Face of this body", of: "face", hint: "Click the flat face that goes onto the other" },
    { key: "to", type: "plane", label: "Face or plane to lie on", hint: "Click a flat face of another body, or choose a plane" },
    { key: "offset", type: "number", label: "Gap (empty: 0)", optional: true },
    { key: "center", type: "flag", label: "Centre it on the face" },
    { key: "flip", type: "flag", label: "Face the same way" },
  ] },
  plane: { title: "Plane", menu: "Construct", fields: [
    { key: "base", type: "plane", label: "Base plane", init: "XY", hint: PLANE },
    { key: "offset", type: "number", label: "Offset", init: 10, absent: 0 },
    { key: "angle", type: "number", label: "Angle (°)", init: 0 },
    { key: "turn", type: "choice", label: "Turn about", init: "x", local: true, showIf: not("angle", 0),
      options: { x: "The X axis of the plane", y: "The Y axis of the plane", line: "An edge or an axis" } },
    { key: "about", type: "axis", label: "Edge or axis", init: "Z", hint: LINE, showIf: (v) => v.turn === "line" && not("angle", 0)(v) },
  ], read: ({ axis, ...p }) => ({ ...p, turn: p.about !== undefined ? "line" : axis === "y" ? "y" : "x" }),
  write: (p, { turn }) => (turn === "y" && p.about === undefined ? { ...p, axis: "y" } : p) },
  midplane: { title: "Midplane", menu: "Construct", type: "plane", fields: [
    { key: "base", type: "plane", label: "First plane or face", hint: PLANE },
    { key: "base2", type: "plane", label: "Second plane or face", hint: PLANE },
  ] },
  plane_tangent: { title: "Tangent plane", menu: "Construct", type: "plane", fields: [
    { key: "tangent", type: "plane", label: "Curved face", hint: "Click a round face where the plane touches it", curved: true },
    { key: "offset", type: "number", label: "Offset from the face (empty: 0)", optional: true },
  ] },
  plane_path: { title: "Plane along path", menu: "Construct", type: "plane", fields: [
    path,
    { key: "position", type: "number", label: "Position (0: the start, 1: the end)", init: 0.5, absent: 0 },
    { key: "offset", type: "number", label: "Offset along the path (empty: 0)", optional: true },
  ] },
  plane_points: { title: "Plane through points", type: "plane", fields: ["First point", "Second point", "Third point"].map((label, i) =>
    ({ key: `p${i}`, type: "place", label })),
  read: ({ points, ...p }) => ({ ...p, ...Object.fromEntries((points as unknown[]).map((point, i) => [`p${i}`, point])) }),
  write: ({ p0, p1, p2, ...p }) => ({ ...p, points: [p0, p1, p2] }) },
  axis: { title: "Axis", menu: "Construct", fields: [
    { key: "mode", type: "choice", label: "Through", init: "line", local: true, options: {
      line: "An edge, a round face or an axis", points: "Two points", plane: "Across a plane", planes: "Where two planes meet",
    } },
    { key: "line", type: "axis", label: "Axis", init: "Z", hint: LINE, kept: true, showIf: (v) => v.mode === "line" },
    { key: "from", type: "place", label: "From", init: [0, 0, 0], showIf: (v) => v.mode === "points" },
    { key: "to", type: "place", label: "To", init: [0, 0, 10], showIf: (v) => v.mode === "points" },
    { key: "plane", type: "plane", label: "Plane", init: "XY", hint: PLANE, showIf: (v) => v.mode === "plane" || v.mode === "planes" },
    { key: "plane2", type: "plane", label: "Second plane", init: "XZ", hint: PLANE, showIf: (v) => v.mode === "planes" },
  ], read: ({ edge, face, ...p }) => ({
    ...p,
    ...(edge !== undefined && { line: { edge } }),
    ...(face !== undefined && { line: { face } }),
    mode: p.from !== undefined ? "points" : p.plane2 !== undefined ? "planes" : p.plane !== undefined ? "plane" : "line",
  }), write: ({ line, ...p }) => {
    const on = typeof line === "object" && line !== null && ("edge" in line || "face" in line);
    return { ...p, ...(on ? line : line !== undefined && { line }), ...(p.plane2 !== undefined && { point: undefined }) };
  } },
};

const listed = (value: unknown) => (value ?? []) as unknown[];

/** By a command it can be made with a radius. */
function fromRadius({ radius, ...params }: Values): Values {
  if (radius === undefined) return params;
  return { diameter: typeof radius === "number" ? 2 * radius : `2 * (${radius})`, ...params };
}

/** The dialog that a feature of the timeline is edited in. */
export function kindOf({ type, params }: Feature): string {
  if (type !== "plane" || !params) return type;
  return params.points ? "plane_points" : params.path ? "plane_path" : params.tangent ? "plane_tangent" : params.base2 ? "midplane" : "plane";
}

/** The icon of a feature, also of those that only the desktop application can edit (Theme.qml). */
export function featureIcon(type: string) {
  const others: Record<string, string> = {
    base_body: "mesh-to-body", rectangular_pattern: "pattern", path_pattern: "pattern", circular_pattern: "circular-pattern",
    trim_by_sketch: "trim", part_on_surface: "surface", fin_on_surface: "surface", fit_selection: "surface", fit_regions: "surface",
    press_pull: "extrude", split: "section", split_face: "section", replace_face: "grow",
    boundary_fill: "combine", align: "move", delete_faces: "delete", draft: "shell", offset_surface: "plane",
    thicken_surface: "thickness", midplane: "plane", plane_tangent: "plane", plane_path: "plane", web: "rib",
  };
  const same = ["sketch", "torus", "hole", "sweep", "loft", "mirror", "pattern", "pipe", "rib", "coil",
    "thread", "scale", "plane", "axis", "move"];
  return others[type] ?? (type in KINDS || same.includes(type) ? type : "tool");
}

const shownFields = (type: string, values: Values) => KINDS[type]!.fields.filter((f) => !f.showIf || f.showIf(values));

/** What a dialog starts with: the feature that is edited, or the defaults. */
export function startValues(type: string, feature: Feature | undefined, chosen: number | null): Values {
  const { fields, read = (params) => params } = KINDS[type]!;
  if (!feature) {
    const values: Values = {};
    for (const { key, init, type: kind } of fields) {
      if (init !== undefined) values[key] = init;
      if (kind === "body" && chosen !== null) values[key] = chosen;
    }
    return values;
  }
  const { profiles: _, ...params } = feature.params!; // by number; they become points (FeatureDialog.tsx)
  const values = read(params);
  for (const { key, init, absent = init } of fields) if (values[key] === undefined && absent !== undefined) values[key] = absent;
  return values;
}

const empty = (value: unknown) =>
  value === undefined || value === "" || (Array.isArray(value) && (!value.length || value.some((v) => v === "")));

/** The first field without a value that the feature needs. */
export const missing = (type: string, values: Values): Field | undefined =>
  shownFields(type, values).find((f) => !f.optional && f.type !== "flag" &&
    (empty(values[f.key]) || (f.type === "sections" && (values[f.key] as unknown[]).length < 2)));

export function order(type: string, values: Values): FeatureOrder {
  const { type: engine = type, fields, write = (given: Values) => given } = KINDS[type]!;
  const params: Values = {};
  for (const { key, local } of shownFields(type, values)) if (!local && !empty(values[key])) params[key] = values[key];
  // What was set elsewhere and has no field here stays.
  for (const key of Object.keys(values)) if (!fields.some((f) => f.key === key)) params[key] = values[key];
  return { type: engine, params: write(params, values) };
}

/** "12.5" and "12,5" are numbers, and "width / 2" is an expression. */
export const typed = (text: string) => {
  const plain = /^\s*[+-]?\d*,\d+\s*$/.test(text) ? text.replace(",", ".") : text;
  return plain.trim() === "" || Number.isNaN(Number(plain)) ? plain.trim() : Number(plain);
};

/** The places that were clicked, wherever they are in a value. */
export function points(value: unknown): Vec3[] {
  if (Array.isArray(value)) return value.flatMap(points);
  if (typeof value !== "object" || value === null) return [];
  const { point, ...others } = value as { point?: Vec3 };
  return [...(point ? [point] : []), ...Object.values(others).flatMap(points)];
}
export { shownFields };
