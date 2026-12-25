// SPDX-License-Identifier: GPL-3.0-or-later
// State of the Inspect analyses (section, heat maps). Analyses are view state: they do not
// change the document and are not recorded in the undo history, but they are set through
// commands (inspect.*) so that an AI agent can drive them like the user.
#pragma once

#include "aerocad/core/Align.hpp"
#include "aerocad/core/MeshQuery.hpp"
#include "aerocad/core/MeshSection.hpp"
#include "aerocad/model/Part.hpp"

#include <nlohmann/json.hpp>

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace aerocad::model {
class Document;
}

namespace aerocad::commands {

struct SectionAnalysis {
    bool enabled = false;
    core::CutPlane plane;
    /// Parts that are cut; empty = all parts.
    std::vector<model::PartId> parts;
    /// Fill the cut with a cap (closed section loops only).
    bool cap = true;

    [[nodiscard]] bool cuts(model::PartId id) const;
};

/// Per-vertex values shown as colours on one part (deviation or wall thickness).
struct HeatMap {
    enum class Kind { Deviation, Thickness };
    bool enabled = false;
    Kind kind = Kind::Deviation;
    model::PartId part = 0;
    model::PartId reference = 0; ///< Deviation only.
    /// The mesh the values belong to (values[i] is vertex i); a part whose mesh is no longer
    /// this one shows no heat map until the analysis is run again.
    std::shared_ptr<const core::TriangleMesh> mesh;
    /// Deviation: the reference mesh the values were computed against.
    std::shared_ptr<const core::TriangleMesh> referenceMesh;
    std::shared_ptr<const std::vector<double>> values; ///< NaN = no value.
    /// Colour scale: rangeMin is blue, rangeMax red (deviation: green at 0).
    double rangeMin = 0.0;
    double rangeMax = 0.0;
    core::ValueStats stats;
    /// Parameters of the command that produced it (to run it again after edits).
    nlohmann::json params;
};

/// A measurement kept in the view (Measure > Keep): the selections as inspect.measure takes
/// them, measured again whenever it is shown, so it follows edits. Saved with the project.
struct Dimension {
    std::uint64_t id = 0;
    nlohmann::json a;                ///< First selection.
    nlohmann::json b;                ///< Second selection, null for one.
    std::string show = "distance";   ///< distance, angle, thickness, radius, length
};

/// Kept dimensions as stored in a project file (view.dimensions) and back; entries that
/// cannot be read are skipped.
[[nodiscard]] nlohmann::json dimensionsToJson(const std::vector<Dimension>& dimensions);
[[nodiscard]] std::vector<Dimension> dimensionsFromJson(const nlohmann::json& list);

class InspectState {
public:
    using Listener = std::function<void()>;

    [[nodiscard]] const SectionAnalysis& section() const { return m_section; }
    [[nodiscard]] const HeatMap& heatMap() const { return m_heatMap; }

    void setSection(SectionAnalysis section);
    void setHeatMap(HeatMap map);
    void clear();

    [[nodiscard]] const std::vector<Dimension>& dimensions() const { return m_dimensions; }
    /// Adds a dimension and returns its id (dimension.id is ignored).
    std::uint64_t addDimension(Dimension dimension);
    bool removeDimension(std::uint64_t id);
    void setDimensions(std::vector<Dimension> dimensions);
    /// Takes the selections on a part along when the whole part is moved, turned or scaled.
    void transformSelections(model::PartId part, const core::Affine& transform);

    /// Called after every change.
    void setListener(Listener listener) { m_listener = std::move(listener); }
    [[nodiscard]] std::uint64_t revision() const { return m_revision; }

    /// Spatial index of a mesh, cached for the meshes used last (index building is the
    /// expensive part of repeated measurements on large scans).
    [[nodiscard]] std::shared_ptr<const core::MeshBvh> bvh(const std::shared_ptr<const core::TriangleMesh>& mesh);
    /// Drops the cached indices of meshes that the document no longer has: they keep them in memory.
    void forgetUnused(const model::Document& document);

    /// A dense triangulation of an exact shape (linear deflection `deflection` mm), cached
    /// for the last few shapes: distances to a B-rep part are measured on it rather than on
    /// the display mesh, whose deflection is often larger than a fit tolerance.
    [[nodiscard]] std::shared_ptr<const core::TriangleMesh> denseMesh(const geometry::Shape& shape, double deflection);

    /// True when the mesh has no open edges (a closed solid, not a scan); cached.
    [[nodiscard]] bool closedMesh(const std::shared_ptr<const core::TriangleMesh>& mesh);

private:
    void changed();

    SectionAnalysis m_section;
    HeatMap m_heatMap;
    std::vector<Dimension> m_dimensions;
    std::uint64_t m_nextDimension = 1;
    std::uint64_t m_revision = 0;
    Listener m_listener;
    std::vector<std::shared_ptr<const core::MeshBvh>> m_bvhCache;
    struct Dense {
        geometry::Shape shape;
        double deflection = 0.0;
        std::shared_ptr<const core::TriangleMesh> mesh;
    };
    std::vector<Dense> m_denseCache;
    std::vector<std::pair<std::shared_ptr<const core::TriangleMesh>, bool>> m_closedCache;
};

} // namespace aerocad::commands
