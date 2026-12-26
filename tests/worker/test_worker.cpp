// SPDX-License-Identifier: GPL-3.0-or-later
#include "Frame.hpp"
#include "MeshBuffer.hpp"
#include "Worker.hpp"

#include <catch2/catch_approx.hpp>
#include <catch2/catch_test_macros.hpp>
#include <meshoptimizer.h>

#include <algorithm>
#include <array>
#include <bit>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <limits>
#include <numeric>
#include <string>
#include <thread>
#include <unistd.h>
#include <vector>

using aerocad::worker::Frame;
using aerocad::worker::Worker;
using Json = nlohmann::json;
namespace fs = std::filesystem;

namespace {

const std::string kScan = std::string(AEROCAD_TEST_DATA_DIR) + "/models/dome_scan.stl";

Frame ask(Worker& worker, Json header)
{
    Frame request;
    request.header = std::move(header);
    return worker.handle(request);
}

Json execute(Worker& worker, const std::string& name, const Json& params = Json::object())
{
    const Frame r = ask(worker, {{"id", 1}, {"op", "execute"}, {"name", name}, {"params", params}});
    INFO(r.header.dump());
    REQUIRE(r.header.at("ok") == true);
    return r.header.at("data");
}

Json state(Worker& worker)
{
    return ask(worker, {{"id", 2}, {"op", "state"}}).header.at("data");
}

/// The browser's side of a mesh buffer.
struct Decoded {
    std::vector<float> positions;
    std::vector<std::uint32_t> indices;
    std::vector<float> segments;
};

Decoded decode(const Json& layout, const std::string& bytes)
{
    const auto size = [&](const char* key) { return layout.at(key).get<std::size_t>(); };
    const auto* from = reinterpret_cast<const unsigned char*>(bytes.data());
    Decoded out{std::vector<float>(size("vertexCount") * 3), std::vector<std::uint32_t>(size("triangleCount") * 3),
                std::vector<float>(size("segmentCount") * 6)};
    REQUIRE(bytes.size() == size("positionBytes") + size("indexBytes") + size("segmentBytes"));
    if (!out.indices.empty()) {
        REQUIRE(meshopt_decodeVertexBuffer(out.positions.data(), size("vertexCount"), 12, from,
                                           size("positionBytes")) == 0);
        REQUIRE(meshopt_decodeIndexBuffer(out.indices.data(), out.indices.size(), from + size("positionBytes"),
                                          size("indexBytes")) == 0);
    }
    if (!out.segments.empty())
        REQUIRE(meshopt_decodeVertexBuffer(out.segments.data(), size("segmentCount") * 2, 12,
                                           from + size("positionBytes") + size("indexBytes"),
                                           size("segmentBytes")) == 0);
    return out;
}

using Corner = std::array<std::uint32_t, 3>; // the bits of a position, so that nothing is rounded away

/// The triangles of a mesh, whatever their order and their first corner. The winding counts.
std::vector<std::array<Corner, 3>> sorted(std::vector<std::array<Corner, 3>> triangles)
{
    for (auto& t : triangles)
        std::rotate(t.begin(), std::min_element(t.begin(), t.end()), t.end());
    std::sort(triangles.begin(), triangles.end());
    return triangles;
}

struct TempDir {
    fs::path path =
        fs::temp_directory_path() / ("aerocad-worker-" + std::to_string(::getpid()) + "-" +
                                     std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    TempDir() { fs::create_directories(path); }
    ~TempDir()
    {
        std::error_code ec;
        fs::remove_all(path, ec);
    }
};

struct Pipe {
    int fd[2] = {-1, -1};
    Pipe() { REQUIRE(::pipe(fd) == 0); }
    ~Pipe()
    {
        closeWrite();
        ::close(fd[0]);
    }
    void closeWrite()
    {
        if (fd[1] >= 0)
            ::close(fd[1]);
        fd[1] = -1;
    }
    void write(const std::string& bytes) const
    {
        REQUIRE(::write(fd[1], bytes.data(), bytes.size()) == static_cast<ssize_t>(bytes.size()));
    }
};

std::string raw(std::uint32_t headerSize, std::uint64_t payloadSize, const std::string& header)
{
    std::string out(12, '\0');
    std::memcpy(out.data(), &headerSize, 4);
    std::memcpy(out.data() + 4, &payloadSize, 8);
    return out + header;
}

std::string raw(const std::string& header)
{
    return raw(static_cast<std::uint32_t>(header.size()), 0, header);
}

/// Reads a response frame from a pipe.
Frame response(int fd)
{
    const auto read = [fd](char* out, std::size_t size) {
        for (std::size_t done = 0; done < size;) {
            const ssize_t n = ::read(fd, out + done, size - done);
            REQUIRE(n > 0);
            done += static_cast<std::size_t>(n);
        }
    };
    std::uint32_t headerSize = 0;
    std::uint64_t payloadSize = 0;
    read(reinterpret_cast<char*>(&headerSize), 4);
    read(reinterpret_cast<char*>(&payloadSize), 8);
    std::string header(headerSize, '\0');
    read(header.data(), header.size());
    Frame frame;
    frame.header = Json::parse(header);
    frame.payload.resize(static_cast<std::size_t>(payloadSize));
    read(frame.payload.data(), frame.payload.size());
    return frame;
}

} // namespace

TEST_CASE("Worker keeps the session and its history between requests", "[worker]")
{
    Worker worker;
    const auto id = execute(worker, "document.import", {{"path", kScan}}).at("id");
    execute(worker, "part.rename", {{"id", id}, {"name", "Front bumper"}});
    CHECK(state(worker).at("parts").at(0).at("name") == "Front bumper");
    execute(worker, "edit.undo");
    CHECK(state(worker).at("parts").at(0).at("name") == "dome_scan");
    CHECK(state(worker).at("history").at("canRedo") == true);
    execute(worker, "edit.redo");
    CHECK(state(worker).at("parts").at(0).at("name") == "Front bumper");
}

TEST_CASE("Commands that belong together are one step, or none", "[worker]")
{
    Worker worker;
    const auto id = execute(worker, "document.import", {{"path", kScan}}).at("id").get<std::uint64_t>();
    const auto together = [&](const Json& then) {
        const Json rename{{"id", id}, {"name", "Renamed"}};
        return ask(worker, {{"op", "execute"}, {"name", "part.rename"}, {"params", rename}, {"then", then}}).header;
    };
    const Json hide{{"name", "part.set_visible"}, {"params", {{"id", id}, {"visible", false}}}};
    const Json before = state(worker);

    // No follow-ups take the direct path, with the same result and undo semantics.
    const Json single = together(Json::array());
    REQUIRE(single.at("ok") == true);
    CHECK(single.at("data").at("name") == "Renamed");
    CHECK(state(worker).at("parts").at(0).at("visible") == true);
    execute(worker, "edit.undo");
    CHECK(state(worker).at("parts") == before.at("parts"));

    const Json done = together(Json::array({hide}));
    REQUIRE(done.at("ok") == true);
    CHECK(done.at("data").at("name") == "Renamed"); // what the first one reports
    Json part = state(worker).at("parts").at(0);
    CHECK((part.at("name") == "Renamed" && part.at("visible") == false));
    execute(worker, "edit.undo");
    CHECK(state(worker).at("parts") == before.at("parts"));
    CHECK(state(worker).at("history").at("undoLabel") == before.at("history").at("undoLabel"));
    execute(worker, "edit.redo");
    part = state(worker).at("parts").at(0);
    CHECK((part.at("name") == "Renamed" && part.at("visible") == false));
    execute(worker, "edit.undo");

    const Json missing{{"name", "part.set_visible"}, {"params", {{"id", 999}, {"visible", false}}}};
    CHECK(together(Json::array({hide, missing})).at("ok") == false);
    CHECK(state(worker).at("parts") == before.at("parts"));
    CHECK(together(Json::array({hide, Json{{"name", "simulation.install_engine"}}}))
              .at("error")
              .get<std::string>()
              .find("not available") != std::string::npos);
    CHECK(state(worker).at("parts") == before.at("parts"));
}

TEST_CASE("Worker survives failing requests", "[worker]")
{
    Worker worker;
    execute(worker, "document.import", {{"path", kScan}});
    for (const Json& bad : {Json{{"op", "nope"}}, Json{{"id", 7}}, Json{{"op", 3}}, Json{{"op", "execute"}},
                            Json{{"op", "execute"}, {"name", "part.rename"}, {"params", {{"id", 99}, {"name", "x"}}}},
                            Json{{"op", "execute"}, {"name", "document.import"}, {"params", {{"path", "/nope.stl"}}}},
                            Json{{"op", "mesh"}, {"part", 99}}, Json{{"op", "mesh"}, {"part", "1"}}}) {
        const Frame r = ask(worker, bad);
        INFO(bad.dump());
        CHECK(r.header.at("ok") == false);
        CHECK_FALSE(r.header.at("error").get<std::string>().empty());
        CHECK(r.payload.empty());
    }
    CHECK(state(worker).at("parts").size() == 1);
}

TEST_CASE("Worker refuses commands that reach beyond the project", "[worker]")
{
    Worker worker;
    for (const char* name :
         {"simulation.run", "simulation.refine", "simulation.cancel", "simulation.environment",
          "simulation.propose_run", "simulation.set_engine", "simulation.install_engine", "simulation.delete"}) {
        INFO(name);
        REQUIRE(worker.session().registry().contains(name));
        const Frame r = ask(worker, {{"id", 1}, {"op", "execute"}, {"name", name}, {"params", Json::object()}});
        CHECK(r.header.at("ok") == false);
        CHECK(r.header.at("error").get<std::string>().find("not available") != std::string::npos);
    }
}

TEST_CASE("Starting a worker leaves unfinished simulation runs alone", "[worker]")
{
    // A remote run another session started. Its "docker" records every call, so taking the run
    // over would be visible, as would any file written next to it.
    TempDir runs;
    TempDir bin;
    const fs::path calls = bin.path / "calls";
    const fs::path docker = bin.path / "docker";
    std::ofstream(docker) << "#!/bin/sh\necho \"$@\" >> \"" << calls.string() << "\"\nexit 1\n";
    fs::permissions(docker, fs::perms::owner_all, fs::perm_options::add);
    const fs::path dir = runs.path / "20261107-120000-wing";
    fs::create_directories(dir);
    std::ofstream(dir / "run.json") << Json{{"id", dir.filename().string()},
                                            {"created", "2026-11-07T12:00:00Z"},
                                            {"backend", "docker"},
                                            {"docker", docker.string()},
                                            {"dockerHost", "ssh://user@build-box"}};
    const char* old = std::getenv("AEROCAD_CFD_DIR");
    const std::string before = old == nullptr ? "" : old;
    ::setenv("AEROCAD_CFD_DIR", runs.path.c_str(), 1);
    const auto followed = [&](int tenths) {
        for (int i = 0; i < tenths && !fs::exists(calls); ++i)
            std::this_thread::sleep_for(std::chrono::milliseconds(100));
        return fs::exists(calls);
    };
    const auto files = [&] { return std::distance(fs::recursive_directory_iterator(runs.path), {}); };
    {
        Worker worker;
        const Json list = execute(worker, "simulation.list").at("runs");
        REQUIRE(list.size() == 1);
        CHECK(list.at(0).at("state") == "interrupted");
        CHECK_FALSE(followed(5));
        CHECK(files() == 2); // the folder and its run.json
    }
    {
        // The desktop session still takes it over: the fixture is a run that can be followed.
        aerocad::commands::Session desktop;
        // macOS checks every new script before its first start, one after another: seconds under load.
        CHECK(followed(600));
        CHECK(fs::exists(dir / "log.aerocad"));
    }
    if (old == nullptr)
        ::unsetenv("AEROCAD_CFD_DIR");
    else
        ::setenv("AEROCAD_CFD_DIR", before.c_str(), 1);
}

TEST_CASE("A worker writes a simulation case and starts nothing", "[worker]")
{
    TempDir runs;
    const char* old = std::getenv("AEROCAD_CFD_DIR");
    const std::string before = old == nullptr ? "" : old;
    ::setenv("AEROCAD_CFD_DIR", runs.path.c_str(), 1);
    {
        Worker worker;
        const auto id = execute(worker, "document.import", {{"path", kScan}}).at("id");
        const Json settings{{"id", id}, {"speed", 30.0}, {"processes", 3}, {"iterations", 20}, {"prepareOnly", false}};
        const Frame r = ask(worker, {{"id", 1}, {"op", "prepareRun"}, {"params", settings}});
        INFO(r.header.dump());
        REQUIRE(r.header.at("ok") == true);
        const Json run = r.header.at("data");
        CHECK(run.at("state") == "interrupted"); // written, not running
        const fs::path folder = runs.path / run.at("id").get<std::string>();
        CHECK(fs::exists(folder / "Allrun"));
        CHECK_FALSE(fs::exists(folder / "log.aerocad"));
        std::ifstream in(folder / "run.json");
        CHECK(Json::parse(in).at("engine") == "none");
        CHECK(ask(worker, {{"id", 2}, {"op", "prepareRun"}, {"params", {{"id", 99}}}}).header.at("ok") == false);
    }
    if (old == nullptr)
        ::unsetenv("AEROCAD_CFD_DIR");
    else
        ::setenv("AEROCAD_CFD_DIR", before.c_str(), 1);
}

TEST_CASE("Mesh buffers carry the engine's geometry", "[worker]")
{
    Worker worker;
    const auto id = execute(worker, "document.import", {{"path", kScan}}).at("id");
    const Json part = state(worker).at("parts").at(0);
    const Frame r = ask(worker, {{"id", 5}, {"op", "mesh"}, {"part", id}, {"maxTriangles", 0}});
    REQUIRE(r.header.at("ok") == true);
    CHECK(r.header.at("id") == 5);
    const Json& m = r.header.at("data");
    const auto vertices = m.at("vertexCount").get<std::size_t>();
    const auto triangles = m.at("triangleCount").get<std::size_t>();
    CHECK(triangles == part.at("triangles").get<std::size_t>());
    CHECK(m.at("sourceTriangles") == part.at("triangles"));
    CHECK(m.at("reduced") == false);
    CHECK(m.at("geometry") == part.at("geometry"));
    CHECK(r.payload.size() < (vertices * 12 + triangles * 12) / 2);
    const auto [xyz, index, lines] = decode(m, r.payload);
    CHECK(lines.empty());
    CHECK(*std::max_element(index.begin(), index.end()) < vertices);
    for (std::size_t axis = 0; axis < 3; ++axis) {
        double lo = std::numeric_limits<double>::max();
        double hi = std::numeric_limits<double>::lowest();
        for (std::size_t v = 0; v < vertices; ++v) {
            const double value = static_cast<double>(xyz[v * 3 + axis]) + m.at("origin").at(axis).get<double>();
            lo = std::min(lo, value);
            hi = std::max(hi, value);
        }
        CHECK(lo == Catch::Approx(part.at("bounds").at("min").at(axis).get<double>()).margin(1e-4));
        CHECK(hi == Catch::Approx(part.at("bounds").at("max").at(axis).get<double>()).margin(1e-4));
    }
}

TEST_CASE("Mesh buffers lose nothing", "[worker]")
{
    // Scattered triangles over shared vertices: a poor order, both signs, sizes from 1e-9 to 1e5 mm.
    aerocad::core::TriangleMesh mesh;
    constexpr std::uint32_t kVertices = 5000;
    for (std::uint32_t i = 0; i < kVertices; ++i) {
        const double t = i;
        mesh.addVertex({std::sin(t) * 1e5, std::cos(t * 1.7) * std::exp(-t / 250.0), t * 1e-9});
    }
    for (std::uint32_t i = 0; i < 20000; ++i)
        mesh.addTriangle((i * 7919U) % kVertices, (i * 104729U + 1U) % kVertices, (i * 31U + 2U) % kVertices);
    mesh.addTriangle(5, 5, 6); // scans have such triangles, and the same one twice
    mesh.addTriangle(1, 2, 3);
    mesh.addTriangle(1, 2, 3);
    mesh.addVertex({0.5, 0.5, 0.5}); // without a triangle: moves no bounds, and is not sent
    const std::vector<aerocad::core::Vec3> lines{{1.0 / 3.0, 2.0, 3.0}, {4.0, -5.0, 6e-7}, {7.0, 8.0, 9.0}, {0, 0, 0}};

    const auto buffer = aerocad::worker::packMesh(mesh, lines);
    const auto out = decode(buffer.layout, buffer.bytes);
    CHECK(buffer.layout.at("vertexCount") == kVertices);
    const auto center = mesh.bounds().center();
    const auto corner = [&](const aerocad::core::Vec3& p) {
        return Corner{std::bit_cast<std::uint32_t>(static_cast<float>(p.x - center.x)),
                      std::bit_cast<std::uint32_t>(static_cast<float>(p.y - center.y)),
                      std::bit_cast<std::uint32_t>(static_cast<float>(p.z - center.z))};
    };
    const auto sent = [](const std::vector<float>& xyz, std::size_t i) {
        return Corner{std::bit_cast<std::uint32_t>(xyz.at(i * 3)), std::bit_cast<std::uint32_t>(xyz.at(i * 3 + 1)),
                      std::bit_cast<std::uint32_t>(xyz.at(i * 3 + 2))};
    };
    std::vector<std::array<Corner, 3>> before;
    std::vector<std::array<Corner, 3>> after;
    for (const auto& t : mesh.triangles())
        before.push_back({corner(mesh.vertices()[t[0]]), corner(mesh.vertices()[t[1]]), corner(mesh.vertices()[t[2]])});
    for (std::size_t i = 0; i < out.indices.size(); i += 3)
        after.push_back({sent(out.positions, out.indices[i]), sent(out.positions, out.indices[i + 1]),
                         sent(out.positions, out.indices[i + 2])});
    CHECK(sorted(before) == sorted(after));
    REQUIRE(out.segments.size() == lines.size() * 3);
    for (std::size_t i = 0; i < lines.size(); ++i)
        CHECK(sent(out.segments, i) == corner(lines[i]));

    const auto empty = aerocad::worker::packMesh({}, {});
    CHECK(empty.bytes.empty());
    CHECK(empty.layout.at("triangleCount") == 0);
}

TEST_CASE("A reduced preview is reported and leaves the source alone", "[worker]")
{
    Worker worker;
    const auto id = execute(worker, "document.import", {{"path", kScan}}).at("id");
    const Json before = state(worker).at("parts").at(0);
    const Frame r = ask(worker, {{"op", "mesh"}, {"part", id}, {"maxTriangles", 500}});
    const Json& m = r.header.at("data");
    CHECK(m.at("reduced") == true);
    CHECK(m.at("triangleCount").get<std::size_t>() < before.at("triangles").get<std::size_t>());
    CHECK(m.at("sourceTriangles") == before.at("triangles"));
    CHECK(state(worker).at("parts").at(0) == before);
}

TEST_CASE("An isolated part stays isolated until it is ended, undone or shown by hand", "[worker]")
{
    TempDir dir;
    const std::string file = (dir.path / "p.aerocad").string();
    Worker worker;
    const Json a = execute(worker, "document.import", {{"path", kScan}}).at("id");
    const Json b = execute(worker, "part.duplicate", {{"id", a}}).at("id");
    const Json c = execute(worker, "part.duplicate", {{"id", a}}).at("id");
    const auto on = [](Worker& w) {
        const Json i = state(w).at("isolation");
        return i.is_null() ? i : i.at("id");
    };
    const auto show = [&](const Json& id, bool visible) {
        execute(worker, "part.set_visible", {{"id", id}, {"visible", visible}});
    };
    CHECK(on(worker).is_null());
    show(c, false); // hidden by hand: Unisolate must not show it
    execute(worker, "part.isolate", {{"id", a}});
    CHECK(state(worker).at("isolation") == Json{{"id", a}, {"hidden", {b}}});
    execute(worker, "project.save", {{"path", file}});
    {
        Worker reopened;
        execute(reopened, "project.open", {{"path", file}});
        CHECK(state(reopened).at("isolation") == Json{{"id", a}, {"hidden", {b}}});
        execute(reopened, "part.unisolate", {{"ids", state(reopened).at("isolation").at("hidden")}});
        CHECK(on(reopened).is_null());
        CHECK(state(reopened).at("parts").at(2).at("visible") == false);
        execute(reopened, "edit.undo");
        CHECK(on(reopened) == a);
        execute(reopened, "edit.redo");
        execute(reopened, "project.save", {{"path", file}});
        execute(reopened, "project.open", {{"path", file}});
        CHECK(on(reopened).is_null());
    }
    execute(worker, "edit.undo");
    CHECK(on(worker).is_null());
    execute(worker, "edit.redo");
    CHECK(on(worker) == a);
    execute(worker, "part.unisolate", {{"ids", {b}}});
    execute(worker, "part.isolate", {{"id", b}});
    CHECK(on(worker) == b);
    execute(worker, "edit.undo");
    execute(worker, "edit.undo");
    CHECK(on(worker) == a);
    show(b, true);
    CHECK(on(worker).is_null());
    show(b, false); // the same step as before, so it counts again, as in the desktop application
    CHECK(on(worker) == a);
    execute(worker, "part.remove", {{"id", b}});
    CHECK(on(worker).is_null());
}

TEST_CASE("A click is measured on the original geometry", "[worker]")
{
    Worker worker;
    // A single ray is still a list. Some Clang versions copy the object in measure({ray}).
    const auto measure = [&](Json::initializer_list_t picks) {
        return ask(worker, {{"id", 3}, {"op", "measure"}, {"picks", Json::array(picks)}}).header;
    };
    const auto down = [](double x, double y, const char* pick = "auto") {
        return Json{{"origin", {x, y, 500.0}}, {"direction", {0, 0, -3}}, {"pick", pick}, {"tolerance", 0.5}};
    };
    const std::string models = std::string(AEROCAD_TEST_DATA_DIR) + "/models/";
    const auto scan = execute(worker, "document.import", {{"path", kScan}}).at("id");

    const Json before = state(worker);
    const Json one = measure({down(1, 2)});
    INFO(one.dump());
    REQUIRE(one.at("ok") == true);
    const Json& a = one.at("data").at("a");
    CHECK(a.at("part") == scan);
    CHECK(a.at("kind") == "point");
    CHECK(a.at("point").at(0).get<double>() == Catch::Approx(1));
    CHECK(a.at("point").at(1).get<double>() == Catch::Approx(2));
    CHECK_FALSE(one.at("data").contains("thickness")); // an open scan has none

    // A preview for the browser does not change what a click hits.
    ask(worker, {{"id", 4}, {"op", "mesh"}, {"part", scan}, {"maxTriangles", 500}});
    CHECK(measure({down(1, 2)}).at("data") == one.at("data"));

    const Json two = measure({down(-10, 0), down(20, 5)}).at("data");
    const Json& p = two.at("a").at("point");
    const Json& q = two.at("b").at("point");
    double squares = 0;
    for (std::size_t i = 0; i < 3; ++i) {
        const double d = q.at(i).get<double>() - p.at(i).get<double>();
        CHECK(two.at("delta").at(i).get<double>() == Catch::Approx(d));
        squares += d * d;
    }
    CHECK(two.at("distance").get<double>() == Catch::Approx(std::sqrt(squares)));

    CHECK(measure({down(5000, 0)}).at("error") == "There is no surface at this point");
    CHECK(measure({Json{{"origin", {0, 0, 0}}, {"direction", {0, 0, 0}}}}).at("ok") == false);
    CHECK(state(worker) == before);

    // An exact part above the scan is hit first, unless it is hidden; two whole parts are a clearance.
    const auto dome = execute(worker, "document.import", {{"path", models + "dome.step"}}).at("id");
    execute(worker, "part.transform", {{"id", dome}, {"translate", {0, 0, 200}}});
    const Json face = measure({down(1, 2)}).at("data");
    CHECK(face.at("a").at("part") == dome);
    CHECK(face.at("a").at("kind") == "face");
    CHECK(face.at("thickness").at("value").get<double>() > 0);
    CHECK(measure({down(1, 2, "point")}).at("data").at("a").at("kind") == "point");
    const Json up{{"origin", {1, 2, -500}}, {"direction", {0, 0, 1}}, {"pick", "body"}};
    const Json clearance = measure({down(1, 2, "body"), up}).at("data");
    CHECK(clearance.at("a").at("part") == dome);
    CHECK(clearance.at("b").at("part") == scan);
    CHECK(clearance.contains("interference"));
    CHECK(clearance.at("distance").get<double>() > 100);
    execute(worker, "part.set_visible", {{"id", dome}, {"visible", false}});
    CHECK(measure({down(1, 2)}).at("data").at("a").at("part") == scan);
}

TEST_CASE("Dimensions follow the parts and are saved", "[worker]")
{
    TempDir dir;
    Worker worker;
    const auto down = [](double x, double y, const char* pick = "auto") {
        return Json{{"origin", {x, y, 500.0}}, {"direction", {0, 0, -3}}, {"pick", pick}, {"tolerance", 0.5}};
    };
    const auto scan = execute(worker, "document.import", {{"path", kScan}}).at("id");
    const Json none = state(worker);
    CHECK(none.at("dimensions") == Json::array());
    const auto first = execute(worker, "inspect.add_dimension",
                               {{"picks", {down(-10, 0), down(20, 5)}}, {"section", nullptr}, {"show", "distance"}})
                           .at("id");
    const Json kept = state(worker).at("dimensions");
    REQUIRE(kept.size() == 1);
    CHECK(kept.at(0).at("a").at("part") == scan);
    CHECK(kept.at(0).at("pointA").at(0).get<double>() == Catch::Approx(-10));
    const double value = kept.at(0).at("value").get<double>();
    CHECK(value > 30);
    CHECK(state(worker).at("history") == none.at("history")); // no step, as in the desktop application

    // An open scan has no thickness; nothing is kept then, nor for a click beside the parts.
    for (const Json& picks : {Json::array({down(1, 2)}), Json::array({down(5000, 0)})}) {
        const Json params{{"picks", picks}, {"section", nullptr}, {"show", "thickness"}};
        CHECK(ask(worker, {{"id", 1}, {"op", "execute"}, {"name", "inspect.add_dimension"}, {"params", params}})
                  .header.at("ok") == false);
    }
    CHECK(state(worker).at("dimensions") == kept);

    // Saved with the project, next to what else belongs to the view.
    const std::string file = (dir.path / "kept.aerocad").string();
    execute(worker, "project.save", {{"path", file}});
    {
        Worker other;
        execute(other, "project.open", {{"path", file}});
        CHECK(state(other).at("dimensions").at(0).at("value") == kept.at(0).at("value"));
    }

    // Exact parts are measured again after a change; a dimension says so when its part is gone.
    const std::string models = std::string(AEROCAD_TEST_DATA_DIR) + "/models/";
    const auto dome = execute(worker, "document.import", {{"path", models + "dome.step"}}).at("id");
    execute(worker, "part.transform", {{"id", dome}, {"translate", {0, 0, 200}}});
    execute(worker, "inspect.add_dimension", {{"picks", {down(1, 2)}}, {"section", nullptr}, {"show", "thickness"}});
    CHECK(state(worker).at("dimensions").at(1).at("value").get<double>() > 0);
    execute(worker, "part.remove", {{"id", dome}});
    const Json gone = state(worker).at("dimensions").at(1);
    CHECK(gone.contains("error"));
    CHECK_FALSE(gone.contains("value"));
    execute(worker, "edit.undo");
    CHECK(state(worker).at("dimensions").at(1).contains("value"));
    execute(worker, "inspect.remove_dimension", {{"id", first}});
    CHECK(state(worker).at("dimensions").size() == 1);
}

TEST_CASE("A heat map is computed on the original mesh", "[worker]")
{
    Worker worker;
    const auto scan = execute(worker, "document.import", {{"path", kScan}}).at("id");
    const auto copy = execute(worker, "part.duplicate", {{"id", scan}}).at("id");
    execute(worker, "part.transform", {{"id", copy}, {"translate", {0, 0, -2}}});
    const Json before = state(worker);
    const auto map = [&](const char* name, const Json& params, std::size_t budget) {
        return ask(worker, {{"id", 1}, {"op", "heat"}, {"name", name}, {"params", params}, {"maxTriangles", budget}});
    };
    const auto values = [](const Frame& r) {
        const Json& m = r.header.at("data");
        std::vector<float> out(m.at("vertexCount").get<std::size_t>());
        const auto size = m.at("valueBytes").get<std::size_t>();
        const auto* from = reinterpret_cast<const unsigned char*>(r.payload.data()) + r.payload.size() - size;
        REQUIRE(meshopt_decodeVertexBuffer(out.data(), out.size(), sizeof(float), from, size) == 0);
        return out;
    };
    const Json against{{"measured", scan}, {"reference", copy}, {"tolerance", 1.0}};
    const Frame full = map("inspect.deviation", against, 0);
    INFO(full.header.dump());
    REQUIRE(full.header.at("ok") == true);
    const Json& m = full.header.at("data");
    CHECK(m.at("part") == scan);
    CHECK(m.at("triangleCount") == m.at("sourceTriangles"));
    // Two millimetres up is less than that across a slope, and more nowhere.
    const Json& stats = m.at("stats");
    CHECK(std::abs(stats.at("max").get<double>()) <= 2.0 + 1e-6);
    CHECK(m.at("withinTolerance").get<double>() < 100);
    const std::vector<float> all = values(full);
    const auto [low, high] = std::ranges::minmax(all);
    CHECK(low == Catch::Approx(stats.at("min").get<double>()).margin(1e-5));
    CHECK(high == Catch::Approx(stats.at("max").get<double>()).margin(1e-5));

    // A reduced mesh shows the values of the original one, and the numbers stay the same.
    const Frame less = map("inspect.deviation", against, 1000);
    REQUIRE(less.header.at("ok") == true);
    CHECK(less.header.at("data").at("triangleCount").get<std::size_t>() <= 1100);
    CHECK(less.header.at("data").at("stats") == stats);
    for (const float v : values(less)) {
        CHECK(v >= low - 1e-5F);
        CHECK(v <= high + 1e-5F);
    }

    CHECK(map("inspect.thickness", {{"id", scan}}, 0).header.at("ok") == false); // an open surface
    CHECK(map("inspect.section", Json::object(), 0).header.at("ok") == false);
    const auto dome =
        execute(worker, "document.import", {{"path", std::string(AEROCAD_TEST_DATA_DIR) + "/models/dome.step"}})
            .at("id");
    const Frame walls = map("inspect.thickness", {{"id", dome}}, 0);
    REQUIRE(walls.header.at("ok") == true);
    CHECK(walls.header.at("data").at("exact") == true);
    CHECK(walls.header.at("data").at("stats").at("min").get<double>() > 0);
    CHECK(std::ranges::any_of(values(walls), [](float v) { return v > 0; }));

    execute(worker, "part.remove", {{"id", dome}});
    CHECK(state(worker).at("parts") == before.at("parts"));
}

TEST_CASE("A part is turned by the face that a ray hits on it", "[worker]")
{
    Worker worker;
    const std::string box = std::string(AEROCAD_TEST_DATA_DIR) + "/box_200x80x60.stl";
    const auto id = execute(worker, "document.import", {{"path", box}}).at("id").get<std::uint64_t>();
    const Json size = state(worker).at("parts").at(0).at("bounds");
    const auto middle = [&](int axis) {
        return (size.at("min").at(axis).get<double>() + size.at("max").at(axis).get<double>()) / 2.0;
    };
    const auto face = [&](Json more) {
        Json request{{"op", "face"},
                     {"part", id},
                     {"mode", "down"},
                     {"origin", {5000, middle(1) + 3.0, middle(2) + 2.0}},
                     {"direction", {-1, 0, 0}}};
        request.update(more);
        return ask(worker, request).header;
    };
    const Json down = face(Json::object());
    INFO(down.dump());
    REQUIRE(down.at("ok") == true);
    CHECK(down.at("data").at("angle").get<double>() == Catch::Approx(90));
    CHECK(down.at("data").at("axis").at(1).get<double>() == Catch::Approx(1));

    // Another part in front of it does not count; a cut that takes the face away does.
    const auto copy = execute(worker, "part.duplicate", {{"id", id}}).at("id").get<std::uint64_t>();
    execute(worker, "part.transform", {{"id", copy}, {"translate", {1000, 0, 0}}});
    CHECK(face(Json::object()).at("data") == down.at("data"));
    const Json cut{{"origin", {middle(0), 0, 0}}, {"normal", {1, 0, 0}}};
    CHECK(face({{"section", cut}}).at("ok") == false); // only the filled cut is hit
    CHECK(face({{"part", 99}}).at("ok") == false);
    CHECK(face({{"direction", {0, 0, 0}}}).at("ok") == false);
}

TEST_CASE("A section is cut from the original geometry", "[worker]")
{
    Worker worker;
    const auto cut = [&](Json origin, Json normal) {
        return ask(worker, {{"id", 3}, {"op", "section"}, {"origin", origin}, {"normal", normal}});
    };
    const auto measure = [&](Json::initializer_list_t picks, Json section) {
        return ask(worker, {{"id", 4}, {"op", "measure"}, {"picks", Json::array(picks)}, {"section", section}}).header;
    };
    const std::string models = std::string(AEROCAD_TEST_DATA_DIR) + "/models/";
    const auto dome = execute(worker, "document.import", {{"path", models + "dome.step"}}).at("id");
    const Json before = state(worker);
    const Json bounds = before.at("parts").at(0).at("bounds");
    const double x = bounds.at("max").at(0).get<double>();

    // A closed part: the cut is filled, and its area is the engine's.
    const Frame closed = cut({0, 0, 0}, {0, -2, 0});
    REQUIRE(closed.header.at("ok") == true);
    const Json& layout = closed.header.at("data");
    REQUIRE(layout.at("parts").size() == 1);
    CHECK(layout.at("parts").at(0).at("id") == dome);
    CHECK(layout.at("parts").at(0).at("closed") == layout.at("parts").at(0).at("curves"));
    const Decoded mesh = decode(layout, closed.payload);
    double area = 0;
    for (std::size_t i = 0; i < mesh.indices.size(); i += 3) {
        const auto p = [&](std::size_t k, std::size_t axis) {
            return static_cast<double>(mesh.positions[mesh.indices[i + k] * 3 + axis]);
        };
        area += std::abs((p(1, 0) - p(0, 0)) * (p(2, 2) - p(0, 2)) - (p(2, 0) - p(0, 0)) * (p(1, 2) - p(0, 2))) / 2;
    }
    CHECK(area > 100);
    CHECK(area == Catch::Approx(layout.at("parts").at(0).at("area").get<double>()).epsilon(1e-3));
    Json engine = execute(worker, "inspect.section", {{"plane", "xz"}, {"offset", 0}});
    execute(worker, "inspect.section", {{"enabled", false}});
    CHECK(engine.at("area").get<double>() == Catch::Approx(area).epsilon(1e-3));

    // A click from the front goes through the half that is cut away, to a point on the cut.
    const Json section{{"origin", {0, 0, 0}}, {"normal", {0, -1, 0}}};
    const double z = [&] { // inside the wall of the dome, over its middle
        const Json top = measure({Json{{"origin", {0, 0, 500}}, {"direction", {0, 0, -1}}}}, nullptr);
        INFO(top.dump());
        REQUIRE(top.at("ok") == true);
        return top.at("data").at("a").at("point").at(2).get<double>() - 0.5;
    }();
    const Json front{{"origin", {0, -500, z}}, {"direction", {0, 1, 0}}, {"pick", "point"}, {"tolerance", 0.1}};
    const Json whole = measure({front}, nullptr).at("data").at("a");
    CHECK(whole.at("point").at(1).get<double>() < -1);
    const Json onCut = measure({front}, section).at("data").at("a");
    CHECK(onCut.at("point").at(1).get<double>() == Catch::Approx(0).margin(1e-9));
    CHECK(onCut.at("point").at(2).get<double>() == Catch::Approx(z));
    CHECK_FALSE(onCut.contains("part"));
    Json body = front;
    body["pick"] = "body";
    CHECK(measure({body}, section).at("data").at("a").at("part") == dome);
    // From behind, the surface before the plane is still there; beside it there is nothing.
    Json back = front;
    back["origin"] = {0, 500, z};
    back["direction"] = {0, -1, 0};
    CHECK(measure({back}, section).at("data").at("a").at("point").at(1).get<double>() > 1);
    const Json down{{"origin", {x / 4, -x / 4, 500}}, {"direction", {0, 0, -1}}, {"tolerance", 0.1}};
    CHECK(measure({down}, nullptr).at("ok") == true);
    CHECK(measure({down}, section).at("error") == "There is no surface at this point");

    // Another part inside the closed one, behind its filled cut: the cut is in front.
    execute(worker, "part.set_visible", {{"id", dome}, {"visible", false}});
    const std::string box = std::string(AEROCAD_TEST_DATA_DIR) + "/../../web/tests/box.brep"; // 10 x 4 x 2
    const auto inner = execute(worker, "document.import", {{"path", box}, {"units", "cm"}}).at("id");
    const auto outer = execute(worker, "document.import", {{"path", box}, {"units", "in"}}).at("id");
    const Json between{{"origin", {0, 70, 0}}, {"normal", {0, 1, 0}}}; // the inner box ends at Y = 40
    const Json fromBack{{"origin", {50, 500, 10}}, {"direction", {0, -1, 0}}, {"pick", "point"}, {"tolerance", 0.1}};
    const Json cap = measure({fromBack}, between).at("data").at("a");
    CHECK(cap.at("point").at(1).get<double>() == Catch::Approx(70));
    CHECK_FALSE(cap.contains("part"));
    Json wholePart = fromBack;
    wholePart["pick"] = "body";
    const Json owner = measure({wholePart}, between).at("data").at("a");
    CHECK(owner.at("part") == outer);
    CHECK(owner.at("point").at(1).get<double>() == Catch::Approx(70));
    // Which triangles of the cut belong to which part.
    const Json both = cut({0, 20, 0}, {0, 1, 0}).header.at("data");
    REQUIRE(both.at("parts").size() == 2);
    CHECK(both.at("parts").at(0).at("id") == inner);
    const int ofInner = both.at("parts").at(0).at("triangles").get<int>();
    CHECK(ofInner >= 2);
    CHECK(both.at("parts").at(1).at("triangles").get<int>() == both.at("triangleCount").get<int>() - ofInner);
    const Frame packed = cut({0, 20, 0}, {0, 1, 0});
    const Decoded caps = decode(packed.header.at("data"), packed.payload);
    const double middle = both.at("origin").at(0).get<double>();
    double reachOfInner = 0;
    double reachOfOuter = 0;
    for (std::size_t i = 0; i < caps.indices.size(); ++i) {
        double& reach = i < static_cast<std::size_t>(ofInner) * 3 ? reachOfInner : reachOfOuter;
        reach = std::max(reach, middle + static_cast<double>(caps.positions[caps.indices[i] * 3]));
    }
    CHECK(reachOfInner == Catch::Approx(100));
    CHECK(reachOfOuter == Catch::Approx(254));
    execute(worker, "part.remove", {{"id", inner}});
    execute(worker, "part.remove", {{"id", outer}});
    execute(worker, "part.set_visible", {{"id", dome}, {"visible", true}});

    // An open scan has curves and no surface between them; beside the model there is no cut.
    execute(worker, "part.set_visible", {{"id", dome}, {"visible", false}});
    execute(worker, "document.import", {{"path", kScan}});
    const Json open = cut({0, 0, 0}, {0, 1, 0}).header.at("data");
    CHECK(open.at("segmentCount").get<int>() > 50);
    CHECK(open.at("triangleCount") == 0);
    CHECK(open.at("parts").at(0).at("length").get<double>() > 200);
    CHECK(cut({0, 5000, 0}, {0, 1, 0}).header.at("data").at("parts").empty());
    CHECK(cut({0, 0, 0}, {0, 0, 0}).header.at("ok") == false);
}

TEST_CASE("An area is selected on the original geometry", "[worker]")
{
    Worker worker;
    const std::string models = std::string(AEROCAD_TEST_DATA_DIR) + "/models/";
    const auto scan = execute(worker, "document.import", {{"path", kScan}}).at("id").get<std::uint64_t>();
    const auto selection = [&] { return state(worker).at("parts").at(0).at("selection"); };
    CHECK(selection().is_null());

    // From above, 200 mm wide: the middle of the picture is X = Y = 0.
    const Json flat{{"eye", {0, 0, 500}}, {"forward", {0, 0, -1}}, {"up", {0, 1, 0}}, {"fov", 40},
                    {"aspect", 1},        {"orthographic", true},  {"height", 200}};
    const Json brush{{"view", flat}, {"path", {{0.5, 0.5}, {0.55, 0.5}, {0.6, 0.45}}}, {"radius", 8.0}};
    execute(worker, "selection.brush", brush);
    const Json painted = selection();
    const auto count = painted.at("triangles").get<std::size_t>();
    CHECK(count > 10);
    CHECK(count < 1000);
    CHECK(painted.at("area").get<double>() > 200);
    const Json triangles = execute(worker, "selection.get", {{"id", scan}, {"includeTriangles", true}}).at("triangles");

    // The picture of it holds the triangles of the scan and is reduced only on request.
    Frame shown = ask(worker, {{"id", 3}, {"op", "selection"}, {"part", scan}, {"maxTriangles", 0}});
    REQUIRE(shown.header.at("ok") == true);
    CHECK(shown.header.at("data").at("triangleCount") == count);
    CHECK(decode(shown.header.at("data"), shown.payload).indices.size() == count * 3);
    shown = ask(worker, {{"id", 3}, {"op", "selection"}, {"part", scan}, {"maxTriangles", 20}});
    CHECK(shown.header.at("data").at("triangleCount").get<std::size_t>() <= 20);
    CHECK(shown.header.at("data").at("sourceTriangles") == count);

    // A preview does not change what is painted, and the same spot in perspective is the same triangle.
    execute(worker, "edit.undo");
    CHECK(selection().is_null());
    ask(worker, {{"id", 4}, {"op", "mesh"}, {"part", scan}, {"maxTriangles", 500}});
    execute(worker, "selection.brush", brush);
    CHECK(selection() == painted);
    execute(worker, "selection.pick_region", {{"view", flat}, {"path", {{0.5, 0.5}}}, {"maxAngle", 0}});
    const Json one = selection();
    Json deep = flat;
    deep["orthographic"] = false;
    execute(worker, "selection.pick_region", {{"view", deep}, {"path", {{0.5, 0.5}}}, {"maxAngle", 0}});
    CHECK(selection() == one);

    // Saved with the project.
    const fs::path file = fs::temp_directory_path() / ("aerocad-selection-" + std::to_string(getpid()) + ".aerocad");
    execute(worker, "project.save", {{"path", file.string()}});
    Worker other;
    execute(other, "project.open", {{"path", file.string()}});
    CHECK(state(other).at("parts").at(0).at("selection") == one);
    fs::remove(file);

    // The part in front is painted, and only it; what a section cuts away is not there.
    const auto dome =
        execute(worker, "document.import", {{"path", models + "dome.step"}}).at("id").get<std::uint64_t>();
    execute(worker, "part.transform", {{"id", dome}, {"translate", {0, 0, 200}}});
    const auto hits = [&](Json params) { return execute(worker, "selection.pick_region", params).at("id"); };
    const Json middle{{"view", flat}, {"path", {{0.5, 0.5}}}};
    CHECK(hits(middle) == dome);
    Json below = middle;
    below["section"] = {{"origin", {0, 0, 100}}, {"normal", {0, 0, 1}}};
    CHECK(hits(below) == scan);

    Json beside = middle;
    beside["view"]["eye"] = {5000, 0, 500};
    const Frame missed =
        ask(worker, {{"id", 5}, {"op", "execute"}, {"name", "selection.pick_region"}, {"params", beside}});
    CHECK(missed.header.at("error") == "There is no surface at this point");
}

TEST_CASE("A surface is fitted beside other requests and applied only while it still belongs", "[worker]")
{
    Worker worker;
    const auto scan = execute(worker, "document.import", {{"path", kScan}}).at("id").get<std::uint64_t>();
    const auto send = [&](Json header) { return ask(worker, std::move(header)).header; };
    const Json regions{{"op", "begin"}, {"name", "surface.fit_regions"}, {"params", {{"id", scan}}}};
    const Json smooth{
        {"op", "begin"}, {"name", "surface.fit_selection"}, {"params", {{"id", scan}, {"tolerance", 0.5}}}};
    const auto wait = [&] {
        for (int i = 0; i < 6000; ++i) {
            const Json status = send({{"op", "poll"}});
            REQUIRE(status.at("ok") == true);
            if (status.at("data").at("running") == false)
                return;
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        FAIL("The fit does not end");
    };
    const auto history = [&] { return state(worker).at("history"); };

    CHECK(send({{"op", "poll"}}).at("ok") == false);
    CHECK(send({{"op", "finish"}}).at("ok") == false);
    CHECK(send({{"op", "begin"}, {"name", "document.new"}, {"params", {{"id", scan}}}}).at("ok") == false);

    // Without a selection there is nothing to compute: the command itself says why.
    CHECK(send(smooth).at("data").at("triangles") == 0);
    wait();
    CHECK(send({{"op", "finish"}}).at("error").get<std::string>().find("Select a region") != std::string::npos);

    // The top of the dome, found on the scan itself.
    const Json flat{{"eye", {0, 0, 500}}, {"forward", {0, 0, -1}}, {"up", {0, 1, 0}}, {"fov", 40},
                    {"aspect", 1},        {"orthographic", true},  {"height", 200}};
    const auto paint = [&](double radius) {
        execute(worker, "selection.brush", {{"view", flat}, {"path", {{0.5, 0.5}}}, {"radius", radius}});
    };
    paint(15);
    const Json before = history();
    CHECK(send(smooth).at("data").at("triangles").get<std::size_t>() > 10);
    wait();
    CHECK(history() == before); // computing changes nothing

    // A name is not what was fitted, so the surface is still right.
    REQUIRE(send(smooth).at("ok") == true);
    execute(worker, "part.rename", {{"id", scan}, {"name", "Renamed"}});
    wait();
    const Json applied = send({{"op", "finish"}});
    INFO(applied.dump());
    REQUIRE(applied.at("ok") == true);
    Json parts = state(worker).at("parts");
    REQUIRE(parts.size() == 2);
    CHECK(parts.at(0).at("fit").is_null());
    CHECK(parts.at(1).at("fit").at("tolerance") == 0.5);
    CHECK(parts.at(1).at("fit").at("maxDeviation").get<double>() < 1.0);
    CHECK(parts.at(1).at("hasBrep") == true);
    execute(worker, "edit.undo"); // one step
    CHECK(state(worker).at("parts").size() == 1);

    // What belongs to it is the same step.
    const Json scanned = state(worker).at("parts").at(0);
    REQUIRE(scanned.at("visible") == true);
    REQUIRE(send(smooth).at("ok") == true);
    wait();
    const Json then = Json::array({{{"name", "selection.clear"}, {"params", {{"id", scan}}}},
                                   {{"name", "part.set_visible"}, {"params", {{"id", scan}, {"visible", false}}}}});
    const Json together = send({{"op", "finish"}, {"then", then}});
    INFO(together.dump());
    REQUIRE(together.at("ok") == true);
    CHECK(together.at("data").contains("fit")); // what the fit reports, not what follows it
    CHECK(state(worker).at("parts").at(0).at("visible") == false);
    execute(worker, "edit.undo");
    CHECK(state(worker).at("parts") == Json::array({scanned}));

    // Another selection, or cancel, even when the computation had already ended.
    REQUIRE(send(smooth).at("ok") == true);
    paint(25);
    wait();
    CHECK(send({{"op", "finish"}}).value("error", "").find("was changed") != std::string::npos);
    REQUIRE(send(smooth).at("ok") == true);
    wait();
    CHECK(send({{"op", "cancel"}}).at("ok") == true);
    CHECK(send({{"op", "finish"}}).at("error") == "Cancelled");
    CHECK(state(worker).at("parts").size() == 1);
    CHECK(send({{"op", "finish"}}).at("ok") == false); // and it is gone

    // A worker that ends does not wait for the fit to come to its end.
    execute(worker, "selection.clear", {{"id", scan}});
    REQUIRE(send(regions).at("ok") == true);
    const Json second = send(smooth);
    if (send({{"op", "poll"}}).at("data").at("running") == true)
        CHECK(second.at("error") == "Another task is running");
}

TEST_CASE("A file is read beside other requests", "[worker]")
{
    Worker worker;
    const auto send = [&](Json header) { return ask(worker, std::move(header)).header; };
    const auto read = [&](const std::string& path, const std::string& units) {
        REQUIRE(send({{"op", "begin"}, {"name", "document.import"}, {"params", {{"path", path}, {"units", units}}}})
                    .at("ok") == true);
        while (send({{"op", "poll"}}).at("data").at("running") == true)
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
    };
    read(kScan, "cm");
    CHECK(state(worker).at("parts").empty());
    CHECK(send({{"op", "poll"}}).at("data").at("done") == 100);
    REQUIRE(send({{"op", "finish"}}).at("ok") == true);

    // The same as the command that reads the file itself.
    Worker plain;
    execute(plain, "document.import", {{"path", kScan}, {"units", "cm"}});
    CHECK(state(worker).at("parts") == state(plain).at("parts"));
    CHECK(state(worker).at("history") == state(plain).at("history"));

    const Json before = state(worker);
    read(kScan, "mm");
    CHECK(send({{"op", "cancel"}}).at("ok") == true);
    CHECK(send({{"op", "finish"}}).at("error") == "Cancelled");
    read(std::string(AEROCAD_TEST_DATA_DIR) + "/models/README.md", "mm");
    CHECK(send({{"op", "finish"}}).at("ok") == false);
    CHECK(state(worker) == before);
}

TEST_CASE("The filled cut of an open mesh is measured where it is drawn", "[worker]")
{
    // Upright tubes without end faces, 32 quads each; `quads` leaves out the rest of the last one.
    TempDir dir;
    const auto tubes = [&](const std::string& name, const std::vector<double>& radii, double from, double to,
                           int quads = 32) {
        std::ofstream file(dir.path / (name + ".stl"));
        const auto corner = [&](double radius, int i, double z) {
            const double angle = 2.0 * 3.14159265358979 * (i % 32) / 32;
            file << "vertex " << radius * std::cos(angle) << ' ' << radius * std::sin(angle) << ' ' << z << '\n';
        };
        file << "solid tube\n";
        for (const double r : radii) {
            for (int i = 0; i < quads; ++i) {
                for (const bool upper : {false, true}) {
                    file << "facet normal 0 0 0\nouter loop\n";
                    corner(r, i, from);
                    corner(r, i + 1, upper ? to : from);
                    corner(r, upper ? i : i + 1, to);
                    file << "endloop\nendfacet\n";
                }
            }
        }
        file << "endsolid tube\n";
        file.close();
        return (dir.path / (name + ".stl")).string();
    };
    Worker worker;
    const auto load = [&](const std::string& path) {
        return execute(worker, "document.import", {{"path", path}}).at("id").get<std::uint64_t>();
    };
    const Json half{{"origin", {0, 0, 0}}, {"normal", {0, 0, 1}}}; // what is above Z = 0 is cut away
    const auto click = [&](double x, double z, const char* pick = "point") {
        const Json ray{
            {"origin", {x, 0, z}}, {"direction", {0, 0, z > 0 ? -1 : 1}}, {"pick", pick}, {"tolerance", 0.5}};
        return ask(worker, {{"id", 4}, {"op", "measure"}, {"picks", Json::array({ray})}, {"section", half}}).header;
    };
    const auto height = [&](const Json& answer) {
        INFO(answer.dump());
        REQUIRE(answer.at("ok") == true);
        return answer.at("data").at("a").at("point").at(2).get<double>();
    };
    const auto nothing = [](const Json& answer) {
        return answer.value("error", "") == "There is no surface at this point";
    };

    const auto tube = load(tubes("tube", {10}, -20, 20));
    const Json drawn = ask(worker, {{"id", 3}, {"op", "section"}, {"origin", {0, 0, 0}}, {"normal", {0, 0, 1}}}).header;
    REQUIRE(drawn.at("data").at("parts").at(0).at("triangles").get<int>() == 30);
    CHECK(height(click(0, 100)) == Catch::Approx(0).margin(1e-9));
    CHECK(height(click(9, 100)) == Catch::Approx(0).margin(1e-9));
    CHECK(click(0, 100, "body").at("data").at("a").at("part") == tube);
    CHECK(height(click(0, -100)) == Catch::Approx(0).margin(1e-9)); // through the open end below
    CHECK(nothing(click(11, 100)));

    // Another part behind the cut does not count, one in front of it does.
    const auto inner = load(tubes("inner", {2}, -15, -5));
    const std::string box = std::string(AEROCAD_TEST_DATA_DIR) + "/../../web/tests/box.brep"; // from 0 to 10 x 4 x 2
    const auto brick = load(box);
    execute(worker, "part.transform", {{"id", brick}, {"translate", {-1, -1, -10}}});
    CHECK(click(0, 100, "body").at("data").at("a").at("part") == tube);
    CHECK(height(click(0, -100)) == Catch::Approx(-10));
    execute(worker, "part.set_visible", {{"id", tube}, {"visible", false}});
    CHECK(height(click(0, 100)) == Catch::Approx(-8));
    execute(worker, "part.remove", {{"id", inner}});
    execute(worker, "part.remove", {{"id", brick}});

    // A hole in the cut stays a hole, and a contour that is not closed has no surface.
    const auto ring = load(tubes("ring", {10, 4}, -20, 20));
    CHECK(height(click(7, 100)) == Catch::Approx(0).margin(1e-9));
    CHECK(nothing(click(0, 100)));
    CHECK(nothing(click(0, -100)));
    execute(worker, "part.remove", {{"id", ring}});
    load(tubes("open", {10}, -20, 20, 24));
    CHECK(nothing(click(0, 100)));
}

TEST_CASE("The geometry digest follows the geometry, not the name", "[worker]")
{
    TempDir dir;
    const std::string file = (dir.path / "p.aerocad").string();
    std::string digest;
    {
        Worker worker;
        const auto id = execute(worker, "document.import", {{"path", kScan}}).at("id");
        digest = state(worker).at("parts").at(0).at("geometry");
        execute(worker, "part.rename", {{"id", id}, {"name", "renamed"}});
        CHECK(state(worker).at("parts").at(0).at("geometry") == digest);
        execute(worker, "part.scale", {{"id", id}, {"factor", 2.0}});
        CHECK(state(worker).at("parts").at(0).at("geometry") != digest);
        execute(worker, "edit.undo");
        CHECK(state(worker).at("parts").at(0).at("geometry") == digest);
        execute(worker, "project.save", {{"path", file}});
    }
    Worker reopened;
    execute(reopened, "project.open", {{"path", file}});
    const Json part = state(reopened).at("parts").at(0);
    CHECK(part.at("name") == "renamed");
    CHECK(part.at("geometry") == digest);
}

TEST_CASE("Requests are read frame by frame", "[worker]")
{
    Pipe requests;
    Pipe responses;
    requests.write(raw("not json"));
    requests.write(raw(R"({"id":"a","op":"hello"})"));
    requests.closeWrite();
    CHECK(aerocad::worker::serve(requests.fd[0], responses.fd[1]) == 0);
    CHECK(response(responses.fd[0]).header.at("ok") == false);
    const Frame hello = response(responses.fd[0]);
    CHECK(hello.header.at("id") == "a");
    CHECK(hello.header.at("data").at("protocol") == aerocad::worker::kProtocolVersion);
}

TEST_CASE("A broken stream ends the worker", "[worker]")
{
    for (const std::string& bytes : {raw(0xFFFFFFFFU, 0, ""), raw(2, 5, "{}"), std::string("abc"), raw(50, 0, "{}")}) {
        Pipe requests;
        Pipe responses;
        requests.write(bytes);
        requests.closeWrite();
        CHECK_THROWS_AS(aerocad::worker::serve(requests.fd[0], responses.fd[1]), aerocad::worker::FrameError);
    }
}

TEST_CASE("the state lists the timeline")
{
    Worker worker;
    CHECK(state(worker).at("timeline") == Json{{"features", Json::array()},
                                               {"parameters", Json::array()},
                                               {"marker", 0},
                                               {"savedMarker", 0},
                                               {"editing", nullptr}});
    const auto box = execute(worker, "feature.box", {{"size", {20, 10, "5 + 1"}}}).at("id");
    execute(worker, "feature.fillet", {{"body", box}, {"edges", {0}}, {"radius", 1}, {"name", "Soft"}});
    Json timeline = state(worker).at("timeline");
    REQUIRE(timeline.at("features").size() == 2);
    CHECK(timeline.at("marker") == 2);
    CHECK(timeline.at("features")[0].at("params").at("size") == Json{20, 10, "5 + 1"});
    CHECK(timeline.at("features")[1].at("name") == "Soft");
    CHECK(timeline.at("features")[1].at("status") == "ok");

    // A feature that has lost its body says so.
    execute(worker, "feature.suppress", {{"id", box}, {"suppressed", true}});
    timeline = state(worker).at("timeline");
    CHECK(timeline.at("features")[0].at("status") == "suppressed");
    CHECK(timeline.at("features")[1].at("status") == "error");
    CHECK_FALSE(timeline.at("features")[1].at("error").get<std::string>().empty());
}

TEST_CASE("a preview shows what a command would do and leaves nothing behind")
{
    Worker worker;
    const auto preview = [&](const std::string& name, const Json& params) {
        return ask(worker, {{"id", 7}, {"op", "preview"}, {"name", name}, {"params", params}});
    };
    const auto box = execute(worker, "feature.box", {{"size", {20, 10, 5}}}).at("id");
    const auto part = state(worker).at("parts")[0].at("id");
    execute(worker, "feature.box", {{"size", {20, 10, 5}}, {"corner", {0, 0, 50}}});
    execute(worker, "edit.undo"); // the preview must not lose what can be redone
    execute(worker, "selection.pick_region", {{"id", part}, {"point", {10, 5, 5}}, {"maxAngle", 5}});
    const Json before = state(worker);
    REQUIRE(before.at("parts")[0].at("selection").at("triangles") == 2);

    Frame shown = preview("feature.fillet", {{"body", box}, {"edges", {0, 1}}, {"radius", 1}});
    REQUIRE(shown.header.at("ok") == true);
    const Json data = shown.header.at("data");
    REQUIRE(data.at("parts").size() == 1);
    CHECK(data.at("parts")[0].at("part") == part);
    CHECK(data.at("parts")[0].at("triangleCount") > 12);
    CHECK(data.at("gone").empty());
    CHECK(state(worker) == before);

    // The same command makes what the preview has shown, so a browser need not load it again.
    execute(worker, "feature.fillet", {{"body", box}, {"edges", {0, 1}}, {"radius", 1}});
    CHECK(state(worker).at("parts")[0].at("geometry") == data.at("parts")[0].at("geometry"));
    execute(worker, "edit.undo");

    // Two new parts come one after another in the buffer.
    const Json split = {{"size", {4, 4, 20}}, {"corner", {8, 3, -5}}, {"operation", "new_body"}};
    shown = preview("feature.box", split);
    REQUIRE(shown.header.at("data").at("parts").size() == 1);
    const Json layout = shown.header.at("data").at("parts")[0];
    CHECK(decode(layout, shown.payload).indices.size() == 36);

    // A body that disappears.
    const auto second = execute(worker, "feature.box", split).at("id");
    const Json two = state(worker);
    shown = preview("feature.combine", {{"target", box}, {"tools", {second}}, {"operation", "cut"}});
    CHECK(shown.header.at("data").at("parts").size() == 1);
    CHECK(shown.header.at("data").at("gone") == Json::array({two.at("parts")[1].at("id")}));
    CHECK(state(worker) == two);

    // An edit that a later feature cannot follow.
    execute(worker, "feature.fillet", {{"body", second}, {"edges", {0}}, {"radius", 1.5}, {"name", "Soft"}});
    const Json three = state(worker);
    shown = preview("feature.edit", {{"id", second}, {"params", {{"size", {1, 1, 20}}}}});
    CHECK(shown.header.at("data").at("broken") == Json{"Soft"});
    CHECK(state(worker) == three);

    // Refused ones change nothing either.
    CHECK(preview("feature.fillet", {{"body", box}, {"edges", {0}}, {"radius", 50}}).header.at("ok") == false);
    CHECK(preview("feature.box", {{"size", {0, 0, 0}}}).header.at("ok") == false);
    CHECK(preview("part.remove", {{"id", part}}).header.at("ok") == false);
    CHECK(preview("project.new", Json::object()).header.at("ok") == false);
    CHECK(state(worker) == three);
}

TEST_CASE("another tool after a cancelled preview starts afresh")
{
    Worker worker;
    const auto shown =
        ask(worker, {{"id", 1}, {"op", "preview"}, {"name", "feature.box"}, {"params", {{"size", {5, 5, 5}}}}});
    REQUIRE(shown.header.at("ok") == true);
    execute(worker, "feature.sphere", {{"diameter", 5}});
    Worker fresh;
    execute(fresh, "feature.sphere", {{"diameter", 5}});
    CHECK(state(worker).at("parts") == state(fresh).at("parts"));
    CHECK(state(worker).at("timeline") == state(fresh).at("timeline"));
}

TEST_CASE("a sketch that the user has hidden stays hidden after a preview")
{
    Worker worker;
    const Json square{{"type", "rectangle"}, {"corner", {0, 0}}, {"width", 10}, {"height", 10}};
    const auto sketch = execute(worker, "sketch.create", {{"plane", "XY"}, {"curves", Json::array({square})}}).at("id");
    const auto part = state(worker).at("parts")[0].at("id");
    execute(worker, "part.set_visible", {{"id", part}, {"visible", false}});
    const Json before = state(worker);
    const auto shown = ask(
        worker,
        {{"id", 1}, {"op", "preview"}, {"name", "feature.extrude"}, {"params", {{"sketch", sketch}, {"distance", 5}}}});
    REQUIRE(shown.header.at("ok") == true);
    CHECK(state(worker) == before);
}

TEST_CASE("a click names an edge or a face of a body")
{
    Worker worker;
    const auto box = execute(worker, "feature.box", {{"size", {20, 10, 5}}}).at("id");
    const auto pick = [&](Json fields) {
        Json request{{"id", 1}, {"op", "pick"}, {"direction", {0, 0, -1}}};
        request.update(fields);
        return ask(worker, request).header;
    };
    // Just beside the upper edge along X.
    Json edge = pick({{"origin", {4, 0.3, 50}}, {"kind", "edge"}}).at("data");
    CHECK(edge.at("body") == box);
    CHECK(edge.at("point") == Json{10.0, 0.0, 5.0});
    CHECK(edge.at("same").empty());
    edge = pick({{"origin", {15, 0.2, 50}}, {"kind", "edge"}, {"among", {{{"point", {3, 9.9, 5}}}, edge}}}).at("data");
    CHECK(edge.at("same") == Json{1});
    const Json face = pick({{"origin", {4, 3, 50}}, {"kind", "face"}, {"among", {{{"point", {10, 5, 5}}}}}}).at("data");
    CHECK(face.at("point") == Json{4.0, 3.0, 5.0});
    CHECK(face.at("same") == Json{0});
    CHECK(pick({{"origin", {4, 3, 50}}, {"kind", "body"}}).at("data").at("body") == box);
    CHECK(pick({{"origin", {400, 3, 50}}, {"kind", "body"}}).at("ok") == false);

    // The edge that a fillet has rounded is found while the fillet is edited.
    const auto fillet =
        execute(worker, "feature.fillet", {{"body", box}, {"edges", {{{"point", {10, 0, 5}}}}}, {"radius", 2}})
            .at("id");
    edge = pick({{"origin", {4, 0.7, 50}}, {"kind", "edge"}, {"before", fillet}}).at("data");
    CHECK(edge.at("point") == Json{10.0, 0.0, 5.0});
    // The box itself is made by the feature that is edited.
    CHECK(pick({{"origin", {4, 3, 50}}, {"kind", "edge"}, {"before", box}}).at("ok") == false);

    // A part that is no body of the timeline is named, so that it can be converted.
    const auto scan = execute(worker, "document.import", {{"path", kScan}}).at("id");
    execute(worker, "part.set_visible", {{"id", state(worker).at("parts")[0].at("id")}, {"visible", false}});
    const Json bounds = state(worker).at("bounds");
    const Json middle{(bounds.at("min")[0].get<double>() + bounds.at("max")[0].get<double>()) / 2 + 0.1,
                      (bounds.at("min")[1].get<double>() + bounds.at("max")[1].get<double>()) / 2 + 0.1, 500};
    const Json other = pick({{"origin", middle}, {"kind", "edge"}}).at("data");
    CHECK(other.at("part") == scan);
    CHECK(other.at("body").is_null());
}

TEST_CASE("a preview tells where the size of a feature is pulled")
{
    Worker worker;
    const auto box = execute(worker, "feature.box", {{"size", {20, 10, 5}}}).at("id");
    const auto pulled = [&](const std::string& name, const Json& params) {
        const Json header = ask(worker, {{"id", 1}, {"op", "preview"}, {"name", name}, {"params", params}}).header;
        INFO(header.dump());
        REQUIRE(header.at("ok") == true);
        return header.at("data").at("pulled");
    };
    const auto near = [](const Json& v, double x, double y, double z) {
        return std::abs(v[0].get<double>() - x) + std::abs(v[1].get<double>() - y) + std::abs(v[2].get<double>() - z) <
               1e-6;
    };
    const Json edges = Json::array({{{"point", {4, 0, 5}}}});
    const double half = std::sqrt(0.5);
    Json arrow = pulled("feature.fillet", {{"body", box}, {"edges", edges}, {"radius", 1}});
    CHECK(near(arrow.at("base"), 10, 0, 5)); // the middle of the edge, and into the body
    CHECK(near(arrow.at("way"), 0, half, -half));
    const Json faces = Json::array({{{"point", {4, 3, 5}}}});
    arrow = pulled("feature.press_pull", {{"body", "Body1"}, {"faces", faces}, {"distance", 2}});
    CHECK(near(arrow.at("base"), 4, 3, 5));
    CHECK(near(arrow.at("way"), 0, 0, 1));
    CHECK(near(pulled("feature.shell", {{"body", box}, {"faces", faces}, {"thickness", 1}}).at("way"), 0, 0, -1));
    CHECK(pulled("feature.shell", {{"body", box}, {"thickness", 1}}).is_null());
    CHECK(pulled("feature.sphere", {{"diameter", 1}}).is_null());
    // An edit pulls on the edge that the fillet has rounded away.
    const auto fillet = execute(worker, "feature.fillet", {{"body", box}, {"edges", edges}, {"radius", 1}}).at("id");
    arrow = pulled("feature.edit", {{"id", fillet}, {"params", {{"radius", 2}}}});
    CHECK(near(arrow.at("base"), 10, 0, 5));
}

TEST_CASE("a click names a plane or an axis")
{
    Worker worker;
    const auto box = execute(worker, "feature.box", {{"size", {20, 10, 5}}}).at("id");
    const auto rod =
        execute(worker, "feature.cylinder", {{"center", {40, 0, 0}}, {"diameter", 10}, {"height", 30}}).at("id");
    const auto pick = [&](Json fields) {
        Json request{{"id", 1}, {"op", "pick"}, {"direction", {0, 0, -1}}, {"tolerance", 0.5}};
        request.update(fields);
        return ask(worker, request).header;
    };
    const Json side{{"origin", {40, -50, 15}}, {"direction", {0, 1, 0}}}; // the round face of the rod

    CHECK(pick({{"origin", {4, 3, 50}}, {"kind", "plane"}}).at("data").at("body") == box);
    Json request = side;
    request["kind"] = "plane";
    CHECK(pick(request).at("error").get<std::string>().find("curved") != std::string::npos);
    request["kind"] = "axis";
    Json axis = pick(request).at("data");
    CHECK(axis.at("body") == rod);
    CHECK(std::abs(axis.at("axis").at("direction")[2].get<double>()) == Catch::Approx(1.0));
    CHECK(axis.at("axis").at("origin")[0].get<double>() == Catch::Approx(40.0));
    CHECK(axis.at("on").at("face").at("body") == rod);
    // An edge that is near counts before the face, and flat ground has no axis.
    axis = pick({{"origin", {4, 0.3, 50}}, {"kind", "axis"}}).at("data");
    CHECK(axis.at("on").at("edge") == Json{{"body", box}, {"point", {10.0, 0.0, 5.0}}});
    CHECK(std::abs(axis.at("axis").at("direction")[0].get<double>()) == Catch::Approx(1.0));
    CHECK(pick({{"origin", {10, 5, 50}}, {"kind", "axis"}}).at("ok") == false);

    // Construction geometry is hit where it counts, and nowhere else.
    const auto plane = execute(worker, "feature.plane", {{"base", "XY"}, {"offset", 20}}).at("id");
    const Json above{{"origin", {4, 3, 50}}};
    const auto from = [&](const char* kind) {
        Json ray = above;
        ray["kind"] = kind;
        return pick(ray).at("data");
    };
    CHECK(from("plane").at("plane") == plane);
    CHECK(from("plane").at("body").is_null());
    CHECK(from("target").at("plane") == plane);
    CHECK(from("face").at("body") == box);
    const auto line = execute(worker, "feature.axis", {{"from", {4, 3, 0}}, {"to", {4, 3, 10}}}).at("id");
    CHECK(from("axis").at("axis") == Json{{"feature", line}});
    CHECK(from("face").at("body") == box);
    // While the plane is edited, neither it nor what comes after it can be clicked.
    Json before = above;
    before.update({{"kind", "plane"}, {"before", plane}});
    CHECK(pick(before).at("data").at("body") == box);
    before["kind"] = "axis";
    CHECK(pick(before).at("ok") == false);
}

TEST_CASE("a click says what a sketch can lie on")
{
    Worker worker;
    const auto scan = execute(worker, "document.import", {{"path", kScan}, {"units", "mm"}}).at("id");
    const Json bounds = state(worker).at("bounds");
    const double right = bounds.at("max")[0].get<double>();
    const double middle = (bounds.at("min")[1].get<double>() + bounds.at("max")[1].get<double>()) / 2;
    const double away = right + 500;
    const auto box = execute(worker, "feature.box", {{"corner", {away, 0, 0}}, {"size", {20, 10, 5}}}).at("id");
    const auto rod =
        execute(worker, "feature.cylinder", {{"center", {away + 100, 0, 0}}, {"diameter", 10}, {"height", 30}})
            .at("id");
    const auto pick = [&](const Json& origin, const Json& direction, double tolerance = 0.5) {
        return ask(worker, {{"id", 1},
                            {"op", "pick"},
                            {"kind", "sketch"},
                            {"tolerance", tolerance},
                            {"origin", origin},
                            {"direction", direction}})
            .header;
    };
    const Json down{0, 0, -1};
    Json hit = pick({away + 4, 3, 1000}, down).at("data");
    CHECK(hit.at("body") == box);
    CHECK(hit.at("flat") == true);
    CHECK(hit.at("near") == false);
    hit = pick({away + 100, -50, 15}, {0, 1, 0}).at("data");
    CHECK(hit.at("body") == rod);
    CHECK(hit.at("flat") == false);

    // A scan, and just beside it.
    const double centre = (bounds.at("min")[0].get<double>() + right) / 2;
    hit = pick({centre, middle, 1000}, down).at("data");
    CHECK(hit.at("part") == scan);
    CHECK(hit.at("body").is_null());
    CHECK(hit.at("near") == false);
    hit = pick({right + 2, middle, 1000}, down).at("data");
    CHECK(hit.at("part") == scan);
    CHECK(hit.at("near") == true);
    CHECK(hit.at("point")[0].get<double>() <= right);
    CHECK(pick({right + 2, middle, 1000}, down, 0.1).at("ok") == false);

    execute(worker, "feature.plane", {{"base", "XY"}, {"offset", 500}});
    const auto plane = pick({1, 2, 1000}, down).at("data");
    CHECK(plane.contains("plane"));
}

TEST_CASE("a fin guide clips long section segments at its radius", "[worker]")
{
    TempDir dir;
    const auto path = dir.path / "square.stl";
    std::ofstream(path) << "solid square\n"
                          "facet normal 0 0 1\nouter loop\nvertex -100 -100 0\nvertex 100 -100 0\nvertex 100 100 0\n"
                          "endloop\nendfacet\n"
                          "facet normal 0 0 1\nouter loop\nvertex -100 -100 0\nvertex 100 100 0\nvertex -100 100 0\n"
                          "endloop\nendfacet\nendsolid square\n";
    Worker worker;
    const auto scan = execute(worker, "document.import", {{"path", path.string()}, {"units", "mm"}}).at("id");
    const Json surface{{"part", scan}, {"point", {0, 0, 0}}, {"across", true}};
    const auto id = execute(worker, "sketch.create", {{"surface", surface}}).at("id");
    const Json lines = ask(worker, {{"id", 1}, {"op", "sketch"}, {"sketch", id}}).header.at("data").at("surface");
    REQUIRE(lines.size() == 1);
    const auto& line = lines.front();
    REQUIRE(line.size() >= 2);
    const double radius = 0.3 * std::hypot(200.0, 200.0);
    const double first = line.front()[1], last = line.back()[1];
    CHECK(std::abs(std::abs(first - last) - 2 * radius) < 1e-6);
}

TEST_CASE("a sketch across a scan comes with the line of the scan")
{
    Worker worker;
    const auto scan = execute(worker, "document.import", {{"path", kScan}, {"units", "mm"}}).at("id");
    const Json hit =
        ask(worker,
            {{"id", 1}, {"op", "pick"}, {"kind", "sketch"}, {"origin", {1, 2, 1000}}, {"direction", {0, 0, -1}}})
            .header.at("data");
    const auto shown = [&](Json surface) {
        surface.update({{"part", scan}, {"point", hit.at("point")}});
        const auto id = execute(worker, "sketch.create", {{"surface", surface}}).at("id");
        return ask(worker, {{"id", 1}, {"op", "sketch"}, {"sketch", id}}).header.at("data");
    };
    CHECK(shown(Json::object()).at("surface").empty());
    const Json lines = shown({{"across", true}}).at("surface");
    REQUIRE_FALSE(lines.empty());
    CHECK(shown({{"across", true}}).at("over").at("part") == scan);
    // The origin is the point that was clicked, so a line goes through it.
    double nearest = 1e9;
    for (const Json& line : lines)
        for (std::size_t i = 0; i + 1 < line.size(); ++i) {
            const double ax = line[i][0], ay = line[i][1], bx = line[i + 1][0], by = line[i + 1][1];
            const double length = std::hypot(bx - ax, by - ay);
            const double t =
                std::clamp(-(ax * (bx - ax) + ay * (by - ay)) / std::max(length * length, 1e-12), 0.0, 1.0);
            nearest = std::min(nearest, std::hypot(ax + t * (bx - ax), ay + t * (by - ay)));
        }
    CHECK(nearest < 0.05);

    // Nothing is left of it when the scan is gone.
    const auto id =
        execute(worker, "sketch.create", {{"surface", {{"part", scan}, {"point", hit.at("point")}, {"across", true}}}})
            .at("id");
    execute(worker, "part.remove", {{"id", scan}});
    CHECK(ask(worker, {{"id", 1}, {"op", "sketch"}, {"sketch", id}}).header.at("data").at("surface").empty());
}

TEST_CASE("the state lists the user parameters with their values")
{
    Worker worker;
    CHECK(state(worker).at("timeline").at("parameters").empty());
    execute(worker, "parameter.set", {{"name", "width"}, {"expression", "2 cm"}, {"comment", "of the box"}});
    execute(worker, "parameter.set", {{"name", "half"}, {"expression", "width / 2"}});
    execute(worker, "feature.box", {{"size", {"width", "half", 5}}});
    Json list = state(worker).at("timeline").at("parameters");
    CHECK(list.at(0) == Json{{"name", "width"}, {"expression", "2 cm"}, {"comment", "of the box"}, {"value", 20.0}});
    CHECK(list.at(1).at("value") == 10.0);
    execute(worker, "parameter.remove", {{"name", "width"}});
    list = state(worker).at("timeline").at("parameters");
    REQUIRE(list.size() == 1);
    CHECK_FALSE(list.at(0).contains("value"));
    CHECK(list.at(0).at("error").get<std::string>().find("width") != std::string::npos);
    CHECK(state(worker).at("timeline").at("features")[0].at("status") == "error");
}

TEST_CASE("a sketch comes with its plane, curves and profiles")
{
    Worker worker;
    Json curves = Json::array();
    curves.push_back({{"type", "rectangle"}, {"corner", {0, 0}}, {"width", 20}, {"height", 10}});
    curves.push_back({{"type", "circle"}, {"center", {5, 5}}, {"radius", 2}});
    const auto id = execute(worker, "sketch.create", {{"plane", "XZ"}, {"curves", curves}}).at("id");
    const Frame shown = ask(worker, {{"id", 1}, {"op", "sketch"}, {"sketch", id}});
    REQUIRE(shown.header.at("ok") == true);
    const Json data = shown.header.at("data");
    CHECK(data.at("plane").at("normal") == Json{0.0, -1.0, 0.0});
    CHECK(data.at("plane").at("yDir") == Json{0.0, 0.0, 1.0});
    CHECK(data.at("curves").size() == 5);
    CHECK(data.at("onFace") == false);
    CHECK(data.at("surface").empty());
    CHECK(data.at("over").is_null());
    REQUIRE(data.at("profiles").size() == 2);
    std::size_t at = 0;
    double area = 0.0;
    for (const Json& profile : data.at("profiles")) {
        const auto size = profile.at("positionBytes").get<std::size_t>() + profile.at("indexBytes").get<std::size_t>();
        CHECK_FALSE(decode(profile, shown.payload.substr(at, size)).indices.empty());
        at += size;
        area += profile.at("area").get<double>();
    }
    CHECK(at == shown.payload.size());
    CHECK(area == Catch::Approx(200.0));
    CHECK(ask(worker, {{"id", 1}, {"op", "sketch"}, {"sketch", 99}}).header.at("ok") == false);
}

TEST_CASE("a change of a sketch is tried and leaves nothing behind")
{
    Worker worker;
    const Json square{{"type", "rectangle"}, {"corner", {0, 0}}, {"width", 20}, {"height", 10}};
    const auto id = execute(worker, "sketch.create", {{"plane", "XY"}, {"curves", Json::array({square})}}).at("id");
    const auto show = [&] { return ask(worker, {{"id", 1}, {"op", "sketch"}, {"sketch", id}}).header.at("data"); };
    const auto attempt = [&](const std::string& name, Json params) {
        params["sketch"] = id;
        return ask(worker, {{"id", 1}, {"op", "trySketch"}, {"name", name}, {"params", params}}).header;
    };
    const Json length{{"type", "length"}, {"curve", 0}, {"value", "2 * 15 mm"}};
    execute(worker, "sketch.add_constraints", {{"sketch", id}, {"constraints", Json::array({length})}});
    const Json before = show();
    REQUIRE(before.at("constraints").size() == 1);
    CHECK(before.at("constraints")[0].at("index") == 0);
    CHECK(before.at("constraints")[0].at("resolved") == 30.0);
    const Json document = state(worker);

    // The right side follows its corner; the length of the bottom holds, so the left side does too.
    const Json corner{{"curve", 0}, {"point", "end"}};
    const Json moved = attempt("sketch.move_point", {{"point", corner}, {"to", {50, 5}}});
    REQUIRE(moved.at("ok") == true);
    const auto bottom = moved.at("data").at("curves")[0].at("points").get<std::vector<std::array<double, 2>>>();
    REQUIRE(bottom.size() == 2);
    CHECK(bottom[0][0] == Catch::Approx(20.0));
    CHECK(bottom[0][1] == Catch::Approx(5.0));
    CHECK(bottom[1][0] == Catch::Approx(50.0));
    CHECK(moved.at("data").at("degreesOfFreedom") == before.at("degreesOfFreedom"));

    const Json other{{"type", "length"}, {"curve", 2}, {"value", 12}};
    const Json refused = attempt("sketch.add_constraints", {{"constraints", Json::array({other})}});
    CHECK(refused.at("ok") == false);
    CHECK_FALSE(refused.at("error").get<std::string>().empty());

    CHECK(show() == before);
    CHECK(state(worker) == document);
    for (const char* name : {"sketch.curves", "sketch.create", "part.remove", "nothing"})
        CHECK(attempt(name, Json::object()).at("ok") == false);
}

TEST_CASE("editing a sketch rolls the timeline back and a save does not store that")
{
    Worker worker;
    const Json square{{"type", "rectangle"}, {"corner", {0, 0}}, {"width", 10}, {"height", 10}};
    const auto sketch = execute(worker, "sketch.create", {{"plane", "XY"}, {"curves", Json::array({square})}}).at("id");
    execute(worker, "feature.extrude", {{"sketch", sketch}, {"distance", 5}});
    execute(worker, "sketch.begin_edit", {{"id", sketch}});
    Json timeline = state(worker).at("timeline");
    CHECK(timeline.at("editing") == sketch);
    CHECK(timeline.at("marker") == 1);
    CHECK(timeline.at("savedMarker") == 2);
    execute(worker, "sketch.end_edit");
    timeline = state(worker).at("timeline");
    CHECK(timeline.at("editing").is_null());
    CHECK(timeline.at("marker") == 2);
}

TEST_CASE("a modelling click goes through sketches")
{
    Worker worker;
    const auto box = execute(worker, "feature.box", {{"size", {20, 10, 5}}}).at("id");
    const Json square{{"type", "rectangle"}, {"corner", {0, 0}}, {"width", 20}, {"height", 10}};
    execute(worker, "sketch.create", {{"plane", "XY"}, {"offset", 20}, {"curves", Json::array({square})}});
    const auto found =
        ask(worker, {{"id", 1}, {"op", "pick"}, {"origin", {4, 3, 50}}, {"direction", {0, 0, -1}}, {"kind", "face"}});
    REQUIRE(found.header.at("ok") == true);
    CHECK(found.header.at("data").at("body") == box);
    CHECK(found.header.at("data").at("point") == Json{4.0, 3.0, 5.0});
}

TEST_CASE("Editing a shell picks the opening on the original body", "[worker]")
{
    Worker worker;
    const auto box = execute(worker, "feature.box", {{"size", {20, 10, 5}}}).at("id");
    const Json top{{"point", {10, 5, 5}}};
    const auto shell =
        execute(worker, "feature.shell", {{"body", box}, {"faces", Json::array({top})}, {"thickness", 1}}).at("id");
    const auto before = state(worker);
    Json ray{{"id", 1},
             {"op", "pick"},
             {"origin", {10, 5, 50}},
             {"direction", {0, 0, -1}},
             {"kind", "face"},
             {"among", Json::array({top})}};
    const auto inside = ask(worker, ray).header.at("data");
    CHECK(inside.at("point").at(2).get<double>() == Catch::Approx(1.0));
    ray["before"] = shell;
    const auto edited = ask(worker, ray).header.at("data");
    CHECK(edited.at("body") == box);
    CHECK(edited.at("point") == top.at("point"));
    CHECK(edited.at("same") == Json::array({0}));
    // The historical mesh cannot replace the live one.
    ray.erase("before");
    CHECK(ask(worker, ray).header.at("data") == inside);
    CHECK(state(worker) == before);
}

TEST_CASE("Automatic section picks skip hidden vertices and edges but keep visible snaps", "[worker]")
{
    Worker worker;
    execute(worker, "feature.box", {{"size", {10, 4, 2}}});
    const Json section{{"origin", {0, 0, 1.9}}, {"normal", {0, 0, 1}}};
    const auto kind = [&](double x, double z, const Json& cut) {
        const Json ray{{"origin", {x, -10, z}}, {"direction", {0, 1, 0}}, {"tolerance", 0.4}};
        const auto answer =
            ask(worker, {{"id", 1}, {"op", "measure"}, {"picks", Json::array({ray})}, {"section", cut}}).header;
        return answer.at("data").at("a").at("kind").get<std::string>();
    };
    CHECK(kind(0.1, 1.8, nullptr) == "vertex");
    CHECK(kind(0.1, 1.8, section) == "edge"); // the upright edge is still under the cursor
    CHECK(kind(5, 1.8, nullptr) == "edge");
    CHECK(kind(5, 1.8, section) == "face");
    CHECK(kind(0.1, 0.1, section) == "vertex");
    CHECK(kind(5, 0.1, section) == "edge");
    // Measuring to the visible bottom edge must use the near upright edge, not the hidden corner.
    const Json near{{"origin", {0.1, -10, 1.8}}, {"direction", {0, 1, 0}}, {"tolerance", 0.4}};
    const Json low{{"origin", {5, -10, 0.1}}, {"direction", {0, 1, 0}}, {"tolerance", 0.4}};
    execute(worker, "inspect.add_dimension",
            {{"picks", Json::array({near, low})}, {"section", section}, {"show", "distance"}});
    const auto kept = state(worker).at("dimensions").at(0);
    CHECK(kept.at("value").get<double>() == Catch::Approx(0.0).margin(1e-8));
}

TEST_CASE("A section face thickness and its saved dimension start under the cursor", "[worker]")
{
    Worker worker;
    execute(worker, "feature.box", {{"size", {10, 4, 2}}});
    const Json section{{"origin", {0, 0, 1.9}}, {"normal", {0, 0, 1}}};
    const Json ray{{"origin", {3, -10, 1.5}}, {"direction", {0, 1, 0}}, {"tolerance", 0.1}};
    const Json picks = Json::array({ray});
    const auto hit =
        ask(worker, {{"id", 1}, {"op", "measure"}, {"picks", picks}, {"section", section}}).header.at("data");
    REQUIRE(hit.at("a").at("kind") == "face");
    const auto checkEndpoints = [](const Json& result) {
        CHECK(result.at("pointA") == Json::array({3, 0, 1.5}));
        CHECK(result.at("pointB") == Json::array({3, 4, 1.5}));
    };
    checkEndpoints(hit.at("thickness"));
    execute(worker, "inspect.add_dimension", {{"picks", picks}, {"section", section}, {"show", "thickness"}});
    checkEndpoints(state(worker).at("dimensions").at(0));
}

TEST_CASE("a preview leaves nothing behind when the history is full", "[worker]")
{
    Worker worker;
    const auto box = execute(worker, "feature.box", {{"size", {20, 10, 5}}}).at("id");
    const auto part = state(worker).at("parts")[0].at("id");
    const Json square{{"type", "rectangle"}, {"corner", {40, 0}}, {"width", 10}, {"height", 10}};
    const auto sketch =
        execute(worker, "sketch.create", {{"plane", "XY"}, {"curves", Json::array({square})}}).at("id");
    // One more step than the history keeps, so it is full whatever its limit is.
    std::size_t kept = 0;
    for (int i = 0; i < 5000; ++i) {
        execute(worker, "part.rename", {{"id", part}, {"name", "Name " + std::to_string(i)}});
        const std::size_t now = worker.session().undoStack().position();
        if (now == kept)
            break;
        kept = now;
    }
    const Json before = state(worker);
    const Json curves = ask(worker, {{"id", 1}, {"op", "sketch"}, {"sketch", sketch}}).header.at("data");

    // A cancelled edit: its dimension must not stay in the project.
    const Frame edited = ask(worker, {{"id", 1},
                                      {"op", "preview"},
                                      {"name", "feature.edit"},
                                      {"params", {{"id", box}, {"params", {{"size", {30, 10, 5}}}}}}});
    INFO(edited.header.dump());
    REQUIRE(edited.header.at("ok") == true);
    CHECK(state(worker) == before);

    // A cancelled new feature.
    for (const double radius : {1.0, 0.5}) {
        const Frame shown = ask(worker, {{"id", 1},
                                         {"op", "preview"},
                                         {"name", "feature.fillet"},
                                         {"params", {{"body", box}, {"edges", {0}}, {"radius", radius}}}});
        INFO(shown.header.dump());
        REQUIRE(shown.header.at("ok") == true);
        CHECK(state(worker) == before);
    }

    // A step of a drag in a sketch.
    const Json line{{"type", "line"}, {"start", {60, 0}}, {"end", {70, 0}}};
    const Frame tried = ask(worker, {{"id", 1},
                                     {"op", "trySketch"},
                                     {"name", "sketch.add_curves"},
                                     {"params", {{"sketch", sketch}, {"curves", Json::array({line})}}}});
    INFO(tried.header.dump());
    REQUIRE(tried.header.at("ok") == true);
    CHECK(state(worker) == before);
    CHECK(ask(worker, {{"id", 1}, {"op", "sketch"}, {"sketch", sketch}}).header.at("data") == curves);
    CHECK(worker.session().design().features().size() == 2);
    CHECK(worker.session().undoStack().position() == kept);
}

TEST_CASE("fits of large areas do not outgrow an answer", "[worker]")
{
    Worker worker;
    auto design = worker.session().design().state();
    for (std::uint64_t id = 1; id <= 6; ++id) {
        std::vector<std::uint32_t> triangles(200'000); // the most that one smooth surface may have
        std::iota(triangles.begin(), triangles.end(), 2'000'000U);
        aerocad::cad::Feature fit;
        fit.id = id;
        fit.type = "fit_selection";
        fit.name = "FitSurface" + std::to_string(id);
        fit.params = {{"id", 1}, {"tolerance", 0.25}, {"triangles", triangles}};
        fit.suppressed = true; // nothing is computed here
        design.features.push_back(std::move(fit));
    }
    design.marker = design.features.size();
    design.nextId = 7;
    worker.session().design().restore(std::move(design));

    // Commands of the timeline answer with the features as well.
    const Frame moved = ask(
        worker, {{"id", 1}, {"op", "execute"}, {"name", "timeline.set_marker"}, {"params", {{"position", 5}}}});
    REQUIRE(moved.header.at("ok") == true);
    CHECK(moved.header.dump().size() < 60'000);

    const Frame answer = ask(worker, {{"id", 1}, {"op", "state"}});
    REQUIRE(answer.header.at("ok") == true);
    const Json& features = answer.header.at("data").at("timeline").at("features");
    REQUIRE(features.size() == 6);
    CHECK_FALSE(features[0].at("params").contains("triangles"));
    REQUIRE(answer.header.dump().size() < 60'000); // also fits into the pipe below
    Pipe out;
    CHECK_NOTHROW(aerocad::worker::writeFrame(out.fd[1], answer));

    // The fits themselves keep their region.
    CHECK(worker.session().design().features()[0].params.at("triangles").size() == 200'000);
}

TEST_CASE("a new body does not take the name of something that was cancelled or undone", "[worker]")
{
    Worker fresh;
    execute(fresh, "feature.box", {{"size", {5, 5, 5}}});
    const Json expected = state(fresh).at("parts")[0].at("name");

    Worker cancelled;
    const Frame shown = ask(cancelled, {{"id", 1},
                                        {"op", "preview"},
                                        {"name", "feature.plane"},
                                        {"params", {{"base", "XY"}, {"offset", 10}}}});
    INFO(shown.header.dump());
    REQUIRE(shown.header.at("ok") == true);
    execute(cancelled, "feature.box", {{"size", {5, 5, 5}}});
    CHECK(state(cancelled).at("parts")[0].at("name") == expected);

    const TempDir dir;
    const std::string file = (dir.path / "undone.aerocad").string();
    Worker undone;
    const Json square{{"type", "rectangle"}, {"corner", {0, 0}}, {"width", 10}, {"height", 10}};
    execute(undone, "sketch.create", {{"plane", "XY"}, {"curves", Json::array({square})}});
    execute(undone, "edit.undo");
    execute(undone, "project.save", {{"path", file}});
    execute(undone, "feature.box", {{"size", {5, 5, 5}}});
    CHECK(state(undone).at("parts")[0].at("name") == expected);

    // Nor after the project was saved and opened in between.
    Worker reopened;
    execute(reopened, "project.open", {{"path", file}});
    execute(reopened, "feature.box", {{"size", {5, 5, 5}}});
    CHECK(state(reopened).at("parts")[0].at("name") == expected);

    // A name that the user gave still comes back with its part.
    const auto part = state(undone).at("parts")[0].at("id");
    execute(undone, "part.rename", {{"id", part}, {"name", "Splitter"}});
    execute(undone, "edit.undo");
    execute(undone, "edit.undo");
    execute(undone, "edit.redo");
    execute(undone, "edit.redo");
    CHECK(state(undone).at("parts")[0].at("name") == "Splitter");
}

TEST_CASE("an error that is no std::exception fails the request, not the worker", "[worker]")
{
    // Open CASCADE failures do not derive from std::exception. The listener runs outside the handler
    // of the registry, like the worker's own calls of the kernel.
    struct KernelLike {};
    Worker worker;
    execute(worker, "feature.box", {{"size", {20, 10, 5}}});
    const Json before = state(worker);
    worker.session().registry().setListener(
        [](const auto&, const auto&, const auto&) { throw KernelLike{}; });
    Frame answer;
    REQUIRE_NOTHROW(answer = ask(worker, {{"id", 9}, {"op", "state"}}));
    CHECK(answer.header.at("ok") == false);
    CHECK(answer.header.at("id") == 9);
    CHECK_FALSE(answer.header.at("error").get<std::string>().empty());
    worker.session().registry().setListener({});
    CHECK(state(worker) == before);
}

TEST_CASE("A dimension kept in a section view stays on its faces in another variant", "[worker]")
{
    Worker worker;
    const Json square = Json::array({{{"type", "rectangle"}, {"corner", {-10, -10}}, {"width", 20}, {"height", 20}}});
    const auto sketch = execute(worker, "sketch.create", {{"plane", "XY"}, {"curves", square}}).at("id").get<std::uint64_t>();
    execute(worker, "feature.extrude", {{"sketch", sketch}, {"distance", 10}});
    const Json top{{"origin", {0, 0, 500}}, {"direction", {0, 0, -1}}, {"tolerance", 0.1}};
    const Json bottom{{"origin", {0, 0, -500}}, {"direction", {0, 0, 1}}, {"tolerance", 0.1}};
    const Json section{{"origin", {5, 0, 0}}, {"normal", {1, 0, 0}}};
    execute(worker, "inspect.add_dimension",
            {{"picks", Json::array({top, bottom})}, {"section", section}, {"show", "distance"}});
    CHECK(state(worker).at("dimensions").at(0).at("value").get<double>() == Catch::Approx(10));

    // An L shape: the same height, but two more side faces. The clicked point is still on it.
    execute(worker, "variant.create");
    const std::vector<std::array<int, 2>> corners{{-10, -10}, {10, -10}, {10, 10}, {2, 10}, {2, 4}, {-10, 4}};
    Json outline = Json::array();
    for (std::size_t i = 0; i < corners.size(); ++i)
        outline.push_back({{"type", "line"}, {"start", corners[i]}, {"end", corners[(i + 1) % corners.size()]}});
    execute(worker, "feature.edit", {{"id", sketch}, {"params", {{"curves", outline}}}});
    const Json after = state(worker).at("dimensions").at(0);
    INFO(after.dump());
    REQUIRE(after.contains("value"));
    CHECK(after.at("value").get<double>() == Catch::Approx(10));
    execute(worker, "variant.toggle");
    CHECK(state(worker).at("dimensions").at(0).at("value").get<double>() == Catch::Approx(10));
}

TEST_CASE("A fit is not added to another variant than the one it was started in", "[worker]")
{
    Worker worker;
    const auto scan = execute(worker, "document.import", {{"path", kScan}}).at("id").get<std::uint64_t>();
    const Json flat{{"eye", {0, 0, 500}}, {"forward", {0, 0, -1}}, {"up", {0, 1, 0}}, {"fov", 40},
                    {"aspect", 1},        {"orthographic", true},  {"height", 200}};
    execute(worker, "selection.brush", {{"view", flat}, {"path", {{0.5, 0.5}}}, {"radius", 15}});
    execute(worker, "variant.create");
    const auto send = [&](Json header) { return ask(worker, std::move(header)).header; };
    REQUIRE(send({{"op", "begin"}, {"name", "surface.fit_selection"},
                  {"params", {{"id", scan}, {"tolerance", 0.5}}}}).at("ok") == true);
    execute(worker, "edit.undo"); // back in A, B is gone
    bool running = true;
    for (int i = 0; i < 6000 && running; ++i) {
        running = send({{"op", "poll"}}).at("data").at("running").get<bool>();
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    REQUIRE_FALSE(running);
    const Json finished = send({{"op", "finish"}});
    CHECK(finished.at("ok") == false);
    CHECK(finished.value("error", "").find("variant") != std::string::npos);
    CHECK(state(worker).at("timeline").at("features").empty());
    execute(worker, "edit.redo"); // the duplicate can still be brought back
    CHECK(state(worker).at("variants").at("items").size() == 2);
}

TEST_CASE("An export is checked beside other requests and can be cancelled", "[worker]")
{
    Worker worker;
    execute(worker, "feature.sphere", {{"diameter", 60}});
    const Json before = state(worker);
    const auto part = before.at("parts")[0].at("id");
    const auto send = [&](Json header) { return ask(worker, std::move(header)).header; };
    const auto ended = [&] {
        for (int i = 0; i < 6000; ++i) {
            const Json now = send({{"op", "poll"}}).at("data");
            if (!now.at("running").get<bool>())
                return now;
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        FAIL("The check does not end");
        return Json();
    };
    const Json order{{"op", "begin"}, {"name", "document.export_check"}, {"params", {{"ids", {part}}, {"format", "stl"}}}};
    REQUIRE(send(order).at("ok") == true);
    CHECK(state(worker) == before); // answered meanwhile
    CHECK(send(order).at("ok") == false);
    const Json last = ended();
    CHECK(last.at("total") == 100);
    CHECK(last.at("text").get<std::string>().find("Checking") != std::string::npos);
    const Json report = send({{"op", "finish"}});
    REQUIRE(report.at("ok") == true);
    CHECK(report.at("data").at("parts")[0].at("watertight") == true);
    CHECK(state(worker) == before);

    REQUIRE(send(order).at("ok") == true);
    CHECK(send({{"op", "cancel"}}).at("ok") == true);
    ended();
    CHECK(send({{"op", "finish"}}).value("error", "") == "Cancelled");
    // What cannot be checked is refused before a thread is started.
    CHECK(send({{"op", "begin"}, {"name", "document.export_check"}, {"params", {{"ids", {999}}}}}).at("ok") == false);
    CHECK(send({{"op", "poll"}}).at("ok") == false);
}
