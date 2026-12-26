// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "Frame.hpp"

#include "aerocad/commands/FitStage.hpp"
#include "aerocad/commands/Session.hpp"
#include "aerocad/core/MeshSection.hpp"
#include "aerocad/io/Import.hpp"

#include <atomic>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace aerocad::worker {

/// Bumped when a request or response changes in a way an older gateway would misread.
inline constexpr int kProtocolVersion = 15;

/// Answers the gateway's requests on one live Session, in order. Requests:
///
///   {id, op: "hello"}                           versions of the protocol, build and formats
///   {id, op: "state"}                           project, history and parts with geometry digests
///   {id, op: "execute", name, params, then?}    a command of the engine; `then` lists more of them
///                                               ({name, params}) that become one undo step with it
///   {id, op: "mesh", part, maxTriangles}        one part as a MeshBuffer (0 = full detail)
///   {id, op: "measure", picks: [pick, pick?], section?}   inspect.measure of what one or two rays hit
///   {id, op: "face", part, origin, direction, section?, mode, ...}   part.face_orientation for what a ray
///                                               hits on this part; the rest are the parameters of that command
///   {id, op: "section", origin, normal}         the cut through the visible parts as a MeshBuffer
///   {id, op: "heat", name, params, maxTriangles}   inspect.deviation or inspect.thickness: the part as a
///                                               MeshBuffer with a value per vertex (NaN = none), and statistics
///   {id, op: "preview", name, params}           what a command would show: the parts that change as MeshBuffers,
///                                               one after another, and where its size is pulled. Nothing of it stays
///   {id, op: "sketch", sketch}                  plane, curves and constraints (sketch.curves) and profiles of a
///                                               sketch, the profiles as MeshBuffers, one after another; for one
///                                               across a surface also the lines where its plane cuts that
///   {id, op: "trySketch", name, params}         the curves and constraints that a sketch command would leave.
///                                               Nothing of it stays
///   {id, op: "pick", origin, direction, section?, kind, before?, among?, tolerance?}
///                                               the body under a ray and its nearest `edge` or `face`, on the
///                                               body as it was `before` a feature; which of the references
///                                               `among` mean the same one. Kind `plane`: a
///                                               flat face or a construction plane; `target`: any face, part or
///                                               construction plane; `axis`: the line of an edge, a round face or
///                                               a construction axis, `tolerance` mm from the click; `sketch`:
///                                               what a sketch can lie on, also beside a hole of a scan
///   {id, op: "selection", part, maxTriangles}   the selected triangles of a part as a MeshBuffer
///   {id, op: "begin", name, params}             starts document.import, surface.fit_selection,
///                                               surface.fit_regions or document.export_check on a thread
///   {id, op: "poll"}, {id, op: "cancel"}, {id, op: "finish", then?}
///
/// Such a task reads its file, or the scan as it is now, while other requests are answered. Nothing
/// changes until `finish`, and a fit changes nothing either when the scan, its selection or the options
/// are no longer those that were fitted. `then`, as of `execute`, are commands that become one step
/// of the history with it. `finish` of an export check returns its report on the parts as
/// they were at `begin`, and changes nothing. One task at a time.
///
/// `selection.pick_region` and `selection.brush` also take `view` (as selection.lasso), `path` (points
/// in that view, from 0 to 1) and `section` in place of `id` and points: what lies under the path is
/// looked up on the original geometry. `inspect.add_dimension` takes `picks` and `section`, as `measure`,
/// in place of `a` and `b`.
///
/// Responses repeat `id` and carry `ok` plus `data` or `error`. A failing request leaves the
/// session usable. Commands that run programs, reach the network, delete files or install
/// software are refused here, whatever the gateway asks for: they belong to the solver service.
class Worker {
public:
    Worker();
    ~Worker(); ///< Cancels a running task and waits for its thread.
    Worker(const Worker&) = delete;
    Worker& operator=(const Worker&) = delete;

    [[nodiscard]] Frame handle(const Frame& request);

    [[nodiscard]] commands::Session& session() { return m_session; }
    [[nodiscard]] static bool isRefused(const commands::CommandInfo& info);
    /// What `hello` reports.
    [[nodiscard]] static nlohmann::json identity();

private:
    /// Carries out one request; it throws when that fails.
    [[nodiscard]] Frame answer(const nlohmann::json& r);

    struct Geometry {
        std::shared_ptr<const core::TriangleMesh> mesh;
        std::vector<core::Vec3> segments;
        std::string digest;
    };
    struct Selected {
        std::shared_ptr<const core::TriangleSet> triangles;
        std::shared_ptr<const core::TriangleMesh> mesh;
        nlohmann::json summary;
    };
    /// Where a ray meets the model.
    struct Hit {
        const model::Part* part = nullptr;
        core::Vec3 point;
        std::uint32_t triangle = 0;
        bool onCut = false; ///< On the filled cut of a closed part, not on its surface.
    };
    struct Reduced {
        std::weak_ptr<const core::TriangleMesh> source;
        std::shared_ptr<const core::TriangleMesh> mesh;
    };

    /// A part cut by the section plane.
    struct Cut {
        std::weak_ptr<const core::TriangleMesh> source;
        std::vector<core::Polyline> curves;
        core::TriangleMesh surface; ///< Between the closed curves, as it is drawn.
    };

    /// Isolate (CAD-224): one part is shown and `hidden` are the ones it hid.
    struct Isolation {
        model::PartId id = 0;
        std::vector<model::PartId> hidden;
        std::uint64_t step = 0;     ///< Undo token of the Isolate, 0 when it came with the project file.
        std::uint64_t exitStep = 0; ///< Undo token of the Unisolate that ended it.
    };

    /// Work on a thread. It only touches `work`, the atomics, `text`, `fitted`, `imported`, `report` and
    /// `error`; the last four belong to the main thread once `running` is false.
    struct Task {
        cad::VariantId variant = 0; ///< The active one when it was started.
        std::string command;
        nlohmann::json params;
        std::string fitKey; ///< What was fitted, see commands::PreparedFit.
        std::function<void(Task&)> work;
        std::atomic<int> done{0};
        std::atomic<int> total{0};
        std::atomic<bool> cancel{false};
        std::atomic<bool> running{true};
        std::optional<commands::FitStage::Result> fitted;
        std::optional<io::ImportResult> imported;
        std::optional<nlohmann::json> report;
        std::mutex textMutex;
        std::string text; ///< What is being done; guarded by `textMutex`.
        std::string error;
        std::thread thread;
    };

    [[nodiscard]] nlohmann::json begin(const std::string& name, const nlohmann::json& params);
    [[nodiscard]] nlohmann::json poll() const;
    [[nodiscard]] nlohmann::json finish(const nlohmann::json& then);
    void endTask();

    [[nodiscard]] nlohmann::json run(const std::string& name, nlohmann::json params);
    [[nodiscard]] nlohmann::json runTogether(const nlohmann::json& request);
    [[nodiscard]] const Isolation* isolation() const;
    [[nodiscard]] const std::string& digestOf(const model::Part& part);
    [[nodiscard]] nlohmann::json state();
    [[nodiscard]] const nlohmann::json& dimensions();
    [[nodiscard]] std::shared_ptr<const core::TriangleMesh> shownMesh(const model::Part& part, std::size_t budget);
    [[nodiscard]] Frame mesh(const nlohmann::json& request);
    [[nodiscard]] const Cut& cutOf(const model::Part& part, const core::CutPlane& plane);
    [[nodiscard]] Frame section(const core::CutPlane& plane);
    [[nodiscard]] Frame selection(const nlohmann::json& request);
    [[nodiscard]] Frame heat(const nlohmann::json& request);
    [[nodiscard]] Frame preview(const nlohmann::json& request);
    [[nodiscard]] nlohmann::json timeline() const;
    [[nodiscard]] Frame sketch(const nlohmann::json& request);
    /// The curves, the constraints and the remaining freedom of a sketch.
    [[nodiscard]] nlohmann::json solved(cad::FeatureId id);
    [[nodiscard]] nlohmann::json trySketch(const nlohmann::json& request);
    /// Runs a command, shows its result to `look` and takes everything back.
    void tried(const std::string& name, const nlohmann::json& params,
               const std::function<void(const nlohmann::json& result)>& look);
    [[nodiscard]] nlohmann::json reference(const nlohmann::json& request);
    [[nodiscard]] const nlohmann::json& selectionOf(const model::Part& part);
    [[nodiscard]] nlohmann::json fitOf(const model::Part& part) const;
    [[nodiscard]] nlohmann::json onSurface(const std::string& name, nlohmann::json params);
    [[nodiscard]] std::optional<Hit> cast(core::Vec3 origin, const core::Vec3& direction,
                                          const std::optional<core::CutPlane>& cut, model::PartId only = 0,
                                          const std::function<bool(const model::Part&)>& among = {},
                                          const std::vector<model::Part>* scene = nullptr);
    [[nodiscard]] std::optional<Hit> nearby(const core::Vec3& origin, const core::Vec3& direction,
                                            const std::optional<core::CutPlane>& cut, double reach);
    [[nodiscard]] nlohmann::json surfaceUnder(cad::FeatureId id);
    [[nodiscard]] nlohmann::json face(const nlohmann::json& request);
    [[nodiscard]] nlohmann::json pick(const nlohmann::json& ray, const std::optional<core::CutPlane>& cut);
    [[nodiscard]] nlohmann::json followed(nlohmann::json selection) const;
    [[nodiscard]] nlohmann::json measure(const nlohmann::json& picks, const std::optional<core::CutPlane>& cut);

    commands::Session m_session;
    std::map<model::PartId, Geometry> m_geometry;
    std::map<std::pair<model::PartId, std::size_t>, Reduced> m_reduced; ///< By part and most triangles.
    std::map<model::PartId, Selected> m_selected;
    std::string m_measured; ///< What m_dimensions was measured on.
    nlohmann::json m_dimensions = nlohmann::json::array();
    core::CutPlane m_cutPlane; ///< The plane of m_cuts.
    std::map<model::PartId, Cut> m_cuts;
    /// Kept while a fin is drawn: its scan is not cut again after every line.
    struct {
        std::weak_ptr<const core::TriangleMesh> mesh;
        core::CutPlane plane;
        nlohmann::json lines;
    } m_under;
    std::vector<Isolation> m_isolations; ///< Oldest first; which one counts depends on what was undone.
    std::unique_ptr<Task> m_task;
};

/// Serves requests from `in` until the stream ends. Returns the process exit code.
int serve(int in, int out);

} // namespace aerocad::worker
