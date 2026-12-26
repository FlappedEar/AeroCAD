// SPDX-License-Identifier: GPL-3.0-or-later
#include "aerocad/cfd/Settings.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <stdexcept>
#include <thread>

namespace aerocad::cfd {

int Settings::effectiveIterations() const
{
    if (iterations > 0)
        return iterations;
    switch (mesh) {
    case MeshLevel::Coarse: return 300;
    case MeshLevel::Medium:
    case MeshLevel::Surface: return 500;
    case MeshLevel::Fine: return 800;
    }
    return 300;
}

int Settings::effectiveProcesses() const
{
    if (processes > 0)
        return processes;
    const unsigned hw = std::thread::hardware_concurrency();
    // Half of the logical cores (leave room for the UI), at least 1, at most 8: beyond
    // that the coarse meshes are too small to scale.
    return static_cast<int>(std::clamp(hw / 2U, 1U, 8U));
}

std::string partSizeWarning(double length)
{
    if (!(length > 0.0) || (length >= kMinPlausiblePartLength && length <= kMaxPlausiblePartLength))
        return {};
    char size[32];
    if (length < kMinPlausiblePartLength)
        std::snprintf(size, sizeof size, "only %.3g mm", length * 1000.0);
    else
        std::snprintf(size, sizeof size, "%.0f m", length);
    const std::string what = std::string(size) + " long";
    return "The part is " + what +
           ". Check its units: a model saved in metres or inches comes in at the wrong size. Convert it first "
           "(MESH > Scan Tools > \"This part is in\" > Convert); the simulation runs at the size shown.";
}

std::string openPartWarning(std::size_t openEdges)
{
    if (openEdges == 0)
        return {};
    return "The part is not closed (" + std::to_string(openEdges) +
           " open edges: holes, or a scan shell or surface with no inside). The wind tunnel needs a closed "
           "body: around an open shell the mesh makes a layer about one cell thick, so the forces depend on the "
           "mesh, not on the part. Close it first (MESH > Scan Tools > Repair, with \"Fill holes up to\" at least " +
           std::to_string(openEdges) + " edges), or give a surface thickness.";
}

std::string_view meshLevelName(MeshLevel level)
{
    switch (level) {
    case MeshLevel::Coarse: return "coarse";
    case MeshLevel::Medium: return "medium";
    case MeshLevel::Surface: return "surface";
    case MeshLevel::Fine: return "fine";
    }
    return "coarse";
}

std::optional<MeshLevel> parseMeshLevel(std::string_view name)
{
    if (name == "coarse")
        return MeshLevel::Coarse;
    if (name == "medium")
        return MeshLevel::Medium;
    if (name == "surface")
        return MeshLevel::Surface;
    if (name == "fine")
        return MeshLevel::Fine;
    return std::nullopt;
}

bool isValidFlowDirection(std::string_view direction)
{
    return direction == "+X" || direction == "-X" || direction == "+Y" || direction == "-Y";
}

Json toJson(const Settings& s)
{
    Json j{
        {"preset", s.preset},
        {"speed", s.speed},
        {"flowDirection", s.flowDirection},
        {"yaw", s.yaw},
        {"incidence", s.incidence},
        {"domainScale", s.domainScale},
        {"turbulenceModel", s.turbulenceModel},
        {"kinematicViscosity", s.kinematicViscosity},
        {"density", s.density},
        {"turbulenceIntensity", s.turbulenceIntensity},
        {"viscosityRatio", s.viscosityRatio},
        {"mesh", meshLevelName(s.mesh)},
        {"iterations", s.effectiveIterations()},
        {"fixedIterations", s.fixedIterations},
        {"ground", s.ground},
        {"groundMoving", s.groundMoving},
        {"rotatingWheels", s.rotatingWheels},
        {"processes", s.effectiveProcesses()},
    };
    j["groundHeight"] = s.groundHeight ? Json(*s.groundHeight) : Json(nullptr);
    j["referenceArea"] = s.referenceArea ? Json(*s.referenceArea) : Json(nullptr);
    j["referenceLength"] = s.referenceLength ? Json(*s.referenceLength) : Json(nullptr);
    return j;
}

namespace {

double positive(const Json& j, const char* key, double fallback)
{
    if (!j.contains(key) || j.at(key).is_null())
        return fallback;
    const double v = j.at(key).get<double>();
    if (!std::isfinite(v) || v <= 0.0)
        throw std::invalid_argument(std::string(key) + " must be a positive number");
    return v;
}

} // namespace

Settings settingsFromJson(const Json& j)
{
    Settings s;
    if (!j.is_object())
        return s;
    if (j.contains("preset")) {
        s.preset = j.at("preset").get<std::string>();
        if (s.preset != kExternalFlowPreset)
            throw std::invalid_argument("Unknown preset '" + s.preset + "' (available: " +
                                        std::string(kExternalFlowPreset) + ")");
    }
    s.speed = positive(j, "speed", s.speed);
    if (s.speed > 150.0)
        throw std::invalid_argument("speed above 150 m/s: the preset is incompressible (Mach < 0.3 only)");
    if (j.contains("flowDirection")) {
        s.flowDirection = j.at("flowDirection").get<std::string>();
        if (!isValidFlowDirection(s.flowDirection))
            throw std::invalid_argument("flowDirection must be one of +X, -X, +Y, -Y");
    }
    if (j.contains("yaw") && !j.at("yaw").is_null()) {
        const double yaw = j.at("yaw").get<double>();
        if (!std::isfinite(yaw) || std::abs(yaw) > 30.0)
            throw std::invalid_argument("yaw must be between -30 and 30 degrees");
        s.yaw = yaw;
    }
    s.kinematicViscosity = positive(j, "kinematicViscosity", s.kinematicViscosity);
    s.incidence = j.value("incidence", 0.0);
    if (!std::isfinite(s.incidence) || std::abs(s.incidence) > 30)
        throw std::invalid_argument("Incidence must lie between -30 and 30 degrees");
    s.domainScale = positive(j, "domainScale", 1.0);
    if (s.domainScale < 1.0 || s.domainScale > 2.0)
        throw std::invalid_argument("Domain scale must be between 1 and 2");
    s.turbulenceModel = j.value("turbulenceModel", "kOmegaSST");
    if (s.turbulenceModel != "kOmegaSST" && s.turbulenceModel != "kOmega")
        throw std::invalid_argument("Choose kOmegaSST or kOmega");
    s.density = positive(j, "density", s.density);
    s.turbulenceIntensity = positive(j, "turbulenceIntensity", s.turbulenceIntensity);
    s.viscosityRatio = positive(j, "viscosityRatio", s.viscosityRatio);
    if (j.contains("mesh")) {
        const auto level = parseMeshLevel(j.at("mesh").get<std::string>());
        if (!level)
            throw std::invalid_argument("mesh must be coarse, medium, surface or fine");
        s.mesh = *level;
    }
    if (j.contains("iterations"))
        s.iterations = std::clamp(j.at("iterations").get<int>(), 0, 100000);
    if (j.contains("fixedIterations"))
        s.fixedIterations = j.at("fixedIterations").get<bool>();
    if (j.contains("ground"))
        s.ground = j.at("ground").get<bool>();
    if (s.ground && s.incidence != 0.0)
        throw std::invalid_argument("Incidence requires free air. A road must stay parallel to the flow.");
    if (j.contains("groundMoving"))
        s.groundMoving = j.at("groundMoving").get<bool>();
    if (j.contains("rotatingWheels"))
        s.rotatingWheels = j.at("rotatingWheels").get<bool>();
    if (j.contains("groundHeight") && !j.at("groundHeight").is_null()) {
        const double z = j.at("groundHeight").get<double>();
        if (!std::isfinite(z))
            throw std::invalid_argument("groundHeight must be a number (mm)");
        s.groundHeight = z;
    }
    if (j.contains("referenceArea") && !j.at("referenceArea").is_null())
        s.referenceArea = positive(j, "referenceArea", 1.0);
    if (j.contains("referenceLength") && !j.at("referenceLength").is_null())
        s.referenceLength = positive(j, "referenceLength", 1.0);
    if (j.contains("processes"))
        s.processes = std::clamp(j.at("processes").get<int>(), 0, 256);
    return s;
}

Json settingsSchema()
{
    auto num = [](const char* description) { return Json{{"type", "number"}, {"description", description}}; };
    return Json{
        {"preset", {{"type", "string"}, {"enum", {kExternalFlowPreset}}, {"description", "Simulation preset."}}},
        {"speed", num("Free-stream air speed in m/s (default 20, max 150).")},
        {"flowDirection",
         {{"type", "string"},
          {"enum", {"+X", "-X", "+Y", "-Y"}},
          {"description", "Direction the air flows in, model axes (Z up). Default +Y (air hits the side seen in "
                          "the Front view)."}}},
        {"incidence", num("Free-air incidence in degrees, positive for rising flow.")},
        {"domainScale", num("Domain clearance multiplier from 1 to 2.")},
        {"turbulenceModel", {{"type", "string"}, {"enum", {"kOmegaSST", "kOmega"}},
                             {"description", "Steady RANS closure for the wind tunnel."}}},
        {"yaw", num("Yaw (crosswind) in degrees, -30..30 (default 0): the air turns this far counter-clockwise, "
                    "seen from above, from flowDirection. Forces are in wind axes; a moving floor moves along "
                    "flowDirection at speed * cos(yaw), and rotating wheels roll with it.")},
        {"mesh",
         {{"type", "string"},
          {"enum", {"coarse", "medium", "surface", "fine"}},
          {"description", "Surface refines medium around the body. Check sensitivity before interpreting loads."}}},
        {"iterations",
         {{"type", "integer"},
          {"minimum", 0},
          {"description", "Maximum solver iterations (0 = preset default: 300/500/500/800)."}}},
        {"fixedIterations", {{"type", "boolean"}, {"description", "Run the full iteration budget without early stops."}}},
        {"ground", {{"type", "boolean"}, {"description", "Add a floor below the geometry."}}},
        {"groundMoving",
         {{"type", "boolean"},
          {"description", "The floor moves with the air like a road (default true); false = fixed wind-tunnel "
                          "floor."}}},
        {"groundHeight",
         num("Floor height in model Z, mm (default: just below the lowest point). Not above the part; context "
             "parts such as supports may reach below it.")},
        {"rotatingWheels",
         {{"type", "boolean"},
          {"description", "Turn the wheels with the moving floor: wheels standing on the part's bottom are found, "
                          "the floor touches the tyres and their surfaces move with it (default false; needs "
                          "ground and groundMoving)."}}},
        {"referenceArea", num("Reference area for Cd/Cl in m^2 (default: frontal area of the part).")},
        {"referenceLength", num("Reference length in m (default: part length along the flow).")},
        {"kinematicViscosity", num("Kinematic viscosity in m^2/s (default 1.5e-5, air).")},
        {"density", num("Air density in kg/m^3 (default 1.205).")},
        {"turbulenceIntensity", num("Free-stream turbulence intensity as a fraction (default 0.01).")},
        {"viscosityRatio", num("Free-stream turbulent/laminar viscosity ratio (default 10).")},
        {"processes", {{"type", "integer"}, {"minimum", 0}, {"description", "Parallel processes (0 = automatic)."}}},
    };
}

std::string describeCondition(const std::string& key, const Json& a, const Json& b)
{
    struct Label {
        const char* key;
        const char* name;
        const char* unit; ///< Appended to numbers; empty for none.
        double factor;    ///< Shown value = stored value * factor.
    };
    static constexpr std::array labels{
        Label{"preset", "Setup preset", "", 1.0},
        Label{"speed", "Air speed", " m/s", 1.0},
        Label{"flowDirection", "Flow direction", "", 1.0},
        Label{"yaw", "Yaw", "°", 1.0},
        Label{"kinematicViscosity", "Air viscosity", " m²/s", 1.0},
        Label{"density", "Air density", " kg/m³", 1.0},
        Label{"turbulenceIntensity", "Turbulence intensity", " %", 100.0},
        Label{"viscosityRatio", "Turbulent viscosity ratio", "", 1.0},
        Label{"mesh", "Mesh", "", 1.0},
        Label{"fixedIterations", "Fixed iterations", "", 1.0},
        Label{"ground", "Floor", "", 1.0},
        Label{"groundMoving", "Floor motion", "", 1.0},
        Label{"groundHeight", "Floor height", " mm", 1.0},
        Label{"referenceArea", "Reference area", " cm²", 1e4},
        Label{"referenceLength", "Reference length", " mm", 1e3},
    };
    const auto it = std::find_if(labels.begin(), labels.end(), [&](const Label& l) { return key == l.key; });
    if (it == labels.end())
        return key;
    auto value = [&](const Json& settings) -> std::string {
        const Json v = settings.value(key, Json());
        if (key == "ground" || key == "fixedIterations")
            return v.is_boolean() && v.get<bool>() ? "on" : "off";
        if (key == "groundMoving")
            return v.is_boolean() && !v.get<bool>() ? "fixed" : "moving";
        if (key == "groundHeight" && v.is_null())
            return "just under the part";
        if ((key == "referenceArea" || key == "referenceLength") && v.is_null())
            return "from the part";
        if (v.is_number()) {
            char text[48];
            std::snprintf(text, sizeof text, "%g", v.get<double>() * it->factor);
            return text + std::string(it->unit);
        }
        if (v.is_string())
            return v.get<std::string>();
        return v.is_null() ? "not set" : v.dump();
    };
    return std::string(it->name) + ": A " + value(a) + ", B " + value(b);
}

std::vector<std::string> differingConditions(const Json& a, const Json& b)
{
    // Everything that defines the flow problem. Processes and iterations do not change
    // a converged result, so they are not compared; neither are the reference area and
    // length, which only scale the coefficients (forces in N do not depend on them, CAD-186).
    static constexpr std::array keys{"preset",
                                     "speed",
                                     "flowDirection",
                                     "yaw",
                                     "incidence",
                                     "domainScale",
                                     "turbulenceModel",
                                     "kinematicViscosity",
                                     "density",
                                     "turbulenceIntensity",
                                     "viscosityRatio",
                                     "mesh",
                                     "fixedIterations",
                                     "ground",
                                     "groundMoving",
                                     "groundHeight",
                                     "rotatingWheels"};
    // Runs written before a setting existed used what is now its default.
    static const Json defaults{
        {"incidence", 0.0}, {"domainScale", 1.0}, {"turbulenceModel", "kOmegaSST"}, {"fixedIterations", false},
        {"groundMoving", true}, {"groundHeight", nullptr}, {"rotatingWheels", false}, {"yaw", 0.0}};
    std::vector<std::string> diff;
    for (const char* key : keys) {
        const Json fallback = defaults.value(key, Json());
        const Json va = a.value(key, fallback);
        const Json vb = b.value(key, fallback);
        if (va.is_number() && vb.is_number()) {
            const double x = va.get<double>();
            const double y = vb.get<double>();
            if (std::abs(x - y) > 1e-9 * std::max({1.0, std::abs(x), std::abs(y)}))
                diff.emplace_back(key);
        } else if (va != vb) {
            diff.emplace_back(key);
        }
    }
    if (a.value("fixedIterations", false) && b.value("fixedIterations", false) &&
        a.value("iterations", 0) != b.value("iterations", 0))
        diff.emplace_back("iterations");
    return diff;
}

} // namespace aerocad::cfd
