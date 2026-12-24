// SPDX-License-Identifier: GPL-3.0-or-later
#include "Unify.hpp"

#include <BRep_Tool.hxx>
#include <Geom_ElementarySurface.hxx>
#include <ShapeUpgrade_UnifySameDomain.hxx>
#include <Standard_Failure.hxx>
#include <TopExp.hxx>
#include <TopTools_IndexedDataMapOfShapeListOfShape.hxx>
#include <TopoDS.hxx>

namespace aerocad::geometry::detail {

namespace {

/// The cylinder extending a fillet can have a different angular origin or axis. Merging across that seam can
/// loop in OCCT 7.6 or produce an invalid solid even with aligned X directions. Keep just that
/// edge, leaving both original surfaces and their trimming curves intact.
void keepRoundSeams(const TopoDS_Shape& shape, ShapeUpgrade_UnifySameDomain& unifier)
{
    TopTools_IndexedDataMapOfShapeListOfShape neighbours;
    TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, neighbours);
    for (int i = 1; i <= neighbours.Extent(); ++i) {
        const auto& faces = neighbours(i);
        if (faces.Extent() != 2 || faces.First().IsSame(faces.Last()))
            continue;
        const auto round = [](const TopoDS_Shape& face) {
            return Handle(Geom_ElementarySurface)::DownCast(BRep_Tool::Surface(TopoDS::Face(face)));
        };
        const auto a = round(faces.First());
        if (a.IsNull() || !a->IsUPeriodic())
            continue;
        const auto b = round(faces.Last());
        if (b.IsNull() || a->DynamicType() != b->DynamicType())
            continue;
        const auto& x = a->Position();
        const auto& y = b->Position();
        if (x.Direction().IsParallel(y.Direction(), 1e-7) &&
            (x.Direct() != y.Direct() || x.Direction() * y.Direction() < 0 ||
             !x.XDirection().IsEqual(y.XDirection(), 1e-7)))
            unifier.KeepShape(neighbours.FindKey(i));
    }
}

} // namespace

TopoDS_Shape unify(const TopoDS_Shape& shape, bool concatSplines)
{
    try {
        ShapeUpgrade_UnifySameDomain unifier(shape, true, true, concatSplines);
        keepRoundSeams(shape, unifier);
        unifier.Build();
        return unifier.Shape();
    } catch (const Standard_Failure&) {
        return shape;
    }
}

} // namespace aerocad::geometry::detail
