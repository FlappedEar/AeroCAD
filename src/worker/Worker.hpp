// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "Frame.hpp"

#include "aerocad/commands/Session.hpp"

#include <map>
#include <memory>
#include <string>

namespace aerocad::worker {

/// Bumped when a request or response changes in a way an older gateway would misread.
inline constexpr int kProtocolVersion = 1;

/// Answers the gateway's requests on one live Session, in order. Requests:
///
///   {id, op: "hello"}                           versions of the protocol, build and formats
///   {id, op: "state"}                           project, history and parts with geometry digests
///   {id, op: "execute", name, params}           a command of the engine
///   {id, op: "mesh", part, maxTriangles}        one part as a MeshBuffer (0 = full detail)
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

    [[nodiscard]] const std::string& digestOf(const model::Part& part);
    [[nodiscard]] nlohmann::json state();
    [[nodiscard]] Frame mesh(const nlohmann::json& request);

    commands::Session m_session;
    std::map<model::PartId, Geometry> m_geometry;
    std::map<model::PartId, Reduced> m_reduced;
};

/// Serves requests from `in` until the stream ends. Returns the process exit code.
int serve(int in, int out);

} // namespace aerocad::worker
