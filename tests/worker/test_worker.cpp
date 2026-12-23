// SPDX-License-Identifier: GPL-3.0-or-later
#include "Frame.hpp"
#include "MeshBuffer.hpp"
#include "Worker.hpp"

#include <catch2/catch_approx.hpp>
#include <catch2/catch_test_macros.hpp>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <limits>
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

Json state(Worker& worker) { return ask(worker, {{"id", 2}, {"op", "state"}}).header.at("data"); }

struct TempDir {
    fs::path path = fs::temp_directory_path() /
                    ("aerocad-worker-" + std::to_string(::getpid()) + "-" +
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

std::string raw(const std::string& header) { return raw(static_cast<std::uint32_t>(header.size()), 0, header); }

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
    for (const char* name : {"simulation.run", "simulation.refine", "simulation.cancel", "simulation.environment",
                             "simulation.propose_run", "simulation.set_engine", "simulation.install_engine",
                             "simulation.delete"}) {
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
        CHECK(followed(50));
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
    REQUIRE(r.payload.size() == vertices * 12 + triangles * 12);

    std::vector<float> xyz(vertices * 3);
    std::memcpy(xyz.data(), r.payload.data(), vertices * 12);
    std::vector<std::uint32_t> index(triangles * 3);
    std::memcpy(index.data(), r.payload.data() + vertices * 12, triangles * 12);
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
