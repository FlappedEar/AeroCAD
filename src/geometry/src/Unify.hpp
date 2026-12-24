// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

#include <TopoDS_Shape.hxx>

namespace aerocad::geometry::detail {

/// Merges faces that lie on the same surface and edges on the same curve, as after a boolean operation.
/// When Open CASCADE cannot do it, the shape is returned as it is: it only has more edges than it needs.
TopoDS_Shape unify(const TopoDS_Shape& shape, bool concatSplines = false);

} // namespace aerocad::geometry::detail
