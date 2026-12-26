// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "aerocad/core/Mesh.hpp"
#include "aerocad/core/MeshIntersect.hpp"
#include "aerocad/model/Document.hpp"

#include <memory>
#include <mutex>
#include <optional>

namespace aerocad::commands {

/// The mesh of the part that was checked last, as a file gets it. Making and checking it takes the
/// longest of an export, so writing the file after the check must not do it again (CAD-445). Used from
/// the threads of background jobs.
class ExportCache {
public:
    struct Entry {
        std::shared_ptr<const core::TriangleMesh> mesh;
        std::optional<core::SelfIntersections> crossings; ///< Empty: not searched, the mesh is too big.
        double facetError = 0.0;                          ///< See geometry::tessellate, mm.
    };

    /// `shown` is the mesh of the part in the document: another geometry has another mesh.
    [[nodiscard]] std::optional<Entry> find(const std::shared_ptr<const core::TriangleMesh>& shown) const
    {
        const std::scoped_lock lock(m_mutex);
        return shown && m_shown.lock() == shown ? std::optional(m_entry) : std::nullopt;
    }
    void put(const std::shared_ptr<const core::TriangleMesh>& shown, Entry entry)
    {
        if (!shown)
            return;
        const std::scoped_lock lock(m_mutex);
        m_shown = shown;
        m_entry = std::move(entry);
    }
    /// Frees the mesh of a part that is not in the document any more.
    void forgetUnused(const model::Document& document)
    {
        const std::scoped_lock lock(m_mutex);
        const auto shown = m_shown.lock();
        for (const auto& part : document.parts())
            if (shown && part.mesh == shown)
                return;
        m_shown.reset();
        m_entry = {};
    }

private:
    mutable std::mutex m_mutex;
    std::weak_ptr<const core::TriangleMesh> m_shown;
    Entry m_entry;
};

} // namespace aerocad::commands
