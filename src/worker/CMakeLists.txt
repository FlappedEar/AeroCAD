# SPDX-License-Identifier: GPL-3.0-or-later
# aerocad-worker: one project session kept alive for the web gateway (docs/web/worker.md).
if(NOT WIN32)
    add_library(aerocad_worker_lib STATIC Frame.cpp MeshBuffer.cpp Worker.cpp)
    add_library(AeroCAD::worker ALIAS aerocad_worker_lib)
    target_include_directories(aerocad_worker_lib PUBLIC ${CMAKE_CURRENT_SOURCE_DIR})
    target_link_libraries(aerocad_worker_lib
        PUBLIC AeroCAD::commands
        PRIVATE AeroCAD::project AeroCAD::cfd AeroCAD::buildinfo meshoptimizer)
    aerocad_set_warnings(aerocad_worker_lib)

    add_executable(aerocad_worker main.cpp)
    set_target_properties(aerocad_worker PROPERTIES OUTPUT_NAME aerocad-worker)
    target_link_libraries(aerocad_worker PRIVATE AeroCAD::worker)
    aerocad_set_warnings(aerocad_worker)
endif()
