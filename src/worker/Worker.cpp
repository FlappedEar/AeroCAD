// SPDX-License-Identifier: GPL-3.0-or-later
#include "Worker.hpp"

#include "MeshBuffer.hpp"

#include "aerocad/BuildInfo.hpp"
#include "aerocad/core/MeshSimplify.hpp"
#include "aerocad/geometry/Inspect.hpp"
#include "aerocad/project/ProjectFile.hpp"

#include <algorithm>
#include <cmath>
#include <limits>
#include <new>
#include <optional>
#include <stdexcept>
#include <utility>

namespace aerocad::worker {

using commands::Json;

namespace {

Json execute(commands::Session& session, const std::string& name, const Json& params = Json::object())
{
    commands::CommandResult result = session.execute(name, params);
    if (!result.ok)
        throw std::runtime_error(result.error);
    return std::move(result.data);
}

core::Vec3 toVec(const Json& j)
{
    return {j.at(0).get<double>(), j.at(1).get<double>(), j.at(2).get<double>()};
}

Json vec(const core::Vec3& v)
{
    return Json::array({v.x, v.y, v.z});
}

core::CutPlane toPlane(const Json& j)
{
    const core::CutPlane plane{toVec(j.at("origin")), toVec(j.at("normal")).normalized()};
    if (plane.normal.length() == 0.0)
        throw std::runtime_error("The normal must not be zero");
    return plane;
}

/// Whether a point of the plane is on the surface of a cut.
bool covers(const core::TriangleMesh& surface, const core::CutPlane& plane, const core::Vec3& point)
{
    core::Vec3 u;
    core::Vec3 v;
    core::planeAxes(plane.normal, u, v);
    const auto& vertices = surface.vertices();
    return std::ranges::any_of(surface.triangles(), [&](const auto& triangle) {
        // On the same side of all three edges.
        bool left = false;
        bool right = false;
        for (std::size_t i = 0; i < 3; ++i) {
            const core::Vec3 from = vertices[triangle[i]] - point;
            const core::Vec3 to = vertices[triangle[(i + 1) % 3]] - point;
            const double turn = from.dot(u) * to.dot(v) - to.dot(u) * from.dot(v);
            left |= turn > 0.0;
            right |= turn < 0.0;
        }
        return left != right;
    });
}

/// Whether the ray origin + t * direction (t >= 0) meets the box.
bool meets(const core::BoundingBox& box, const core::Vec3& origin, const core::Vec3& direction)
{
    double from = 0.0;
    double to = std::numeric_limits<double>::infinity();
    const auto slab = [&](double o, double d, double lo, double hi) {
        if (d == 0.0) {
            if (o < lo || o > hi)
                to = -1.0;
            return;
        }
        const double a = (lo - o) / d;
        const double b = (hi - o) / d;
        from = std::max(from, std::min(a, b));
        to = std::min(to, std::max(a, b));
    };
    slab(origin.x, direction.x, box.min.x, box.max.x);
    slab(origin.y, direction.y, box.min.y, box.max.y);
    slab(origin.z, direction.z, box.min.z, box.max.z);
    // Rounding must not lose a flat part that lies exactly on the edge of its box.
    return from <= to + 1e-9 * (1.0 + std::abs(from));
}

} // namespace

// Simulation runs belong to the solver service: starting a worker must not take them over.
Worker::Worker() : m_session(commands::Session::RemoteRuns::Leave)
{
    m_session.project().generator = std::string("AeroCAD ") + buildStamp();
}

bool Worker::isRefused(const commands::CommandInfo& info)
{
    const auto& e = info.effects;
    return e.runsProcesses || e.network || e.deletesFiles || e.installsSoftware;
}

Json Worker::identity()
{
    return {{"protocol", kProtocolVersion},
            {"build", buildStamp()},
            {"projectFormat", project::kFormatVersion},
            {"units", "mm"},
            {"upAxis", "Z"}};
}

/// A command, together with what the desktop application's window adds to it: which part is
/// isolated, and that this is stored in the project's `view`.
Json Worker::run(const std::string& name, Json params)
{
    if (name == "project.save" && !params.contains("view")) {
        Json view = m_session.project().view;
        if (!view.is_object())
            view = Json::object();
        view.erase("isolation");
        if (const Isolation* on = isolation()) {
            const model::Part* part = m_session.document().part(on->id);
            view["isolation"] = {{"id", on->id}, {"name", part != nullptr ? part->name : ""}, {"hidden", on->hidden}};
        }
        params["view"] = std::move(view);
    }
    const Isolation* before = isolation();
    const std::uint64_t ending = before != nullptr ? before->step : 0;
    Json data = execute(m_session, name, params);
    const auto& history = m_session.undoStack();
    if (name == "part.isolate") {
        // An Isolate that was undone cannot come back after a new step.
        std::erase_if(m_isolations, [&](const Isolation& i) {
            return i.step != 0 && !history.isApplied(i.step) && !history.isExpired(i.step);
        });
        m_isolations.push_back({data.at("id").get<model::PartId>(), data.at("hidden").get<std::vector<model::PartId>>(),
                                history.topId(), 0});
    } else if (name == "part.unisolate" && before != nullptr && !data.at("shown").empty()) {
        const auto ended = std::find_if(m_isolations.rbegin(), m_isolations.rend(),
                                        [&](const Isolation& i) { return i.step == ending; });
        ended->exitStep = history.topId();
    } else if (name == "project.new" || name == "project.open") {
        m_isolations.clear();
        const Json& view = m_session.project().view;
        const Json saved = view.is_object() ? view.value("isolation", Json()) : Json();
        // Written by another program perhaps, so nothing is taken for granted.
        if (saved.is_object() && saved.value("id", Json()).is_number_unsigned() &&
            saved.value("hidden", Json()).is_array()) {
            Isolation i{saved["id"].get<model::PartId>(), {}, 0, 0};
            for (const auto& part : saved["hidden"])
                if (part.is_number_unsigned())
                    i.hidden.push_back(part.get<model::PartId>());
            m_isolations.push_back(std::move(i));
        }
    }
    return data;
}

/// On while its Isolate is done, its Unisolate is not, and a part it hid is still hidden: it also
/// ends when they have all been shown or deleted by hand.
const Worker::Isolation* Worker::isolation() const
{
    const auto& history = m_session.undoStack();
    const auto done = [&](std::uint64_t step) { return history.isApplied(step) || history.isExpired(step); };
    const auto on = std::find_if(m_isolations.rbegin(), m_isolations.rend(), [&](const Isolation& i) {
        return (i.step == 0 || done(i.step)) && !done(i.exitStep) &&
               std::any_of(i.hidden.begin(), i.hidden.end(), [&](model::PartId id) {
                   const model::Part* part = m_session.document().part(id);
                   return part != nullptr && !part->visible;
               });
    });
    return on == m_isolations.rend() ? nullptr : &*on;
}

const std::string& Worker::digestOf(const model::Part& part)
{
    Geometry& known = m_geometry[part.id];
    const auto same = [](const core::Vec3& a, const core::Vec3& b) { return a.x == b.x && a.y == b.y && a.z == b.z; };
    // A mesh is immutable once it is in the document: the same pointer is the same geometry.
    if (known.digest.empty() || known.mesh != part.mesh ||
        !std::equal(known.segments.begin(), known.segments.end(), part.edgeSegments.begin(), part.edgeSegments.end(),
                    same)) {
        known.digest = geometryDigest(part.mesh.get(), part.edgeSegments);
        known.mesh = part.mesh;
        known.segments = part.edgeSegments;
    }
    return known.digest;
}

Json Worker::state()
{
    const Json info = execute(m_session, "project.info");
    Json parts = execute(m_session, "document.parts").at("parts");
    std::map<model::PartId, Geometry> kept;
    for (auto& part : parts) {
        const auto id = part.at("id").get<model::PartId>();
        part["geometry"] = digestOf(*m_session.document().part(id));
        kept.insert(m_geometry.extract(id));
    }
    m_geometry = std::move(kept); // removed parts must not keep their meshes alive
    std::erase_if(m_reduced, [this](const auto& entry) { return !m_geometry.contains(entry.first); });
    Json isolated = nullptr;
    if (const Isolation* on = isolation())
        isolated = {{"id", on->id}, {"hidden", on->hidden}};
    return {{"project", info},
            {"isolation", std::move(isolated)},
            {"parts", std::move(parts)},
            {"bounds", execute(m_session, "document.bounds").at("bounds")},
            {"history", execute(m_session, "edit.history")}};
}

Frame Worker::mesh(const Json& request)
{
    const auto id = request.at("part").get<model::PartId>();
    const auto budget = request.value("maxTriangles", std::size_t{0});
    const model::Part* part = m_session.document().part(id);
    if (part == nullptr)
        throw std::runtime_error("No part with id " + std::to_string(id));
    static const core::TriangleMesh kEmpty;
    std::shared_ptr<const core::TriangleMesh> shown = part->mesh;
    // Exact (B-rep) parts keep their tessellation, like the desktop viewport.
    if (shown && budget != 0 && !part->shape && shown->triangleCount() > budget) {
        Reduced& reduced = m_reduced[id];
        if (!reduced.mesh || reduced.budget != budget || reduced.source.lock() != part->mesh)
            reduced = {part->mesh, budget,
                       std::make_shared<const core::TriangleMesh>(core::decimateToTarget(*part->mesh, budget))};
        shown = reduced.mesh;
    }
    MeshBuffer buffer = packMesh(shown ? *shown : kEmpty, part->edgeSegments);
    const std::size_t source = part->mesh ? part->mesh->triangleCount() : 0;
    buffer.layout["part"] = id;
    buffer.layout["geometry"] = digestOf(*part);
    buffer.layout["sourceTriangles"] = source;
    buffer.layout["reduced"] = shown != part->mesh && shown->triangleCount() != source;
    buffer.layout["exact"] = part->shape.has_value();
    Frame frame;
    frame.header["data"] = std::move(buffer.layout);
    frame.payload = std::move(buffer.bytes);
    return frame;
}

/// Kept for the plane that was asked for last: a click on a section, or a stroke over it, needs the
/// surface again that was drawn before.
const Worker::Cut& Worker::cutOf(const model::Part& part, const core::CutPlane& plane)
{
    if (m_cutPlane.origin != plane.origin || m_cutPlane.normal != plane.normal) {
        m_cuts.clear();
        m_cutPlane = plane;
    }
    Cut& cut = m_cuts[part.id];
    if (cut.source.lock() == part.mesh)
        return cut;
    cut = {part.mesh, core::sectionCurves(*part.mesh, plane), {}};
    try {
        cut.surface = geometry::triangulateRegion(cut.curves, plane);
    } catch (const std::bad_alloc&) {
        m_cuts.erase(part.id);
        throw;
    } catch (const std::exception&) {
        // The curves are right without the surface between them.
    }
    return cut;
}

/// The curves of the cut and, inside the closed ones, its surface. Made from the original meshes.
Frame Worker::section(const core::CutPlane& plane)
{
    core::TriangleMesh cap;
    std::vector<core::Vec3> segments;
    std::vector<std::size_t> triangles; // of the surface, per part
    Json parts = Json::array();
    for (const model::Part& part : m_session.document().parts()) {
        if (!part.visible || !part.mesh || part.mesh->isEmpty() || part.kind == model::PartKind::Sketch)
            continue;
        const auto& [source, curves, surface] = cutOf(part, plane);
        if (curves.empty())
            continue;
        double length = 0.0;
        std::size_t closed = 0;
        for (const auto& curve : curves) {
            const auto& points = curve.points;
            for (std::size_t i = 0; i + (curve.closed ? 0 : 1) < points.size(); ++i) {
                segments.push_back(points[i]);
                segments.push_back(points[(i + 1) % points.size()]);
            }
            length += curve.length();
            closed += curve.closed ? 1 : 0;
        }
        cap.append(surface);
        triangles.push_back(surface.triangleCount());
        parts.push_back({{"id", part.id},
                         {"length", length},
                         {"area", core::sectionArea(curves, plane)},
                         {"curves", curves.size()},
                         {"closed", closed},
                         {"triangles", triangles.back()}});
    }
    MeshBuffer buffer = packMesh(cap, segments, triangles);
    buffer.layout["parts"] = std::move(parts);
    Frame frame;
    frame.header["data"] = std::move(buffer.layout);
    frame.payload = std::move(buffer.bytes);
    return frame;
}

/// What a click hits: the first visible surface along the ray, on the original geometry. The
/// browser may draw a reduced mesh, so it cannot say this itself. With a section, what is cut away
/// does not count, and a click on its filled cut is a point on that. As a selection of inspect.measure.
Json Worker::pick(const Json& ray, const std::optional<core::CutPlane>& cut)
{
    core::Vec3 origin = toVec(ray.at("origin"));
    const core::Vec3 direction = toVec(ray.at("direction")).normalized();
    if (direction.length() == 0.0)
        throw std::runtime_error("The direction must not be zero");
    double reach = std::numeric_limits<double>::infinity();
    bool fromCut = false; // the ray enters the kept half through the plane
    if (cut) {
        const double depth = cut->distance(origin);
        const double along = direction.dot(cut->normal);
        if (along > 0.0) {
            reach = -depth / along;
        } else if (depth > 0.0) {
            fromCut = along < 0.0;
            reach = fromCut ? reach : -1.0;
            origin = fromCut ? origin + direction * (depth / -along) : origin;
        }
    }
    const auto counts = [&](const model::Part& part) {
        return reach >= 0.0 && part.visible && part.mesh && !part.mesh->isEmpty() &&
               meets(part.mesh->bounds(), origin, direction);
    };
    const model::Part* hitPart = nullptr;
    core::Vec3 point;
    // The filled cut is what the browser draws, also in a mesh that is open somewhere else. The ray
    // meets it where it enters the kept half, or where it leaves that.
    const auto throughCut = [&](const core::Vec3& at) {
        for (const model::Part& part : m_session.document().parts()) {
            if (!counts(part) || part.kind == model::PartKind::Sketch || !covers(cutOf(part, *cut).surface, *cut, at))
                continue;
            hitPart = &part;
            point = at;
            return true;
        }
        return false;
    };
    bool onCut = fromCut && throughCut(origin);
    double nearest = reach;
    for (const model::Part& part : m_session.document().parts()) {
        if (onCut || !counts(part))
            continue;
        const auto found = m_session.inspect().bvh(part.mesh)->raycast(origin, direction, nearest, fromCut);
        if (found && (hitPart == nullptr || found->t < nearest)) {
            nearest = found->t;
            hitPart = &part;
            point = found->point;
        }
    }
    if (hitPart == nullptr && std::isfinite(reach))
        onCut = throughCut(origin + direction * reach);
    if (hitPart == nullptr)
        throw std::runtime_error("There is no surface at this point");
    const std::string pick = ray.value("pick", "auto");
    if (onCut && pick != "body")
        return {{"point", vec(point)}};
    Json selection{{"part", hitPart->id}, {"point", vec(point)}, {"pick", pick}};
    if (ray.contains("tolerance"))
        selection["tolerance"] = ray.at("tolerance");
    return selection;
}

Json Worker::measure(const Json& picks, const std::optional<core::CutPlane>& cut)
{
    const Json a = pick(picks.at(0), cut);
    if (picks.size() == 1) {
        Json out = execute(m_session, "inspect.measure", {{"a", a}});
        out["a"]["point"] = a.at("point");
        return out;
    }
    const Json b = pick(picks.at(1), cut);
    Json out;
    if (a.value("pick", "") == "body" && b.value("pick", "") == "body" && a.at("part") != b.at("part")) {
        // As in the desktop application: two whole parts also tell whether they overlap.
        out = execute(m_session, "inspect.clearance", {{"a", a.at("part")}, {"b", b.at("part")}});
        out["a"] = execute(m_session, "inspect.measure", {{"a", a}}).at("a");
        out["b"] = execute(m_session, "inspect.measure", {{"a", b}}).at("a");
        out["delta"] = vec(toVec(out.at("pointB")) - toVec(out.at("pointA")));
    } else {
        out = execute(m_session, "inspect.measure", {{"a", a}, {"b", b}});
    }
    out["a"]["point"] = a.at("point");
    out["b"]["point"] = b.at("point");
    return out;
}

Frame Worker::handle(const Frame& request)
{
    Frame response;
    const Json& r = request.header;
    try {
        const std::string op = r.at("op").get<std::string>();
        if (op == "hello") {
            response.header["data"] = identity();
        } else if (op == "state") {
            response.header["data"] = state();
        } else if (op == "mesh") {
            response = mesh(r);
        } else if (op == "execute") {
            const std::string name = r.at("name").get<std::string>();
            const auto* info = m_session.registry().info(name);
            if (info != nullptr && isRefused(*info))
                throw std::runtime_error("Command not available in the project worker: " + name);
            response.header["data"] = run(name, r.value("params", Json::object()));
        } else if (op == "measure") {
            const Json cut = r.value("section", Json());
            response.header["data"] =
                measure(r.at("picks"), cut.is_null() ? std::nullopt : std::optional(toPlane(cut)));
        } else if (op == "section") {
            response = section(toPlane(r));
        } else if (op == "prepareRun") {
            // Only writes the OpenFOAM case. The solver service decides when it runs.
            Json params = r.value("params", Json::object());
            params["prepareOnly"] = true;
            response.header["data"] = execute(m_session, "simulation.run", params);
        } else {
            throw std::runtime_error("Unknown request: " + op);
        }
        response.header["ok"] = true;
    } catch (const std::bad_alloc&) {
        response = {};
        response.header["ok"] = false;
        response.header["error"] = "Not enough memory for this operation";
    } catch (const std::exception& e) {
        response = {};
        response.header["ok"] = false;
        response.header["error"] = e.what();
    }
    response.header["id"] = r.contains("id") ? r.at("id") : Json(nullptr);
    return response;
}

int serve(int in, int out)
{
    Worker worker;
    while (true) {
        Frame request;
        try {
            if (!readRequest(in, request))
                return 0;
        } catch (const HeaderError& e) {
            Frame response;
            response.header = {{"id", nullptr}, {"ok", false}, {"error", e.what()}};
            writeFrame(out, response);
            continue;
        }
        writeFrame(out, worker.handle(request));
    }
}

} // namespace aerocad::worker
