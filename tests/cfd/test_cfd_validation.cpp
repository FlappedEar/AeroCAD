// SPDX-License-Identifier: GPL-3.0-or-later
// Validation of the wind tunnel preset on the 25 degree Ahmed body (CAD-52). The case,
// the experimental values and the acceptance criteria are in docs/cfd-validation.md;
// they were set before the first run. The OpenFOAM part is hidden ([.validation]):
// ctest -L validation runs it (needs Docker or a local OpenFOAM v2506, tens of minutes).
#include "aerocad/cfd/RunManager.hpp"
#include "aerocad/geometry/Modeling.hpp"
#include "aerocad/geometry/Primitives.hpp"
#include "aerocad/geometry/Tessellation.hpp"
#include "aerocad/geometry/Transform.hpp"

#include <catch2/catch_approx.hpp>
#include <catch2/catch_test_macros.hpp>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <memory>
#include <random>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

using namespace aerocad;
using Catch::Approx;
namespace fs = std::filesystem;

namespace {

constexpr double kLength = 1044.0;
constexpr double kWidth = 389.0;
constexpr double kHeight = 288.0;
constexpr double kFrontRadius = 100.0;
constexpr double kSlantLength = 222.0;
constexpr double kSlantDegrees = 25.0;
constexpr double kClearance = 50.0;
constexpr double kPi = 3.14159265358979323846;

/// The 25 degree Ahmed body in mm: front at x = 0 (air flows along +X), centred on y = 0,
/// underside kClearance above z = 0 (the floor). No stilts (see docs/cfd-validation.md).
geometry::Shape ahmedBody(double slant = kSlantDegrees)
{
    geometry::Shape body =
        geometry::translated(geometry::makeBox(kLength, kWidth, kHeight), {0.0, -kWidth / 2, kClearance});
    // Round the four edges of the front face.
    std::vector<std::size_t> front;
    for (const auto& e : geometry::edges(body))
        if (std::abs(e.start.x) < 1e-6 && std::abs(e.end.x) < 1e-6)
            front.push_back(e.index);
    REQUIRE(front.size() == 4);
    body = geometry::fillet(body, front, kFrontRadius);
    // Slant: cut away everything above a plane through the rear top edge, dropping at
    // 25 degrees towards the rear over a slant face of kSlantLength.
    const double a = slant * kPi / 180.0;
    const double top = kClearance + kHeight;
    const core::Vec3 start{kLength - kSlantLength * std::cos(a), 0.0, top};
    geometry::Shape cutter = geometry::makeBox(2 * kSlantLength, 2 * kWidth, kHeight);
    cutter = geometry::rotated(cutter, {0, 0, 0}, {0, 1, 0}, slant); // +X -> (cos a, 0, -sin a)
    cutter = geometry::translated(cutter, {start.x, -kWidth, start.z});
    return geometry::boolean(body, cutter, geometry::BooleanOp::Cut);
}

core::TriangleMesh ahmedMesh(double slant = kSlantDegrees)
{
    geometry::TessellationParams p;
    p.relativeLinearDeflection = 0.0002; // About 0.2 mm on the 1.1 m body.
    p.angularDeflection = 0.15;
    return geometry::tessellate(ahmedBody(slant), p);
}

// Single-case runs use a fresh, CPU-limited container in the GMK study.
// Include MPI children and cache. Absence of cgroup v2 is not a zero reading.
nlohmann::json costs(const fs::path& dir, double seconds)
{
    nlohmann::json result{{"elapsed", seconds}};
    std::uintmax_t bytes = 0;
    for (const auto& entry : fs::recursive_directory_iterator(dir))
        if (entry.is_regular_file())
            bytes += entry.file_size();
    result["diskBytes"] = bytes;
    std::uint64_t value = 0;
    if (std::ifstream("/sys/fs/cgroup/memory.peak") >> value)
        result["memoryPeakBytes"] = value;
    std::ifstream cpu("/sys/fs/cgroup/cpu.stat");
    for (std::string label; cpu >> label >> value;)
        if (label == "usage_usec")
            result["cpu"] = static_cast<double>(value) * 1e-6;
    return result;
}

// Case directories are mounted into the engine's container. On macOS the engine's Linux VM
// (Colima, Docker Desktop) shares only the home directory by default, not $TMPDIR
// (/var/folders/...), so cases go under the home directory there.
fs::path caseTempRoot()
{
#ifdef __APPLE__
    if (const char* home = std::getenv("HOME"); home != nullptr && *home != '\0')
        return fs::path(home) / ".aerocad" / "test-runs";
#endif
    return fs::temp_directory_path();
}

class TempDir {
public:
    TempDir()
    {
        std::random_device rd;
        m_path = caseTempRoot() / ("aerocad_ahmed_" + std::to_string(rd()));
        fs::create_directories(m_path);
    }
    ~TempDir()
    {
        std::error_code ec;
        if (std::getenv("AEROCAD_KEEP_VALIDATION") == nullptr)
            fs::remove_all(m_path, ec);
    }
    TempDir(const TempDir&) = delete;
    TempDir& operator=(const TempDir&) = delete;
    [[nodiscard]] const fs::path& path() const { return m_path; }

private:
    fs::path m_path;
};

/// Read cell samples without point interpolation. Adjacent equal velocities
/// help expose how few independent cells represent a vertical profile.
nlohmann::json floorProfile(const fs::path& dir, const std::string& line, std::size_t count)
{
    const auto folder = dir / "postProcessing/floorProbes/500";
    REQUIRE(fs::is_directory(folder));
    fs::path path;
    for (const auto& entry : fs::directory_iterator(folder)) {
        std::cout << "GMK-PROFILE " << entry.path().filename() << std::endl;
        if (entry.path().stem() == line + "_U")
            path = entry.path();
    }
    INFO(path);
    std::ifstream raw(path);
    REQUIRE(raw.good());
    auto samples = nlohmann::json::array();
    for (std::string row; std::getline(raw, row);) {
        std::replace(row.begin(), row.end(), '(', ' ');
        std::replace(row.begin(), row.end(), ')', ' ');
        std::istringstream input(row);
        double z, u, v, w;
        if (input >> z >> u >> v >> w) {
            REQUIRE(std::isfinite(u));
            samples.push_back({{"heightMm", (z + 0.194) * 1000}, {"ux", u}});
        } else if (!row.empty() && row.front() != '#')
            std::cout << "Unexpected profile row " << row << std::endl;
    }
    REQUIRE(samples.size() == count);
    return samples;
}

} // namespace

TEST_CASE("Ahmed body geometry", "[cfd][validation-geometry]")
{
    const geometry::Shape body = ahmedBody();
    REQUIRE(geometry::isValid(body));
    const core::TriangleMesh mesh = ahmedMesh();
    const auto b = mesh.bounds();
    CHECK(b.min.x == Approx(0.0).margin(0.01));
    CHECK(b.max.x == Approx(kLength).margin(0.01));
    CHECK(b.size().y == Approx(kWidth).margin(0.01));
    CHECK(b.min.z == Approx(kClearance).margin(0.01));
    CHECK(b.max.z == Approx(kClearance + kHeight).margin(0.01));

    // Volume: box, minus the slant wedge, minus what the four front fillets remove
    // (each a (1 - pi/4) r^2 strip along its edge; the corners, where two strips meet,
    // are counted twice by this estimate, so allow a small difference).
    const double a = kSlantDegrees * kPi / 180.0;
    const double wedge = 0.5 * kSlantLength * std::cos(a) * kSlantLength * std::sin(a) * kWidth;
    const double strip = (1.0 - kPi / 4.0) * kFrontRadius * kFrontRadius;
    const double estimate = kLength * kWidth * kHeight - wedge - strip * (2 * kWidth + 2 * kHeight);
    CHECK(body.volume() == Approx(estimate).epsilon(0.01));

    // Slant face: the rear top corner sits kSlantLength sin(a) below the roof.
    double rearTop = -1e9;
    for (const auto& v : mesh.vertices())
        if (std::abs(v.x - kLength) < 1e-6)
            rearTop = std::max(rearTop, v.z);
    CHECK(rearTop == Approx(kClearance + kHeight - kSlantLength * std::sin(a)).margin(0.01));
}

TEST_CASE("OpenFOAM: Ahmed body validation", "[.validation]")
{
    const auto env = cfd::detectEnvironment();
    if (!env.recommended)
        SKIP("No simulation engine: " + env.message);

    const char* levelsEnv = std::getenv("AEROCAD_VALIDATION_MESH");
    std::vector<std::string> levels;
    std::stringstream list(levelsEnv != nullptr ? levelsEnv : "coarse,medium");
    for (std::string level; std::getline(list, level, ',');)
        levels.push_back(level);

    TempDir tmp;
    cfd::RunManager runs(tmp.path(), cfd::RunManager::Mode::WebWorker);
    cfd::CaseGeometry g;
    const char* design = std::getenv("AEROCAD_VALIDATION_SLANT");
    const double slant = design ? std::stod(design) : kSlantDegrees;
    REQUIRE((slant == 25.0 || slant == 26.0));
    g.part = ahmedMesh(slant);

    for (const std::string& level : levels) {
        cfd::Settings s = cfd::settingsFromJson({{"speed", 40.0},
                                                 {"flowDirection", "+X"},
                                                 {"mesh", level},
                                                 {"ground", true},
                                                 {"groundMoving", false},
                                                 {"groundHeight", 0.0},
                                                 {"referenceArea", 0.112}});
        if (const char* scale = std::getenv("AEROCAD_VALIDATION_DOMAIN"))
            s.domainScale = std::stod(scale);
        cfd::RunSource source;
        source.partName = slant == 25 ? "ahmed-25" : "ahmed-26";
        source.label = level;
        const auto started = std::chrono::steady_clock::now();
        // Vary surface spacing and clearance refinement independently. Keep the
        // application preset and its acceptance run untouched.
        const char* probe = std::getenv("AEROCAD_VALIDATION_PROBE");
        if (design)
            s.processes = 4;
        const std::string variant = probe ? probe : "preset";
        const bool floorStudy = variant == "profile" || variant == "floor" || variant == "passage" || variant == "combined";
        if (variant == "fixed" || floorStudy)
            s.fixedIterations = true;
        if (variant == "omega")
            s.turbulenceModel = "kOmega";
        if (variant == "road")
            s.groundMoving = true;
        g.baseline.reset();
        if (variant == "aligned" || variant == "centred") {
            // A change in the negative tunnel bounds also shifts the lattice
            // relative to the body. Separate that phase from clearance.
            auto original = s;
            original.domainScale = 1.0;
            auto ref = std::make_shared<cfd::CaseInfo>(cfd::planCase(g, original));
            auto& box = ref->domain;
            if (variant == "aligned") {
                const double h = ref->baseCellSize;
                const double pad = ref->characteristicLength * (s.domainScale - 1);
                const auto extra = [h, pad](double factor) {
                    return h * std::ceil(factor * pad / h - 1e-9);
                };
                box.min.x -= extra(3);
                box.max.x += extra(8);
                box.min.y -= extra(2.5);
                box.max.y += extra(2.5);
                box.max.z += extra(2.5);
            } else {
                const double offset = box.center().y;
                box.min.y -= offset;
                box.max.y -= offset;
            }
            g.baseline = ref;
        }
        const bool rewrite = probe && variant != "fixed";
        const std::string id = rewrite ? runs.prepare(g, s, source) : runs.start(g, s, source);
        if (rewrite) {
            REQUIRE(*env.recommended == cfd::Backend::Local);
            const auto dir = tmp.path() / id;
            auto replace = [&](const char* file, const std::string& before, const std::string& after) {
                const auto path = dir / "system" / file;
                std::ifstream input(path);
                std::string text(std::istreambuf_iterator<char>(input), {});
                const auto at = text.find(before);
                REQUIRE(at != std::string::npos);
                text.replace(at, before.size(), after);
                std::ofstream(path) << text;
            };
            if (std::string_view(probe) == "surface") {
                REQUIRE(level == "medium");
                replace("snappyHexMeshDict", "part { level (4 5)", "part { level (5 6)");
                replace("snappyHexMeshDict", "part.eMesh\"; level 5", "part.eMesh\"; level 6");
            } else if (floorStudy) {
                REQUIRE(level == "surface");
                // x = -1.444 m from the base, then just off the midplane
                // under the flat floor. Stay clear of cell/processor seams.
                replace("controlDict", "    solverInfo\n", R"(    floorProbes
    {
        type sets;
        libs (sampling);
        writeControl writeTime;
        setFormat raw;
        interpolationScheme cell;
        fields (U);
        sets
        {
            approach { type uniform; axis z; start (-0.922 0.0001 -0.193); end (-0.922 0.0001 -0.093); nPoints 21; }
            gap { type uniform; axis z; start (0.0001 0.0001 -0.193); end (0.0001 0.0001 -0.145); nPoints 25; }
        }
    }
    solverInfo
)");
                if (variant == "floor" || variant == "combined")
                    replace("snappyHexMeshDict", "part { nSurfaceLayers 2; }",
                            "part { nSurfaceLayers 2; }\n        ground { nSurfaceLayers 4; }");
                if (variant == "passage" || variant == "combined") {
                    replace("snappyHexMeshDict", "    near { type box;",
                            "    passage { type box; min (-1.35 -0.35 -0.21); max (0.8 0.35 -0.136); }\n"
                            "    near { type box;");
                    replace("snappyHexMeshDict", "        near { mode inside;",
                            "        passage { mode inside; levels ((1e15 5)); }\n        near { mode inside;");
                }
            } else if (std::string_view(probe) == "gap") {
                REQUIRE(level == "medium");
                // This benchmark alone has a fixed ground at z=-0.194 and a 50 mm
                // clearance. Refine the passage plus a short approach and exit.
                replace("snappyHexMeshDict", "    near { type box;",
                        "    gap { type box; min (-0.8 -0.35 -0.21); max (0.8 0.35 -0.136); }\n"
                        "    near { type box;");
                replace("snappyHexMeshDict", "        near { mode inside;",
                        "        gap { mode inside; levels ((1e15 5)); }\n        near { mode inside;");
            } else if (variant == "layers") {
                REQUIRE(level == "surface");
                replace("snappyHexMeshDict", "part { nSurfaceLayers 2", "part { nSurfaceLayers 4");
            } else if (variant == "settle") {
                replace("controlDict", "fields (Cd Cl);", "fields (Cd Cl Cs);");
                replace("controlDict", "fields (CdMean ClMean);", "fields (CdMean ClMean CsMean);");
                replace("controlDict", "nIterStartUp 100;", "nIterStartUp 250;");
            } else if (variant == "long") {
                replace("controlDict", "satisfiedAction end;", "satisfiedAction end;\n        enabled false;");
                replace("fvSolution", "residualControl {", "disabledControl {");
            } else if (variant != "omega" && variant != "road" && !g.baseline) {
                FAIL("Unknown lab mesh probe");
            }
            auto proc = cfd::Process::start({"/bin/bash", "-c", "rc=$1; shift; . \"$rc\" && exec ./Allrun", "probe",
                                             env.openfoamBashrc.string()}, dir, dir / "log.probe");
            while (proc.running() && std::chrono::steady_clock::now() - started < std::chrono::minutes(30))
                std::this_thread::sleep_for(std::chrono::seconds(1));
            if (proc.running())
                proc.terminate(true);
            if (proc.exitCode() != 0) {
                for (const char* file : {"log.probe", "aerocad.status", "log.checkMesh", "log.simpleFoam"}) {
                    std::ifstream in(dir / file);
                    std::string text(std::istreambuf_iterator<char>(in), {});
                    std::cout << file << " " << text.substr(text.size() > 900 ? text.size() - 900 : 0) << std::endl;
                }
            }
            REQUIRE(proc.exitCode().value_or(-1) == 0);
        }
        auto st = runs.status(id);
        while (st->state == cfd::RunState::Running &&
               std::chrono::steady_clock::now() - started < std::chrono::hours(6)) {
            std::this_thread::sleep_for(std::chrono::seconds(design ? 1 : 10));
            st = runs.status(id);
        }
        INFO(level << ": " << st->message);
        REQUIRE(st->state == cfd::RunState::Finished);
        std::ifstream yPlus(tmp.path() / id / "postProcessing/yPlus/0/yPlus.dat");
        auto wall = nlohmann::json::object();
        bool measuredWall = false;
        for (std::string line; std::getline(yPlus, line);)
            if (line.find("part") != std::string::npos || line.find("ground") != std::string::npos) {
                measuredWall = measuredWall || line.find("part") != std::string::npos;
                std::istringstream row(line);
                std::string patch;
                double step, low, high, mean;
                if (row >> step >> patch >> low >> high >> mean)
                    wall[patch] = {{"step", step}, {"min", low}, {"max", high}, {"mean", mean}};
                std::cout << "GMK-WALL " << level << " " << (probe ? probe : "preset") << " " << line << std::endl;
            }
        CHECK(measuredWall);
        // Keep the requested layers separate from the achieved average in
        // snappyHexMesh's patch summary. Its thickness fraction is not coverage.
        std::ifstream meshLog(tmp.path() / id / "log.snappyHexMesh");
        auto layerRows = nlohmann::json::array();
        int headerLines = 0;
        for (std::string line; std::getline(meshLog, line);) {
            if (line.find("patch") != std::string::npos && line.find("thickness") != std::string::npos)
                headerLines = 2;
            if (headerLines > 0) {
                layerRows.push_back(line);
                --headerLines;
            }
            std::istringstream row(line);
            std::string patch;
            double faces, layers;
            if (row >> patch >> faces >> layers && (patch == "part" || patch == "ground") && !headerLines)
                layerRows.push_back(line);
            if (line.find("Extruding ") != std::string::npos && line.find("faces") != std::string::npos)
                layerRows.push_back(line);
        }
        const auto minutes =
            std::chrono::duration<double>(std::chrono::steady_clock::now() - started).count() / 60.0;
        const auto r = runs.results(id);
        const auto& sum = r.at("summary");
        const auto& q = r.at("quality");
        INFO(r.at("finalResults").dump());
        REQUIRE(r.at("finalResults").at("available").get<bool>());
        const double cd = sum.at("cd").get<double>();
        const double cl = sum.at("cl").get<double>();
        const auto& conditions = r.at("conditions");
        const auto& indicator = sum.at("iterationIndicator");
        nlohmann::json profiles;
        if (s.fixedIterations) {
            REQUIRE(conditions.at("settings").at("fixedIterations").get<bool>());
            REQUIRE(q.at("checks").at("iterationBudget") == "passed");
            REQUIRE(sum.at("iterations") == 500);
            if (floorStudy) {
                profiles["approach"] = floorProfile(tmp.path() / id, "approach", 21);
                profiles["gap"] = floorProfile(tmp.path() / id, "gap", 25);
            }
        }
        if (design) {
            REQUIRE(wall.at("part").at("step") == sum.at("iterations"));
            REQUIRE(wall.at("ground").at("step") == sum.at("iterations"));
            CHECK(conditions.at("referenceArea") == 0.112);
            CHECK(conditions.at("settings").at("processes") == 4);
        }
        std::cout << "GMK-AHMED "
                  << nlohmann::json{{"probe", variant}, {"domainScale", s.domainScale}, {"level", level},
                                    {"domain", conditions.at("domain")}, {"conditions", conditions}, {"slant", slant},
                                    {"cost", costs(tmp.path() / id, minutes * 60)}, {"yPlus", wall},
                                    {"layerRows", layerRows}, {"profiles", profiles}, {"summary", sum}, {"quality", q}}.dump()
                  << std::endl;
        REQUIRE(indicator.at("cd").is_number());
        REQUIRE(indicator.at("liftN").is_number());
        std::cout << "Ahmed " << slant << " deg, " << level << " mesh: Cd " << cd << ", Cl " << cl << ", drag "
                  << sum.at("dragN").get<double>() << " N, cells " << q.value("cells", nlohmann::json()).dump()
                  << ", quality " << q.at("status").get<std::string>() << ", iterations "
                  << sum.value("iterations", 0) << ", " << minutes << " min, run " << tmp.path() / id << "\n"
                  << "  quality: " << q.dump() << "\n";

        // Acceptance criteria (docs/cfd-validation.md), medium mesh only.
        if (level == "medium" && s.domainScale == 1.0 && !probe && slant == kSlantDegrees) {
            CHECK(cd >= 0.251);
            CHECK(cd <= 0.339);
            CHECK(q.at("status").get<std::string>() == "ok");
            CHECK(cl > 0.0);
        }
    }
}
