// SPDX-License-Identifier: GPL-3.0-or-later
// The colours of a heat map, those of the desktop application.
import * as THREE from "three";

/** From low to high. */
const STOPS = [[0.13, 0.29, 0.85], [0.1, 0.75, 0.9], [0.2, 0.8, 0.25], [0.98, 0.85, 0.15], [0.88, 0.18, 0.15]] as const;
const NO_VALUE = [0.62, 0.64, 0.67] as const;
const STEPS = 256;

export type HeatKind = "deviation" | "thickness";
export type Range = [low: number, high: number];

const css = ([r, g, b]: readonly [number, number, number]) => `rgb(${r * 255} ${g * 255} ${b * 255})`;
/** The scale from top to bottom, for a legend. A thin wall is the problem, so there the low end is red. */
export const legend = (kind: HeatKind) =>
  `linear-gradient(${(kind === "deviation" ? [...STOPS].reverse() : STOPS).map(css).join(", ")})`;

const linear = ([r, g, b]: readonly [number, number, number]) => new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace).toArray();
const table = Array.from({ length: STEPS }, (_, i) => {
  const at = (i / (STEPS - 1)) * (STOPS.length - 1);
  const [from, to] = [STOPS[Math.floor(at)]!, STOPS[Math.ceil(at)]!];
  const mix = (k: 0 | 1 | 2) => from[k] + (to[k] - from[k]) * (at % 1);
  return linear([mix(0), mix(1), mix(2)]);
});
const none = linear(NO_VALUE);

/** A colour for every value; what has none is grey. */
export function heatColors(values: Float32Array, kind: HeatKind, [low, high]: Range) {
  const colors = new Float32Array(values.length * 3);
  values.forEach((value, i) => {
    const share = high > low ? Math.min(Math.max((value - low) / (high - low), 0), 1) : 0.5;
    const color = Number.isNaN(value) ? none : table[Math.round((kind === "deviation" ? share : 1 - share) * (STEPS - 1))]!;
    colors.set(color, i * 3);
  });
  return colors;
}
