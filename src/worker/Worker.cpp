// SPDX-License-Identifier: GPL-3.0-or-later
#include "Worker.hpp"

#include "MeshBuffer.hpp"

#include "aerocad/BuildInfo.hpp"
#include "aerocad/cad/Design.hpp"
#include "aerocad/cfd/Settings.hpp"
#include "aerocad/cfd/RunManager.hpp"

#include <bit>
#include "aerocad/core/MeshSelection.hpp"
#include "aerocad/core/MeshSimplify.hpp"
#include "aerocad/core/Path.hpp"
#include "aerocad/geometry/Inspect.hpp"
#include "aerocad/geometry/KernelError.hpp"
#include "aerocad/geometry/Modeling.hpp"
#include "aerocad/geometry/Sketch.hpp"
#include "aerocad/geometry/Tessellation.hpp"
#include "aerocad/project/ProjectFile.hpp"

#include <algorithm>
#include <cmath>
#include <limits>
#include <new>
#include <numbers>
#include <optional>
#include <stdexcept>
#include <string_view>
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

/// The parameters of a feature without the scan region of a fit. That is a list of up to millions of
/// triangles that nobody shows, and an answer has a size limit.
Json withoutRegion(const Json& params)
{
    if (!params.is_object() || !(params.contains("triangles") || params.contains("topology")))
        return params;
    Json out = Json::object();
    for (const auto& [key, value] : params.items())
        if (key != "triangles" && key != "topology")
            out[key] = value;
    return out;
}

/// The same for the answer of a command, which may list the features.
Json withoutRegions(Json data)
{
    if (!data.is_object())
        return data;
    if (const auto features = data.find("features"); features != data.end() && features->is_array())
        for (Json& feature : *features)
            if (feature.is_object() && feature.contains("params"))
                feature["params"] = withoutRegion(feature["params"]);
    if (data.contains("params"))
        data["params"] = withoutRegion(data["params"]);
    return data;
}

/// Digest of the names, colours and visibility of the parts in a variant that is not active.
std::string displayDigest(const cad::VariantDisplay& display)
{
    std::vector<std::uint32_t> words;
    const auto number = [&](std::uint64_t n) {
        words.push_back(static_cast<std::uint32_t>(n));
        words.push_back(static_cast<std::uint32_t>(n >> 32U));
    };
    const auto text = [&](const std::string& raw) {
        // As the project file has it: a name from a damaged import may be no UTF-8.
        const std::string s = Json(raw).dump(-1, ' ', false, Json::error_handler_t::replace);
        number(s.size());
        for (const char c : s)
            words.push_back(static_cast<unsigned char>(c));
    };
    for (const auto& [feature, part] : display.timeline) {
        number(feature);
        text(part.name);
        text(part.color);
        words.push_back((part.visible ? 1U : 0U) | (part.kind ? 2U + 4U * static_cast<unsigned>(*part.kind) : 0U));
    }
    number(display.imported.size());
    for (const auto& [part, visible] : display.imported) {
        number(part);
        words.push_back(visible ? 1U : 0U);
    }
    return selectionDigest(words);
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

/// Not a sketch or construction geometry, which is drawn see-through.
bool isSolid(const model::Part& part)
{
    return part.kind == model::PartKind::Body || part.kind == model::PartKind::Imported;
}

/// Whether the wrong unit is the likely reason for the size of an imported part (the model is in mm).
bool hasUnlikelySize(const model::Part& part)
{
    if (part.kind != model::PartKind::Imported || !part.mesh || part.mesh->isEmpty())
        return false;
    const core::Vec3 size = part.mesh->bounds().size();
    return !cfd::partSizeWarning(std::max({size.x, size.y, size.z}) / 1000.0).empty();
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

Worker::~Worker()
{
    endTask();
}

void Worker::endTask()
{
    if (!m_task)
        return;
    m_task->cancel = true;
    m_task->thread.join();
    m_task.reset();
}

/// `triangles` is what a surface is fitted to. It is 0 when there is nothing to compute ahead: `finish`
/// then says why.
Json Worker::begin(const std::string& name, const Json& params)
{
    if (m_task && m_task->running)
        throw std::runtime_error("Another task is running");
    const bool import = name == "document.import";
    const bool check = name == "document.export_check";
    if (!import && !check && name != "surface.fit_selection" && name != "surface.fit_regions")
        throw std::runtime_error("Not a task: " + name);
    endTask();
    auto task = std::make_unique<Task>();
    task->command = name;
    task->params = params;
    task->variant = m_session.project().variants.active();
    std::size_t triangles = 0;
    if (import) {
        task->work = [path = core::pathFromUtf8(params.at("path").get<std::string>())](Task& t) {
            t.total = 100;
            io::ImportOptions options;
            options.progress = [&t](double fraction) {
                t.done = static_cast<int>(fraction * 100.0);
                return !t.cancel;
            };
            t.imported = io::importFile(path, options);
        };
    } else if (check) {
        auto planned = m_session.plan(name, params);
        if (const auto* refused = std::get_if<commands::CommandResult>(&planned))
            throw std::runtime_error(refused->error);
        task->work = [work = std::get<commands::BackgroundWork>(std::move(planned))](Task& t) {
            t.total = 100;
            commands::JobControl job;
            job.onProgress = [&t](double fraction, const std::string& text) {
                t.done = static_cast<int>(std::clamp(fraction, 0.0, 1.0) * 100.0);
                const std::scoped_lock lock(t.textMutex);
                t.text = text;
            };
            job.cancelled = [&t] { return t.cancel.load(); };
            t.report = work.run(job);
        };
    } else if (auto fit = commands::prepareFit(m_session.document(), m_session.design(), name, params)) {
        triangles = fit->triangles;
        task->fitKey = std::move(fit->key);
        task->work = [run = std::move(fit->run)](Task& t) {
            t.fitted = run(
                [&t](int done, int total) {
                    t.done = done;
                    t.total = total;
                },
                [&t] { return t.cancel.load(); });
        };
    }
    task->thread = std::thread([&t = *task] {
        try {
            if (t.work)
                t.work(t);
        } catch (const std::bad_alloc&) {
            t.error = "Not enough memory for this operation";
        } catch (const std::exception& e) {
            t.error = e.what();
        } catch (...) { // Open CASCADE failures
            t.error = "The operation failed";
        }
        t.running = false;
    });
    m_task = std::move(task);
    return {{"triangles", triangles}};
}

Json Worker::poll() const
{
    if (!m_task)
        throw std::runtime_error("No task is running");
    const std::scoped_lock lock(m_task->textMutex);
    return {{"running", m_task->running.load()},
            {"done", m_task->done.load()},
            {"total", m_task->total.load()},
            {"text", m_task->text}};
}

/// Runs the command with the result that was computed for it, so it is one ordinary step of the
/// history. It never computes again here: that would keep every other request waiting.
Json Worker::finish(const Json& then)
{
    if (!m_task)
        throw std::runtime_error("No task is running");
    if (m_task->running)
        throw std::runtime_error("The task is still running");
    m_task->thread.join();
    const auto task = std::move(m_task);
    if (task->cancel) // also when it came after the last time the work looked
        throw std::runtime_error("Cancelled");
    if (!task->error.empty())
        throw std::runtime_error(task->error);
    if (task->report)
        return std::move(*task->report);
    const std::string path = task->params.value("path", "");
    if (task->fitted) {
        if (m_session.project().variants.active() != task->variant)
            throw std::runtime_error("Another variant was made active while the surface was fitted, "
                                     "so the surface was not added");
        const auto now = commands::prepareFit(m_session.document(), m_session.design(), task->command, task->params);
        if (!now || now->key != task->fitKey)
            throw std::runtime_error("The scan or its selection was changed while the surface was fitted, "
                                     "so the surface was not added");
        m_session.fitStage().put(task->fitKey, std::move(*task->fitted));
    } else if (task->imported) {
        m_session.importStage().put(path, std::move(*task->imported));
    }
    const auto unstage = [this] {
        m_session.fitStage().clear();
        m_session.importStage().clear();
    };
    try {
        Json data = runTogether({{"name", task->command}, {"params", task->params}, {"then", then}});
        unstage();
        return data;
    } catch (...) {
        unstage();
        throw;
    }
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
    if ((name == "selection.pick_region" || name == "selection.brush") && params.contains("path"))
        params = onSurface(name, std::move(params));
    if (name == "inspect.add_dimension" && params.contains("picks")) {
        const Json section = params.value("section", Json());
        const auto cut = section.is_null() ? std::nullopt : std::optional(toPlane(section));
        const Json picks = params.at("picks");
        Json of{{"show", params.at("show")}, {"a", pick(picks.at(0), cut)}};
        if (picks.size() > 1)
            of["b"] = pick(picks.at(1), cut);
        for (const char* key : {"a", "b"})
            if (of.contains(key))
                of[key] = followed(std::move(of[key]));
        params = std::move(of);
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

/// The first command and those that belong to it, as one step of the history, or nothing at all.
Json Worker::runTogether(const Json& request)
{
    Json commands = Json::array();
    commands.push_back({{"name", request.at("name")}, {"params", request.value("params", Json::object())}});
    for (const Json& command : request.value("then", Json::array()))
        commands.push_back(command);
    for (const Json& command : commands) {
        const auto* info = m_session.registry().info(command.at("name").get<std::string>());
        if (info != nullptr && isRefused(*info))
            throw std::runtime_error("Command not available in the project worker: " + info->name);
    }
    auto& history = m_session.undoStack();
    // Only a group needs a snapshot to roll back earlier steps if a later command fails.
    if (commands.size() == 1)
        return withoutRegions(run(commands.front().at("name").get<std::string>(), commands.front().at("params")));
    const auto before = history.snapshot();
    std::vector<std::uint64_t> steps;
    std::string label;
    Json data;
    try {
        for (const Json& command : commands) {
            const std::uint64_t top = history.topId();
            Json result = run(command.at("name").get<std::string>(), command.at("params"));
            if (history.topId() != top)
                steps.push_back(history.topId());
            if (data.is_null()) {
                label = history.undoLabel();
                data = std::move(result);
            }
        }
    } catch (...) {
        if (!steps.empty()) {
            for (; !steps.empty() && history.topId() == steps.back(); steps.pop_back())
                history.undo();
            history.restore(before);
        }
        throw;
    }
    if (steps.size() > 1)
        history.mergeIds(steps, label);
    return withoutRegions(std::move(data));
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

/// What the browser needs to know of a selection: its size and whether it is another one.
const Json& Worker::selectionOf(const model::Part& part)
{
    Selected& known = m_selected[part.id];
    if (known.triangles != part.selection || known.mesh != part.mesh || !part.selection) {
        known = {part.selection, part.mesh, nullptr};
        if (part.mesh && part.selection && !part.selection->empty())
            known.summary = {{"triangles", part.selection->size()},
                             {"area", core::selectionArea(*part.mesh, *part.selection)},
                             {"digest", selectionDigest(*part.selection)}};
    }
    return known.summary;
}

/// How well a surface made from a scan follows it, or null.
Json Worker::fitOf(const model::Part& part) const
{
    if (part.kind != model::PartKind::Body)
        return nullptr;
    const Json report = m_session.design().status(cad::featureOfBody(part.featureId)).report;
    if (!report.is_object() || !report.contains("fit"))
        return nullptr;
    const Json& fit = report.at("fit");
    Json out = Json::object();
    for (const char* key : {"maxDeviation", "tolerance", "withinTolerance", "faces", "solid"})
        if (fit.contains(key))
            out[key] = fit.at(key);
    return out;
}

/// The dimensions kept in the view with their values now. Measured again only when a part they
/// belong to has changed: this is asked for after every command.
const Json& Worker::dimensions()
{
    std::string measured;
    for (const auto& d : m_session.inspect().dimensions()) {
        measured += std::to_string(d.id) + d.show;
        for (const Json* of : {&d.a, &d.b}) {
            measured += of->dump();
            const auto id = of->is_object() ? of->value("part", model::PartId{0}) : model::PartId{0};
            if (const model::Part* part = m_session.document().part(id))
                measured += digestOf(*part);
        }
    }
    if (measured != m_measured) {
        m_dimensions = execute(m_session, "inspect.dimensions").at("dimensions");
        m_measured = std::move(measured);
    }
    return m_dimensions;
}

/// The features in order. The parameters are what a dialog needs to edit one; the curves of a sketch
/// are asked for separately (`sketch`), because this comes after every command. `editing` is the sketch
/// that the timeline is rolled back for, and `savedMarker` where a save puts the marker.
Json Worker::timeline() const
{
    const cad::Design& design = m_session.design();
    Json features = Json::array();
    for (const cad::Feature& f : design.features()) {
        const auto status = design.status(f.id);
        const Json& report = status.report;
        Json feature{{"id", f.id},
                     {"type", f.type},
                     {"name", f.name},
                     {"suppressed", f.suppressed},
                     {"status", std::string(cad::toString(status.state))},
                     {"error", status.message},
                     {"warnings", report.is_object() ? report.value("warnings", Json::array()) : Json::array()}};
        feature["params"] = f.type == "sketch" ? Json::object() : withoutRegion(f.params);
        if (f.type == "sketch" && f.params.contains("onSurface")) {
            const Json& on = f.params.at("onSurface"); // what a lip or a fin can be made on
            feature["over"] = {{"part", on.value("part", Json())}, {"across", on.value("across", false)}};
        }
        features.push_back(std::move(feature));
    }
    Json parameters = Json::array();
    for (const cad::Parameter& p : design.parameters()) {
        Json parameter{{"name", p.name}, {"expression", p.expression}, {"comment", p.comment}};
        try {
            parameter["value"] = design.parameterValue(p.name).value();
        } catch (const std::exception& e) {
            parameter["error"] = e.what(); // one that it uses has been removed
        }
        parameters.push_back(std::move(parameter));
    }
    const auto& editing = design.state().sketchEdit;
    return {{"features", std::move(features)},
            {"parameters", std::move(parameters)},
            {"marker", design.marker()},
            {"savedMarker", cad::sketchEditTarget(design.state()).value_or(design.marker())},
            {"editing", editing ? Json(editing->sketch) : Json(nullptr)}};
}

Json Worker::state()
{
    const Json info = execute(m_session, "project.info");
    Json parts = execute(m_session, "document.parts").at("parts");
    std::map<model::PartId, Geometry> kept;
    for (auto& part : parts) {
        const auto id = part.at("id").get<model::PartId>();
        part["geometry"] = digestOf(*m_session.document().part(id));
        part["selection"] = selectionOf(*m_session.document().part(id));
        part["fit"] = fitOf(*m_session.document().part(id));
        part["unlikelySize"] = hasUnlikelySize(*m_session.document().part(id));
        kept.insert(m_geometry.extract(id));
    }
    m_geometry = std::move(kept); // removed parts must not keep their meshes alive
    std::erase_if(m_reduced, [this](const auto& entry) { return !m_geometry.contains(entry.first.first); });
    std::erase_if(m_selected, [this](const auto& entry) { return !m_geometry.contains(entry.first); });
    m_session.inspect().forgetUnused(m_session.document());
    m_session.exportCache().forgetUnused(m_session.document());
    Json isolated = nullptr;
    if (const Isolation* on = isolation())
        isolated = {{"id", on->id}, {"hidden", on->hidden}};
    // A compact switcher for the browser. Listing variants must not copy every design on each edit.
    const auto& variants = m_session.project().variants;
    Json choices = Json::array();
    for (const auto& variant : variants.variants()) {
        choices.push_back({{"id", variant.id}, {"name", variant.name}});
        // Nobody sees how an inactive variant shows its parts, so a save is checked with a digest of it.
        if (variant.id != variants.active() && variant.display)
            choices.back()["display"] = displayDigest(*variant.display);
    }
    return {{"project", info},
            {"variants",
             {{"items", std::move(choices)}, {"active", variants.active()}, {"previous", variants.previous()}}},
            {"isolation", std::move(isolated)},
            {"parts", std::move(parts)},
            {"dimensions", dimensions()},
            {"timeline", timeline()},
            {"bounds", execute(m_session, "document.bounds").at("bounds")},
            {"history", execute(m_session, "edit.history")}};
}

/// The mesh of a part to draw, with at most `budget` triangles (0 = all). Exact (B-rep) parts keep
/// their tessellation, like in the desktop viewport.
std::shared_ptr<const core::TriangleMesh> Worker::shownMesh(const model::Part& part, std::size_t budget)
{
    if (!part.mesh || budget == 0 || part.shape || part.mesh->triangleCount() <= budget)
        return part.mesh;
    Reduced& reduced = m_reduced[{part.id, budget}];
    if (!reduced.mesh || reduced.source.lock() != part.mesh)
        reduced = {part.mesh, std::make_shared<const core::TriangleMesh>(core::decimateToTarget(*part.mesh, budget))};
    return reduced.mesh;
}

Frame Worker::mesh(const Json& request)
{
    const auto id = request.at("part").get<model::PartId>();
    const auto budget = request.value("maxTriangles", std::size_t{0});
    const model::Part* part = m_session.document().part(id);
    if (part == nullptr)
        throw std::runtime_error("No part with id " + std::to_string(id));
    static const core::TriangleMesh kEmpty;
    const std::shared_ptr<const core::TriangleMesh> shown = shownMesh(*part, budget);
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

/// The selected triangles of the original mesh. More than the browser needs to draw are reduced.
Frame Worker::selection(const Json& request)
{
    const auto id = request.at("part").get<model::PartId>();
    const auto budget = request.value("maxTriangles", std::size_t{0});
    const model::Part* part = m_session.document().part(id);
    if (part == nullptr)
        throw std::runtime_error("No part with id " + std::to_string(id));
    core::TriangleMesh chosen;
    if (part->mesh && part->selection) {
        constexpr auto kNone = std::numeric_limits<std::uint32_t>::max();
        std::vector<std::uint32_t> moved(part->mesh->vertexCount(), kNone);
        const auto vertex = [&](std::uint32_t v) {
            if (moved[v] == kNone)
                moved[v] = chosen.addVertex(part->mesh->vertices()[v]);
            return moved[v];
        };
        for (const std::uint32_t t : *part->selection) {
            const auto [a, b, c] = part->mesh->triangles()[t];
            chosen.addTriangle(vertex(a), vertex(b), vertex(c));
        }
    }
    const std::size_t source = chosen.triangleCount();
    if (budget != 0 && source > budget)
        chosen = core::decimateToTarget(chosen, budget);
    MeshBuffer buffer = packMesh(chosen, {});
    buffer.layout["sourceTriangles"] = source;
    Frame frame;
    frame.header["data"] = std::move(buffer.layout);
    frame.payload = std::move(buffer.bytes);
    return frame;
}

/// A part with its distance to another one, or its wall thickness, at every vertex. Computed on the
/// original mesh; a reduced one takes the values from the nearest point of that.
Frame Worker::heat(const Json& request)
{
    const std::string name = request.at("name").get<std::string>();
    if (name != "inspect.deviation" && name != "inspect.thickness")
        throw std::runtime_error("Not a heat map: " + name);
    auto& inspect = m_session.inspect();
    const Json found = execute(m_session, name, request.at("params"));
    const commands::HeatMap map = inspect.heatMap();
    inspect.setHeatMap({}); // the browser keeps it
    const model::Part& part = *m_session.document().part(map.part);
    const auto shown = shownMesh(part, request.value("maxTriangles", std::size_t{0}));
    const std::vector<double>& exact = *map.values;
    std::vector<float> values(shown->vertexCount(), std::numeric_limits<float>::quiet_NaN());
    if (shown == part.mesh) {
        std::ranges::transform(exact, values.begin(), [](double v) { return static_cast<float>(v); });
    } else {
        const auto original = inspect.bvh(part.mesh);
        const auto& vertices = part.mesh->vertices();
        for (std::size_t i = 0; i < values.size(); ++i) {
            const auto at = original->closestPoint(shown->vertices()[i]);
            if (!at)
                continue;
            const auto& corners = part.mesh->triangles()[at->triangle];
            double sum = 0.0;
            double weight = 0.0;
            double whole = 0.0;
            for (std::size_t k = 0; k < 3; ++k) {
                // The share of a corner is the area between the point and the side across from it.
                const core::Vec3& from = vertices[corners[(k + 1) % 3]];
                const core::Vec3& to = vertices[corners[(k + 2) % 3]];
                const double share = (from - at->point).cross(to - at->point).length();
                whole += share;
                if (!std::isfinite(exact[corners[k]]))
                    continue;
                sum += exact[corners[k]] * share;
                weight += share;
            }
            if (weight > 0.5 * whole) // near corners that have a value
                values[i] = static_cast<float>(sum / weight);
        }
    }
    MeshBuffer buffer = packMesh(*shown, {}, {}, &values);
    for (const char* key : {"part", "stats", "rangeMin", "rangeMax", "noValue", "tolerance", "withinTolerance"})
        if (found.contains(key))
            buffer.layout[key] = found.at(key);
    buffer.layout["sourceTriangles"] = part.mesh->triangleCount();
    buffer.layout["exact"] = part.shape.has_value();
    Frame frame;
    frame.header["data"] = std::move(buffer.layout);
    frame.payload = std::move(buffer.bytes);
    return frame;
}

/// Runs a command, tells what the view would show, and takes it back, all in one request: other tabs,
/// the history and the next command find the project as if nothing had been asked.
void Worker::tried(const std::string& name, const Json& params, const std::function<void(const Json&)>& look)
{
    struct Before {
        bool visible = false;
        std::shared_ptr<const core::TriangleSet> selection;
    };
    model::Document& document = m_session.document();
    std::map<model::PartId, Before> before;
    for (const model::Part& part : document.parts())
        before[part.id] = {part.visible, part.selection};
    const auto takeBack = [&] {
        m_session.cancelPreview();
        // The timeline shows a sketch again that no feature uses any more, and drops the selection of a
        // body that was another one meanwhile.
        std::vector<model::PartId> touched;
        for (const model::Part& part : document.parts())
            if (const auto was = before.find(part.id);
                was != before.end() && (part.visible != was->second.visible || part.selection != was->second.selection))
                touched.push_back(part.id);
        for (const auto id : touched)
            document.modifyPart(id, [&](model::Part& part) {
                part.visible = before.at(id).visible;
                part.selection = before.at(id).selection;
            });
    };
    try {
        const commands::CommandResult result = m_session.preview(name, params);
        if (!result.ok)
            throw std::runtime_error(result.error);
        look(result.data);
    } catch (...) {
        takeBack();
        throw;
    }
    takeBack();
}

namespace {

/// The design as it was just before a feature; nothing when it is that already.
std::optional<cad::Design> rolledBack(const cad::Design& now, cad::FeatureId before)
{
    const auto& features = now.features();
    const auto at = std::ranges::find(features, before, &cad::Feature::id);
    const auto index = static_cast<std::size_t>(at - features.begin());
    if (at == features.end() || index >= now.marker())
        return std::nullopt;
    std::optional<cad::Design> earlier(now);
    earlier->setMarker(index);
    return earlier;
}

/// Where the size of a feature is pulled: at the first edge into the corner between its faces, at the first
/// face out of the body, or into it for a shell. Null for other features, and without an edge or a face.
Json pulledAt(const cad::Design& now, const std::string& command, const Json& given)
{
    std::string type = command.substr(command.find('.') + 1);
    Json params = given;
    std::optional<cad::Design> earlier;
    if (type == "edit") {
        const auto id = given.at("id").get<cad::FeatureId>();
        const cad::Feature* feature = now.feature(id);
        if (feature == nullptr)
            return nullptr;
        type = feature->type;
        params = feature->params;
        cad::Design::mergeParams(params, given.at("params"));
    }
    const bool edge = type == "fillet" || type == "chamfer";
    if (!edge && type != "shell" && type != "press_pull")
        return nullptr;
    if (command == "feature.edit")
        earlier = rolledBack(now, given.at("id").get<cad::FeatureId>());
    const Json list = params.value(edge ? "edges" : "faces", Json::array());
    const auto& bodies = (earlier ? *earlier : now).bodies();
    const auto body = std::ranges::find_if(bodies, [ref = params.value("body", Json())](const auto& entry) {
        return ref.is_string() ? ref.get<std::string>() == entry.second.name : ref == Json(entry.first);
    });
    if (list.empty() || !list[0].is_object() || !list[0].contains("point") || body == bodies.end())
        return nullptr;
    const geometry::Shape& shape = body->second.shape;
    core::Vec3 base = toVec(list[0].at("point"));
    if (!edge) {
        const auto face = cad::referencedSubShape(shape, list[0], false);
        // The point went with the body when its size changed.
        if (list[0].contains("relative")) {
            const core::Vec3 at = toVec(list[0].at("relative"));
            const auto box = shape.bounds();
            const core::Vec3 size = box.size();
            base = {box.min.x + at.x * size.x, box.min.y + at.y * size.y, box.min.z + at.z * size.z};
        }
        const auto surface = face ? geometry::faceSurfaceNear(shape, *face, base) : std::nullopt;
        if (!surface)
            return nullptr;
        return {{"base", vec(surface->point)},
                {"way", vec(type == "shell" ? surface->normal * -1.0 : surface->normal)}};
    }
    const auto index = cad::referencedSubShape(shape, list[0], true);
    if (!index)
        return nullptr;
    for (const auto& e : geometry::edges(shape))
        if (e.index == *index)
            base = e.middle;
    core::Vec3 out;
    const std::vector<double> distances = geometry::faceDistances(shape, base);
    for (std::size_t face = 0; face < distances.size(); ++face)
        if (distances[face] < 1e-5)
            out = out + geometry::faceNormalNear(shape, face, base).value_or(core::Vec3{});
    if (out.length() < 1e-6)
        return nullptr;
    return {{"base", vec(base)}, {"way", vec(out.normalized() * -1.0)}};
}

/// The line that a click on a body means: a straight edge, the middle of a round one, or the axis of a
/// round face. An edge counts within `tolerance`, and somewhat farther when the face has no axis.
Json axisAt(const cad::Body& body, const core::Vec3& at, double tolerance)
{
    const geometry::Shape& shape = body.shape;
    const auto line = [](const core::Vec3& origin, const core::Vec3& direction) {
        return Json{{"origin", vec(origin)}, {"direction", vec(direction)}};
    };
    const auto edge = [&](double reach) -> Json {
        const auto near = geometry::pickSubShape(shape, at, reach);
        const auto index = geometry::nearestEdge(shape, at);
        if (!index || !near ||
            (near->kind != geometry::SubShape::Kind::Edge && near->kind != geometry::SubShape::Kind::Vertex))
            return nullptr;
        for (const auto& e : geometry::edges(shape))
            if (e.index == *index && e.hasAxis && !e.seam)
                return {{"axis", line(e.axisOrigin, e.axisDirection)},
                        {"on", {{"edge", {{"body", body.id}, {"point", vec(e.middle)}}}}}};
        return nullptr;
    };
    if (Json found = edge(tolerance); !found.is_null())
        return found;
    if (const auto index = geometry::nearestFace(shape, at))
        for (const auto& f : geometry::faces(shape))
            if (f.index == *index && f.hasAxis)
                return {{"axis", line(f.axisOrigin, f.axisDirection)},
                        {"on", {{"face", {{"body", body.id}, {"point", vec(at)}}}}}};
    if (Json found = edge(5 * tolerance); !found.is_null())
        return found;
    throw std::runtime_error("Click an edge, a round face or a construction axis");
}

} // namespace

Frame Worker::preview(const Json& request)
{
    const std::string name = request.at("name").get<std::string>();
    const auto* info = m_session.registry().info(name);
    const bool surface = name == "surface.part_from_sketch" || name == "surface.fin_from_sketch" ||
                         name == "surface.trim_by_sketch";
    if (info == nullptr || !info->modifiesDocument || !(name.starts_with("feature.") || surface))
        throw std::runtime_error("No preview of " + name);
    struct Before {
        std::string geometry;
        bool visible = false;
    };
    model::Document& document = m_session.document();
    std::map<model::PartId, Before> before;
    for (const model::Part& part : document.parts())
        before[part.id] = {digestOf(part), part.visible};
    const auto failing = [this] {
        std::map<cad::FeatureId, std::string> out;
        const cad::Design& design = m_session.design();
        for (const cad::Feature& f : design.features())
            if (design.status(f.id).state == cad::FeatureStatus::State::Error)
                out[f.id] = f.name;
        return out;
    };
    const auto failed = failing();
    const Json pulled = pulledAt(m_session.design(), name, request.value("params", Json::object()));

    Frame frame;
    tried(name, request.value("params", Json::object()), [&](const Json& result) {
        Json parts = Json::array();
        static const core::TriangleMesh kEmpty;
        for (const model::Part& part : document.parts()) {
            const auto was = before.find(part.id);
            const std::string digest = digestOf(part);
            const bool same = was != before.end() && was->second.visible && was->second.geometry == digest;
            if (was != before.end() && part.visible)
                before.at(part.id).geometry.clear(); // still there
            if (!part.visible || same)
                continue;
            MeshBuffer buffer = packMesh(part.mesh ? *part.mesh : kEmpty, part.edgeSegments);
            const std::size_t triangles = part.mesh ? part.mesh->triangleCount() : 0;
            buffer.layout.update({{"part", part.id},
                                  {"geometry", digest},
                                  {"sourceTriangles", triangles},
                                  {"reduced", false},
                                  {"exact", part.shape.has_value()},
                                  {"color", part.color},
                                  {"glass", !isSolid(part)}});
            parts.push_back(std::move(buffer.layout));
            frame.payload += buffer.bytes;
        }
        Json gone = Json::array();
        for (const auto& [id, was] : before)
            if (was.visible && !was.geometry.empty())
                gone.push_back(id);
        Json broken = Json::array(); // later features that could not follow
        for (const auto& [id, label] : failing())
            if (!failed.contains(id))
                broken.push_back(label);
        // Surface creation returns the report fields directly. Edits use feature.edit.
        const Json report = surface ? result : result.value("report", Json::object());
        Json warnings = report.is_object() ? report.value("warnings", Json::array()) : Json::array();
        frame.header["data"] = {{"parts", std::move(parts)},
                                {"gone", std::move(gone)},
                                {"broken", std::move(broken)},
                                {"pulled", pulled},
                                {"warnings", std::move(warnings)}};
    });
    return frame;
}

Json Worker::trySketch(const Json& request)
{
    const std::string name = request.at("name").get<std::string>();
    const Json& params = request.at("params");
    const auto* info = m_session.registry().info(name);
    if (info == nullptr || !info->modifiesDocument || !name.starts_with("sketch.") || !params.contains("sketch"))
        throw std::runtime_error("No preview of " + name);
    Json out;
    tried(name, params, [&](const Json&) { out = solved(params.at("sketch").get<cad::FeatureId>()); });
    return out;
}

Json Worker::solved(cad::FeatureId id)
{
    Json out = execute(m_session, "sketch.curves", {{"sketch", id}});
    return {{"curves", std::move(out.at("curves"))},
            {"constraints", std::move(out.at("constraints"))},
            {"degreesOfFreedom", std::move(out.at("degreesOfFreedom"))}};
}

/// A sketch as it is drawn and picked: its plane, its solved curves and its closed profiles, which are
/// meshes one after another in the payload.
Frame Worker::sketch(const Json& request)
{
    const auto id = request.at("sketch").get<cad::FeatureId>();
    Json data = solved(id);
    const cad::SketchResult& sketch = m_session.design().sketches().at(id);
    const geometry::Plane& plane = sketch.plane;
    const bool onFace = m_session.design().feature(id)->params.contains("face");
    Frame frame;
    Json profiles = Json::array();
    for (const geometry::Shape& profile : sketch.geometry.profiles) {
        MeshBuffer buffer = packMesh(geometry::tessellate(profile), {});
        const geometry::Vec2 middle = plane.toLocal(geometry::centroid(profile));
        buffer.layout["area"] = geometry::area(profile);
        buffer.layout["centroid"] = Json::array({middle.x, middle.y});
        profiles.push_back(std::move(buffer.layout));
        frame.payload += buffer.bytes;
    }
    data.update({{"id", id},
                 {"plane",
                  {{"origin", vec(plane.origin)},
                   {"normal", vec(plane.normal)},
                   {"xDir", vec(plane.xDir)},
                   {"yDir", vec(plane.yDir())}}},
                 {"onFace", onFace},
                 {"over", m_session.design().feature(id)->params.value("onSurface", Json())},
                 {"surface", surfaceUnder(id)},
                 {"profiles", std::move(profiles)}});
    frame.header["data"] = std::move(data);
    return frame;
}

/// Where the plane of a sketch that stands on a surface (a fin) cuts it, so that the root can be drawn
/// into it: lines in the plane of the sketch. Empty for any other sketch.
Json Worker::surfaceUnder(cad::FeatureId id)
{
    const cad::Design& design = m_session.design();
    const Json on = design.feature(id)->params.value("onSurface", Json::object());
    const model::Document& document = m_session.document();
    const model::Part* part = on.value("across", false) ? document.part(on.at("part").get<model::PartId>()) : nullptr;
    if (part == nullptr)
        return Json::array();
    // Under a fitted surface it is the scan, which goes on where the surface ends.
    if (const model::Part* scan = document.part(model::fittedScanId(*part));
        scan != nullptr && scan->mesh && !scan->shape)
        part = scan;
    if (!part->mesh || part->mesh->isEmpty())
        return Json::array();
    const cad::SketchResult& sketch = design.sketches().at(id);
    const core::CutPlane plane{sketch.plane.origin, sketch.plane.normal};
    if (m_under.mesh.lock() == part->mesh && m_under.plane.origin == plane.origin &&
        m_under.plane.normal == plane.normal)
        return m_under.lines;
    const double reach = 0.3 * part->mesh->bounds().diagonal();
    Json lines = Json::array();
    for (const core::Polyline& curve : core::sectionCurves(*part->mesh, plane)) {
        Json line = Json::array();
        const auto end = [&] {
            if (line.size() > 1)
                lines.push_back(std::move(line));
            line = Json::array();
        };
        core::Vec3 last;
        const auto append = [&](const core::Vec3& point) {
            const geometry::Vec2 at = sketch.plane.toLocal(point);
            line.push_back(Json::array({at.x, at.y}));
            last = point;
        };
        const std::size_t count = curve.points.size() + (curve.closed ? 1 : 0);
        for (std::size_t i = 1; i < count; ++i) {
            const core::Vec3& a = curve.points[i - 1];
            const core::Vec3& b = curve.points[i % curve.points.size()];
            const core::Vec3 delta = b - a;
            const double length2 = delta.dot(delta);
            if (length2 == 0.0)
                continue;
            // A long section segment can cross the guide even when both ends are outside it.
            const core::Vec3 from = a - plane.origin;
            const double middle = -from.dot(delta) / length2;
            const core::Vec3 nearest = from + delta * middle;
            const double half = std::sqrt(std::max(0.0, reach * reach - nearest.dot(nearest)) / length2);
            const double enter = std::max(0.0, middle - half);
            const double leave = std::min(1.0, middle + half);
            if (enter >= leave) {
                end();
                continue;
            }
            if (line.empty())
                append(a + delta * enter);
            const core::Vec3 point = a + delta * leave;
            // Thin dense scans but keep the ends of every visible span.
            if (leave < 1.0 || i + 1 == count || (point - last).length() >= reach / 2000)
                append(point);
            if (leave < 1.0)
                end();
        }
        end();
    }
    m_under = {part->mesh, plane, std::move(lines)};
    return m_under.lines;
}

/// The place on a visible surface that is seen nearest to a ray which misses them all, at most `reach` mm
/// from it. As in the desktop application it is also within 4 degrees.
std::optional<Worker::Hit> Worker::nearby(const core::Vec3& origin, const core::Vec3& direction,
                                          const std::optional<core::CutPlane>& cut, double reach)
{
    std::function<bool(const core::Vec3&)> kept;
    if (cut)
        kept = [&](const core::Vec3& at) { return cut->distance(at) <= 1e-9; };
    std::optional<Hit> best;
    double least = 0.0;
    for (const model::Part& part : m_session.document().parts()) {
        if (!part.visible || !part.mesh || part.mesh->isEmpty() || !isSolid(part))
            continue;
        const auto found = core::nearestToRay(*part.mesh, origin, direction, 4.0, kept);
        if (!found)
            continue;
        const core::Vec3 way = found->point - origin;
        const double along = way.dot(direction);
        const double aside = (way - direction * along).length();
        if (aside > reach || (best && aside / along >= least))
            continue;
        best = Hit{&part, found->point, found->triangle, false};
        least = aside / along;
    }
    return best;
}

/// What a click means to a modelling tool. The view may show a preview, so the ray is followed on the
/// real model, and the edge or face is looked up on the body that the feature works on.
Json Worker::reference(const Json& request)
{
    const core::Vec3 direction = toVec(request.at("direction")).normalized();
    if (direction.length() == 0.0)
        throw std::runtime_error("The direction must not be zero");
    const Json section = request.value("section", Json());
    const auto cut = section.is_null() ? std::nullopt : std::optional(toPlane(section));
    // A feature is edited on the body as it was before it.
    const cad::Design& now = m_session.design();
    const Json before = request.value("before", Json());
    const auto earlier = before.is_null() ? std::nullopt : rolledBack(now, before.get<cad::FeatureId>());
    const auto& bodies = (earlier ? *earlier : now).bodies();
    // Intersect those same bodies. Through a shell opening the live mesh would hit the
    // opposite wall. Keep the current part IDs and visibility without changing the document.
    std::vector<model::Part> scene;
    if (earlier) {
        for (const auto& live : m_session.document().parts()) {
            if (!live.visible)
                continue;
            model::Part part;
            part.id = live.id;
            part.kind = live.kind;
            part.featureId = live.featureId;
            if (live.kind == model::PartKind::Body) {
                const auto body = bodies.find(live.featureId);
                if (body == bodies.end())
                    continue;
                part.mesh = std::make_shared<const core::TriangleMesh>(geometry::tessellate(body->second.shape));
            } else {
                if ((live.kind == model::PartKind::Plane && !earlier->planes().contains(live.featureId)) ||
                    (live.kind == model::PartKind::Axis && !earlier->axes().contains(live.featureId)))
                    continue; // made by this feature, or after it
                part.mesh = live.mesh;
            }
            scene.push_back(std::move(part));
        }
    }
    const std::string kind = request.at("kind").get<std::string>();
    const auto counts = [&kind](const model::Part& part) {
        return isSolid(part) ||
               (part.kind == model::PartKind::Plane && (kind == "plane" || kind == "target" || kind == "sketch")) ||
               (part.kind == model::PartKind::Axis && kind == "axis");
    };
    const core::Vec3 origin = toVec(request.at("origin"));
    auto hit = cast(origin, direction, cut, 0, counts, earlier ? &scene : nullptr);
    // Through a hole of a scan, or just past its edge.
    const bool near = !hit && kind == "sketch";
    if (near)
        hit = nearby(origin, direction, cut, 8 * request.value("tolerance", 0.0));
    if (!hit)
        throw std::runtime_error("There is no surface at this point");
    const model::Part& part = *hit->part;
    const bool body = part.kind == model::PartKind::Body;
    Json out{{"part", part.id}, {"body", body ? Json(part.featureId) : Json(nullptr)}, {"point", vec(hit->point)}};
    if (part.kind == model::PartKind::Plane)
        out["plane"] = part.featureId;
    if (part.kind == model::PartKind::Axis)
        out["axis"] = {{"feature", part.featureId}};
    if (kind == "sketch") {
        out["near"] = near;
        out["flat"] = false;
    }
    if (!body || kind == "body")
        return out;
    if (hit->onCut)
        throw std::runtime_error("This is the inside of the body. Click on its surface");
    const auto found = bodies.find(part.featureId);
    if (found == bodies.end())
        throw std::runtime_error("This body is made later in the timeline");
    const geometry::Shape& shape = found->second.shape;
    if (kind == "axis") {
        out.update(axisAt(found->second, hit->point, request.value("tolerance", 0.5)));
        return out;
    }
    const bool edge = kind == "edge";
    const auto nearest = [&](const core::Vec3& at) {
        return edge ? geometry::nearestEdge(shape, at) : geometry::nearestFace(shape, at);
    };
    const auto index = nearest(hit->point);
    if (!index)
        throw std::runtime_error(edge ? "The body has no edges" : "The body has no faces");
    const bool flat = !edge && geometry::facePlane(shape, *index).has_value();
    if (kind == "sketch")
        out["flat"] = flat;
    if (kind == "plane" && !flat)
        throw std::runtime_error("This face is curved. Click a flat one, or a construction plane");
    if (edge) // the middle finds the edge again, also after earlier dimensions have changed
        for (const auto& e : geometry::edges(shape))
            if (e.index == *index)
                out["point"] = vec(e.middle);
    Json same = Json::array();
    std::size_t place = 0;
    for (const Json& other : request.value("among", Json::array())) {
        // As the feature finds it: earlier dimensions may have changed since it was picked.
        const auto of = other.is_object() ? cad::referencedSubShape(shape, other, edge)
                                          : std::optional(other.get<std::size_t>());
        if (of == index)
            same.push_back(place);
        ++place;
    }
    out["same"] = std::move(same);
    return out;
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

/// The first visible surface along the ray, on the original geometry. The browser may draw a reduced
/// mesh, so it cannot say this itself. With a section, what is cut away does not count. With `only`,
/// neither do the other parts, and with `among` neither do those that it refuses.
std::optional<Worker::Hit> Worker::cast(core::Vec3 origin, const core::Vec3& direction,
                                        const std::optional<core::CutPlane>& cut, model::PartId only,
                                        const std::function<bool(const model::Part&)>& among,
                                        const std::vector<model::Part>* scene)
{
    const auto& parts = scene ? *scene : m_session.document().parts();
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
        return reach >= 0.0 && (only == 0 || part.id == only) && (!among || among(part)) && part.visible && part.mesh &&
               !part.mesh->isEmpty() && meets(part.mesh->bounds(), origin, direction);
    };
    const model::Part* hitPart = nullptr;
    core::Vec3 point;
    std::uint32_t triangle = 0;
    // The filled cut is what the browser draws, also in a mesh that is open somewhere else. The ray
    // meets it where it enters the kept half, or where it leaves that.
    const auto throughCut = [&](const core::Vec3& at) {
        for (const model::Part& part : parts) {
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
    for (const model::Part& part : parts) {
        if (onCut || !counts(part))
            continue;
        // The meshes made for one click must not push the tree of a big scan out of the cache.
        const auto tree = scene && part.kind == model::PartKind::Body ? std::make_shared<const core::MeshBvh>(part.mesh)
                                                                      : m_session.inspect().bvh(part.mesh);
        const auto found = tree->raycast(origin, direction, nearest, fromCut);
        if (found && (hitPart == nullptr || found->t < nearest)) {
            nearest = found->t;
            hitPart = &part;
            point = found->point;
            triangle = static_cast<std::uint32_t>(found->triangle);
        }
    }
    if (hitPart == nullptr && std::isfinite(reach))
        onCut = throughCut(origin + direction * reach);
    if (hitPart == nullptr)
        return std::nullopt;
    return Hit{hitPart, point, triangle, onCut};
}

/// What a click hits, as a selection of inspect.measure. A click on the filled cut is a point on it.
Json Worker::pick(const Json& ray, const std::optional<core::CutPlane>& cut)
{
    const core::Vec3 direction = toVec(ray.at("direction")).normalized();
    if (direction.length() == 0.0)
        throw std::runtime_error("The direction must not be zero");
    const auto hit = cast(toVec(ray.at("origin")), direction, cut);
    if (!hit)
        throw std::runtime_error("There is no surface at this point");
    const std::string pick = ray.value("pick", "auto");
    if (hit->onCut && pick != "body")
        return {{"point", vec(hit->point)}};
    Json selection{{"part", hit->part->id}, {"point", vec(hit->point)}, {"pick", pick}};
    if (ray.contains("tolerance"))
        selection["tolerance"] = ray.at("tolerance");
    // Resolve the visible sub-shape here, before inspect.measure searches the uncut body.
    // Keep its exact index for a dimension as well as for a one-off measurement.
    if (cut && pick == "auto" && hit->part->shape) {
        const auto& shape = *hit->part->shape;
        const double tolerance = ray.contains("tolerance") ? ray.at("tolerance").get<double>()
                                                           : std::max(shape.bounds().diagonal() * 0.01, 1e-6);
        const auto sub = geometry::pickSubShape(shape, hit->point, tolerance, cut);
        if (!sub || sub->kind == geometry::SubShape::Kind::Whole)
            return {{"point", vec(hit->point)}};
        const auto kind = geometry::subShapeKindName(sub->kind);
        selection["pick"] = kind;
        selection[kind] = sub->index;
    }
    return selection;
}

/// A picked face or edge as a kept dimension refers to it: by its place, which is still right after the
/// body has changed. Its number is needed only when another one is nearer, behind a section.
Json Worker::followed(Json selection) const
{
    const std::string kind = selection.value("pick", "");
    if ((kind != "face" && kind != "edge" && kind != "vertex") || !selection.contains(kind))
        return selection;
    const model::Part* part = m_session.document().part(selection.at("part").get<model::PartId>());
    if (part == nullptr || !part->shape)
        return selection;
    const core::Vec3 at = toVec(selection.at("point"));
    std::optional<std::size_t> nearest;
    if (kind == "face") {
        nearest = geometry::nearestFace(*part->shape, at);
    } else if (kind == "edge") {
        nearest = geometry::nearestEdge(*part->shape, at);
    } else {
        const auto corners = geometry::vertices(*part->shape);
        const auto closest = std::ranges::min_element(
            corners, {}, [&](const geometry::VertexInfo& corner) { return (corner.point - at).length(); });
        if (closest != corners.end())
            nearest = closest->index;
    }
    if (nearest && *nearest == selection.at(kind).get<std::size_t>())
        selection.erase(kind);
    return selection;
}

/// Finds what lies under a path drawn on the screen, for a command that takes points of a part. The
/// part is the first one that is hit; where the path leaves it or crosses another one, nothing is painted.
Json Worker::onSurface(const std::string& name, Json params)
{
    const Json view = params.at("view");
    const Json path = params.at("path");
    const Json section = params.value("section", Json());
    const auto cut = section.is_null() ? std::nullopt : std::optional(toPlane(section));
    for (const char* key : {"view", "path", "section"})
        params.erase(key);
    const core::Vec3 eye = toVec(view.at("eye"));
    const core::Vec3 forward = toVec(view.at("forward")).normalized();
    const core::Vec3 right = forward.cross(toVec(view.at("up"))).normalized();
    if (right.length() == 0.0)
        throw std::runtime_error("The view needs a direction and another one that is up");
    const core::Vec3 up = right.cross(forward);
    const bool parallel = view.value("orthographic", false);
    const double half = parallel ? view.at("height").get<double>() / 2.0
                                 : std::tan(view.at("fov").get<double>() * std::numbers::pi / 360.0);
    const double aspect = view.at("aspect").get<double>();

    Json points = Json::array();
    Json triangles = Json::array();
    const model::Part* part = nullptr;
    for (const Json& at : path) {
        const core::Vec3 aside = right * ((2.0 * at.at(0).get<double>() - 1.0) * half * aspect) +
                                 up * ((1.0 - 2.0 * at.at(1).get<double>()) * half);
        const auto hit = parallel ? cast(eye + aside, forward, cut) : cast(eye, (forward + aside).normalized(), cut);
        if (!hit || hit->onCut || (part != nullptr && hit->part != part))
            continue;
        part = hit->part;
        points.push_back(vec(hit->point));
        triangles.push_back(hit->triangle);
    }
    if (part == nullptr)
        throw std::runtime_error("There is no surface at this point");
    params["id"] = part->id;
    if (name == "selection.pick_region") {
        params["point"] = points.at(0);
    } else {
        params["points"] = std::move(points);
        params["triangles"] = std::move(triangles);
    }
    return params;
}

/// How the part has to be turned so that the clicked face lies on the ground or looks to the front.
Json Worker::face(const Json& request)
{
    const core::Vec3 direction = toVec(request.at("direction")).normalized();
    if (direction.length() == 0.0)
        throw std::runtime_error("The direction must not be zero");
    const auto id = request.at("part").get<model::PartId>();
    const Json section = request.value("section", Json());
    const auto cut = section.is_null() ? std::nullopt : std::optional(toPlane(section));
    const auto hit = cast(toVec(request.at("origin")), direction, cut, id);
    if (!hit || hit->onCut)
        throw std::runtime_error("There is no surface of the part at this point");
    Json params{{"id", id}, {"point", vec(hit->point)}, {"triangle", hit->triangle}};
    for (const char* key : {"mode", "translate", "axis", "angle", "scale"})
        if (request.contains(key))
            params[key] = request.at(key);
    return execute(m_session, "part.face_orientation", params);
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

namespace {

// A field is indexed once. Reuse its points for colour ranges, arrows and animation.
// ACF1, flags, point count, index count. Arrays are xyz mm, optional Cp, optional U
// in m/s (float32), then triangle or directed segment indices (uint32).
std::string flowBuffer(const cfd::PolyData& data, std::string_view kind)
{
    static_assert(std::endian::native == std::endian::little && sizeof(float) == 4);
    if (data.empty() || data.points.size() > 2000000)
        throw std::runtime_error("No samples or field exceeds the two million point limit");
    const auto cp = data.scalars.find("Cp");
    const auto u = data.vectors.find("U");
    const bool pressure = cp != data.scalars.end() && cp->second.size() == data.points.size();
    const bool velocity = u != data.vectors.end() && u->second.size() == data.points.size();
    const bool lines = kind == "streamlines";
    if (kind == "surface" ? !pressure : !velocity)
        throw std::runtime_error("Missing pressure on the surface or velocity in the flow samples");
    const auto& cells = lines ? data.lines : data.polygons;
    std::size_t count = 0;
    for (const auto& cell : cells) {
        const std::size_t offset = lines ? 1 : 2;
        if (cell.size() > offset)
            count += (cell.size() - offset) * (offset + 1);
    }
    const auto bytes = 16 + 4 * (count + data.points.size() * (3 + pressure + 3 * velocity));
    if (count == 0 || bytes > 64 * 1024 * 1024)
        throw std::runtime_error("Empty field or field exceeds the 64 MiB limit");
    std::string out("ACF1");
    out.reserve(bytes);
    auto word = [&](std::uint32_t x) { out.append(reinterpret_cast<const char*>(&x), sizeof x); };
    auto scalar = [&](double value) {
        const auto f = static_cast<float>(value);
        if (!std::isfinite(f))
            throw std::runtime_error("Non-finite CFD sample. Inspect convergence.");
        word(std::bit_cast<std::uint32_t>(f));
    };
    auto vector = [&](const core::Vec3& v) {
        scalar(v.x);
        scalar(v.y);
        scalar(v.z);
    };
    word((lines ? 1u : 0u) | (pressure ? 2u : 0u) | (velocity ? 4u : 0u));
    word(static_cast<std::uint32_t>(data.points.size()));
    word(static_cast<std::uint32_t>(count));
    for (const auto& p : data.points)
        vector(p);
    if (pressure)
        for (const auto p : cp->second)
            scalar(p);
    if (velocity)
        for (const auto& v : u->second)
            vector(v);
    auto index = [&](std::uint32_t i) {
        if (i >= data.points.size())
            throw std::runtime_error("Invalid CFD cell");
        word(i);
    };
    for (const auto& cell : cells)
        for (std::size_t i = lines ? 1 : 2; i < cell.size(); ++i) {
            if (!lines)
                index(cell.front());
            index(cell[i - 1]);
            index(cell[i]);
        }
    return out;
}

} // namespace

Frame Worker::answer(const Json& r)
{
    Frame response;
    const std::string op = r.at("op").get<std::string>();
    if (op == "hello") {
        response.header["data"] = identity();
    } else if (op == "state") {
        response.header["data"] = state();
    } else if (op == "mesh") {
        response = mesh(r);
    } else if (op == "execute") {
        response.header["data"] = runTogether(r);
    } else if (op == "compareVariants") {
        response.header["data"] = execute(m_session, "variant.compare", {{"a", r.at("a")}, {"b", r.at("b")}});
    } else if (op == "measure") {
        const Json cut = r.value("section", Json());
        response.header["data"] =
            measure(r.at("picks"), cut.is_null() ? std::nullopt : std::optional(toPlane(cut)));
    } else if (op == "face") {
        response.header["data"] = face(r);
    } else if (op == "section") {
        response = section(toPlane(r));
    } else if (op == "heat") {
        response = heat(r);
    } else if (op == "preview") {
        response = preview(r);
    } else if (op == "sketch") {
        response = sketch(r);
    } else if (op == "trySketch") {
        response.header["data"] = trySketch(r);
    } else if (op == "pick") {
        response.header["data"] = reference(r);
    } else if (op == "selection") {
        response = selection(r);
    } else if (op == "begin") {
        response.header["data"] = begin(r.at("name").get<std::string>(), r.at("params"));
    } else if (op == "poll") {
        response.header["data"] = poll();
    } else if (op == "cancel") {
        if (m_task)
            m_task->cancel = true;
    } else if (op == "finish") {
        response.header["data"] = finish(r.value("then", Json::array()));
    } else if (op == "planRun") {
        Json params = r.at("params");
        params["checkEngine"] = false;
        response.header["data"] = execute(m_session, "simulation.propose_run", params);
    } else if (op == "flowField") {
        const auto kind = r.at("kind").get<std::string>();
        response.payload = flowBuffer(m_session.simulations().field(r.at("run").get<std::string>(), kind), kind);
    } else if (op == "prepareRun") {
        // Only writes the OpenFOAM case. The solver service decides when it runs.
        Json params = r.value("params", Json::object());
        params["prepareOnly"] = true;
        response.header["data"] = execute(m_session, "simulation.run", params);
    } else {
        throw std::runtime_error("Unknown request: " + op);
    }
    return response;
}

Frame Worker::handle(const Frame& request)
{
    Frame response;
    const Json& r = request.header;
    try {
        try {
            response = answer(r);
        } catch (...) {
            geometry::rethrowAsKernelError(); // an error of Open CASCADE is no std::exception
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
    } catch (...) {
        response = {};
        response.header["ok"] = false;
        response.header["error"] = "The operation failed";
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
