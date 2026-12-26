// SPDX-License-Identifier: GPL-3.0-or-later
// The gateway's API (docs/web/api.md).
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import type { Constraint, CurvePoint } from "./constrain";
import type { Drawn, Sketch, Solved, Vec2 } from "./sketch";

export type Vec3 = [number, number, number];
export type Bounds = { min: Vec3; max: Vec3; size: Vec3 };

export type Part = {
  id: number;
  name: string;
  kind: string;
  visible: boolean;
  /** "#rrggbb", or empty for the default colour. */
  color: string;
  vertices: number;
  triangles: number;
  exact: boolean;
  bounds: Bounds | null;
  geometry: string;
  /** The selected area, in triangles of the original mesh. */
  selection: { triangles: number; area: number; digest: string } | null;
  /** How well a surface that was fitted to a scan follows it, in mm. */
  fit: Deviation | null;
  /** So small or so big that the wrong unit is the likely reason. */
  unlikelySize: boolean;
  /** The number that features know a body of the timeline by. */
  body: number | null;
  /** Stable even if the sketch or its part is renamed independently. */
  sketch: number | null;
  file: string;
};

/** Millimetres or degrees, or an expression with units and parameters. */
export type Value = number | string;
/** An edge or a face, by a point on it; the engine adds notes that help to find it again. */
export type Reference = { point: Vec3 } | number;
export type FeatureOrder = { type: string; params: Record<string, unknown> };
export type Feature = {
  id: number;
  type: string;
  name: string;
  suppressed: boolean;
  status: "ok" | "error" | "suppressed" | "rolled_back";
  error: string;
  warnings: string[];
  /** Null when it cannot be edited here. */
  params: Record<string, unknown> | null;
  /** What a sketch was drawn on, or across: a scan, a surface or a curved body. */
  over: { part: number; across: boolean } | null;
};

/** Of the user. Without a value it uses something that is not there any more. */
export type Parameter = { name: string; expression: string; comment: string; value?: number; error?: string };

/** What `add_curves` takes; sizes can be expressions. Angles are in degrees, counter-clockwise. */
export type Curve = { construction?: boolean } & (
  | { type: "line"; start: Vec2; end: Vec2 }
  | { type: "rectangle"; corner: Vec2; width: Value; height: Value }
  | { type: "center_rectangle"; center: Vec2; width: Value; height: Value }
  | { type: "three_point_rectangle"; start: Vec2; end: Vec2; height: Value }
  | { type: "circle"; center: Vec2; diameter: Value }
  | { type: "arc"; start: Vec2; through: Vec2; end: Vec2 }
  | { type: "center_arc"; center: Vec2; radius: Value; startAngle: number; endAngle: number }
  | { type: "tangent_arc"; from: { curve: number; point: "start" | "end" }; end: Vec2 }
  | { type: "tangent_circle"; curves: number[]; near: Vec2 }
  | { type: "polygon"; mode: "inscribed" | "circumscribed"; center: Vec2; radius: Value; sides: number; angle: number }
  | { type: "polygon"; mode: "edge"; start: Vec2; end: Vec2; sides: number }
  | { type: "slot"; mode: "center_to_center" | "overall"; start: Vec2; end: Vec2; width: Value }
  | { type: "slot"; mode: "center_point"; center: Vec2; end: Vec2; width: Value }
  | { type: "arc_slot"; center: Vec2; radius: Value; width: Value; start_angle: number; end_angle: number }
  | { type: "ellipse"; center: Vec2; major_radius: Value; minor_radius: Value; angle: number }
  | { type: "elliptical_arc"; center: Vec2; major_radius: Value; minor_radius: Value; angle: number; start_angle: number; end_angle: number }
  | { type: "conic"; start: Vec2; end: Vec2; apex: Vec2; rho: Value }
  | { type: "control_spline"; points: Vec2[]; closed: boolean; degree: number }
  | { type: "text"; at: Vec2; text: string; height: Value; angle: number }
  | ({ type: "airfoil"; at: Vec2; chord: Value; angle: number } & ({ naca: string } | { dat: string }))
  | { type: "spline"; points: Vec2[]; closed: boolean }
  | { type: "point"; at: Vec2 }
);
/** A world plane, a construction plane, or a flat face of a body by a point on it; or over a scan, a surface or
 *  a curved body, on the plane that fits it best, or `across` it for a fin. */
export type SketchOn =
  | "XY" | "XZ" | "YZ" | { plane: number } | { body: number; point: Vec3 }
  | { part: number; point?: Vec3; useSelection?: boolean; facing?: Vec3; across?: boolean; angle?: number };

export type Deviation = { maxDeviation: number; tolerance: number; withinTolerance: boolean };

export type FitMethod = "auto" | "plane" | "unfold";
export type FitOrder = { part: number; tolerance: number } & (
  | { kind: "smooth"; method: FitMethod }
  | { kind: "patches"; creaseAngle: number; blendRings: number }
);
/** What takes seconds to minutes and runs beside the commands, one at a time. */
export type TaskOrder = FitOrder | { kind: "import"; asset: string; units: string } | ExportCheckOrder;
export type ExportCheckOrder = { kind: "export_check"; part: number; format: "stl" | "step" };

/** The task that is running, or how the last one ended. */
export type Task = {
  id: string;
  state: "running" | "stopping" | "finished" | "failed" | "cancelled";
  /** Of an import. */
  file?: string;
  /** Of a fit: the scan, and how many of its triangles. */
  part?: number;
  triangles: number;
  /** Patches of a fit, percent of an import or of an export check. */
  done: number;
  total: number;
  /** What an export check is doing. */
  text: string;
  message: string;
} & ({ kind: "export_check"; result: ExportReport | null } | {
  kind: Exclude<TaskOrder["kind"], "export_check">;
  result: (Partial<Deviation> & {
    id: number; name: string; warnings: string[]; faces?: number; solid?: boolean; freeEdges?: number;
  }) | null;
});

export type SessionStatus = {
  /** Another one after the project was opened again; its revisions need not go on from here. */
  session: string;
  revision: number;
  dirty: boolean;
  saving: boolean;
  saveError: string;
  lostChanges: boolean;
  /** A copy of unsaved changes from before a crash or restart. */
  recovery: { revision: number; copiedAt: number } | null;
  savedRevision: number | null;
  savedAt: number | null;
  task: Task | null;
};

export type Variant = { id: number; name: string };
export type VariantCommand =
  | { action: "duplicate_variant"; name?: string }
  | { action: "rename_variant"; variant: number; name: string }
  | { action: "activate_variant"; variant: number }
  | { action: "toggle_variant" }
  | { action: "delete_variant"; variant: number };

export type Differences = {
  parameters: { name: string; a: string | null; b: string | null }[];
  features: {
    id: number;
    name: string;
    change: "only_in_a" | "only_in_b" | "modified";
    suppressed?: { a: boolean; b: boolean };
    /** When it was renamed. */
    names?: { a: string; b: string };
    fields: { path: string; op: string; value?: number | boolean }[];
  }[];
  /** `order`: common steps come in another order. `marker`: how many of the `steps` are applied. */
  timeline: { order?: true; marker?: { a: number; b: number }; steps?: { a: number; b: number } };
};

/** What needs a part in one variant. `maybe`: a step that changes whatever body it touches. */
export type Uses = {
  id: number;
  name: string;
  active: boolean;
  steps: { id: number; name: string; type: string; maybe: boolean }[];
  parts: string[];
};

export type Project = SessionStatus & {
  variants: { active: number; previous: number; items: Variant[] };
  id: string;
  name: string;
  bounds: Bounds | null;
  parts: Part[];
  dimensions: Dimension[];
  /** Features after the marker, which is a number of features, are rolled back. */
  timeline: {
    features: Feature[];
    marker: number;
    /** The sketch that the timeline is rolled back for. */
    editing: number | null;
    parameters: Parameter[];
  };
  /** The part that Isolate shows alone. */
  isolated: number | null;
  history: { canUndo: boolean; canRedo: boolean; undoLabel: string; redoLabel: string };
};

export type Shows = "distance" | "angle" | "thickness" | "radius" | "length";
/** A measurement that stays in the view and follows its `parts`. Without a value it cannot be measured any more. */
export type Dimension = { id: number; parts: number[]; show: Shows; value?: number; unit?: "mm" | "deg"; pointA?: Vec3; pointB?: Vec3; error?: string };

export type ProjectEntry = {
  id: string;
  name: string;
  modified: number;
  savedAt: number | null;
  parts: number;
  triangles: number;
};

export type Asset = { id: string; name: string };

export const UNITS = { mm: "Millimetres", cm: "Centimetres", m: "Metres", in: "Inches", ft: "Feet", um: "Micrometres" };

/** The camera that something was drawn in; `height` is that of the picture in mm at the model. */
export type Look = {
  eye: Vec3; forward: Vec3; up: Vec3; fov: number; aspect: number; orthographic: boolean; height: number;
};
/** In the picture, from 0 to 1, left to right and top to bottom. */
export type OnScreen = [number, number];
export type SelectionMode = "replace" | "add" | "subtract";

export type Command =
  | VariantCommand
  | { action: "rename"; part: number; name: string }
  | { action: "set_visible"; part: number; visible: boolean }
  | { action: "remove"; part: number; confirmed?: boolean }
  | { action: "duplicate" | "isolate"; part: number }
  | { action: "set_color"; part: number; color: string }
  | { action: "unisolate" }
  | { action: "repair"; part: number; mergeDistance: number; maxHoleEdges: number }
  | { action: "flip_normals"; part: number }
  | { action: "convert_units"; part: number; units: string }
  | { action: "calibrate"; part: number; a: Vec3; b: Vec3; distance: number; units: string }
  | { action: "align"; part: number; points: Vec3[]; target: "xy" | "xz" | "yz"; flip: boolean; keepPosition: boolean }
  | { action: "place"; part: number; onFloor: boolean }
  | ({ action: "move"; part: number } & Turn)
  | {
      action: "select_region"; view: Look; section: Plane | null; path: OnScreen[]; mode: SelectionMode;
      maxAngle: number; maxSeedAngle: number;
    }
  | {
      action: "select_brush"; view: Look; section: Plane | null; path: OnScreen[]; mode: SelectionMode;
      radius: number; connected: boolean;
    }
  | { action: "select_lasso"; part: number; view: Look; polygon: OnScreen[]; mode: SelectionMode; visibleOnly: boolean }
  | { action: "grow_selection"; part: number; steps: number }
  | { action: "invert_selection" | "clear_selection"; part: number }
  | { action: "offset_surface"; part: number; distance: number }
  | { action: "thicken_surface"; part: number; thickness: number; side: Side }
  | { action: "keep_dimension"; picks: Pick[]; section: Plane | null; show: Shows }
  | { action: "remove_dimension"; dimension: number }
  | { action: "remove_dimensions" }
  | { action: "convert_to_body"; part: number }
  | FeatureCommand
  | { action: "create_sketch"; on: SketchOn; offset?: Value }
  | { action: "edit_sketch"; sketch: number }
  | { action: "finish_sketch" }
  | SketchChange
  | { action: "rename_feature"; id: number; name: string }
  | { action: "suppress_feature"; id: number; suppressed: boolean }
  | { action: "delete_feature"; id: number }
  | { action: "move_feature"; id: number; position: number }
  | { action: "set_marker"; position: number }
  | { action: "set_parameter"; name: string; expression: string; comment?: string }
  | { action: "remove_parameter"; name: string }
  | { action: "undo" }
  | { action: "redo" };

/** Curves are told by their index. */
export type SketchChange = { sketch: number } & (
  | { action: "add_curves"; curves: Curve[] }
  | { action: "delete_curves"; curves: number[] }
  | { action: "set_construction"; curves: number[]; construction: boolean }
  | { action: "add_constraints"; constraints: Constraint[] }
  | { action: "edit_constraint"; index: number; value: Value }
  | { action: "remove_constraint"; index: number }
  | { action: "move_point"; point: CurvePoint; to: Vec2 }
  | { action: "move_curves"; curves: number[]; dx: number; dy: number; angle: number; copy: boolean }
  | { action: "scale_curves"; curves: number[]; factor: number; point?: Vec2 }
  | { action: "stretch_sketch"; window: [Vec2, Vec2]; dx: number; dy: number }
  | { action: "circular_pattern"; curves: number[]; center: Vec2; count: number; angle: number }
  | { action: "rectangular_pattern"; curves: number[]; count_x: number; spacing_x: number; count_y: number; spacing_y: number; angle: number }
  | { action: "mirror_curves"; curves: number[]; line: number }
  | { action: "offset_curves"; curves: number[]; distance: number }
  | { action: "fillet_corner"; curves: number[]; radius: number }
  | { action: "chamfer_corner"; curves: number[]; distance: number }
  | { action: "trim_curve" | "break_curve" | "extend_curve"; curve: number; at: Vec2 }
  | { action: "project_edges"; body: number; edges: Reference[] }
  | { action: "intersect_body"; body: number }
);

export type FeatureCommand =
  | { action: "add_feature"; feature: FeatureOrder }
  | { action: "edit_feature"; id: number; feature: FeatureOrder };

/** Scaled and turned (degrees) about its middle, then moved. */
export type Turn = { translate: Vec3; axis: Vec3; angle: number; scale: number };
/** A clicked face goes to the ground, or looks to the front. */
export type FaceTarget = "down" | "front";

/** Where a solid grows from its surface. */
export type Side = "outside" | "inside" | "both";

/** What a command reports besides the new state; which of these depends on the command. */
export type CommandResult = {
  /** The part that a selection was made on, or that was added; of `create_sketch` the feature. */
  id?: number;
  filledHoles?: number;
  skippedHoles?: number;
  largeBoundaries?: number;
  flippedTriangles?: number;
  removedDuplicates?: number;
  removedDegenerate?: number;
  mergedVertices?: number;
  factor?: number;
  fitRms?: number;
};

export type MeshCheck = {
  triangles: number;
  boundaryEdges: number;
  holes: number;
  largestBoundaryEdges: number;
  loopedBoundaryEdges: number;
  nonManifoldEdges: number;
  inconsistentEdges: number;
  duplicateTriangles: number;
  degenerateTriangles: number;
  components: number;
  closed: boolean;
};

export type RunSettings = {
  preset?: string;
  speed: number;
  flowDirection: "+X" | "-X" | "+Y" | "-Y";
  mesh: "coarse" | "medium" | "surface" | "fine";
  ground: boolean;
  groundMoving: boolean;
  groundHeight?: number;
  rotatingWheels: boolean;
  yaw: number;
  incidence: number;
  density: number;
  kinematicViscosity: number;
  turbulenceModel: "kOmegaSST" | "kOmega";
  turbulenceIntensity: number;
  viscosityRatio: number;
  domainScale: number;
  referenceArea?: number;
  referenceLength?: number;
  include: number[];
  match?: string;
  iterations: number;
  fixedIterations?: boolean;
  label: string;
};

/** A click: from the eye through the pixel. The engine finds what it hits on the original geometry. */
export type Ray = { origin: Vec3; direction: Vec3; tolerance: number };
export type Pick = Ray & { pick: "auto" | "point" | "body" };
/** Of a section. The normal points to the half that is cut away. */
export type Plane = { origin: Vec3; normal: Vec3 };
export type Measured = {
  kind: "point" | "vertex" | "edge" | "face" | "body";
  /** Missing for a point on the filled cut of a section. */
  part?: number;
  partName?: string;
  point: Vec3;
  type?: string;
  area?: number;
  length?: number;
  radius?: number;
  volume?: number;
};
export type Measurement = {
  a: Measured;
  b?: Measured;
  thickness?: { value: number; pointA: Vec3; pointB: Vec3 };
  distance?: number;
  pointA?: Vec3;
  pointB?: Vec3;
  delta?: Vec3;
  angle?: number;
  interference?: boolean | null;
  interferenceVolume?: number;
};

type Forces = { cd: number; cl: number; cs: number | null; dragN: number; liftN: number; sideN: number | null };
export type RunHistory = Partial<Record<keyof Forces | "iteration" | "forceIteration", (number | null)[] | null>>;

export type Run = {
  id: string;
  state: "queued" | "running" | "stopping" | "finished" | "failed" | "cancelled" | "interrupted";
  message: string;
  label: string;
  part: { id: number; name: string };
  revision: number;
  sourceInDocument: boolean;
  variant: Variant | null;
  members: { id: number; name: string; geometry: string }[];
  geometry: string;
  match?: string;
  build?: { commit?: string; committed?: string } | null;
  settings: RunSettings;
  stage: string;
  progress: number;
  iteration: number;
  maxIterations: number;
  remainingSeconds: number | null;
  final: Forces | null;
  openfoam: string | null;
  processes: number;
  started: number | null;
  ended: number | null;
  peakMemoryBytes: number | null;
  diskBytes: number | null;
  warnings?: string[];
};

export type Solver = { available: boolean; openfoam: string | null; processes: number };

export type TunnelPlan = {
  settings: RunSettings;
  domainCorners: Vec3[];
  domainSize: Vec3;
  flowModel: Vec3;
  origin: Vec3;
  referenceArea: number;
  referenceLength: number;
  baseCellSize: number;
  backgroundCells: number;
  warnings: string[];
  wheels: number;
  members: Run["members"];
};
export type SectionStack = {
  axis: string; defaultIndex: number; positions: { kind: string; index: number; mm: number }[];
};
export type RunResults = {
  fields?: { surface: boolean; sections: SectionStack[]; streamlines: boolean };
  residuals?: Record<string, (number | null)[]>;
  finalResults?: { available: boolean; reasons: string[] };
  history?: RunHistory;
  summary: (Forces & { spread: Forces | null; momentsNm?: Vec3; pressureDragN: number; viscousDragN: number;
    iterationIndicator?: Partial<Record<keyof Forces | "pressureDragN" | "viscousDragN", number | null>>
      & { momentsNm?: (number | null)[] };
  }) | null;
  conditions: {
    referenceArea: number; referenceLength: number; frame: { origin: Vec3 }; baseCellSize: number;
    domain: { min: Vec3; max: Vec3 }; settings: RunSettings; engine: string | null;
    contextHash: string | null; geometryHash: string;
    wheels: { axle: number; radiusMm: number }[];
  } | null;
  quality: {
    status: string; cells: number | null; warnings: string[]; alerts?: string[]; meshLog?: string[];
    meshOk: boolean | null; failedMeshChecks: number; checks: Record<string, string>;
    solverConverged: boolean; forcesSettled: boolean; continuityError: number | null; cdDrift: number | null;
    cdFluctuation: number | null; finalResiduals: Record<string, number | null>;
    yPlus?: Record<string, { min: number; mean: number; max: number }>;
    prismLayers?: Record<string, { faces: number; requested: number; mean: number }>;
    stationarity?: Record<string, { mean: number; previous: number; peak: number; shift: number; indicator: number }>;
  };
};

/** What the plane cuts of one part. Only closed curves have an area. */
export type SectionPart = { id: number; length: number; area: number; curves: number; closed: number; triangles: number };

export type MeshLayout = {
  vertexCount: number;
  triangleCount: number;
  segmentCount: number;
  positionBytes: number;
  indexBytes: number;
  segmentBytes: number;
  origin: Vec3;
  sourceTriangles: number;
  reduced: boolean;
  exact: boolean;
};

export type Mesh<Layout = MeshLayout> = {
  layout: Layout;
  positions: Float32Array<ArrayBuffer>;
  indices: Uint32Array<ArrayBuffer>;
  segments: Float32Array<ArrayBuffer>;
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Of `part_in_use`. */
    readonly uses: Uses[] = [],
  ) {
    super(message);
  }
}

const OFFLINE = new ApiError(0, "offline", "The server does not answer");

async function failure(response: Response): Promise<ApiError> {
  try {
    const { error } = await response.json();
    return new ApiError(response.status, error.code, error.message, error.uses);
  } catch {
    return new ApiError(response.status, "http", `The server answered ${response.status}`);
  }
}

async function call(method: string, path: string, body?: unknown, signal?: AbortSignal) {
  const init: RequestInit = { method, signal };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`/api/v1${path}`, init).catch((e) => {
    throw signal?.aborted ? e : OFFLINE;
  });
  if (!response.ok) throw await failure(response);
  return response;
}

const json = async (method: string, path: string, body?: unknown) => (await call(method, path, body)).json();

export const login = (password: string) => json("POST", "/login", { password });
export const logout = () => json("POST", "/logout");
/** `login` says whether this server asks for a password at all. */
export const listProjects = (): Promise<{ projects: ProjectEntry[]; login: boolean }> => json("GET", "/projects");
export const createProject = (name: string): Promise<Project> => json("POST", "/projects", { name });
export const getProject = (id: string): Promise<Project> => json("GET", `/projects/${id}`);
export const compareVariants = async (
  id: string, expectedRevision: number, a: number, b: number, signal: AbortSignal,
): Promise<Differences> =>
  (await call("POST", `/projects/${id}/variants/compare`, { expectedRevision, a, b }, signal)).json();

export type ExportSelection = { expectedRevision: number; part: number; format: "stl" | "step" };
export type ExportReport = {
  check: string | null;
  variant: number;
  summary: string;
  part: {
    id: number; name: string; warnings: string[]; errors: string[];
    watertight?: boolean; validBrep?: boolean; volume?: number | null;
    /** How far the triangles of an STL lie from the exact surfaces at most, mm. */
    facetError?: number; triangles?: number;
  };
};

export const downloadExport = async (
  id: string, selection: ExportSelection, check: string, acceptWarnings: boolean, signal: AbortSignal,
): Promise<{ file: Blob; name: string }> => {
  const response = await call("POST", `/projects/${id}/export`, { ...selection, check, acceptWarnings }, signal);
  const given = response.headers.get("Content-Disposition") ?? "";
  const encoded = /filename\*=utf-8''([^;]+)/i.exec(given)?.[1];
  const name = encoded ? decodeURIComponent(encoded) : /filename="([^"]+)"/i.exec(given)?.[1];
  return { file: await response.blob(), name: name ?? `part-${selection.part}.${selection.format}` };
};

export const saveProject = (id: string, expectedRevision: number): Promise<Project> =>
  json("POST", `/projects/${id}/save`, { expectedRevision });

export const recover = (id: string, action: "restore" | "discard", copy: number, expectedRevision: number): Promise<Project> =>
  json("POST", `/projects/${id}/recovery`, { action, copy, expectedRevision });

// crypto.randomUUID exists only on HTTPS and localhost.
export const newRequestId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

/** Repeats the request when the connection drops: the request ID makes sure it applies once. */
async function once(path: string, request: object, requestId = newRequestId()) {
  const body = { ...request, requestId };
  for (let attempt = 0; ; ++attempt) {
    try {
      return await json("POST", path, body);
    } catch (e) {
      if (e !== OFFLINE || attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
}

export const runCommand = (
  id: string,
  expectedRevision: number,
  command: Command,
): Promise<{ project: Project; result: CommandResult }> =>
  once(`/projects/${id}/commands`, { expectedRevision, command });

/** Answers when the task has started. Its progress and end come as events of the project. */
export const startTask = (id: string, expectedRevision: number, task: TaskOrder, requestId: string): Promise<Task> =>
  once(`/projects/${id}/tasks`, { expectedRevision, task }, requestId);
export const cancelTask = (id: string): Promise<Task> => json("POST", `/projects/${id}/tasks/cancel`);

export const checkMesh = async (id: string, part: number, revision: number, signal: AbortSignal): Promise<MeshCheck> =>
  (await call("GET", `/projects/${id}/parts/${part}/check?revision=${revision}`, undefined, signal)).json();

export const measure = (id: string, expectedRevision: number, picks: Pick[], section: Plane | null): Promise<Measurement> =>
  json("POST", `/projects/${id}/measure`, { expectedRevision, picks, section });

/** The placement that turns a part by one of its faces; `placement` is what is not applied yet. */
export const turnByFace = (
  id: string, part: number, expectedRevision: number, mode: FaceTarget,
  click: { origin: Vec3; direction: Vec3; section: Plane | null }, placement: Turn,
): Promise<Turn> => json("POST", `/projects/${id}/parts/${part}/face`, { expectedRevision, mode, ...click, placement });

export async function runningBuild(signal: AbortSignal): Promise<string> {
  const response = await fetch("/api/ready", { signal, cache: "no-store" });
  return response.ok ? (await response.json()).build?.commit ?? "" : "";
}

export const listSimulations = (id: string): Promise<{ solver: Solver; runs: Run[] }> =>
  json("GET", `/projects/${id}/simulations`);
export const tunnelCheck = async (id: string, part: number, revision: number, signal: AbortSignal):
  Promise<{ watertight: boolean; boundaryEdges: number; problems: string[] }> =>
  (await call("GET", `/projects/${id}/simulations/geometry/${part}?revision=${revision}`, undefined, signal)).json();

export const planSimulation = async (
  id: string, expectedRevision: number, part: number, settings: RunSettings, signal: AbortSignal,
): Promise<TunnelPlan> => (await call("POST", `/projects/${id}/simulations/plan`,
  { expectedRevision, part, settings }, signal)).json();

export const flowField = async (id: string, run: string, kind: string, signal: AbortSignal): Promise<ArrayBuffer> =>
  (await call("GET", `/projects/${id}/simulations/${run}/fields/${kind}`, undefined, signal)).arrayBuffer();

export const startSimulation = (id: string, expectedRevision: number, part: number, settings: RunSettings): Promise<Run> =>
  once(`/projects/${id}/simulations`, { expectedRevision, part, settings });
export const getSimulation = async (id: string, run: string, signal?: AbortSignal): Promise<{ run: Run; results: RunResults }> =>
  (await call("GET", `/projects/${id}/simulations/${run}`, undefined, signal)).json();
export const cancelSimulation = (id: string, run: string): Promise<Run> =>
  json("POST", `/projects/${id}/simulations/${run}/cancel`);
export const simulationLog = async (id: string, run: string) =>
  (await call("GET", `/projects/${id}/simulations/${run}/log`)).text();

/** XMLHttpRequest, because fetch does not report upload progress. */
export function uploadFile(id: string, file: File, onProgress: (share: number) => void, signal: AbortSignal): Promise<Asset> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", `/api/v1/projects/${id}/assets?name=${encodeURIComponent(file.name)}`);
    request.responseType = "json";
    request.upload.onprogress = (e) => onProgress(e.loaded / file.size);
    request.onerror = () => reject(OFFLINE);
    request.onload = () => {
      if (request.status === 201) return resolve(request.response);
      const error = request.response?.error;
      reject(new ApiError(request.status, error?.code ?? "http", error?.message ?? "The upload failed"));
    };
    request.onabort = () => reject(signal.reason);
    signal.addEventListener("abort", () => request.abort(), { once: true });
    if (signal.aborted) return reject(signal.reason);
    request.send(file);
  });
}

async function receive(response: Response, onProgress: (received: number, total: number) => void) {
  const total = Number(response.headers.get("Content-Length"));
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (const reader = response.body!.getReader(); ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    onProgress((received += value.length), total);
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export async function fetchMesh(
  id: string,
  part: number,
  revision: number,
  lod: number,
  signal: AbortSignal,
  onProgress: (received: number, total: number) => void,
): Promise<Mesh> {
  const response = await call("GET", `/projects/${id}/parts/${part}/mesh?revision=${revision}&lod=${lod}`, undefined, signal);
  return decodeMesh(await receive(response, onProgress));
}

export async function fetchSelection(id: string, part: number, revision: number, signal: AbortSignal): Promise<Mesh> {
  const response = await call("GET", `/projects/${id}/parts/${part}/selection?revision=${revision}`, undefined, signal);
  return decodeMesh(new Uint8Array(await response.arrayBuffer()));
}

export type Cut = Mesh<MeshLayout & { parts: SectionPart[] }>;

export async function fetchSection(id: string, expectedRevision: number, plane: Plane, signal: AbortSignal): Promise<Cut> {
  const response = await call("POST", `/projects/${id}/section`, { expectedRevision, ...plane }, signal);
  return decodeMesh(new Uint8Array(await response.arrayBuffer()));
}

/** What a feature would show: the parts that it changes, and those that disappear. */
export type Preview = {
  parts: Mesh<MeshLayout & { part: number; geometry: string; color: string; glass: boolean }>[];
  gone: number[];
  /** Later features that could not follow. */
  broken: string[];
  warnings: string[];
  /** Where a fillet, a chamfer, a shell or a pulled face shows its size, and which way that grows. */
  pulled: { base: Vec3; way: Vec3 } | null;
};

export async function fetchPreview(id: string, expectedRevision: number, command: FeatureCommand): Promise<Preview> {
  const response = await call("POST", `/projects/${id}/preview`, { expectedRevision, command });
  return decode(new Uint8Array(await response.arrayBuffer()), (layout: Omit<Preview, "parts"> & { parts: Preview["parts"][0]["layout"][] }, mesh) =>
    ({ ...layout, parts: layout.parts.map((part) => mesh(part)) }));
}

/** What a click means to a modelling tool. `body` is null for a part that is not of the timeline, and
 *  `same` are the places in `among` of what is the same edge or face. */
export type Picked = {
  part: number;
  body: number | null;
  point: Vec3;
  same?: number[];
  /** The construction plane that was hit. */
  plane?: number;
  /** A construction axis, or the line of an edge or a round face, which is told by `on`. */
  axis?: { feature: number } | { origin: Vec3; direction: Vec3 };
  on?: Record<"edge" | "face", { body: number; point: Vec3 }>;
  /** For a sketch: a flat face of a body. */
  flat?: boolean;
};
/** `plane`: a flat face or a construction plane. `target`: any face, part or construction plane.
 *  `sketch`: the same, and the nearest surface for a click through a hole of a scan. */
export type Wanted = "body" | "edge" | "face" | "plane" | "target" | "axis" | "sketch";
export const pickReference = (
  id: string, expectedRevision: number, { origin, direction, tolerance }: Ray, section: Plane | null, kind: Wanted,
  before: number | null, among: Reference[],
): Promise<Picked> =>
  json("POST", `/projects/${id}/pick`, { expectedRevision, origin, direction, section, kind, before, among, tolerance });

export async function fetchSketch(id: string, sketch: number, revision: number, signal: AbortSignal): Promise<Sketch> {
  const response = await call("GET", `/projects/${id}/sketches/${sketch}?revision=${revision}`, undefined, signal);
  type Head = Omit<Sketch, "profiles"> & { profiles: Sketch["profiles"][0]["layout"][] };
  return decode(new Uint8Array(await response.arrayBuffer()), (layout: Head, mesh) =>
    ({ ...layout, profiles: layout.profiles.map((profile) => mesh(profile)) }));
}

/** The curves and the constraints that a change would leave. */
export const trySketch = (id: string, expectedRevision: number, command: SketchChange): Promise<Solved> =>
  json("POST", `/projects/${id}/sketches/try`, { expectedRevision, command });

/** What a click would take off, split off or lengthen; null with the reason when it cannot. */
export async function sketchPiece(id: string, expectedRevision: number, sketch: number, tool: "break" | "extend", curve: number, at: Vec2) {
  const { breakable, extendable, reason, kind, points, samples } =
    await json("POST", `/projects/${id}/sketches/${sketch}/piece`, { expectedRevision, tool, curve, at });
  return { piece: breakable || extendable ? { kind, points, samples } as Omit<Drawn, "index" | "construction"> : null, reason: (reason ?? "") as string };
}

/** The value of an expression in mm or degrees. */
export const evaluate = async (id: string, expectedRevision: number, expression: Value): Promise<number> =>
  (await json("POST", `/projects/${id}/evaluate`, { expectedRevision, expression })).value;

export type HeatOrder =
  | { kind: "deviation"; part: number; reference: number; tolerance: number }
  | { kind: "thickness"; part: number };
/** A part with a value in mm for every vertex; NaN where there is none. */
export type Heat = Mesh<MeshLayout & {
  part: number;
  valueBytes: number;
  stats: { min: number; max: number; mean: number; rms: number };
  noValue: number;
  /** In percent, of a deviation. */
  withinTolerance?: number;
}> & { values: Float32Array<ArrayBuffer> };

export async function fetchHeat(id: string, expectedRevision: number, order: HeatOrder, signal: AbortSignal): Promise<Heat> {
  const { kind, part, ...rest } = order.kind === "deviation"
    ? { kind: order.kind, part: order.part, reference: order.reference, tolerance: order.tolerance }
    : { kind: order.kind, part: order.part };
  const response = await call("POST", `/projects/${id}/parts/${part}/${kind}`, { expectedRevision, ...rest }, signal);
  return decodeMesh<Heat["layout"]>(new Uint8Array(await response.arrayBuffer())) as Promise<Heat>;
}

const decodeMesh = <Layout extends MeshLayout>(bytes: Uint8Array<ArrayBuffer>): Promise<Mesh<Layout>> =>
  decode(bytes, (layout: Layout, mesh) => mesh(layout));

/** An answer with meshes: its description, and then their buffers in that order. */
async function decode<Head, Result>(
  bytes: Uint8Array<ArrayBuffer>,
  read: (head: Head, mesh: <Layout extends MeshLayout>(layout: Layout) => Mesh<Layout>) => Result,
): Promise<Result> {
  await MeshoptDecoder.ready;
  try {
    const head = new DataView(bytes.buffer).getUint32(0, true);
    let offset = 4 + head;
    const next = (size: number) => bytes.subarray(offset, (offset += size));
    const floats = (count: number, size: number, each = 3) => {
      const target = new Float32Array(count * each);
      const source = next(size);
      if (count) MeshoptDecoder.decodeVertexBuffer(new Uint8Array(target.buffer), count, each * 4, source);
      return target;
    };
    return read(JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + head))), (layout) => {
      const positions = floats(layout.vertexCount, layout.positionBytes);
      const indices = new Uint32Array(layout.triangleCount * 3);
      const source = next(layout.indexBytes);
      if (indices.length) MeshoptDecoder.decodeIndexBuffer(new Uint8Array(indices.buffer), indices.length, 4, source);
      const segments = floats(layout.segmentCount * 2, layout.segmentBytes);
      const { valueBytes } = layout as Partial<Heat["layout"]>;
      return { layout, positions, indices, segments, ...(valueBytes && { values: floats(layout.vertexCount, valueBytes, 1) }) };
    });
  } catch {
    throw new ApiError(200, "damaged_mesh", "The answer of the server is damaged. Reload the page");
  }
}

export type ServerEvent = ({ type: "project" } & SessionStatus) | { type: "session_lost" };

/** Reconnects by itself. Every connection starts with the current state, so nothing is missed. */
export function listen(id: string, onEvent: (e: ServerEvent) => void, onConnected: (yes: boolean) => void) {
  let socket: WebSocket;
  let timer = 0;
  let closed = false;
  const connect = () => {
    socket = new WebSocket(`${location.origin.replace("http", "ws")}/api/v1/events?project=${id}`);
    socket.onopen = () => onConnected(true);
    socket.onmessage = (m) => onEvent(JSON.parse(m.data));
    socket.onclose = () => {
      if (closed) return;
      onConnected(false);
      timer = window.setTimeout(connect, 1500);
    };
  };
  connect();
  return () => {
    closed = true;
    clearTimeout(timer);
    socket.close();
  };
}
