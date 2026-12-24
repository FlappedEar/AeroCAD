// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "aerocad/core/Mesh.hpp"

#include <nlohmann/json.hpp>

#include <cstdint>
#include <string>
#include <vector>

namespace aerocad::worker {

/// A mesh packed for the browser's GPU: float32 positions relative to `origin` (3 per
/// vertex), uint32 triangle indices (3 per triangle), then the ends of float32 line segments
/// (3 per point, also relative to `origin`). Each of the three is compressed without loss with
/// meshoptimizer's codecs; `positionBytes`, `indexBytes` and `segmentBytes` in the layout tell
/// their sizes. Vertices and triangles come in an order that compresses and draws well, not in
/// the order of the mesh, and a vertex without a triangle is left out. With `values`, a compressed
/// float32 per vertex comes last (`valueBytes`).
struct MeshBuffer {
    nlohmann::json layout;
    std::string bytes;
};

/// `origin` is the centre of the mesh, so float32 keeps sub-micrometre detail for parts far
/// from the document origin. It is reported in double precision, in millimetres.
/// `groups` are numbers of triangles that follow each other in the mesh: each group stays together and
/// in its place. Without them the whole mesh is one.
[[nodiscard]] MeshBuffer packMesh(const core::TriangleMesh& mesh, const std::vector<core::Vec3>& segments,
                                  std::vector<std::size_t> groups = {}, const std::vector<float>* values = nullptr);

/// Digest of the exact geometry (double precision vertices, triangles and lines). It is the
/// same after a save and a reopen, so it validates browser caches across restarts.
[[nodiscard]] std::string geometryDigest(const core::TriangleMesh* mesh, const std::vector<core::Vec3>& segments);

/// Digest of a selection, for the same purpose.
[[nodiscard]] std::string selectionDigest(const std::vector<std::uint32_t>& triangles);

} // namespace aerocad::worker
