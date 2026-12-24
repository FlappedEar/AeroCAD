# SPDX-License-Identifier: GPL-3.0-or-later
"""The features of the timeline that a browser may add and edit. The parameters have the engine's names."""

from typing import Annotated, ClassVar, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, create_model

FeatureId = Annotated[int, Field(ge=1, le=2**53)]
#: Millimetres, degrees or a factor; or an expression with units and user parameters, such as "width / 2".
Number = (
    Annotated[float, Field(ge=-1e9, le=1e9, allow_inf_nan=False)]
    | Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^[^\x00-\x1f\x7f]{1,200}$")]
)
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


class Combine(_Feature):
    target: Body
    tools: Annotated[list[Body], Field(min_length=1, max_length=1000)]
    operation: Literal["join", "cut", "intersect"] = "join"
    keepTools: bool | None = None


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


class ToBody(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    body: Body
    faces: Annotated[References, Field(min_length=1, max_length=1000)] | None = None


class ToPart(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    part: FeatureId


class Extrude(_FromProfiles):
    distance: Number | None = None
    extent: Literal["one_side", "symmetric", "two_sides", "to_object", "all", "all_two_sides"] = "one_side"
    to: ToBody | ToPart | None = None
    distance2: Number | None = None
    flip: bool | None = None
    start_offset: Number | None = None
    taper: Number | None = None


class SketchLine(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    line: Annotated[int, Field(ge=0, le=1_000_000)]


class ConstructionAxis(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    feature: FeatureId


class FreeAxis(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    origin: Place = [0.0, 0.0, 0.0]
    direction: Place


class Revolve(_FromProfiles):
    axis: Literal["X", "Y", "Z"] | SketchLine | ConstructionAxis | FreeAxis = "Z"
    extent: Literal["one_side", "symmetric", "two_sides"] = "one_side"
    angle: Number = 360.0
    angle2: Number | None = None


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
    return feature.params.model_dump(exclude_none=True)


def patch(feature: BaseModel, old: dict) -> dict:
    """The change that makes `old` the parameters of `feature`: what it leaves out is removed, and what
    only the desktop application knows stays."""
    new, model = params(feature), FEATURES[feature.type]
    return new | {k: None for k in (*model.model_fields, *model.replaces) if k in old and k not in new}
