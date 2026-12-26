# SPDX-License-Identifier: GPL-3.0-or-later
"""The changes a browser may ask for. Everything else in the engine's registry is unreachable:
adding an action here is the review point for exposing a command (docs/web/parity.md)."""

import re
import zipfile
from pathlib import Path
from typing import Annotated, ClassVar, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from .config import Settings
from .errors import ApiError
from .features import Body, Expression, Feature, FeatureId, Number, References, params, patch
from .sketches import Constraint, Curve, CurveIndex, CurvePoint, Point
from .store import Store

IMPORT_TYPES = {".stl", ".obj", ".ply", ".3mf", ".step", ".stp", ".iges", ".igs", ".brep"}

Name = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=200, pattern=r"^[^\x00-\x1f\x7f]+$"),
]
PartId = Annotated[int, Field(ge=1, le=2**53)]


Units = Literal["um", "mm", "cm", "m", "in", "ft"]
Coordinate = Annotated[float, Field(ge=-1e9, le=1e9, allow_inf_nan=False)]
Vector = Annotated[list[Coordinate], Field(min_length=3, max_length=3)]


Degrees = Annotated[float, Field(ge=0, le=180, allow_inf_nan=False)]
#: In the picture: from 0 to 1, left to right and top to bottom; a stroke may go past the edge.
OnScreen = Annotated[
    list[Annotated[float, Field(ge=-10, le=10, allow_inf_nan=False)]], Field(min_length=2, max_length=2)
]


class Plane(BaseModel):
    """Of a section. The normal points to the half that is cut away."""

    model_config = ConfigDict(extra="forbid", strict=True)
    origin: Vector
    normal: Vector


class Look(BaseModel):
    """The camera that something was drawn in."""

    model_config = ConfigDict(extra="forbid", strict=True)
    eye: Vector
    forward: Vector
    up: Vector
    fov: Annotated[float, Field(ge=1, le=179)]
    aspect: Annotated[float, Field(gt=0.001, le=1000)]
    orthographic: bool = False
    height: Annotated[float, Field(gt=0, le=1e9)]


class Pick(BaseModel):
    """A click: the ray from the eye through the pixel. The engine finds what it hits."""

    model_config = ConfigDict(extra="forbid", strict=True)
    origin: Vector
    direction: Vector
    pick: Literal["auto", "point", "body"] = "auto"
    tolerance: Annotated[float, Field(gt=0, le=1e6)]


class _Action(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    #: What the browser may see of the engine's answer.
    reports: ClassVar[tuple[str, ...]] = ()


class Import(_Action):
    action: Literal["import"]
    asset: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{20}$")]
    units: Units = "mm"


class Rename(_Action):
    action: Literal["rename"]
    part: PartId
    name: Name


class SetVisible(_Action):
    action: Literal["set_visible"]
    part: PartId
    visible: bool


class Remove(_Action):
    """`confirmed`: also when steps of the timeline need the part, in any variant."""

    action: Literal["remove"]
    part: PartId
    confirmed: bool = False


class Duplicate(_Action):
    action: Literal["duplicate"]
    part: PartId


class SetColor(_Action):
    action: Literal["set_color"]
    part: PartId
    color: Annotated[str, StringConstraints(pattern=r"^(#[0-9a-f]{6})?$")]  # empty: the default colour


class Isolate(_Action):
    action: Literal["isolate"]
    part: PartId


class Unisolate(_Action):
    """Shows what Isolate hid. The engine's worker knows which parts these are."""

    action: Literal["unisolate"]


class Repair(_Action):
    action: Literal["repair"]
    part: PartId
    mergeDistance: Annotated[float, Field(ge=0, le=1e3, allow_inf_nan=False)] = 0.0
    maxHoleEdges: Annotated[int, Field(ge=0, le=1_000_000)] = 0
    reports = (
        "filledHoles",
        "skippedHoles",
        "largeBoundaries",
        "flippedTriangles",
        "removedDuplicates",
        "removedDegenerate",
        "mergedVertices",
    )


class FlipNormals(_Action):
    action: Literal["flip_normals"]
    part: PartId


class ConvertUnits(_Action):
    """The file was read in millimetres, but its numbers are in another unit."""

    action: Literal["convert_units"]
    part: PartId
    units: Units
    reports = ("factor",)


class Calibrate(_Action):
    action: Literal["calibrate"]
    part: PartId
    a: Vector
    b: Vector
    distance: Annotated[float, Field(gt=0, le=1e9, allow_inf_nan=False)]
    units: Units = "mm"
    reports = ("factor",)


class Align(_Action):
    """Turns the plane through the points onto a plane of the world."""

    action: Literal["align"]
    part: PartId
    points: Annotated[list[Vector], Field(min_length=3, max_length=100)]
    target: Literal["xy", "xz", "yz"]
    flip: bool = False
    keepPosition: bool = False
    reports = ("fitRms",)


class Place(_Action):
    """Centred on the origin, or centred above it and resting on the floor."""

    action: Literal["place"]
    part: PartId
    onFloor: bool


Scale = Annotated[float, Field(ge=1e-6, le=1e6, allow_inf_nan=False)]


class Placement(BaseModel):
    """Scaled and turned about its middle, then moved."""

    model_config = ConfigDict(extra="forbid", strict=True)
    translate: Vector = [0.0, 0.0, 0.0]
    axis: Vector = [0.0, 0.0, 1.0]
    angle: Annotated[float, Field(ge=-360, le=360, allow_inf_nan=False)] = 0.0
    scale: Scale = 1.0


class Move(_Action, Placement):
    action: Literal["move"]
    part: PartId


class _Selecting(_Action):
    mode: Literal["replace", "add", "subtract"] = "replace"


class _OnSurface(_Selecting):
    """What lies under `path` is looked up on the original geometry; the first part that is hit counts."""

    view: Look
    section: Plane | None = None
    reports = ("id",)


class SelectRegion(_OnSurface):
    """The smooth surface around a click, up to where it bends more."""

    action: Literal["select_region"]
    path: Annotated[list[OnScreen], Field(min_length=1, max_length=1)]
    maxAngle: Degrees = 20.0
    maxSeedAngle: Degrees = 180.0


class SelectBrush(_OnSurface):
    action: Literal["select_brush"]
    path: Annotated[list[OnScreen], Field(min_length=1, max_length=4000)]
    radius: Annotated[float, Field(gt=0, le=1e6, allow_inf_nan=False)]
    connected: bool = True


class SelectLasso(_Selecting):
    action: Literal["select_lasso"]
    part: PartId
    view: Look
    polygon: Annotated[list[OnScreen], Field(min_length=3, max_length=4000)]
    visibleOnly: bool = True


class GrowSelection(_Action):
    """By rings of neighbouring triangles; fewer than none shrinks it."""

    action: Literal["grow_selection"]
    part: PartId
    steps: Annotated[int, Field(ge=-100, le=100)]


class InvertSelection(_Action):
    action: Literal["invert_selection"]
    part: PartId


class ClearSelection(_Action):
    action: Literal["clear_selection"]
    part: PartId


class OffsetSurface(_Action):
    """A copy of a surface, moved along its normal; a negative distance is against it."""

    action: Literal["offset_surface"]
    part: PartId
    distance: Annotated[float, Field(ge=-1e4, le=1e4, allow_inf_nan=False)]
    reports = ("id",)


class ThickenSurface(_Action):
    """A closed solid. The surface is hidden in the same step, because the solid covers it."""

    action: Literal["thicken_surface"]
    part: PartId
    thickness: Annotated[float, Field(gt=0, le=1e4, allow_inf_nan=False)]
    side: Literal["outside", "inside", "both"] = "outside"
    reports = ("id",)


class KeepDimension(_Action):
    """A measurement stays in the view and follows its parts. As in the desktop application this is
    saved with the project, but it is no step of the history."""

    action: Literal["keep_dimension"]
    picks: Annotated[list[Pick], Field(min_length=1, max_length=2)]
    section: Plane | None = None
    show: Literal["distance", "angle", "thickness", "radius", "length"]


class RemoveDimension(_Action):
    action: Literal["remove_dimension"]
    dimension: PartId


class RemoveDimensions(_Action):
    """All of them."""

    action: Literal["remove_dimensions"]


class ConvertToBody(_Action):
    """Makes an imported part a body of the timeline, so that features can change it. It is hidden then."""

    action: Literal["convert_to_body"]
    part: PartId


class AddFeature(_Action):
    """At the marker of the timeline."""

    action: Literal["add_feature"]
    feature: Feature


class EditFeature(_Action):
    action: Literal["edit_feature"]
    id: FeatureId
    feature: Feature


class ConstructionPlane(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    plane: FeatureId


class FlatFace(BaseModel):
    """Of a body, by a point on it."""

    model_config = ConfigDict(extra="forbid", strict=True)
    body: FeatureId
    point: Vector


class Surface(BaseModel):
    """Over a scan, a fitted surface or a curved body: on the plane that fits best to the area about
    `point`, to the selected area (`useSelection`), or else to all of it. `across` stands on the surface
    instead, for a fin, turned about it by `angle` (degrees)."""

    model_config = ConfigDict(extra="forbid", strict=True)
    part: PartId
    point: Vector | None = None
    useSelection: bool = False
    #: The side of a closed body: towards this direction.
    facing: Vector | None = None
    across: bool = False
    angle: Annotated[float, Field(ge=-90, le=90, allow_inf_nan=False)] = 0.0


class CreateSketch(_Action):
    """An empty one, at the marker of the timeline."""

    action: Literal["create_sketch"]
    on: Literal["XY", "XZ", "YZ"] | ConstructionPlane | FlatFace | Surface
    offset: Number | None = None
    reports = ("id",)


class EditSketch(_Action):
    """Rolls the timeline back to the sketch while it is edited. A save does not store that."""

    action: Literal["edit_sketch"]
    sketch: FeatureId


class FinishSketch(_Action):
    """Rolls the timeline forward to where it was before `edit_sketch`."""

    action: Literal["finish_sketch"]


Curves = Annotated[list[CurveIndex], Field(min_length=1, max_length=10_000)]
#: Two lines that meet.
Corner = Annotated[list[CurveIndex], Field(min_length=2, max_length=2)]


class _ChangeSketch(_Action):
    """The other fields have the engine's names. Curves are told by their place in the list of the sketch."""

    command: ClassVar[str]
    sketch: FeatureId


class _ChangeCurves(_ChangeSketch):
    curves: Curves


class AddCurves(_ChangeSketch):
    action: Literal["add_curves"]
    command = "sketch.add_curves"
    curves: Annotated[list[Curve], Field(min_length=1, max_length=1000)]


class DeleteCurves(_ChangeCurves):
    action: Literal["delete_curves"]
    command = "sketch.delete_curves"


class SetConstruction(_ChangeCurves):
    """Construction curves bound no profile."""

    action: Literal["set_construction"]
    command = "sketch.set_construction"
    construction: bool


class AddConstraints(_ChangeSketch):
    action: Literal["add_constraints"]
    command = "sketch.add_constraints"
    constraints: Annotated[list[Constraint], Field(min_length=1, max_length=100)]


class EditConstraint(_ChangeSketch):
    """The value of a dimension. `index` is its place in the constraints of the sketch."""

    action: Literal["edit_constraint"]
    command = "sketch.edit_constraint"
    index: CurveIndex
    value: Number


class RemoveConstraint(_ChangeSketch):
    action: Literal["remove_constraint"]
    command = "sketch.edit_constraint"
    index: CurveIndex


class MovePoint(_ChangeSketch):
    """The solver moves what the constraints leave free."""

    action: Literal["move_point"]
    command = "sketch.move_point"
    point: CurvePoint
    to: Point


class MoveCurves(_ChangeCurves):
    """Turned counter-clockwise (degrees) about the pivot, or else about their middle."""

    action: Literal["move_curves"]
    command = "sketch.move_curves"
    dx: Coordinate = 0.0
    dy: Coordinate = 0.0
    angle: Coordinate = 0.0
    pivot: Point | None = None
    copy_: Annotated[bool, Field(alias="copy")] = False


class ScaleCurves(_ChangeCurves):
    """About a point, or else about their middle."""

    action: Literal["scale_curves"]
    command = "sketch.scale_curves"
    factor: Annotated[float, Field(gt=0, le=1e6, allow_inf_nan=False)]
    point: Point | None = None


class StretchSketch(_ChangeSketch):
    """Moves the points between two opposite corners."""

    action: Literal["stretch_sketch"]
    command = "sketch.stretch"
    window: Annotated[list[Point], Field(min_length=2, max_length=2)]
    dx: Coordinate = 0.0
    dy: Coordinate = 0.0


class CircularPattern(_ChangeCurves):
    action: Literal["circular_pattern"]
    command = "sketch.circular_pattern"
    center: Point
    count: Annotated[int, Field(ge=2, le=360)]
    angle: Annotated[float, Field(ge=-360, le=360, allow_inf_nan=False)] = 360.0


class RectangularPattern(_ChangeCurves):
    action: Literal["rectangular_pattern"]
    command = "sketch.rectangular_pattern"
    count_x: Annotated[int, Field(ge=1, le=1000)]
    spacing_x: Coordinate = 0.0
    count_y: Annotated[int, Field(ge=1, le=1000)] = 1
    spacing_y: Coordinate = 0.0
    angle: Coordinate = 0.0


class MirrorCurves(_ChangeCurves):
    action: Literal["mirror_curves"]
    command = "sketch.mirror"
    line: CurveIndex


class OffsetCurves(_ChangeCurves):
    """Outwards from a closed chain, to the left of an open one; a negative distance goes the other way."""

    action: Literal["offset_curves"]
    command = "sketch.offset"
    distance: Coordinate


class FilletCorner(_ChangeSketch):
    """Of two lines."""

    action: Literal["fillet_corner"]
    command = "sketch.fillet"
    curves: Corner
    radius: Annotated[float, Field(gt=0, le=1e6, allow_inf_nan=False)]


class ChamferCorner(_ChangeSketch):
    action: Literal["chamfer_corner"]
    command = "sketch.chamfer"
    curves: Corner
    distance: Annotated[float, Field(gt=0, le=1e6, allow_inf_nan=False)]


class _AtCurve(_ChangeSketch):
    """The piece or the end of the curve that is nearest to a point."""

    curve: CurveIndex
    at: Point


class TrimCurve(_AtCurve):
    action: Literal["trim_curve"]
    command = "sketch.trim"


class BreakCurve(_AtCurve):
    action: Literal["break_curve"]
    command = "sketch.break"


class ExtendCurve(_AtCurve):
    action: Literal["extend_curve"]
    command = "sketch.extend"


class ProjectEdges(_ChangeSketch):
    """Onto the plane of the sketch. The curves do not follow the body later."""

    action: Literal["project_edges"]
    command = "sketch.project"
    body: Body
    edges: Annotated[References, Field(min_length=1, max_length=1000)]


class IntersectBody(_ChangeSketch):
    """Where the plane of the sketch cuts the body."""

    action: Literal["intersect_body"]
    command = "sketch.intersect"
    body: Body


#: What a browser may change in a sketch, and try without changing it.
SketchChange = (
    AddCurves
    | DeleteCurves
    | SetConstruction
    | AddConstraints
    | EditConstraint
    | RemoveConstraint
    | MovePoint
    | MoveCurves
    | ScaleCurves
    | StretchSketch
    | CircularPattern
    | RectangularPattern
    | MirrorCurves
    | OffsetCurves
    | FilletCorner
    | ChamferCorner
    | TrimCurve
    | BreakCurve
    | ExtendCurve
    | ProjectEdges
    | IntersectBody
)


class RenameFeature(_Action):
    action: Literal["rename_feature"]
    id: FeatureId
    name: Name


class SuppressFeature(_Action):
    action: Literal["suppress_feature"]
    id: FeatureId
    suppressed: bool


class DeleteFeature(_Action):
    action: Literal["delete_feature"]
    id: FeatureId


class MoveFeature(_Action):
    """To another place in the timeline, counted without the feature itself."""

    action: Literal["move_feature"]
    id: FeatureId
    position: Annotated[int, Field(ge=0, le=100_000)]


class SetMarker(_Action):
    """Features after it are rolled back. The position is the number of features before it."""

    action: Literal["set_marker"]
    position: Annotated[int, Field(ge=0, le=100_000)]


ParameterName = Annotated[str, StringConstraints(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,99}$")]


class DuplicateVariant(_Action):
    action: Literal["duplicate_variant"]
    name: Name | None = None


class RenameVariant(_Action):
    action: Literal["rename_variant"]
    variant: PartId
    name: Name


class ActivateVariant(_Action):
    action: Literal["activate_variant"]
    variant: PartId


class ToggleVariant(_Action):
    action: Literal["toggle_variant"]


class DeleteVariant(_Action):
    """One that is not active."""

    action: Literal["delete_variant"]
    variant: PartId


class SetParameter(_Action):
    """Adds a user parameter, or changes the one of this name."""

    action: Literal["set_parameter"]
    name: ParameterName
    expression: Expression
    comment: Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)] = ""


class RemoveParameter(_Action):
    action: Literal["remove_parameter"]
    name: ParameterName


class _Task(BaseModel):
    """Takes seconds to minutes, so it runs beside the actions (Sessions.begin)."""

    model_config = ConfigDict(extra="forbid", strict=True)


class ImportFile(_Task):
    kind: Literal["import"]
    asset: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{20}$")]
    units: Units = "mm"


class FitSurface(_Task):
    #: One smooth surface on the selected area, or patches between the sharp edges of it (or of all)
    #: sewn together.
    kind: Literal["smooth", "patches"]
    part: PartId
    tolerance: Annotated[float, Field(ge=1e-4, le=1e3, allow_inf_nan=False)] = 0.25
    #: Of a smooth surface: how the area is laid flat.
    method: Literal["auto", "plane", "unfold"] = "auto"
    #: Of patches: where they split, and how many rings of triangles past its seam each is fitted to.
    creaseAngle: Annotated[float, Field(ge=1, le=180, allow_inf_nan=False)] = 30.0
    blendRings: Annotated[int, Field(ge=0, le=50)] = 6


class CheckExport(_Task):
    """What an exported file would have wrong. Changes nothing; its result allows the download."""

    kind: Literal["export_check"]
    part: PartId
    format: Literal["stl", "step"]


Task = Annotated[ImportFile | FitSurface | CheckExport, Field(discriminator="kind")]
#: What the browser may see of the engine's report on a fit.
FIT_REPORT = ("maxDeviation", "tolerance", "withinTolerance", "faces", "solid", "freeEdges")


def to_task(task: _Task, project: str, store: Store) -> tuple[str, dict, dict]:
    """The command, its parameters, and what the browser shows while it runs."""
    match task:
        case ImportFile():
            path = store.asset_path(project, task.asset)
            return "document.import", {"path": str(path), "units": task.units}, {"file": path.name}
        case FitSurface(kind="smooth"):
            params = {"id": task.part, **task.model_dump(include={"tolerance", "method"})}
            return "surface.fit_selection", params, {"part": task.part}
        case FitSurface():
            params = {"id": task.part, **task.model_dump(include={"tolerance", "creaseAngle", "blendRings"})}
            return "surface.fit_regions", params, {"part": task.part}
        case CheckExport():
            params = {"ids": [task.part], "format": task.format}
            return "document.export_check", params, {"part": task.part, "format": task.format}
    raise ApiError(400, "unknown_task", "Unknown task")


class Undo(_Action):
    action: Literal["undo"]


class Redo(_Action):
    action: Literal["redo"]


Action = Annotated[
    Import
    | Rename
    | SetVisible
    | Remove
    | Duplicate
    | SetColor
    | Isolate
    | Unisolate
    | Repair
    | FlipNormals
    | ConvertUnits
    | Calibrate
    | Align
    | Place
    | Move
    | SelectRegion
    | SelectBrush
    | SelectLasso
    | GrowSelection
    | InvertSelection
    | ClearSelection
    | OffsetSurface
    | ThickenSurface
    | KeepDimension
    | RemoveDimension
    | RemoveDimensions
    | ConvertToBody
    | AddFeature
    | EditFeature
    | CreateSketch
    | EditSketch
    | FinishSketch
    | SketchChange
    | RenameFeature
    | SuppressFeature
    | DeleteFeature
    | MoveFeature
    | SetMarker
    | DuplicateVariant
    | RenameVariant
    | ActivateVariant
    | ToggleVariant
    | DeleteVariant
    | SetParameter
    | RemoveParameter
    | Undo
    | Redo,
    Field(discriminator="action"),
]


def to_command(action: _Action, project: str, store: Store, state: dict) -> tuple[str, dict]:
    if isinstance(action, (DuplicateVariant, RenameVariant, ActivateVariant, ToggleVariant, DeleteVariant)):
        if state["timeline"]["editing"] is not None:
            raise ApiError(409, "editing_sketch", "Finish editing the sketch first")
        if state["isolation"]:
            raise ApiError(409, "isolated_part", "Exit isolation before changing variants")
    match action:
        case DuplicateVariant():
            return "variant.create", {"name": action.name} if action.name else {}
        case RenameVariant():
            return "variant.rename", {"variant": action.variant, "name": action.name}
        case ActivateVariant():
            return "variant.activate", {"variant": action.variant}
        case ToggleVariant():
            return "variant.toggle", {}
        case DeleteVariant():
            return "variant.delete", {"variant": action.variant}
        case Import():
            path = store.asset_path(project, action.asset)
            return "document.import", {"path": str(path), "units": action.units}
        case Rename():
            return "part.rename", {"id": action.part, "name": action.name}
        case SetVisible():
            return "part.set_visible", {"id": action.part, "visible": action.visible}
        case Remove():
            # A part made by a step of the timeline goes with that step, as in the desktop application.
            step = next((p["featureId"] for p in state["parts"] if p["id"] == action.part), 0)
            if step:
                return "feature.delete", {"id": step}
            return "part.remove", {"id": action.part}
        case Duplicate():
            return "part.duplicate", {"id": action.part}
        case SetColor():
            return "part.set_color", {"id": action.part, "color": action.color}
        case Isolate():
            return "part.isolate", {"id": action.part}
        case Unisolate():
            if not state["isolation"]:
                raise ApiError(422, "command_failed", "No part is isolated")
            return "part.unisolate", {"ids": state["isolation"]["hidden"]}
        case Repair():
            fields = action.model_dump(include={"mergeDistance", "maxHoleEdges"})
            return "mesh.repair", {"id": action.part, **fields}
        case FlipNormals():
            return "mesh.flip_normals", {"id": action.part}
        case ConvertUnits():
            return "part.convert_units", {"id": action.part, "from": action.units}
        case Calibrate():
            fields = action.model_dump(include={"a", "b", "distance", "units"})
            return "part.calibrate", {"id": action.part, **fields}
        case Align():
            fields = action.model_dump(include={"points", "target", "flip", "keepPosition"})
            return "part.align", {"id": action.part, **fields}
        case Place():
            return "part.place", {"id": action.part, "onFloor": action.onFloor}
        case Move():
            fields = action.model_dump(include={"translate", "axis", "angle", "scale"})
            return "part.transform", {"id": action.part, **fields}
        case SelectRegion():
            return "selection.pick_region", action.model_dump(exclude={"action"})
        case SelectBrush():
            return "selection.brush", action.model_dump(exclude={"action"})
        case SelectLasso():
            fields = action.model_dump(include={"view", "polygon", "visibleOnly", "mode"})
            return "selection.lasso", {"id": action.part, **fields}
        case GrowSelection():
            return "selection.grow", {"id": action.part, "steps": action.steps}
        case InvertSelection():
            return "selection.invert", {"id": action.part}
        case ClearSelection():
            return "selection.clear", {"id": action.part}
        case OffsetSurface():
            return "surface.offset", {"id": action.part, "distance": action.distance}
        case ThickenSurface():
            return "surface.thicken", {"id": action.part, "thickness": action.thickness, "side": action.side}
        case KeepDimension():
            return "inspect.add_dimension", action.model_dump(include={"picks", "section", "show"})
        case RemoveDimension():
            return "inspect.remove_dimension", {"id": action.dimension}
        case RemoveDimensions():
            return "inspect.remove_dimension", {"all": True}
        case ConvertToBody():
            return "feature.base_body", {"part": action.part}
        case AddFeature():
            kind = action.feature.type
            name = {
                "trim_by_sketch": "surface.trim_by_sketch",
                "part_on_surface": "surface.part_from_sketch",
                "fin_on_surface": "surface.fin_from_sketch",
            }.get(kind, f"feature.{kind}")
            return name, params(action.feature)
        case EditFeature():
            old = next((f for f in state["timeline"]["features"] if f["id"] == action.id), None)
            if old is None or old["type"] != action.feature.type:
                raise ApiError(422, "command_failed", "The feature is not in the timeline any more")
            return "feature.edit", {"id": action.id, "params": patch(action.feature, old["params"])}
        case CreateSketch():
            where = action.on if isinstance(action.on, str) else action.on.model_dump(exclude_none=True)
            place = {FlatFace: "face", Surface: "surface"}.get(type(action.on), "plane")
            return "sketch.create", {place: where} | action.model_dump(include={"offset"}, exclude_none=True)
        case EditSketch():
            return "sketch.begin_edit", {"id": action.sketch}
        case FinishSketch():
            return "sketch.end_edit", {}
        case _ChangeSketch():
            fields = action.model_dump(by_alias=True, exclude_none=True, exclude={"action"})
            return action.command, fields | ({"remove": True} if isinstance(action, RemoveConstraint) else {})
        case RenameFeature():
            return "feature.rename", {"id": action.id, "name": action.name}
        case SuppressFeature():
            return "feature.suppress", {"id": action.id, "suppressed": action.suppressed}
        case DeleteFeature():
            return "feature.delete", {"id": action.id}
        case MoveFeature():
            return "timeline.move_feature", {"id": action.id, "position": action.position}
        case SetMarker():
            return "timeline.set_marker", {"position": action.position}
        case SetParameter():
            return "parameter.set", action.model_dump(exclude={"action"})
        case RemoveParameter():
            return "parameter.remove", {"name": action.name}
        case Undo():
            return "edit.undo", {}
        case Redo():
            return "edit.redo", {}
    raise ApiError(400, "unknown_action", "Unknown action")


def follow_up(action: _Action | _Task) -> list[dict]:
    """Commands that become one step of the history with that of the action."""
    if isinstance(action, ThickenSurface):
        return [{"name": "part.set_visible", "params": {"id": action.part, "visible": False}}]
    if isinstance(action, FitSurface) and action.kind == "smooth":
        # As in the desktop application: the scan would cover the surface.
        return [
            {"name": "selection.clear", "params": {"id": action.part}},
            {"name": "part.set_visible", "params": {"id": action.part, "visible": False}},
        ]
    return []


def asset_name(text: str) -> str:
    """The user's file name, safe as a single path component. The engine names the part after it."""
    base = re.split(r"[/\\]", text)[-1]
    base = re.sub(r"[\x00-\x1f\x7f]", "", base).strip().lstrip(".")
    stem, dot, suffix = base.rpartition(".")
    suffix = f".{suffix.lower()}" if dot else ""
    if not stem.strip() or suffix not in IMPORT_TYPES:
        raise ApiError(
            415,
            "unsupported_file",
            "Supported files: " + ", ".join(sorted(t[1:].upper() for t in IMPORT_TYPES)),
        )
    while len(stem.encode()) > 180:
        stem = stem[:-1]
    return stem.strip() + suffix


def check_upload(path: Path, name: str, settings: Settings) -> None:
    """3MF is a zip container: refuse archives that expand beyond the limit. The worker's memory
    limit covers archives that lie about their size."""
    if not name.endswith(".3mf"):
        return
    try:
        with zipfile.ZipFile(path) as archive:
            expanded = sum(i.file_size for i in archive.infolist())
            if len(archive.infolist()) > 10_000 or expanded > settings.max_expanded:
                raise ApiError(413, "archive_too_large", "The archive expands to more than the allowed size")
    except zipfile.BadZipFile:
        raise ApiError(422, "invalid_file", "The 3MF file is damaged") from None
