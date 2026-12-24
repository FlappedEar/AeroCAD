// SPDX-License-Identifier: GPL-3.0-or-later
// The bar at the bottom of the view, as in the desktop application: what a left drag does, fit, projection, grid.
import type { RefObject } from "react";
import type { Bounds } from "./api";
import { Icon } from "./icons";
import type { Move, Navigation } from "./navigation";
import type { View } from "./view";

const TOOLS: { move: Move; name: string; hint: string }[] = [
  { move: "orbit", name: "Orbit", hint: "Orbit with the left button" },
  { move: "pan", name: "Pan", hint: "Pan with the left button" },
  { move: "zoom", name: "Zoom", hint: "Zoom with the left button, up and down" },
];

export function NavigationBar({ view, left, onLeft, navigation, onNavigate, selected }: {
  view: RefObject<View | null>;
  /** What the left button does instead of selecting. */
  left: Move | null;
  onLeft: (move: Move | null) => void;
  navigation: Navigation;
  onNavigate: (change: Partial<Navigation>) => void;
  selected: Bounds | null;
}) {
  const { orthographic, grid } = navigation;
  return (
    <div className="navigation" role="toolbar" aria-label="Navigation">
      {TOOLS.map(({ move, name, hint }) => (
        <button key={move} className="tool" aria-label={name} title={`${hint} (click again to end)`} aria-pressed={left === move}
          onClick={() => onLeft(left === move ? null : move)}>
          <Icon name={move} />
        </button>
      ))}
      <hr />
      <button className="tool" aria-label="Fit all" title="Fit all (F6)" onClick={() => view.current?.fit()}><Icon name="fit" /></button>
      <button className="tool" aria-label="Zoom to selection" title="Zoom to selection (double click a part)" disabled={!selected}
        onClick={() => view.current?.fit(selected)}>
        <Icon name="fit-selection" />
      </button>
      <hr />
      <button className="tool" aria-label="Orthographic" aria-pressed={orthographic}
        title={orthographic ? "Orthographic (click for perspective)" : "Perspective (click for orthographic)"}
        onClick={() => onNavigate({ orthographic: !orthographic })}>
        <Icon name={orthographic ? "ortho" : "perspective"} />
      </button>
      <button className="tool" aria-label="Grid" title={grid ? "Hide the grid" : "Show the grid"} aria-pressed={grid}
        onClick={() => onNavigate({ grid: !grid })}>
        <Icon name="grid" />
      </button>
    </div>
  );
}
