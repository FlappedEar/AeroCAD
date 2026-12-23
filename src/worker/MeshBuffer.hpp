// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "aerocad/core/Mesh.hpp"

#include <nlohmann/json.hpp>

#include <string>
#include <vector>

namespace aerocad::worker {

/// A mesh packed for the browser's GPU: float32 positions relative to `origin` (3 per
/// vertex), uint32 triangle indices (3 per triangle), then float32 line segments (6 per
/// segment, also relative to `origin`). Little-endian, without padding: every part is a
/// multiple of 4 bytes.
struct MeshBuffer {
    nlohmann::json layout;
    std::string bytes;
};

/// `origin` is the centre of the mesh, so float32 keeps sub-micrometre detail for parts far
/// from the document origin. It is reported in double precision, in millimetres.
[[nodiscard]] MeshBuffer packMesh(const core::TriangleMesh& mesh, const std::vector<core::Vec3>& segments);

/// Digest of the exact geometry (double precision vertices, triangles and lines). It is the
/// same after a save and a reopen, so it validates browser caches across restarts.
[[nodiscard]] std::string geometryDigest(const core::TriangleMesh* mesh, const std::vector<core::Vec3>& segments);

} // namespace aerocad::worker
