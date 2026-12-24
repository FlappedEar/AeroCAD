// SPDX-License-Identifier: GPL-3.0-or-later
// How the mouse moves the view, as in the desktop application (docs/ui.md), and what this browser remembers of it.
export type Move = "orbit" | "pan" | "zoom";
type Keys = Pick<MouseEvent, "shiftKey" | "ctrlKey" | "metaKey">;
type Held = "none" | "shift" | "ctrl";

/** What a drag with the middle button does, by the key that is held. */
export const SCHEMES = {
  fusion: { name: "Fusion", drag: { none: "pan", shift: "orbit", ctrl: null } },
  solidworks: { name: "SolidWorks", drag: { none: "orbit", shift: "zoom", ctrl: "pan" } },
  blender: { name: "Blender", drag: { none: "orbit", shift: "pan", ctrl: "zoom" } },
} satisfies Record<string, { name: string; drag: Record<Held, Move | null> }>;
export type Scheme = keyof typeof SCHEMES;

const held = (e: Keys): Held => (e.shiftKey ? "shift" : e.ctrlKey || e.metaKey ? "ctrl" : "none");

/** The right button is the same in every scheme: it is there for mice without a middle button. The left one
    moves the view only while a tool of the navigation bar is on. */
export function dragMove(scheme: Scheme, button: number, keys: Keys, left: Move | null): Move | null {
  if (button === 0) return left;
  if (button === 2) return keys.shiftKey ? "pan" : "orbit";
  return button === 1 ? SCHEMES[scheme].drag[held(keys)] : null;
}

export function describe(scheme: Scheme, ctrl: string) {
  const keys = { none: "", shift: "Shift + ", ctrl: `${ctrl} + ` };
  const { drag } = SCHEMES[scheme];
  const middle = (move: Move) => {
    const key = (["none", "shift", "ctrl"] as const).find((k) => drag[k] === move);
    return key && `${keys[key]}middle drag`;
  };
  return `Orbit: right drag or ${middle("orbit")}. Pan: Shift + right drag or ${middle("pan")}. ` +
    `Zoom: wheel${middle("zoom") ? ` or ${middle("zoom")}` : ""}.`;
}

export type Navigation = {
  orthographic: boolean;
  scheme: Scheme;
  grid: boolean;
  /** By default the model follows the pointer. */
  reverseZoom: boolean;
  reverseOrbit: boolean;
};
const DEFAULT: Navigation = { orthographic: false, scheme: "fusion", grid: true, reverseZoom: false, reverseOrbit: false };
const KEY = "aerocad.navigation";

export function remembered(): Navigation {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    const known = Object.entries(DEFAULT).map(([key, value]) => [key, typeof kept[key] === typeof value ? kept[key] : value]);
    const navigation: Navigation = Object.fromEntries(known);
    return Object.hasOwn(SCHEMES, navigation.scheme) ? navigation : { ...navigation, scheme: DEFAULT.scheme };
  } catch {
    return DEFAULT; // the browser may forbid storage
  }
}

export function remember(navigation: Navigation) {
  try {
    localStorage.setItem(KEY, JSON.stringify(navigation));
  } catch {
    // It works until the page is closed.
  }
}
