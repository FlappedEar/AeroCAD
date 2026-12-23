// SPDX-License-Identifier: GPL-3.0-or-later
// aerocad-worker: one project session for the web gateway, driven over stdin / stdout with
// the frames of Frame.hpp. The process ends when the gateway closes stdin.
#include "Worker.hpp"

#include <csignal>
#include <iostream>
#include <string>
#include <unistd.h>

int main(int argc, char** argv)
{
    if (argc == 2 && std::string(argv[1]) == "--version") {
        std::cout << aerocad::worker::Worker::identity().dump() << "\n";
        return 0;
    }
    if (argc != 1) {
        std::cerr << "usage: aerocad-worker [--version]\n";
        return 2;
    }
    std::signal(SIGPIPE, SIG_IGN);
    // The modelling kernel prints messages to stdout. Keep the pipe for frames only.
    const int out = ::dup(STDOUT_FILENO);
    if (out < 0 || ::dup2(STDERR_FILENO, STDOUT_FILENO) < 0) {
        std::cerr << "aerocad-worker: cannot set up the pipe\n";
        return 1;
    }
    try {
        return aerocad::worker::serve(STDIN_FILENO, out);
    } catch (const std::exception& e) {
        std::cerr << "aerocad-worker: " << e.what() << "\n";
        return 1;
    }
}
