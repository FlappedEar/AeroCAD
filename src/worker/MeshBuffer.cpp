// SPDX-License-Identifier: GPL-3.0-or-later
#include "MeshBuffer.hpp"

#include <meshoptimizer.h>

#include <bit>
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <type_traits>
#include <utility>

namespace aerocad::worker {

namespace {

static_assert(std::endian::native == std::endian::little, "mesh buffers are little-endian");
static_assert(sizeof(core::TriangleMesh::Triangle) == 3 * sizeof(std::uint32_t));

struct Point {
    float x, y, z;
};
static_assert(sizeof(Point) == 12);

std::vector<Point> relative(const std::vector<core::Vec3>& points, const core::Vec3& origin)
{
    std::vector<Point> out;
    out.reserve(points.size());
    for (const auto& p : points)
        out.push_back({static_cast<float>(p.x - origin.x), static_cast<float>(p.y - origin.y),
                       static_cast<float>(p.z - origin.z)});
    return out;
}

/// Appends what `encode(destination, capacity)` writes and returns its size.
template <typename Encode> std::size_t append(std::string& out, std::size_t bound, const Encode& encode)
{
    const std::size_t start = out.size();
    out.resize(start + bound);
    const std::size_t size = encode(reinterpret_cast<unsigned char*>(out.data()) + start, bound);
    out.resize(start + size);
    return size;
}

template <typename Vertex> std::size_t appendVertices(std::string& out, const std::vector<Vertex>& vertices)
{
    if (vertices.empty())
        return 0;
    return append(out, meshopt_encodeVertexBufferBound(vertices.size(), sizeof(Vertex)),
                  [&](unsigned char* to, std::size_t capacity) {
                      return meshopt_encodeVertexBuffer(to, capacity, vertices.data(), vertices.size(), sizeof(Vertex));
                  });
}

std::size_t appendTriangles(std::string& out, const std::vector<std::uint32_t>& indices, std::size_t vertexCount)
{
    if (indices.empty())
        return 0;
    return append(out, meshopt_encodeIndexBufferBound(indices.size(), vertexCount),
                  [&](unsigned char* to, std::size_t capacity) {
                      return meshopt_encodeIndexBuffer(to, capacity, indices.data(), indices.size());
                  });
}

/// Two independent multiply-xor lanes over 64-bit words: a digest for change detection, not
/// for security. A multi-million triangle scan takes a fraction of a second.
class Digest {
public:
    void add(std::uint64_t word)
    {
        m_a = (m_a ^ word) * 0x9E3779B97F4A7C15ULL;
        m_a ^= m_a >> 32U;
        m_b = (m_b + word) * 0xC2B2AE3D27D4EB4FULL;
        m_b ^= m_b >> 29U;
    }
    void add(const core::Vec3& p)
    {
        // -0.0 and 0.0 are the same coordinate.
        add(std::bit_cast<std::uint64_t>(p.x + 0.0));
        add(std::bit_cast<std::uint64_t>(p.y + 0.0));
        add(std::bit_cast<std::uint64_t>(p.z + 0.0));
    }
    [[nodiscard]] std::string text() const
    {
        char out[33];
        std::snprintf(out, sizeof out, "%016llx%016llx", static_cast<unsigned long long>(m_a),
                      static_cast<unsigned long long>(m_b));
        return out;
    }

private:
    std::uint64_t m_a = 0x243F6A8885A308D3ULL;
    std::uint64_t m_b = 0x13198A2E03707344ULL;
};

} // namespace

MeshBuffer packMesh(const core::TriangleMesh& mesh, const std::vector<core::Vec3>& segments,
                    std::vector<std::size_t> groups, const std::vector<float>* values)
{
    if (groups.empty())
        groups.push_back(mesh.triangleCount());
    core::BoundingBox box = mesh.bounds();
    if (box.isEmpty())
        for (const auto& p : segments)
            box.extend(p);
    const core::Vec3 origin = box.isEmpty() ? core::Vec3{} : box.center();

    std::vector<Point> positions = relative(mesh.vertices(), origin);
    std::vector<float> ofVertices = values != nullptr ? *values : std::vector<float>{};
    std::vector<std::uint32_t> indices(mesh.triangleCount() * 3);
    if (!indices.empty()) {
        // Neighbours next to each other: a scan gets 2 times smaller than in its own order. The
        // slower meshopt_optimizeVertexCache saves only another 4 %.
        constexpr unsigned int kCacheSize = 16;
        std::size_t start = 0;
        for (const std::size_t triangles : groups) {
            if (triangles != 0)
                meshopt_optimizeVertexCacheFifo(indices.data() + start * 3, mesh.triangles()[start].data(),
                                                triangles * 3, positions.size(), kCacheSize);
            start += triangles;
        }
        assert(start == mesh.triangleCount());
        std::vector<std::uint32_t> moved(positions.size());
        const std::size_t used =
            meshopt_optimizeVertexFetchRemap(moved.data(), indices.data(), indices.size(), positions.size());
        for (std::uint32_t& index : indices)
            index = moved[index];
        const auto reorder = [&](auto& of) {
            std::remove_reference_t<decltype(of)> ordered(used);
            for (std::size_t i = 0; i < of.size(); ++i)
                if (moved[i] < used) // others belong to no triangle
                    ordered[moved[i]] = of[i];
            of = std::move(ordered);
        };
        reorder(positions);
        if (values != nullptr)
            reorder(ofVertices);
    } else {
        positions.clear();
        ofVertices.clear();
    }

    MeshBuffer out;
    out.layout = {{"vertexCount", positions.size()},
                  {"triangleCount", mesh.triangleCount()},
                  {"segmentCount", segments.size() / 2},
                  {"origin", {origin.x, origin.y, origin.z}},
                  {"units", "mm"},
                  {"upAxis", "Z"}};
    out.layout["positionBytes"] = appendVertices(out.bytes, positions);
    out.layout["indexBytes"] = appendTriangles(out.bytes, indices, positions.size());
    out.layout["segmentBytes"] = appendVertices(out.bytes, relative(segments, origin));
    if (values != nullptr)
        out.layout["valueBytes"] = appendVertices(out.bytes, ofVertices);
    return out;
}

std::string geometryDigest(const core::TriangleMesh* mesh, const std::vector<core::Vec3>& segments)
{
    Digest digest;
    digest.add(mesh != nullptr ? mesh->vertexCount() : 0);
    digest.add(mesh != nullptr ? mesh->triangleCount() : 0);
    if (mesh != nullptr) {
        for (const auto& p : mesh->vertices())
            digest.add(p);
        for (const auto& t : mesh->triangles()) {
            digest.add(static_cast<std::uint64_t>(t[0]) | (static_cast<std::uint64_t>(t[1]) << 32U));
            digest.add(t[2]);
        }
    }
    digest.add(segments.size());
    for (const auto& p : segments)
        digest.add(p);
    return digest.text();
}

std::string selectionDigest(const std::vector<std::uint32_t>& triangles)
{
    Digest digest;
    digest.add(triangles.size());
    for (const std::uint32_t t : triangles)
        digest.add(t);
    return digest.text();
}

} // namespace aerocad::worker
