// SPDX-License-Identifier: GPL-3.0-or-later
// Design variants (A/B comparison): alternative versions of the design timeline in one
// project. Exactly one variant is active; its state lives in the cad::Design, the others
// are stored here. Imported reference parts are shared by all variants.
#pragma once

#include "aerocad/cad/Design.hpp"

#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace aerocad::cad {

using VariantId = std::uint64_t;

/// How the parts are shown in a variant. Kept for an inactive one; the active one has it in the document.
struct VariantDisplay {
    /// Names, visibility and colours of the parts that its timeline makes.
    Design::PartSettingsMap timeline;
    /// Visibility of the imported parts. Their geometry, names and colours are shared.
    std::map<model::PartId, bool> imported;
};

struct Variant {
    VariantId id = 0;
    std::string name;
    /// Design state of an inactive variant. Stale for the active variant (see Design).
    Design::State state;
    /// Older files omit this field. On opening, freeze their shared settings before the first edit.
    std::optional<VariantDisplay> display;
};

class VariantSet {
public:
    /// One variant "A" (id 1), active.
    VariantSet();

    [[nodiscard]] const std::vector<Variant>& variants() const { return m_variants; }
    [[nodiscard]] VariantId active() const { return m_active; }
    /// Variant that was active before the current one (0 if none): the A/B toggle target.
    [[nodiscard]] VariantId previous() const { return m_previous; }
    [[nodiscard]] const Variant* find(VariantId id) const;
    [[nodiscard]] const Variant* findByName(std::string_view name) const;
    [[nodiscard]] std::size_t size() const { return m_variants.size(); }

    /// Adds a variant holding `state`. An empty name gets the next free letter (B, C, ...).
    /// Throws DesignError when the name is taken.
    VariantId add(std::string name, Design::State state, std::optional<VariantDisplay> display = std::nullopt);

    /// Makes `id` active: stores `current` (the live design state) in the active variant
    /// and returns the state of `id` for Design::restore(). Throws DesignError for unknown ids.
    /// The same for how the parts are shown: `display` is kept, that of `id` is found with find().
    Design::State activate(VariantId id, Design::State current, std::optional<VariantDisplay> display = std::nullopt);

    /// Stored state of a variant; for the active one, `current` is returned.
    [[nodiscard]] Design::State stateOf(VariantId id, const Design::State& current) const;

    /// Give legacy variants the display saved in the project, without replacing an explicit one.
    void initializeDisplays(const VariantDisplay& saved);

    void rename(VariantId id, std::string name);
    /// Removes an inactive variant. Throws DesignError for the active or an unknown one.
    void remove(VariantId id);

    /// Name the next add() without a name would use.
    [[nodiscard]] std::string nextName() const;

    /// Rebuilds the set (project load). Throws DesignError if `active` is not in `variants`,
    /// ids are not unique or a name is empty / duplicated.
    void assign(std::vector<Variant> variants, VariantId active, VariantId previous);

private:
    Variant& require(VariantId id);

    std::vector<Variant> m_variants;
    VariantId m_active = 1;
    VariantId m_previous = 0;
    VariantId m_nextId = 2;
};

} // namespace aerocad::cad
