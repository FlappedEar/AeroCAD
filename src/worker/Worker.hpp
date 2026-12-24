// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "Frame.hpp"

#include "aerocad/commands/Session.hpp"
#include "aerocad/core/MeshSection.hpp"

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace aerocad::worker {

/// Bumped when a request or response changes in a way an older gateway would misread.
inline constexpr int kProtocolVersion = 3;

/// Answers the gateway's requests on one live Session, in order. Requests:
///
///   {id, op: "hello"}                           versions of the protocol, build and formats
///   {id, op: "state"}                           project, history and parts with geometry digests
///   {id, op: "execute", name, params}           a command of the engine
///   {id, op: "mesh", part, maxTriangles}        one part as a MeshBuffer (0 = full detail)
///   {id, op: "measure", picks: [pick, pick?], section?}   inspect.measure of what one or two rays hit
///   {id, op: "section", origin, normal}         the cut through the visible parts as a MeshBuffer
///
/// Responses repeat `id` and carry `ok` plus `data` or `error`. A failing request leaves the
/// session usable. Commands that run programs, reach the network, delete files or install
/// software are refused here, whatever the gateway asks for: they belong to the solver service.
class Worker {
public:
    Worker();

    [[nodiscard]] Frame handle(const Frame& request);

    [[nodiscard]] commands::Session& session() { return m_session; }
    [[nodiscard]] static bool isRefused(const commands::CommandInfo& info);
    /// What `hello` reports.
    [[nodiscard]] static nlohmann::json identity();

private:
    struct Geometry {
        std::shared_ptr<const core::TriangleMesh> mesh;
        std::vector<core::Vec3> segments;
        std::string digest;
    };
    struct Reduced {
        std::weak_ptr<const core::TriangleMesh> source;
        std::size_t budget = 0;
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

    [[nodiscard]] nlohmann::json run(const std::string& name, nlohmann::json params);
    [[nodiscard]] const Isolation* isolation() const;
    [[nodiscard]] const std::string& digestOf(const model::Part& part);
    [[nodiscard]] nlohmann::json state();
    [[nodiscard]] Frame mesh(const nlohmann::json& request);
    [[nodiscard]] const Cut& cutOf(const model::Part& part, const core::CutPlane& plane);
    [[nodiscard]] Frame section(const core::CutPlane& plane);
    [[nodiscard]] nlohmann::json pick(const nlohmann::json& ray, const std::optional<core::CutPlane>& cut);
    [[nodiscard]] nlohmann::json measure(const nlohmann::json& picks, const std::optional<core::CutPlane>& cut);

    commands::Session m_session;
    std::map<model::PartId, Geometry> m_geometry;
    std::map<model::PartId, Reduced> m_reduced;
    core::CutPlane m_cutPlane; ///< The plane of m_cuts.
    std::map<model::PartId, Cut> m_cuts;
    std::vector<Isolation> m_isolations; ///< Oldest first; which one counts depends on what was undone.
};

/// Serves requests from `in` until the stream ends. Returns the process exit code.
int serve(int in, int out);

} // namespace aerocad::worker
