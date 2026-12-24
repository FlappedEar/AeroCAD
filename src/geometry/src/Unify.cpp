// SPDX-License-Identifier: GPL-3.0-or-later
#include "Unify.hpp"

#include <BRepTools.hxx>
#include <BRepTools_Modification.hxx>
#include <BRepTools_Modifier.hxx>
#include <BRep_Tool.hxx>
#include <Geom2d_Curve.hxx>
#include <Geom_CylindricalSurface.hxx>
#include <Geom_ElementarySurface.hxx>
#include <NCollection_DataMap.hxx>
#include <ShapeUpgrade_UnifySameDomain.hxx>
#include <Standard_Failure.hxx>
#include <TopExp.hxx>
#include <TopTools_IndexedMapOfShape.hxx>
#include <TopTools_ShapeMapHasher.hxx>
#include <TopoDS.hxx>
#include <gp_Lin.hxx>

#include <algorithm>
#include <cmath>
#include <numbers>
#include <vector>

namespace aerocad::geometry::detail {

namespace {

constexpr double kTurn = 2 * std::numbers::pi;

/// Turns the parametrisation of round faces about their own axis; the geometry stays.
///
/// Where two faces of one cylinder have opposite axes (a fillet and what was extruded beside it),
/// ShapeUpgrade_UnifySameDomain takes the angle between their X directions without its sign. Unless
/// that is 0° or 180°, their edges do not meet: Open CASCADE 7.6 then searches the next one forever, and
/// 7.9 leaves the faces apart or makes a wrong solid. So such faces get the same X direction first.
class SameStart final : public BRepTools_Modification {
public:
    explicit SameStart(const TopoDS_Shape& shape)
    {
        TopTools_IndexedMapOfShape faces;
        TopExp::MapShapes(shape, TopAbs_FACE, faces);
        std::vector<std::vector<Round>> groups;
        for (int i = 1; i <= faces.Extent(); ++i) {
            const TopoDS_Face& face = TopoDS::Face(faces(i));
            TopLoc_Location location;
            const auto surface = Handle(Geom_ElementarySurface)::DownCast(BRep_Tool::Surface(face, location));
            if (surface.IsNull() || !surface->IsUPeriodic())
                continue;
            const auto cylinder = Handle(Geom_CylindricalSurface)::DownCast(surface);
            Round round{face, surface->DynamicType(), surface->Position().Transformed(location.Transformation()),
                        cylinder.IsNull() ? 0.0 : cylinder->Radius()};
            double v1 = 0, v2 = 0;
            BRepTools::UVBounds(face, round.first, round.last, v1, v2);
            const auto group = std::ranges::find_if(groups, [&](const auto& g) { return g.front().beside(round); });
            if (group == groups.end())
                groups.push_back({round});
            else
                group->push_back(round);
        }
        for (const auto& group : groups) {
            // The seam of a whole cylinder cannot be moved, so the others follow it.
            const auto whole = std::ranges::find_if(group, &Round::whole);
            const gp_Ax3& to = (whole == group.end() ? group.front() : *whole).frame;
            if (std::ranges::none_of(group, [&](const Round& r) {
                    return to.Direct() != r.frame.Direct() || to.Direction() * r.frame.Direction() < 0;
                }))
                continue;
            for (const Round& r : group) {
                const double angle =
                    std::atan2(to.XDirection() * r.frame.YDirection(), to.XDirection() * r.frame.XDirection());
                if (r.whole() || std::abs(std::sin(angle)) < 1e-9)
                    continue;
                // The face stays within the first turn.
                m_angles.Bind(r.face, angle + kTurn * std::floor(((r.first + r.last) / 2 - angle) / kTurn));
            }
        }
    }

    [[nodiscard]] bool any() const { return !m_angles.IsEmpty(); }

    Standard_Boolean NewSurface(const TopoDS_Face& face, Handle(Geom_Surface) & surface, TopLoc_Location& location,
                                Standard_Real& tolerance, Standard_Boolean& reverseWires,
                                Standard_Boolean& reverseFace) override
    {
        const double* angle = m_angles.Seek(face);
        if (!angle)
            return Standard_False;
        const auto turned = Handle(Geom_ElementarySurface)::DownCast(BRep_Tool::Surface(face, location)->Copy());
        const gp_Ax3 old = turned->Position();
        gp_Ax3 frame(old.Location(), old.Direction(),
                     gp_Dir(old.XDirection().XYZ() * std::cos(*angle) + old.YDirection().XYZ() * std::sin(*angle)));
        if (!old.Direct())
            frame.YReverse();
        turned->SetPosition(frame);
        surface = turned;
        tolerance = BRep_Tool::Tolerance(face);
        reverseWires = reverseFace = Standard_False;
        return Standard_True;
    }

    Standard_Boolean NewCurve2d(const TopoDS_Edge& edge, const TopoDS_Face& face, const TopoDS_Edge&,
                                const TopoDS_Face&, Handle(Geom2d_Curve) & curve, Standard_Real& tolerance) override
    {
        const double* angle = m_angles.Seek(face);
        double first = 0, last = 0;
        const auto old = angle ? BRep_Tool::CurveOnSurface(edge, face, first, last) : Handle(Geom2d_Curve)();
        if (old.IsNull())
            return Standard_False;
        curve = Handle(Geom2d_Curve)::DownCast(old->Translated(gp_Vec2d(-*angle, 0)));
        tolerance = BRep_Tool::Tolerance(edge);
        return Standard_True;
    }

    Standard_Boolean NewCurve(const TopoDS_Edge&, Handle(Geom_Curve) &, TopLoc_Location&, Standard_Real&) override
    {
        return Standard_False;
    }
    Standard_Boolean NewPoint(const TopoDS_Vertex&, gp_Pnt&, Standard_Real&) override { return Standard_False; }
    Standard_Boolean NewParameter(const TopoDS_Vertex&, const TopoDS_Edge&, Standard_Real&, Standard_Real&) override
    {
        return Standard_False;
    }
    GeomAbs_Shape Continuity(const TopoDS_Edge& edge, const TopoDS_Face& a, const TopoDS_Face& b, const TopoDS_Edge&,
                             const TopoDS_Face&, const TopoDS_Face&) override
    {
        return BRep_Tool::Continuity(edge, a, b);
    }

private:
    struct Round {
        TopoDS_Face face;
        Handle(Standard_Type) type;
        gp_Ax3 frame;
        double radius = 0.0;
        double first = 0.0, last = 0.0;

        [[nodiscard]] bool whole() const { return last - first > kTurn - 1e-6; }
        /// About the same axis, whichever way it points.
        [[nodiscard]] bool beside(const Round& o) const
        {
            return type == o.type && std::abs(radius - o.radius) < 1e-6 &&
                   frame.Direction().IsParallel(o.frame.Direction(), 1e-7) &&
                   gp_Lin(frame.Axis()).Distance(o.frame.Location()) < 1e-6;
        }
    };

    NCollection_DataMap<TopoDS_Shape, double, TopTools_ShapeMapHasher> m_angles;
};

} // namespace

TopoDS_Shape unify(const TopoDS_Shape& shape, bool concatSplines)
{
    try {
        TopoDS_Shape input = shape;
        const Handle(SameStart) turn = new SameStart(shape);
        if (turn->any()) {
            BRepTools_Modifier modifier(shape, turn);
            if (modifier.IsDone())
                input = modifier.ModifiedShape(shape);
        }
        ShapeUpgrade_UnifySameDomain unifier(input, true, true, concatSplines);
        unifier.Build();
        return unifier.Shape();
    } catch (const Standard_Failure&) {
        return shape;
    }
}

} // namespace aerocad::geometry::detail
