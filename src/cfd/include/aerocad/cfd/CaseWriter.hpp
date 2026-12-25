// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "aerocad/cfd/Settings.hpp"
#include "aerocad/cfd/Wheels.hpp"
#include "aerocad/core/Mesh.hpp"

#include <cstdint>
#include <filesystem>
#include <optional>
#include <memory>
#include <string>
#include <vector>

namespace aerocad::cfd {

/// Mapping between model coordinates (millimetres, Z up, any flow direction) and the
/// coordinates of the generated OpenFOAM case (metres, air flowing along +X, Z up).
///
///   case = R * (model - origin) * 0.001
///
/// Apply heading and yaw about Z, then incidence about the resulting transverse axis.
struct CaseFrame {
    core::Vec3 origin; ///< Model point (mm) that becomes the case origin.
    int quarterTurns = 0; ///< Rotation about +Z applied to model vectors, in 90 degree steps.
    /// Yaw in degrees (CAD-188): after the quarter turns, model vectors are turned by -yaw
    /// about +Z, so air arriving yaw degrees counter-clockwise of the flow direction runs
    /// along +X in the case.
    double yaw = 0.0;
    double incidence = 0.0;

    static CaseFrame forFlow(std::string_view flowDirection, const core::Vec3& origin, double yaw = 0.0);

    [[nodiscard]] core::Vec3 rotate(const core::Vec3& v) const;   ///< Model -> case direction.
    [[nodiscard]] core::Vec3 unrotate(const core::Vec3& v) const; ///< Case -> model direction.
    [[nodiscard]] core::Vec3 toCase(const core::Vec3& modelMm) const;
    [[nodiscard]] core::Vec3 toModel(const core::Vec3& caseM) const;

    [[nodiscard]] Json toJson() const;
    static CaseFrame fromJson(const Json& json);
};

struct CaseInfo;

/// Geometry to simulate, in model coordinates (mm).
struct CaseGeometry {
    /// The part forces are reported for.
    core::TriangleMesh part;
    /// Other geometry in the flow (for example the section of the body the part is
    /// mounted on). Walls, but not included in the forces. May be empty.
    core::TriangleMesh context;
    /// A resolved case in this project, never a client-supplied path or box.
    std::shared_ptr<const CaseInfo> baseline{};
};

/// What was generated, stored as case.json in the case directory.
struct CaseInfo {
    CaseFrame frame;
    Settings settings;
    double referenceArea = 0.0;   ///< m^2 (effective: given or computed frontal area).
    double referenceLength = 0.0; ///< m.
    double characteristicLength = 0.0; ///< Largest part dimension, m.
    core::BoundingBox partBounds;   ///< Case frame, m.
    core::BoundingBox domain;       ///< Case frame, m.
    double baseCellSize = 0.0;      ///< Background mesh cell size, m.
    std::uint64_t geometryHash = 0; ///< FNV-1a of the written surfaces (reproducibility).
    /// Fingerprint of the context surface in model coordinates; 0 when the case has no context. A/B
    /// comparisons need the same surroundings (CAD-84). Empty for cases written before it
    /// was recorded.
    std::optional<std::uint64_t> contextHash;
    std::string openfoam; ///< Engine version the case was written for (case.json "openfoam").
    /// Wheels turning with the floor (settings.rotatingWheels, CAD-154), case frame.
    std::vector<Wheel> wheels;
    /// Tyres standing on the part's bottom when the floor is on but the wheels do not turn
    /// (CAD-196), case frame: only for the aero balance, never written into the case.
    std::vector<Wheel> standingWheels;

    [[nodiscard]] Json toJson() const;
    static CaseInfo fromJson(const Json& json);
};

/// Region around the part kept in the result view, in the case frame (m): 0.4
/// characteristic lengths ahead, beside and above the part, `wake` lengths behind it, down
/// to the floor when the case has one (CAD-129, CAD-135). Empty when the part bounds are.
[[nodiscard]] core::BoundingBox resultRegion(const CaseInfo& info, double wake = 1.5);

/// Size of the coarsest cells on the part surface for the run's mesh level, in the case
/// frame (m): the background cell halved per surface refinement level.
[[nodiscard]] double surfaceCellSize(const CaseInfo& info);

/// Q-criterion isosurface threshold of the vortex cores (CAD-175), in 1/s²: Q = kVortexQ
/// (U / L)², so the same structures show at any speed and size.
inline constexpr double kVortexQ = 20.0;
[[nodiscard]] double vortexQ(const CaseInfo& info);

/// Velocity sections written by each run for the result view (CAD-148): stacks of planes
/// normal to an axis of the case frame, at fractions of the part's size along that axis
/// (0 = the part's minimum, 1 = its maximum), cropped to resultRegion(). Axis 'x' gives
/// planes across the flow (fractions past 1 lie in the wake), 'y' vertical planes along
/// the flow, 'z' horizontal planes.
struct SectionStack {
    char axis = 'x';
    std::vector<double> fractions;
    int defaultIndex = 0; ///< Position shown first.
};
[[nodiscard]] const std::vector<SectionStack>& sectionStacks();
/// Name of a section plane in the case ("sectionX_3"), also its VTK file name without
/// the extension.
[[nodiscard]] std::string sectionName(char axis, int index);

/// Area of the projection of a mesh onto the plane normal to +X (case frame), computed by
/// rasterising the projected triangles on a grid of `resolution` x `resolution` cells over
/// the projected bounding rectangle. Error is about one cell row along the outline.
[[nodiscard]] double frontalArea(const core::TriangleMesh& caseMesh, int resolution = 512);

/// Computes the case layout (frame, reference values, domain) without writing anything.
/// Throws std::runtime_error when the geometry is empty.
CaseInfo planCase(const CaseGeometry& geometry, const Settings& settings);

/// Writes a complete, self-contained OpenFOAM case (system/, constant/, 0.orig/, Allrun)
/// into `directory` (created if needed; existing case files are overwritten). Throws
/// std::runtime_error when the geometry is empty or the directory cannot be written.
///
/// Running `./Allrun` inside an OpenFOAM environment meshes and solves the case and
/// writes the progress files read by RunManager: `aerocad.stage` (current step) and
/// `aerocad.status` (`finished` or `failed <step>`).
CaseInfo writeCase(const std::filesystem::path& directory, const CaseGeometry& geometry, const Settings& settings);

/// The geometryHash writeCase would record, without writing anything (same part and
/// surroundings in the same case frame give the same hash).
[[nodiscard]] std::uint64_t caseGeometryHash(const CaseGeometry& geometry, const Settings& settings);

/// Hash of a mesh's vertex positions and triangles (model units). Identifies the geometry
/// a run was made from, e.g. to tell whether a part in another document is the same one.
[[nodiscard]] std::uint64_t meshFingerprint(const core::TriangleMesh& mesh);

} // namespace aerocad::cfd
