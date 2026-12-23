// SPDX-License-Identifier: GPL-3.0-or-later
#include "MeshBuffer.hpp"

#include <bit>
#include <cstdint>
#include <cstdio>
#include <cstring>

namespace aerocad::worker {

namespace {

static_assert(std::endian::native == std::endian::little, "mesh buffers are little-endian");
static_assert(sizeof(core::TriangleMesh::Triangle) == 3 * sizeof(std::uint32_t));

void putPoint(char*& out, const core::Vec3& p, const core::Vec3& origin)
{
    const float v[3] = {static_cast<float>(p.x - origin.x), static_cast<float>(p.y - origin.y),
                        static_cast<float>(p.z - origin.z)};
    std::memcpy(out, v, sizeof v);
    out += sizeof v;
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

MeshBuffer packMesh(const core::TriangleMesh& mesh, const std::vector<core::Vec3>& segments)
{
    core::BoundingBox box = mesh.bounds();
    if (box.isEmpty())
        for (const auto& p : segments)
            box.extend(p);
    const core::Vec3 origin = box.isEmpty() ? core::Vec3{} : box.center();
    const std::size_t segmentCount = segments.size() / 2;

    MeshBuffer out;
    out.layout = {{"vertexCount", mesh.vertexCount()},
                  {"triangleCount", mesh.triangleCount()},
                  {"segmentCount", segmentCount},
                  {"origin", {origin.x, origin.y, origin.z}},
                  {"units", "mm"},
                  {"upAxis", "Z"}};
    const std::size_t indexBytes = mesh.triangleCount() * sizeof(core::TriangleMesh::Triangle);
    out.bytes.resize(mesh.vertexCount() * 12 + indexBytes + segmentCount * 24);
    char* cursor = out.bytes.data();
    for (const auto& p : mesh.vertices())
        putPoint(cursor, p, origin);
    if (indexBytes != 0)
        std::memcpy(cursor, mesh.triangles().data(), indexBytes);
    cursor += indexBytes;
    for (std::size_t i = 0; i < segmentCount * 2; ++i)
        putPoint(cursor, segments[i], origin);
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

} // namespace aerocad::worker
