# SPDX-License-Identifier: GPL-3.0-or-later
"""The curves and constraints that a browser may add to a sketch. The fields have the engine's names
(`sketch.add_curves`, `sketch.add_constraints`)."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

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


class TangentCircle(_Curve):
    """To two or three lines, arcs or circles; of the circles that touch them the one nearest to a point."""

    type: Literal["tangent_circle"]
    curves: Annotated[list[CurveIndex], Field(min_length=2, max_length=3)]
    near: Point


class Polygon(_Curve):
    """From the centre: the radius goes to a corner, or to the middle of a side. Or from one side, to the
    left of it."""

    type: Literal["polygon"]
    mode: Literal["inscribed", "circumscribed", "edge"] = "inscribed"
    sides: Annotated[int, Field(ge=3, le=200)]
    center: Point | None = None
    radius: Number | None = None
    angle: Number | None = None
    start: Point | None = None
    end: Point | None = None


class Slot(_Curve):
    """From centre to centre of its ends, over all, or from the middle to the centre of one end."""

    type: Literal["slot"]
    mode: Literal["center_to_center", "overall", "center_point"] = "center_to_center"
    start: Point | None = None
    center: Point | None = None
    end: Point
    width: Number


class ArcSlot(_Curve):
    """Along an arc, counter-clockwise, in degrees."""

    type: Literal["arc_slot"]
    center: Point
    radius: Number
    width: Number
    start_angle: Number
    end_angle: Number


class Ellipse(_Curve):
    type: Literal["ellipse"]
    center: Point
    major_radius: Number
    minor_radius: Number
    angle: Number = 0.0


class EllipticalArc(_Curve):
    """Counter-clockwise. The angles are those of the parameter of the ellipse, in degrees."""

    type: Literal["elliptical_arc"]
    center: Point
    major_radius: Number
    minor_radius: Number
    angle: Number = 0.0
    start_angle: Number
    end_angle: Number


class Conic(_Curve):
    """Its ends point to the apex. Rho is between 0 and 1; 0.5 is a parabola."""

    type: Literal["conic"]
    start: Point
    end: Point
    apex: Point
    rho: Number = 0.5


class ControlSpline(_Curve):
    type: Literal["control_spline"]
    points: Annotated[list[Point], Field(min_length=3, max_length=2000)]
    closed: bool = False
    degree: Annotated[int, Field(ge=2, le=5)] = 3


class Text(_Curve):
    """Every letter is a profile. `at` is where the line that it stands on starts."""

    type: Literal["text"]
    at: Point
    text: Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^[^\x00-\x1f\x7f]{1,200}$")]
    height: Number
    angle: Number = 0.0


class Airfoil(_Curve):
    """From the leading edge. By its NACA code, or by the text of a .dat file."""

    type: Literal["airfoil"]
    at: Point
    chord: Number
    angle: Number = 0.0
    naca: Annotated[str, StringConstraints(pattern=r"^\d{4}$")] | None = None
    dat: Annotated[str, StringConstraints(min_length=1, max_length=200_000)] | None = None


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
    | TangentCircle
    | Polygon
    | Slot
    | ArcSlot
    | Ellipse
    | EllipticalArc
    | Conic
    | Spline
    | ControlSpline
    | Text
    | Airfoil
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
