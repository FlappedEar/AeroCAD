# SPDX-License-Identifier: GPL-3.0-or-later
"""The features of the timeline that a browser may add and edit. The parameters have the engine's names."""

from typing import Annotated, ClassVar, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, create_model, field_validator, model_validator

FeatureId = Annotated[int, Field(ge=1, le=2**53)]
#: With units and user parameters, such as "width / 2".
Expression = Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^[^\x00-\x1f\x7f]{1,200}$")]
#: Millimetres, degrees or a factor; or an expression.
Number = Annotated[float, Field(ge=-1e9, le=1e9, allow_inf_nan=False)] | Expression
Place = Annotated[list[Number], Field(min_length=3, max_length=3)]
#: By its number, or by its name in projects that were made by commands.
Body = FeatureId | Annotated[str, StringConstraints(min_length=1, max_length=200)]
Operation = Literal["new_body", "join", "cut", "intersect"]
_Three = Annotated[
    list[Annotated[float, Field(ge=-1e9, le=1e9, allow_inf_nan=False)]], Field(min_length=3, max_length=3)
]


class Reference(BaseModel):
    """An edge or a face by a point on it. The engine adds the other fields, which help to find it again
    when earlier features have changed; an edit sends them back."""

    model_config = ConfigDict(extra="forbid", strict=True)
    point: _Three
    relative: _Three | None = None
    kind: Annotated[str, StringConstraints(pattern=r"^[a-z_]{1,40}$")] | None = None
    direction: _Three | None = None
    normal: _Three | None = None


References = list[Reference | Annotated[int, Field(ge=0, le=2**31)]]


class _Feature(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    #: Other ways to say the same in the engine: an edit here replaces them.
    replaces: ClassVar[tuple[str, ...]] = ()


class _Reference(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class OnBody(Reference):
    """An edge or a face of any body."""

    body: Body
    index: Annotated[int, Field(ge=0, le=2**31)] | None = None


class ByIndex(_Reference):
    body: Body
    index: Annotated[int, Field(ge=0, le=2**31)]


class ConstructionPlane(_Reference):
    plane: Body


class FreePlane(_Reference):
    origin: Place = [0.0, 0.0, 0.0]
    normal: Place
    xDir: Place | None = None


class ConstructionAxis(_Reference):
    feature: Body


class FreeAxis(_Reference):
    origin: Place = [0.0, 0.0, 0.0]
    direction: Place


#: World plane, construction plane or reference frame by name, as accepted by resolvePlane.
PlaneName = Annotated[str, StringConstraints(pattern=r"^[^\x00-\x1f\x7f]{1,200}$")]
PlaneRef = PlaneName | ConstructionPlane | OnBody | ByIndex | FreePlane
World = Literal["X", "Y", "Z"]
Axis = World | ConstructionAxis | FreeAxis


class ToBody(_Reference):
    body: Body
    faces: Annotated[References, Field(min_length=1, max_length=1000)] | None = None


class ToPart(_Reference):
    part: FeatureId


class ToPlane(_Reference):
    plane: PlaneRef
    offset: Number | None = None


class Path(_Reference):
    """Curves of a sketch; without a list all of them."""

    sketch: FeatureId
    curves: Annotated[list[Annotated[int, Field(ge=0, le=100_000)]], Field(max_length=1000)] | None = None
    #: The engine notes here that curves it used are gone.
    deletedCurves: bool | None = None


class Box(_Feature):
    corner: Place = [0.0, 0.0, 0.0]
    size: Place
    operation: Operation = "new_body"


class Cylinder(_Feature):
    center: Place = [0.0, 0.0, 0.0]
    diameter: Number
    height: Number
    operation: Operation = "new_body"
    replaces = ("radius",)


class Sphere(_Feature):
    center: Place = [0.0, 0.0, 0.0]
    diameter: Number
    operation: Operation = "new_body"


class Fillet(_Feature):
    body: Body
    edges: Annotated[References, Field(min_length=1, max_length=1000)]
    radius: Number | None = None
    radius_end: Number | None = None
    full_round: bool | None = None


class Chamfer(_Feature):
    body: Body
    edges: Annotated[References, Field(min_length=1, max_length=1000)]
    type: Literal["equal_distance", "two_distances", "distance_angle"] = "equal_distance"
    distance: Number
    distance2: Number | None = None
    angle: Number | None = None
    flip: bool | None = None


class Shell(_Feature):
    body: Body
    faces: Annotated[References, Field(min_length=1, max_length=1000)] | None = None
    thickness: Number


#: Bodies, or imported parts: solids, surfaces and scans.
Tools = Annotated[list[Body | ToPart], Field(min_length=1, max_length=1000)]


class Combine(_Feature):
    target: Body
    tools: Tools
    operation: Literal["join", "cut", "intersect"] = "join"
    keepTools: bool | None = None
    #: The other side of a tool that is a surface or a scan.
    flip: bool | None = None


_Point = Annotated[
    list[Annotated[float, Field(ge=-1e9, le=1e9, allow_inf_nan=False)]], Field(min_length=2, max_length=2)
]


class _FromProfiles(_Feature):
    """The profiles are named by a point inside, in the plane of the sketch, or by their numbers. Without
    either it is all of them."""

    sketch: FeatureId
    points: Annotated[list[_Point], Field(min_length=1, max_length=1000)] | None = None
    profiles: Annotated[list[Annotated[int, Field(ge=0, le=100_000)]], Field(max_length=1000)] | None = None
    operation: Operation = "new_body"
    #: That are joined, cut or intersected. Without them it is every body that is touched.
    bodies: Annotated[list[Body], Field(max_length=1000)] | None = None


class Extrude(_FromProfiles):
    distance: Number | None = None
    extent: Literal["one_side", "symmetric", "two_sides", "to_object", "all", "all_two_sides"] = "one_side"
    to: ToBody | ToPart | None = None
    distance2: Number | None = None
    flip: bool | None = None
    start_offset: Number | None = None
    taper: Number | None = None


class SketchLine(_Reference):
    line: Annotated[int, Field(ge=0, le=1_000_000)]


class Revolve(_FromProfiles):
    axis: Axis | SketchLine = "Z"
    extent: Literal["one_side", "symmetric", "two_sides"] = "one_side"
    angle: Number = 360.0
    angle2: Number | None = None


class Sweep(_FromProfiles):
    path: Path
    twist: Number | None = None
    end_scale: Number | None = None
    orientation: Literal["perpendicular", "parallel"] = "perpendicular"


class SketchSection(_Reference):
    sketch: FeatureId
    profile: Annotated[int, Field(ge=0, le=100_000)] = 0


class PointSection(_Reference):
    point: Place


class Loft(_Feature):
    """Through the sketches in this order. The first and the last can be a point."""

    sections: Annotated[list[FeatureId | SketchSection | PointSection], Field(min_length=2, max_length=1000)]
    solid: bool | None = None
    ruled: bool | None = None
    operation: Operation = "new_body"
    bodies: Annotated[list[Body], Field(max_length=1000)] | None = None


class Rib(_Feature):
    path: Path
    thickness: Number
    extent: Literal["distance", "to_object"] = "distance"
    depth: Number | None = None
    to: ToBody | ToPart | None = None
    direction: Literal["normal", "parallel"] = "normal"
    flip: bool | None = None
    operation: Operation = "new_body"


class Pipe(_Feature):
    path: Path
    diameter: Number
    thickness: Number | None = None
    section: Literal["circular", "square"] = "circular"
    operation: Operation = "new_body"
    replaces = ("radius",)


class Coil(_Feature):
    """Two of revolutions, pitch and height."""

    center: Place | None = None
    axis: Axis | Place = "Z"
    diameter: Number
    section_size: Number
    revolutions: Number | None = None
    pitch: Number | None = None
    height: Number | None = None
    section: Literal["circular", "square"] = "circular"
    handedness: Literal["right", "left"] = "right"
    operation: Operation = "new_body"


class Torus(_Feature):
    center: Place = [0.0, 0.0, 0.0]
    diameter: Number
    tube_diameter: Number
    operation: Operation = "new_body"


class Hole(_Feature):
    """At a point on a flat face, or at the points of a sketch."""

    body: Body
    point: Place | None = None
    #: The engine's note of the face at `point`. An edit may send it back; the engine keeps its own.
    on: Reference | None = Field(default=None, exclude=True)
    sketch: FeatureId | None = None
    #: Curves of the sketch that are points. Without them it is all of its points.
    sketch_points: Annotated[list[Annotated[int, Field(ge=0, le=100_000)]], Field(max_length=1000)] | None = (
        None
    )
    flip: bool | None = None
    diameter: Number
    #: Without it the hole goes through.
    depth: Number | None = None
    hole_type: Literal["simple", "counterbore", "countersink"] = "simple"
    cbore_diameter: Number | None = None
    cbore_depth: Number | None = None
    csink_diameter: Number | None = None
    csink_angle: Number | None = None
    replaces = ("through", "deletedSketchPoints")


class _OnFaces(_Feature):
    body: Body
    faces: Annotated[References, Field(min_length=1, max_length=1000)]


class Thread(_OnFaces):
    pitch: Number
    depth: Number | None = None
    length: Number | None = None
    handedness: Literal["right", "left"] = "right"
    flip: bool | None = None


class PressPull(_OnFaces):
    distance: Number


class Draft(_OnFaces):
    plane: PlaneRef = "XY"
    angle: Number


class SplitFace(_OnFaces):
    plane: PlaneRef = "YZ"
    offset: Number | None = None


class ReplaceFace(_OnFaces):
    to: ToBody | ToPart | ToPlane


class DeleteFaces(_OnFaces):
    pass


class Split(_Feature):
    body: Body
    plane: PlaneRef = "YZ"
    offset: Number | None = None


class _Copies(_Feature):
    body: Body
    operation: Literal["join", "new_body"] = "join"


class Mirror(_Copies):
    plane: PlaneRef = "YZ"
    offset: Number | None = None


class RectangularPattern(_Copies):
    direction: World | Place = "X"
    count: Number
    spacing: Number
    direction2: World | Place | None = None
    count2: Number | None = None
    spacing2: Number | None = None


class CircularPattern(_Copies):
    axis: Axis = "Z"
    count: Number
    angle: Number = 360.0


class PathPattern(_Copies):
    path: Path
    count: Number
    distance: Number | None = None
    distance_type: Literal["extent", "spacing"] = "extent"
    start: Number | None = None
    orientation: Literal["identical", "path_direction"] = "identical"
    flip: bool | None = None


class Move(_Feature):
    """Scaled and turned about `center`, or the middle of the body, and then moved."""

    body: Body
    translate: Place | None = None
    axis: Axis | Place | None = None
    angle: Number | None = None
    scale: Number | None = None
    center: Place | None = None
    #: The body stays, and the moved one is new.
    copy_: Annotated[bool | None, Field(alias="copy")] = None


class Align(_Feature):
    body: Body
    #: Of this body.
    face: Reference | OnBody | Annotated[int, Field(ge=0, le=2**31)]
    to: PlaneRef
    offset: Number | None = None
    flip: bool | None = None
    center: bool | None = None


class Scale(_Feature):
    body: Body
    factor: Number | None = None
    factor_x: Number | None = None
    factor_y: Number | None = None
    factor_z: Number | None = None
    center: Place | None = None


class Inside(_Reference):
    point: Place


class BoundaryFill(_Feature):
    tools: Tools
    #: The spaces to fill, by a point inside or a number. Without them it is all of them.
    cells: (
        Annotated[list[Place | Inside | Annotated[int, Field(ge=0, le=100_000)]], Field(max_length=1000)]
        | None
    ) = None
    removeTools: bool | None = None


class ConstructPlane(_Feature):
    """One of: at a distance or an angle from `base`, halfway to `base2`, `tangent` to a curved face,
    across a `path`, or through three `points`."""

    base: PlaneRef | None = None
    base2: PlaneRef | None = None
    offset: Number | None = None
    angle: Number | None = None
    axis: Literal["x", "y"] | None = None
    about: Axis | None = None
    tangent: OnBody | None = None
    path: Path | None = None
    position: Number | None = None
    points: Annotated[list[Place], Field(min_length=3, max_length=3)] | None = None


class ConstructAxis(_Feature):
    """One of: from + to, a line, an edge, a round face, across a plane, or where two planes meet."""

    from_: Annotated[Place | None, Field(alias="from")] = None
    to: Place | None = None
    line: Axis | None = None
    edge: OnBody | ByIndex | None = None
    face: OnBody | ByIndex | None = None
    plane: PlaneRef | None = None
    plane2: PlaneRef | None = None
    point: Place | None = None


class _Outlines(_Feature):
    sketch: FeatureId
    profiles: (
        Annotated[list[Annotated[int, Field(ge=0, le=100_000)]], Field(min_length=1, max_length=1000)]
        | None
    ) = None
    #: Points of the sketch, one inside each outline. `profiles`, the numbers of the outlines, mean other
    #: ones after another outline was drawn: they stay for features that were made with them.
    points: Annotated[list[_Point], Field(min_length=1, max_length=1000)] | None = None

    @model_validator(mode="after")
    def one_way(self):
        if self.profiles is not None and self.points is not None:
            raise ValueError("Give the outlines by points or by numbers")
        return self

    @field_validator("profiles")
    @classmethod
    def unique_profiles(cls, values):
        if values is not None and len(set(values)) != len(values):
            raise ValueError("Choose each outline once")
        return values


class TrimBySketch(_Outlines):
    id: FeatureId
    keep: Literal["inside", "outside"] = "inside"
    extend: bool = True


class _OnSurface(_Outlines):
    """Reuse the scan or face recorded by the sketch. No separate part override."""

    thickness: Number


class PartOnSurface(_OnSurface):
    side: Literal["inside", "outside", "both"] | None = None
    ridge_height: Number | None = None
    ridge_position: Number | None = None
    ridge_width: Number | None = None
    fade_in: Number | None = None
    fade_out: Number | None = None
    thickness_end: Number | None = None
    along: Literal["auto", "x", "y"] | None = None


class FinOnSurface(_OnSurface):
    rootFillet: Number | None = None
    count: Annotated[int, Field(ge=1, le=20)] | Expression | None = None
    spacing: Number | None = None
    mirror: bool | None = None
    mirrorPlane: Literal["auto", "yz", "xz", "xy"] | None = None


#: By the engine's type. Only of these does a browser get the parameters: others may hold paths of the server.
FEATURES: dict[str, type[_Feature]] = {
    "box": Box,
    "cylinder": Cylinder,
    "sphere": Sphere,
    "fillet": Fillet,
    "chamfer": Chamfer,
    "shell": Shell,
    "combine": Combine,
    "extrude": Extrude,
    "revolve": Revolve,
    "sweep": Sweep,
    "loft": Loft,
    "rib": Rib,
    "pipe": Pipe,
    "coil": Coil,
    "torus": Torus,
    "hole": Hole,
    "thread": Thread,
    "press_pull": PressPull,
    "draft": Draft,
    "split": Split,
    "split_face": SplitFace,
    "replace_face": ReplaceFace,
    "delete_faces": DeleteFaces,
    "mirror": Mirror,
    "rectangular_pattern": RectangularPattern,
    "circular_pattern": CircularPattern,
    "path_pattern": PathPattern,
    "move": Move,
    "align": Align,
    "scale": Scale,
    "boundary_fill": BoundaryFill,
    "plane": ConstructPlane,
    "axis": ConstructAxis,
    "trim_by_sketch": TrimBySketch,
    "part_on_surface": PartOnSurface,
    "fin_on_surface": FinOnSurface,
}
#: {type, params}
Feature = Annotated[
    Union[  # noqa: UP007
        tuple(
            create_model(
                f"{model.__name__}Feature",
                __config__=ConfigDict(extra="forbid", strict=True),
                type=(Literal[name], ...),
                params=(model, ...),
            )
            for name, model in FEATURES.items()
        )
    ],
    Field(discriminator="type"),
]


def params(feature: BaseModel) -> dict:
    return feature.params.model_dump(exclude_none=True, by_alias=True)


def patch(feature: BaseModel, old: dict) -> dict:
    """The change that makes `old` the parameters of `feature`: what it leaves out is removed, and what
    only the desktop application knows stays."""
    new, model = params(feature), FEATURES[feature.type]
    names = [field.alias or name for name, field in model.model_fields.items()]
    return new | {k: None for k in (*names, *model.replaces) if k in old and k not in new}
