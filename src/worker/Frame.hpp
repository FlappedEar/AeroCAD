// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <nlohmann/json.hpp>

#include <cstdint>
#include <stdexcept>
#include <string>

namespace aerocad::worker {

/// One message on the private pipe between the gateway and a worker:
///
///   uint32 header size | uint64 payload size | header (UTF-8 JSON object) | payload
///
/// Integers are little-endian. The payload carries binary mesh buffers; it is empty in
/// every request.
struct Frame {
    nlohmann::json header = nlohmann::json::object();
    std::string payload;
};

inline constexpr std::uint32_t kMaxHeaderBytes = 8U * 1024U * 1024U;

/// The stream cannot be used any more: truncated, or not speaking this protocol.
class FrameError : public std::runtime_error {
public:
    using std::runtime_error::runtime_error;
};

/// The frame was read completely but its header is not a JSON object. The next frame can be read.
class HeaderError : public std::runtime_error {
public:
    using std::runtime_error::runtime_error;
};

/// Reads one request. Returns false at a clean end of the stream (the gateway closed it).
[[nodiscard]] bool readRequest(int fd, Frame& frame);
void writeFrame(int fd, const Frame& frame);

} // namespace aerocad::worker
