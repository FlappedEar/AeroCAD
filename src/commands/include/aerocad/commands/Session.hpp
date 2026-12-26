// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include "aerocad/commands/CommandRegistry.hpp"
#include "aerocad/commands/ExportCache.hpp"
#include "aerocad/commands/Inspect.hpp"
#include "aerocad/commands/Project.hpp"
#include "aerocad/commands/FitStage.hpp"
#include "aerocad/commands/ImportStage.hpp"

#include <memory>
#include <optional>

namespace aerocad::commands {

/// Registers the built-in commands (document.*, part.*, edit.*, commands.list).
void registerBuiltinCommands(CommandRegistry& registry);

/// Registers the commands that give an AI agent context (project.get_context,
/// geometry.measure).
void registerAgentCommands(CommandRegistry& registry);
/// Registers the CAD commands (sketch.*, feature.*, timeline.*, parameter.*, body.*).
void registerDesignCommands(CommandRegistry& registry);

/// Registers the Inspect commands (inspect.*: measure, clearance, section, heat maps).
void registerInspectCommands(CommandRegistry& registry);
/// Registers the project commands (project.* save / open / new, variant.* A/B variants).
void registerProjectCommands(CommandRegistry& registry);
/// Registers the scan commands (mesh.*, part.align, part.calibrate, part.transform, ...).
void registerScanCommands(CommandRegistry& registry);
/// Registers the wind tunnel commands (simulation.*).
void registerSimulationCommands(CommandRegistry& registry, bool webWorker = false);
/// Declares the effects (files, processes, network, undo) of the registered commands that
/// do more than read or change the document. Call after registering them.
void declareCommandEffects(CommandRegistry& registry);

/// One open project with its command registry: the single entry point used by the UI
/// and (later) the MCP server.
class Session {
public:
    /// What a new session does with unfinished simulation runs on a remote engine.
    enum class RemoteRuns {
        Follow, ///< Take them over: starts a process per run and writes its log.
        Leave,  ///< Only read them, for a host that must not start processes.
    };
    explicit Session(RemoteRuns remoteRuns = RemoteRuns::Follow);
    ~Session();
    Session(const Session&) = delete;
    Session& operator=(const Session&) = delete;

    /// Runs a command. A document-changing command first ends an active preview.
    CommandResult execute(std::string_view name, const Json& params = Json::object());

    /// Plans a command that supports running on a worker thread (CommandRegistry::addPlanned)
    /// for `params` as they are now: the work, or the failure execute() would have reported.
    /// Everything that reads the document happens here, on the calling thread (CAD-30).
    [[nodiscard]] std::variant<BackgroundWork, CommandResult> plan(std::string_view name,
                                                                   const Json& params = Json::object());

    /// Runs a document-changing command as a temporary preview (feature dialogs). The
    /// previous preview is undone first. The preview never touches the history the user
    /// sees: ending it undoes the change and restores the undo/redo stack as it was before
    /// the first preview, redo entries included.
    CommandResult preview(std::string_view name, const Json& params = Json::object());
    /// Ends the preview, if any. Returns true if one was active.
    bool cancelPreview();
    [[nodiscard]] bool previewActive() const { return m_previewBase.has_value(); }

    [[nodiscard]] model::Document& document() { return m_document; }
    [[nodiscard]] const model::Document& document() const { return m_document; }
    [[nodiscard]] model::UndoStack& undoStack() { return m_undoStack; }
    [[nodiscard]] const model::UndoStack& undoStack() const { return m_undoStack; }
    [[nodiscard]] cad::Design& design() { return m_design; }
    [[nodiscard]] const cad::Design& design() const { return m_design; }
    [[nodiscard]] InspectState& inspect() { return m_inspect; }
    [[nodiscard]] const InspectState& inspect() const { return m_inspect; }
    [[nodiscard]] ProjectState& project() { return m_project; }
    [[nodiscard]] const ProjectState& project() const { return m_project; }
    /// Simulation runs; stored in cfd::RunManager::defaultRoot().
    [[nodiscard]] cfd::RunManager& simulations() { return *m_simulations; }
    [[nodiscard]] CommandRegistry& registry() { return m_registry; }
    [[nodiscard]] const CommandRegistry& registry() const { return m_registry; }
    /// Files parsed ahead of time for document.import (see ImportStage).
    [[nodiscard]] ImportStage& importStage() { return m_importStage; }
    /// Surface fits computed ahead of time for surface.fit_* (see FitStage).
    [[nodiscard]] FitStage& fitStage() { return m_fitStage; }
    [[nodiscard]] ExportCache& exportCache() { return *m_context.exportCache; }

private:
    /// Rebuild after source edits, including undo/redo, before consumers see the result.
    /// This is derived state and must not add a second undo step or dirty the project.
    [[nodiscard]] std::optional<std::string> synchronizeSources();

    model::Document m_document;
    model::UndoStack m_undoStack;
    cad::Design m_design;
    InspectState m_inspect;
    ProjectState m_project;
    CommandRegistry m_registry;
    ImportStage m_importStage;
    FitStage m_fitStage;
    std::unique_ptr<cfd::RunManager> m_simulations;
    CommandContext m_context;
    /// History before the first preview; set while a preview change is applied.
    std::optional<model::UndoStack::Snapshot> m_previewBase;
    std::uint64_t m_sourceRevision = 0;
    std::size_t m_operationDepth = 0;
};

} // namespace aerocad::commands
