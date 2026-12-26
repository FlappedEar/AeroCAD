// SPDX-License-Identifier: GPL-3.0-or-later
import type { Study } from "./FlowView";

type Pair = [Study, Study];
type Value = number | undefined | null;
const finite = (n: Value): n is number => n != null && Number.isFinite(n);

function values(s: Study, indicators = false): Record<string, Value> {
  const m = indicators ? s.results.summary?.iterationIndicator : s.results.summary;
  return {
    "Drag (N)": m?.dragN, "Lift (N)": m?.liftN, "Downforce (N)": m?.liftN != null ? (indicators ? 1 : -1) * m.liftN : null,
    "Side (N)": m?.sideN, Cd: m?.cd, Cl: m?.cl, Cs: m?.cs,
    "Pressure drag (N)": m?.pressureDragN, "Viscous drag (N)": m?.viscousDragN,
    "Mx (N m)": m?.momentsNm?.[0], "My (N m)": m?.momentsNm?.[1], "Mz (N m)": m?.momentsNm?.[2],
  };
}

function difference(pair: Pair, name: string) {
  const from = values(pair[0])[name] ?? null, to = values(pair[1])[name] ?? null;
  const u = values(pair[0], true)[name], v = values(pair[1], true)[name];
  const delta = finite(from) && finite(to) && Number.isFinite(to - from) ? to - from : null;
  const iteration = finite(u) && finite(v) && u >= 0 && v >= 0 && Number.isFinite(u + v) ? u + v : null;
  const ratio = delta != null && from != null && Math.abs(from) > Math.max(1e-12, u ?? 0)
    ? 100 * delta / Math.abs(from) : null;
  return { from, to, delta, iteration, percent: finite(ratio) ? ratio : null };
}

/** A conservative screen for observed sensitivity, without an assumed grid order
 * or confidence level. The two pairs must have the same design order. */
export function sensitivity(pair: Pair, control?: Pair) {
  return Object.keys(values(pair[0])).map(name => {
    const row = difference(pair, name);
    const check = control && difference(control, name);
    const other = check?.delta ?? null;
    const shift = row.delta != null && other != null ? Math.abs(row.delta - other) : null;
    const budget = row.iteration == null ? null : !check ? row.iteration :
      shift == null || check.iteration == null ? null : shift + Math.max(row.iteration, check.iteration);
    const indicator = finite(budget) ? budget : null;
    const assessment = row.delta == null ? "Unavailable" :
      other != null && Math.sign(row.delta) * Math.sign(other) < 0 ? "Sign reversal" :
      indicator == null ? "Insufficient evidence" :
      Math.abs(row.delta) <= indicator ? "Unresolved" :
      !check ? "One pair only" : "Above observed variation";
    return { name, ...row, other, shift, indicator, assessment };
  });
}
