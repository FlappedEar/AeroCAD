// SPDX-License-Identifier: GPL-3.0-or-later
#include "Frame.hpp"

#include <array>
#include <cerrno>
#include <cstddef>
#include <cstring>
#include <unistd.h>

namespace aerocad::worker {

namespace {

constexpr std::size_t kPrefixBytes = 12;

/// Reads up to `size` bytes; fewer only at the end of the stream.
std::size_t readFully(int fd, char* out, std::size_t size)
{
    std::size_t done = 0;
    while (done < size) {
        const ssize_t n = ::read(fd, out + done, size - done);
        if (n < 0 && errno == EINTR)
            continue;
        if (n < 0)
            throw FrameError(std::string("Cannot read from the gateway: ") + std::strerror(errno));
        if (n == 0)
            break;
        done += static_cast<std::size_t>(n);
    }
    return done;
}

void writeFully(int fd, const char* data, std::size_t size)
{
    std::size_t done = 0;
    while (done < size) {
        const ssize_t n = ::write(fd, data + done, size - done);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            throw FrameError(std::string("Cannot write to the gateway: ") + std::strerror(errno));
        done += static_cast<std::size_t>(n);
    }
}

std::uint64_t littleEndian(const unsigned char* bytes, std::size_t count)
{
    std::uint64_t value = 0;
    for (std::size_t i = 0; i < count; ++i)
        value |= static_cast<std::uint64_t>(bytes[i]) << (8U * i);
    return value;
}

void putLittleEndian(char* out, std::uint64_t value, std::size_t count)
{
    for (std::size_t i = 0; i < count; ++i)
        out[i] = static_cast<char>((value >> (8U * i)) & 0xFFU);
}

} // namespace

bool readRequest(int fd, Frame& frame)
{
    std::array<char, kPrefixBytes> prefix{};
    const std::size_t got = readFully(fd, prefix.data(), prefix.size());
    if (got == 0)
        return false;
    if (got < prefix.size())
        throw FrameError("Truncated frame");
    const auto* bytes = reinterpret_cast<const unsigned char*>(prefix.data());
    const std::uint64_t headerSize = littleEndian(bytes, 4);
    const std::uint64_t payloadSize = littleEndian(bytes + 4, 8);
    // Nothing after such a prefix can be trusted to be a frame boundary.
    if (headerSize > kMaxHeaderBytes)
        throw FrameError("Frame header too large");
    if (payloadSize != 0)
        throw FrameError("Requests carry no payload");
    std::string header(static_cast<std::size_t>(headerSize), '\0');
    if (readFully(fd, header.data(), header.size()) < header.size())
        throw FrameError("Truncated frame");
    frame.payload.clear();
    frame.header = nlohmann::json::parse(header, nullptr, false);
    if (!frame.header.is_object())
        throw HeaderError("The request is not a JSON object");
    return true;
}

void writeFrame(int fd, const Frame& frame)
{
    // Names read from model files can hold invalid UTF-8; replace it instead of throwing.
    const std::string header = frame.header.dump(-1, ' ', false, nlohmann::json::error_handler_t::replace);
    if (header.size() > kMaxHeaderBytes)
        throw FrameError("Response header too large");
    std::array<char, kPrefixBytes> prefix{};
    putLittleEndian(prefix.data(), header.size(), 4);
    putLittleEndian(prefix.data() + 4, frame.payload.size(), 8);
    writeFully(fd, prefix.data(), prefix.size());
    writeFully(fd, header.data(), header.size());
    writeFully(fd, frame.payload.data(), frame.payload.size());
}

} // namespace aerocad::worker
