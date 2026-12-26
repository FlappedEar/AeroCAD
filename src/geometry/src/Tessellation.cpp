// SPDX-License-Identifier: GPL-3.0-or-later
#include "aerocad/geometry/Tessellation.hpp"

#include "aerocad/geometry/OcctShape.hpp"

#include <BRepBuilderAPI_Copy.hxx>
#include <BRepMesh_IncrementalMesh.hxx>
#include <IMeshTools_Parameters.hxx>
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <Message_ProgressIndicator.hxx>
#include <Message_ProgressScope.hxx>
#include <BRep_Tool.hxx>
#include <GCPnts_TangentialDeflection.hxx>
#include <TopoDS_Edge.hxx>
#include <Poly_Triangulation.hxx>
#include <TopExp_Explorer.hxx>
#include <TopLoc_Location.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Face.hxx>

#include <algorithm>
#include <cmath>
#include <optional>
#include <vector>

namespace aerocad::geometry {

namespace {

/// Lets a cancelled operation stop the mesher.
class StopCheck : public Message_ProgressIndicator {
public:
    explicit StopCheck(const core::CancelCheck& cancelled) : m_cancelled(cancelled) {}
    Standard_Boolean UserBreak() override { return m_cancelled && m_cancelled(); }

protected:
    void Show(const Message_ProgressScope&, const Standard_Boolean) override {}

private:
    const core::CancelCheck& m_cancelled;
};

/// How far the surface is from the triangle a, b, c at one of its points: `flat` lies on the
/// triangle and `on` on the surface. Not more than the distance of the two, which also holds for
/// a triangle too thin to have a direction.
double distanceAt(const core::Vec3& flat, const core::Vec3& on, const core::Vec3& normal)
{
    const core::Vec3 gap = on - flat;
    const double length = normal.length();
    return length > 0.0 ? std::min(gap.length(), std::abs(gap.dot(normal)) / length) : gap.length();
}

} // namespace

core::TriangleMesh tessellate(const Shape& shape, const TessellationParams& params, const core::CancelCheck& cancelled,
                              double* facetError)
{
    if (facetError != nullptr)
        *facetError = 0.0;
    core::TriangleMesh mesh;
    if (shape.isNull())
        return mesh;

    // Mesh a copy of the topology (the geometry is shared). Modeling keeps the faces an
    // operation did not change, together with the triangulation an earlier call left on
    // them at another deflection, and meshing next to them gives edges that do not match:
    // a fillet on a fin came out of export as an open mesh. Meshing the shape itself would
    // also change the tolerances of a body that undo still holds.
    const TopoDS_Shape s = BRepBuilderAPI_Copy(shape.impl()->shape, Standard_False, Standard_False).Shape();
    const double diag = shape.bounds().diagonal();
    const double linear = std::max(diag * params.relativeLinearDeflection, 1e-4);
    IMeshTools_Parameters meshing;
    meshing.Deflection = linear;
    meshing.Angle = params.angularDeflection;
    meshing.Relative = Standard_False;
    meshing.InParallel = Standard_True;
    if (params.minElementSize > 0.0)
        meshing.MinSize = params.minElementSize;
    const Handle(StopCheck) stop = new StopCheck(cancelled);
    BRepMesh_IncrementalMesh mesher(s, meshing, stop->Start());
    core::throwIfCancelled(cancelled);

    for (TopExp_Explorer ex(s, TopAbs_FACE); ex.More(); ex.Next()) {
        const TopoDS_Face& face = TopoDS::Face(ex.Current());
        TopLoc_Location loc;
        const opencascade::handle<Poly_Triangulation> tri = BRep_Tool::Triangulation(face, loc);
        if (tri.IsNull())
            continue;

        const gp_Trsf trsf = loc.Transformation();
        const bool reversed = face.Orientation() == TopAbs_REVERSED;
        const auto base = static_cast<std::uint32_t>(mesh.vertexCount());

        std::vector<core::Vec3> nodes;
        nodes.reserve(static_cast<std::size_t>(tri->NbNodes()));
        for (int i = 1; i <= tri->NbNodes(); ++i) {
            const gp_Pnt p = tri->Node(i).Transformed(trsf);
            nodes.push_back({p.X(), p.Y(), p.Z()});
            mesh.addVertex(nodes.back());
        }
        std::optional<BRepAdaptor_Surface> surface;
        if (facetError != nullptr && tri->HasUVNodes()) {
            core::throwIfCancelled(cancelled);
            surface.emplace(face, Standard_False);
        }
        for (int i = 1; i <= tri->NbTriangles(); ++i) {
            int n1 = 0, n2 = 0, n3 = 0;
            tri->Triangle(i).Get(n1, n2, n3);
            if (reversed)
                std::swap(n2, n3);
            // Faces that close at a pole (B-spline domes, revolved arcs ending on the axis)
            // get triangles with two nodes at the same point. They carry no surface and
            // would make the mesh check report a degenerate triangle.
            const auto& a = nodes[static_cast<std::size_t>(n1 - 1)];
            const auto& b = nodes[static_cast<std::size_t>(n2 - 1)];
            const auto& c = nodes[static_cast<std::size_t>(n3 - 1)];
            if (a == b || b == c || a == c)
                continue;
            if (surface) {
                const gp_Pnt2d ua = tri->UVNode(n1), ub = tri->UVNode(n2), uc = tri->UVNode(n3);
                const core::Vec3 normal = (b - a).cross(c - a);
                const auto measure = [&](double wa, double wb, double wc) {
                    const gp_Pnt on = surface->Value(wa * ua.X() + wb * ub.X() + wc * uc.X(),
                                                     wa * ua.Y() + wb * ub.Y() + wc * uc.Y());
                    *facetError = std::max(*facetError, distanceAt(a * wa + b * wb + c * wc, {on.X(), on.Y(), on.Z()}, normal));
                };
                measure(1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0);
                measure(0.5, 0.5, 0.0);
                measure(0.0, 0.5, 0.5);
                measure(0.5, 0.0, 0.5);
            }
            mesh.addTriangle(base + static_cast<std::uint32_t>(n1 - 1),
                             base + static_cast<std::uint32_t>(n2 - 1),
                             base + static_cast<std::uint32_t>(n3 - 1));
        }
    }
    return mesh;
}

double printDeflection(const Shape& shape)
{
    return std::clamp(shape.bounds().diagonal() * 0.0002, 1e-4, kMaxPrintDeflection);
}

TessellationParams printTessellation(const Shape& shape)
{
    const double deflection = printDeflection(shape);
    const double diagonal = shape.bounds().diagonal();
    return {diagonal > 0.0 ? deflection / diagonal : 0.0002, 0.15, 2.5 * deflection};
}

std::vector<core::Vec3> edgeSegments(const Shape& shape, const TessellationParams& params)
{
    std::vector<core::Vec3> out;
    if (shape.isNull())
        return out;
    const double diag = shape.bounds().diagonal();
    const double linear = std::max(diag * params.relativeLinearDeflection, 1e-4);
    for (TopExp_Explorer ex(shape.impl()->shape, TopAbs_EDGE); ex.More(); ex.Next()) {
        const TopoDS_Edge& edge = TopoDS::Edge(ex.Current());
        if (BRep_Tool::Degenerated(edge))
            continue;
        const BRepAdaptor_Curve curve(edge);
        const GCPnts_TangentialDeflection points(curve, params.angularDeflection / 2, linear);
        for (int i = 2; i <= points.NbPoints(); ++i) {
            const gp_Pnt a = points.Value(i - 1);
            const gp_Pnt b = points.Value(i);
            out.push_back({a.X(), a.Y(), a.Z()});
            out.push_back({b.X(), b.Y(), b.Z()});
        }
    }
    return out;
}

} // namespace aerocad::geometry
