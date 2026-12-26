// SPDX-License-Identifier: GPL-3.0-or-later
// The parametric design: an ordered timeline of features (sketch, extrude, fillet, ...)
// with user parameters. Regeneration replays the timeline and produces bodies and
// sketches, which are then mirrored into the document as parts.
#pragma once

#include "aerocad/geometry/Shape.hpp"
#include "aerocad/geometry/Sketch.hpp"
#include "aerocad/model/Document.hpp"

#include <nlohmann/json.hpp>

#include <cstddef>
#include <cstdint>
#include <functional>
#include <map>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace aerocad::cad {

using Json = nlohmann::json;
using FeatureId = std::uint64_t;

/// Invalid design operation (unknown feature, bad parameter, failed feature, ...).
class DesignError : public std::runtime_error {
public:
    using std::runtime_error::runtime_error;
};

/// One step of the timeline. `params` follow the schema of the feature type (see
/// docs/cad.md); numbers may be given as expressions using user parameters.
struct Feature {
    FeatureId id = 0;
    std::string type; ///< sketch, extrude, revolve, fillet, chamfer, shell, combine, box, cylinder,
                      ///< base_body, mirror, rectangular_pattern, circular_pattern, path_pattern, scale, loft, sweep, plane,
                      ///< part_on_surface, fin_on_surface, fit_selection, fit_regions, trim_by_sketch,
                      ///< offset_surface, thicken_surface (evaluated by a FeatureEvaluator)
    std::string name; ///< e.g. "Extrude1"
    Json params = Json::object();
    bool suppressed = false;
};

/// A named user parameter ("Change Parameters" in Fusion).
struct Parameter {
    std::string name;
    std::string expression;
    std::string comment;
};

/// A named reference frame (work plane): an origin with an orthonormal frame. Sketches can
/// use it as their plane by name (sketch.create plane: "<frame name>"). Typical use: the
/// alignment of a scanned or imported reference model.
struct ReferenceFrame {
    std::string name;
    core::Vec3 origin;
    core::Vec3 normal{0, 0, 1}; ///< Z axis of the frame; the sketch plane normal.
    core::Vec3 xDir{1, 0, 0};   ///< X axis of the frame (made orthogonal to the normal).
    std::string comment;
};

/// Result of evaluating one feature during regeneration.
/// Where sketch curves go: each point p to pivot + scale R(angleDegrees) (p - pivot) +
/// offset (sketch coordinates, degrees counterclockwise); radii are scaled too.
struct SketchPlacement {
    geometry::Vec2 offset;
    double angleDegrees = 0.0;
    geometry::Vec2 pivot;
    double scale = 1.0;
};

struct FeatureStatus {
    enum class State { Ok, Error, Suppressed, RolledBack };
    State state = State::Ok;
    std::string message;
    /// What an evaluated feature reports besides its bodies (fit deviation, warnings), from
    /// a FeatureEvaluator; null otherwise.
    Json report;
};

/// The id of the k-th body (k >= 1) a feature makes besides its first, whose id is the
/// feature id (e.g. a stacked, mirrored set of fins from one sketch).
[[nodiscard]] constexpr FeatureId extraBodyId(FeatureId feature, unsigned k)
{
    return feature | (static_cast<FeatureId>(k) << 40);
}
/// The feature that made a body (see extraBodyId).
[[nodiscard]] constexpr FeatureId featureOfBody(FeatureId body)
{
    return body & ((static_cast<FeatureId>(1) << 40) - 1);
}

/// Feature types whose geometry the timeline cannot build on its own: it needs document
/// parts such as a scanned mesh (part_on_surface, fin_on_surface). The commands layer
/// supplies them; the timeline stores, orders, regenerates and caches them like any other
/// feature.
struct FeatureEvaluator {
    struct Output {
        /// Bodies made, first one first; each with its default name.
        std::vector<std::pair<geometry::Shape, std::string>> bodies;
        /// Stable slot of each body (its id is extraBodyId(feature, slot), slot 0 the feature
        /// id), so a body keeps its id when bodies before it come and go. Empty: by position.
        std::vector<unsigned> bodySlots;
        Json report;
    };
    /// Fingerprint of the document inputs (parts the feature reads, by content); with the
    /// params, user parameters and the sketch it uses, it decides when a cached result can
    /// be reused.
    std::function<std::string(const Feature&)> inputs;
    /// Builds the bodies; throws on failure (the message is the feature's error).
    std::function<Output(const Feature&, const class Design&)> evaluate;
};

/// A solid produced by the timeline. Its id is the id of the feature that created it.
struct Body {
    FeatureId id = 0;
    std::string name;
    geometry::Shape shape;
};

struct SketchResult {
    FeatureId id = 0;
    std::string name;
    geometry::Plane plane;
    std::vector<geometry::SketchCurve> curves;
    geometry::SketchGeometry geometry;
    /// True when a later active feature uses its profiles (Fusion then hides it).
    bool consumed = false;
    /// Degrees of freedom left by the constraints (0 = fully constrained).
    int degreesOfFreedom = 0;
    /// Number of user constraints and dimensions (params "constraints").
    std::size_t constraintCount = 0;
};

/// Construction plane (Fusion: Construct > Offset Plane, Plane at Angle, Midplane,
/// Plane Through Three Points). Sketches can be placed on it.
struct ConstructionPlane {
    FeatureId id = 0;
    std::string name;
    geometry::Plane plane;
    /// Half the edge length of the square drawn in the view (mm).
    double size = 25.0;
};

/// Construction axis (Fusion: Construct > Axis Through Two Points / Edge / Cylinder / Two Planes /
/// Perpendicular to Plane): an infinite line other features can turn about.
struct ConstructionAxis {
    FeatureId id = 0;
    std::string name;
    core::Vec3 origin{};
    /// Unit direction.
    core::Vec3 direction{0, 0, 1};
    /// Half the length of the line drawn in the view (mm).
    double size = 25.0;
};

class Design {
public:
    /// The timeline was rolled back to just after a sketch so it can be edited (Fusion: Edit
    /// Sketch). Tracked by feature id, so deleting or reordering other features meanwhile
    /// does not lose it.
    struct SketchEdit {
        FeatureId sketch = 0;
        /// The marker was at the end of the timeline before the edit.
        bool atEnd = false;
        /// Features after the sketch that were active (before the marker) before the edit.
        std::vector<FeatureId> active;
    };

    /// Everything that is undoable. Cheap to copy.
    struct State {
        std::vector<Feature> features;
        std::vector<Parameter> parameters;
        FeatureId nextId = 1;
        /// Number of features before the timeline marker; features after it are rolled
        /// back (not evaluated). New features are inserted at the marker.
        std::size_t marker = 0;
        std::vector<ReferenceFrame> frames;
        /// Set while an earlier sketch is edited (beginSketchEdit); not stored in files.
        std::optional<SketchEdit> sketchEdit;
    };

    [[nodiscard]] const State& state() const { return m_state; }
    /// Replaces the state (undo / redo / load) and regenerates.
    void restore(State state);

    [[nodiscard]] const std::vector<Feature>& features() const { return m_state.features; }
    [[nodiscard]] const Feature* feature(FeatureId id) const;
    /// Why a sketch that a feature needs cannot be used, with its name: users never see the ids.
    [[nodiscard]] std::string missingSketch(FeatureId id) const;
    /// The feature an id stands for: the id itself, or the feature that made the body when it
    /// is the id of a second or later body (extraBodyId). Unknown ids come back unchanged.
    [[nodiscard]] FeatureId owningFeature(FeatureId id) const;
    [[nodiscard]] std::size_t marker() const { return m_state.marker; }

    /// Inserts a feature at the marker, moves the marker after it and regenerates.
    /// Throws DesignError (and leaves the design unchanged) when the new feature fails.
    FeatureId addFeature(std::string type, Json params, std::string name = {});
    /// Merges `patch` into the feature's params (mergeParams) and regenerates.
    /// Throws DesignError (and leaves the design unchanged) when the feature then fails.
    void editFeature(FeatureId id, const Json& patch);
    /// JSON merge patch, except that a reference (plane, axis, edge, path, ...) that says what it refers
    /// to replaces the old one whole: merged, both would be there and the old one could win.
    static void mergeParams(Json& params, const Json& patch);
    void renameFeature(FeatureId id, std::string name);
    void setSuppressed(FeatureId id, bool suppressed);
    /// Moves a feature to index `position` of the timeline (Fusion: drag a feature in the
    /// timeline) and regenerates. A feature dragged across the marker becomes rolled back or
    /// active. Throws DesignError (and leaves the design unchanged) when a feature that worked
    /// fails in the new order, i.e. the move would put a feature before something it uses.
    void moveFeature(FeatureId id, std::size_t position);
    /// Removes a feature. Later features that depended on it will report errors.
    void removeFeature(FeatureId id);
    /// Removes curves from a sketch (Fusion: select sketch curves, Delete). `curves` are
    /// indices of the evaluated sketch (as Sketch::curves lists them). A rectangle, polygon
    /// or slot that loses some of its curves becomes separate lines and arcs that keep the
    /// shape's own constraints (horizontal, vertical, equal, parallel, tangent).
    /// Constraints on removed curves are dropped and the others re-indexed, as are the
    /// revolve axis line and the sweep path curves of features that use the sketch.
    /// Throws DesignError (and leaves the design unchanged) when the sketch then fails.
    void deleteSketchCurves(FeatureId sketch, const std::vector<std::size_t>& curves);
    /// Turns sketch curves (indices of the solved curves) into construction geometry or
    /// back (Fusion: Construction, X). Construction curves are drawn dashed and bound no
    /// profile. One side of a rectangle (polygon, slot) can be switched: the shape becomes
    /// lines and arcs that keep its constraints; curve indices do not change.
    void setSketchConstruction(FeatureId sketch, const std::vector<std::size_t>& curves, bool construction);
    /// Trims a sketch curve (Fusion: Trim, T): the piece of curve `curve` under `at`
    /// (sketch coordinates) between its nearest intersections with other curves is removed;
    /// a curve that crosses nothing is removed whole. Lines, arcs and circles. Constraints
    /// on the trimmed curve go; the remaining pieces are added as new curves at the end.
    void trimSketchCurve(FeatureId sketch, std::size_t curve, const geometry::Vec2& at);
    /// Breaks a sketch curve (Fusion: Break): the piece of `curve` under `at` between its
    /// nearest crossings with other curves becomes a curve of its own, as do the pieces either
    /// side (a circle becomes two arcs). Nothing is removed. Constraints on the curve go.
    /// Throws DesignError when nothing crosses it.
    void breakSketchCurve(FeatureId sketch, std::size_t curve, const geometry::Vec2& at);
    /// The piece Break (or Trim) would split off at `at`, as a sketch item ({type: line | arc,
    /// start, [through], end}); null when nothing crosses the curve. Read-only.
    [[nodiscard]] Json sketchCurvePiece(FeatureId sketch, std::size_t curve, const geometry::Vec2& at) const;
    /// Extends a sketch line or arc (Fusion: Extend): the end of `curve` nearer `at` (sketch
    /// coordinates) moves along the line, or around the arc's circle, to the nearest crossing
    /// with another curve. The curve keeps its index and constraints. Throws DesignError (and
    /// leaves the design unchanged) when nothing is in the way, the end is joined to another
    /// curve, or the curve is part of a rectangle, polygon or slot.
    void extendSketchCurve(FeatureId sketch, std::size_t curve, const geometry::Vec2& at);
    /// The curve extendSketchCurve would make, without changing the design (a preview);
    /// `atStart` tells which end moves. Throws DesignError like extendSketchCurve.
    [[nodiscard]] geometry::SketchCurve extendedSketchCurve(FeatureId sketch, std::size_t curve,
                                                            const geometry::Vec2& at, bool* atStart = nullptr) const;
    /// Mirrors sketch curves about sketch line `line` (Fusion: Sketch Mirror): the copies
    /// are added at the end and held symmetric to the originals (symmetry constraints on
    /// their points, equal radii), so they follow when the originals change.
    void mirrorSketchCurves(FeatureId sketch, const std::vector<std::size_t>& curves, std::size_t line);
    /// Rounds the corner where sketch lines `a` and `b` meet with an arc of `radius`
    /// (Fusion: Sketch Fillet): both lines are shortened to the tangent points and the arc
    /// is held tangent to them with a radius dimension. Lines that were horizontal or
    /// vertical stay so. The new lines and arc are added at the end of the curves.
    void filletSketchCorner(FeatureId sketch, std::size_t a, std::size_t b, double radius);
    /// Cuts the corner where sketch lines `a` and `b` meet with a line `distance` from the
    /// corner along each (Fusion: Sketch Chamfer, equal distance): both lines are shortened
    /// and joined by the chamfer line; the cut-off corner stays as two construction lines
    /// carrying the distances (edit them like any dimension). Lines that were horizontal or
    /// vertical stay so. The new curves are added at the end.
    void chamferSketchCorner(FeatureId sketch, std::size_t a, std::size_t b, double distance);
    /// Offsets a connected chain of sketch curves by `distance` (Fusion: Sketch Offset):
    /// positive outwards (closed chain) or to the left (open chain). The offset curves are
    /// added at the end; corners are rounded.
    void offsetSketchCurves(FeatureId sketch, const std::vector<std::size_t>& curves, double distance);
    /// Projects edges of body `body` onto the sketch plane (Fusion: Sketch > Project): the
    /// projected curves are added at the end, fixed where they are. `edges` as feature
    /// edge references (indices or {point}). They do not follow later changes of the body.
    void projectToSketch(FeatureId sketch, FeatureId body, const Json& edges);
    /// Adds the curves where body `body` is cut by the sketch plane (Fusion: Sketch > Intersect), fixed
    /// where they are. Throws DesignError when the plane misses the body.
    void intersectToSketch(FeatureId sketch, FeatureId body);
    /// Writes where the solver put a sketch's curves into its items (Fusion keeps sketch
    /// geometry where it is solved), so the next edit starts from what is shown: new curves
    /// join the shown ends and branch choices (tangent side, ...) follow the shown shape.
    /// Items the solver did not move stay as written, with their expressions; an item whose
    /// shape cannot make its solved curves (a polygon pulled out of regular) too. Called at
    /// the start of every sketch edit. No regeneration: the items make the same curves.
    void keepSolvedSketch(FeatureId sketch);
    /// Drags a sketch point (Fusion: drag sketch geometry). `point` is a constraint point
    /// reference ({curve, point: start | end | center}); it is held at `to` (sketch
    /// coordinates) while the solver moves the free degrees of freedom, and the sketch keeps
    /// the result. Throws DesignError (design unchanged) when the constraints do not allow it.
    void moveSketchPoint(FeatureId sketch, const Json& point, const geometry::Vec2& to);
    /// Stretch (Fusion: Sketch > Modify > Stretch): the sketch points inside the window (two
    /// corners, sketch coordinates) move by `delta`; curves wholly inside move, curves crossing
    /// its edge stretch, as far as the constraints allow. Throws DesignError (design
    /// unchanged) when the window holds no point or the constraints do not allow it.
    void stretchSketch(FeatureId sketch, const geometry::Vec2& windowMin, const geometry::Vec2& windowMax, const geometry::Vec2& delta);
    /// Moves, turns, scales or copies sketch curves (Fusion: Sketch > Move/Copy, Sketch
    /// Scale) to `place`. A move holds the curves' points there while the solver moves what
    /// they are connected to, like a drag; a copy adds the moved curves at the end, with the
    /// constraints among them. With a scale, dimensions among the picked curves (lengths,
    /// distances, radii) are scaled with them. Throws DesignError (design unchanged) when the
    /// constraints do not allow it.
    void moveSketchCurves(FeatureId sketch, const std::vector<std::size_t>& curves, const SketchPlacement& place,
                          bool copy);
    /// Adds one copy of sketch curves per placement (Fusion: Sketch > Rectangular / Circular
    /// Pattern; Move/Copy with Copy is one placement), in one edit. Copies are made as by
    /// moveSketchCurves with copy. Throws DesignError (design unchanged) when the copies'
    /// constraints do not let them sit where they were placed.
    void patternSketchCurves(FeatureId sketch, const std::vector<std::size_t>& curves,
                             const std::vector<SketchPlacement>& placements);
    /// Moves the timeline marker (0 = before the first feature, size() = at the end). This
    /// is an explicit choice: it ends a sketch edit without rolling forward.
    void setMarker(std::size_t marker);
    /// Starts editing a sketch (Fusion: Edit Sketch): if features after it are active, the
    /// marker is rolled back to just after the sketch and the edit is remembered so
    /// endSketchEdit() can roll forward. Ends a previous sketch edit first. Returns true when
    /// the marker moved.
    bool beginSketchEdit(FeatureId sketch);
    /// Ends the sketch edit: rolls the marker forward to where it was (see sketchEditTarget),
    /// unless the user moved it meanwhile. Returns true when the marker moved.
    bool endSketchEdit();

    /// Creates or updates a user parameter. Throws DesignError for invalid names, invalid
    /// expressions or cycles; the design is unchanged then.
    void setParameter(const std::string& name, const std::string& expression, const std::string& comment = {});
    void removeParameter(const std::string& name);
    [[nodiscard]] const std::vector<Parameter>& parameters() const { return m_state.parameters; }
    /// Value of a parameter (mm or degrees), std::nullopt if unknown.
    [[nodiscard]] std::optional<double> parameterValue(std::string_view name) const;

    /// Creates or replaces a reference frame (by name) and regenerates. Throws DesignError
    /// for an invalid name (empty, XY / XZ / YZ) or degenerate axes; the design is
    /// unchanged then. The axes are normalised, xDir is made orthogonal to the normal.
    void setFrame(ReferenceFrame frame);
    void removeFrame(const std::string& name);
    [[nodiscard]] const std::vector<ReferenceFrame>& frames() const { return m_state.frames; }
    [[nodiscard]] const ReferenceFrame* frame(std::string_view name) const;

    /// Evaluates a number or an expression string with the user parameters.
    [[nodiscard]] double evaluate(const Json& value) const;

    /// Replays the timeline. Never throws: failing features get an error status.
    void regenerate();

    [[nodiscard]] const std::map<FeatureId, Body>& bodies() const { return m_bodies; }
    [[nodiscard]] const std::map<FeatureId, SketchResult>& sketches() const { return m_sketches; }
    [[nodiscard]] const std::map<FeatureId, ConstructionPlane>& planes() const { return m_planes; }
    [[nodiscard]] const std::map<FeatureId, ConstructionAxis>& axes() const { return m_axes; }
    [[nodiscard]] const std::map<FeatureId, FeatureStatus>& statuses() const { return m_statuses; }
    [[nodiscard]] FeatureStatus status(FeatureId id) const;

    /// What the user set on a part that the timeline makes.
    struct PartSettings {
        std::string name;
        bool visible = true;
        std::string color;
        /// Kind of the part; empty when there was none (suppressed, rolled back, failed).
        std::optional<model::PartKind> kind;
    };
    /// By body / sketch / plane / axis id (see featureOfBody).
    using PartSettingsMap = std::map<FeatureId, PartSettings>;

    /// Mirrors bodies and sketches into the document: adds, updates and removes parts of
    /// kind Body / Sketch. Part ids stay stable for a feature across regenerations,
    /// names and visibility set by the user are kept. `settings` replaces what the parts have
    /// now: another variant is shown, which has its own (parts not in it get the defaults).
    void syncDocument(model::Document& document, const PartSettingsMap* settings = nullptr);

    /// The settings of every timeline part, also of those that are not in `document` now.
    [[nodiscard]] PartSettingsMap partSettings(const model::Document& document) const;

    /// Empties the design (new / opened project): state, cached results and the part
    /// bookkeeping of syncDocument().
    void clear();

    /// Seeds the document part of a timeline feature before the first syncDocument() of a
    /// loaded project, so parts keep their saved ids, names, visibility and colour.
    void setPartInfo(FeatureId feature, model::PartId part, std::string name, bool visible,
                     std::string color = {});

    /// Part bookkeeping retained by syncDocument(): every timeline feature that had a
    /// document part in this session, including features that are now suppressed, rolled
    /// back or only exist in an inactive variant. Name / visibility are as of the last sync.
    struct PartInfo {
        FeatureId feature = 0;
        model::PartId part = 0;
        std::string name;
        bool visible = true;
        std::string color;
    };
    [[nodiscard]] std::vector<PartInfo> partInfos() const;

    /// Gives the timeline access to document parts (for "base_body" features that turn an
    /// imported part into a body). Not part of the undoable state.
    using PartLookup = std::function<const model::Part*(model::PartId)>;
    void setPartLookup(PartLookup lookup) { m_partLookup = std::move(lookup); }

    /// Supplies the geometry of a feature type built from document parts (see
    /// FeatureEvaluator). Not part of the undoable state.
    void setFeatureEvaluator(const std::string& type, FeatureEvaluator evaluator);

    /// A FeatureEvaluator result with the fingerprint of its inputs, as stored in project
    /// files so that opening a project does not rebuild steps made on a scan.
    struct StoredResult {
        FeatureId feature = 0;
        std::string key;
        /// The key that versions up to CAD-307 M4 look for: they opened the file and would build
        /// everything again. Empty when it is not known.
        std::string legacyKey;
        FeatureEvaluator::Output output;
    };
    /// The evaluator results the current model uses, one per evaluated feature.
    [[nodiscard]] std::vector<StoredResult> currentResults() const;
    /// Makes a stored result available to the next regeneration (after clear(), before
    /// restore() of a loaded project). Used only if its key still matches the inputs.
    void seedResult(StoredResult result);

    /// Number of times evaluators ran (cache misses), for tests.
    [[nodiscard]] std::size_t evaluatorRuns() const { return m_evaluatorRuns; }

    /// Feature types that the timeline knows.
    [[nodiscard]] static const std::vector<std::string>& featureTypes();

private:
    void splitSketchCurve(FeatureId sketch, std::size_t curve, const geometry::Vec2& at, bool keepPicked);
    void evaluateFeature(const Feature& f);
    void evaluateExternal(const Feature& f, const FeatureEvaluator& ev);
    [[nodiscard]] std::string defaultName(const std::string& type) const;
    [[nodiscard]] std::size_t indexOf(FeatureId id) const;
    /// Regenerates and throws if feature `id` failed (used to reject bad edits).
    void regenerateChecked(FeatureId id, const State& rollback);

    State m_state;
    std::map<FeatureId, Body> m_bodies;
    std::map<FeatureId, SketchResult> m_sketches;
    std::map<FeatureId, ConstructionPlane> m_planes;
    std::map<FeatureId, ConstructionAxis> m_axes;
    std::map<FeatureId, FeatureStatus> m_statuses;
    std::map<FeatureId, Json> m_reports;
    /// Body / sketch feature id -> document part id (kept across undo).
    std::map<FeatureId, model::PartId> m_partIds;
    std::map<FeatureId, bool> m_sketchConsumed;
    PartSettingsMap m_partMeta;
    PartLookup m_partLookup;
    /// Mesh to B-rep conversions are slow: cached by immutable mesh identity. A part
    /// restored after removal may reuse its id and revision with different geometry.
    struct ConvertedPart {
        std::weak_ptr<const core::TriangleMesh> mesh;
        geometry::Shape shape;
    };
    std::map<model::PartId, ConvertedPart> m_convertedParts;
    /// Surfaces fitted to the part of a scan under a body (Combine with a scan as tool):
    /// cached per part, revision and region, since previews regenerate often.
    struct ScanSurface {
        model::PartId part = 0;
        std::uint64_t revision = 0;
        core::BoundingBox region;
        geometry::Shape face;
    };
    std::vector<ScanSurface> m_scanSurfaces;
    [[nodiscard]] geometry::Shape scanSurfaceUnder(const model::Part& scan, const core::BoundingBox& body);
    std::map<std::string, FeatureEvaluator> m_evaluators;
    /// Results of evaluators by feature, keyed by their inputs; the last few are kept so
    /// undo / redo and roll back do not recompute.
    struct EvaluatedFeature {
        std::string key;
        std::string legacy;
        FeatureEvaluator::Output output;
    };
    std::map<FeatureId, std::vector<EvaluatedFeature>> m_evaluated;
    /// Key of the result each evaluated feature used in the last regeneration.
    std::map<FeatureId, std::string> m_usedKeys;
    std::size_t m_evaluatorRuns = 0;
    int m_bodyCounter = 0;
};

[[nodiscard]] std::string_view toString(FeatureStatus::State state);

/// The edge or face of a body that a stored reference ({point} and the hints that were saved with it)
/// means, found as the features find it. It may be another one than the nearest to the point: that is
/// from before earlier dimensions were changed.
[[nodiscard]] std::optional<std::size_t> referencedSubShape(const geometry::Shape& shape, const Json& reference,
                                                            bool edge);

/// Where the marker goes back to when the sketch edit of `state` ends: the end if it was
/// there, else just after the last surviving feature that was active, so features that were
/// rolled back before the edit stay rolled back. std::nullopt without a sketch edit, or when
/// the marker no longer sits just after the edited sketch (the user moved it, or added a
/// feature there).
[[nodiscard]] std::optional<std::size_t> sketchEditTarget(const Design::State& state);
/// `state` with its sketch edit ended: the marker as endSketchEdit() would leave it. Saves and
/// variants store this, never the temporary roll-back.
[[nodiscard]] Design::State committedState(Design::State state);

/// JSON form of the undoable design state (features, parameters, frames, marker), as
/// stored in project files. A sketch edit is stored as ended (committedState).
[[nodiscard]] Json stateToJson(const Design::State& state);
/// Reads stateToJson() output. Throws DesignError for malformed data.
[[nodiscard]] Design::State stateFromJson(const Json& json);

} // namespace aerocad::cad
