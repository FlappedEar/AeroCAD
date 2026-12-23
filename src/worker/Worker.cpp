// SPDX-License-Identifier: GPL-3.0-or-later
#include "Worker.hpp"

#include "MeshBuffer.hpp"

#include "aerocad/BuildInfo.hpp"
#include "aerocad/core/MeshSimplify.hpp"
#include "aerocad/project/ProjectFile.hpp"

#include <algorithm>
#include <new>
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
        m_isolations.push_back({data.at("id").get<model::PartId>(),
                                data.at("hidden").get<std::vector<model::PartId>>(), history.topId(), 0});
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
