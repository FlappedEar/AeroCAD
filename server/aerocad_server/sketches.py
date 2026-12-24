# SPDX-License-Identifier: GPL-3.0-or-later
"""The curves and constraints that a browser may add to a sketch. The fields have the engine's names
(`sketch.add_curves`, `sketch.add_constraints`)."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from .features import Number

CurveIndex = Annotated[int, Field(ge=0, le=1_000_000)]
#: In the plane of the sketch, mm.
Point = Annotated[
    list[Annotated[float, Field(ge=-1e9, le=1e9, allow_inf_nan=False)]], Field(min_length=2, max_length=2)
]


class _Curve(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    construction: bool | None = None


class Line(_Curve):
    type: Literal["line"]
    start: Point
    end: Point


class Rectangle(_Curve):
    """A negative size goes to the left, or down."""

    type: Literal["rectangle"]
    corner: Point
    width: Number
    height: Number


class CenterRectangle(_Curve):
    type: Literal["center_rectangle"]
    center: Point
    width: Number
    height: Number


class ThreePointRectangle(_Curve):
    type: Literal["three_point_rectangle"]
    start: Point
    end: Point
    height: Number


class Circle(_Curve):
    type: Literal["circle"]
    center: Point
    diameter: Number


class Arc(_Curve):
    type: Literal["arc"]
    start: Point
    through: Point
    end: Point


class CenterArc(_Curve):
    """Counter-clockwise, in degrees."""

    type: Literal["center_arc"]
    center: Point
    radius: Number
    startAngle: Number
    endAngle: Number


class CurveEnd(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    curve: CurveIndex
    point: Literal["start", "end"]


class TangentArc(_Curve):
    type: Literal["tangent_arc"]
    from_: Annotated[CurveEnd, Field(alias="from")]
    end: Point


class Polygon(_Curve):
    """The radius goes to a corner, or to the middle of a side."""

    type: Literal["polygon"]
    center: Point
    radius: Number
    sides: Annotated[int, Field(ge=3, le=200)]
    angle: Number = 0.0
    mode: Literal["inscribed", "circumscribed"] = "inscribed"


class Slot(_Curve):
    type: Literal["slot"]
    start: Point
    end: Point
    width: Number


class Ellipse(_Curve):
    type: Literal["ellipse"]
    center: Point
    major_radius: Number
    minor_radius: Number
    angle: Number = 0.0


class Spline(_Curve):
    type: Literal["spline"]
    points: Annotated[list[Point], Field(min_length=2, max_length=2000)]
    closed: bool = False


class SketchPoint(_Curve):
    type: Literal["point"]
    at: Point


Curve = Annotated[
    Line
    | Rectangle
    | CenterRectangle
    | ThreePointRectangle
    | Circle
    | Arc
    | CenterArc
    | TangentArc
    | Polygon
    | Slot
    | Ellipse
    | Spline
    | SketchPoint,
    Field(discriminator="type"),
]


class CurvePoint(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    curve: CurveIndex
    point: Literal["start", "end", "center", "axis", "apex", "fit"]
    #: Of a fit point.
    index: CurveIndex | None = None


class Constraint(BaseModel):
    """Which fields go with which type is in the description of `sketch.add_constraints`; the engine
    checks it. A dimension has a value, in mm or degrees."""

    model_config = ConfigDict(extra="forbid", strict=True)
    type: Literal[
        "coincident",
        "point_on_curve",
        "midpoint",
        "horizontal",
        "vertical",
        "parallel",
        "perpendicular",
        "collinear",
        "tangent",
        "equal",
        "concentric",
        "symmetric",
        "fix",
        "distance",
        "horizontal_distance",
        "vertical_distance",
        "length",
        "radius",
        "diameter",
        "angle",
        "major_radius",
        "minor_radius",
    ]
    curve: CurveIndex | None = None
    curves: Annotated[list[CurveIndex], Field(min_length=1, max_length=1000)] | None = None
    point: Literal["origin"] | CurvePoint | None = None
    points: Annotated[list[Literal["origin"] | CurvePoint], Field(min_length=1, max_length=1000)] | None = (
        None
    )
    value: Number | None = None
