# SPDX-License-Identifier: GPL-3.0-or-later
"""Reproduce the physics audit from the retained GMK reductions inside the isolated lab."""

import json
import math
import xml.etree.ElementTree as ET
from html import escape
from pathlib import Path


def emit(name, content):
    print("GMK-REPORT", json.dumps(dict(name=name, content=content), allow_nan=False))


def table(title, header):
    return [title, "", "| " + " | ".join(header.split("/")) + " |", "|" + "---|" * len(header.split("/"))]


def append(lines, *columns):
    assert len(columns) == lines[3].count("|") - 1
    lines.append("| " + " | ".join(map(str, columns)) + " |")


def percent(value, reference):
    return f"{100 * (value / reference - 1):+.2f}%"


def cost(c):
    if not c:
        return ["—"] * 4
    ram = c["memoryPeakBytes"] if "memoryPeakBytes" in c else c["solverMaxRssKiB"] * 1024
    return [f"{c['elapsed']:.1f}", f"{c['cpu']:.1f}", f"{ram / 2**20:.1f}", f"{c['diskBytes'] / 2**20:.1f}"]


def rejected(r):
    return not 0 <= float(r["continuity"]) <= 1e-3


def naca_screen(r):
    # This gate screens numerical evidence, independently of experiment.
    flags = []
    if r["meshWarnings"]:
        flags.append("mesh")
    if rejected(r):
        return "REJECTED · balance"
    if any(v < 0 or v > (1e-5 if k == "p" else 1e-6) for k, v in r["residuals"].items()):
        flags.append("residual")
    for field in ("Cd", "Cl"):
        values = r[field]
        mean = values["mean"]
        assert math.isclose(mean, values["pressure"] + values["viscous"], abs_tol=1e-7)
        assert math.isclose(values["errorPct"], 100 * (mean / values["ref"] - 1), abs_tol=1e-7)
        shift = abs(mean - values["previousMean"])
        if shift > 0.01 * abs(mean) or values["band"] > 0.02 * abs(mean):
            flags.append(field)
    if r["Cd"]["pressure"] < 0:
        flags.append("pressure")
    return ", ".join(flags) or "screen passed"


def dimensions(r):
    if "geometry" in r:
        return "{ni}×{nj}".format(**r["geometry"])
    return r["grid"].split("_")[1].split(".")[0].replace("-", "×")


def label(r):
    g = r.get("geometry", {})
    return " ".join(filter(None, [dimensions(r), "wake" if g.get("wake") else "",
                                  f"t{g['trim']}" if g.get("trim") else "",
                                  "k0" if r["lowReWall"] else "",
                                  r.get("model", "sst") if r.get("model") not in ("sst", None) else "",
                                  "5.95M" if r["reynolds"] == 5950000 else ""]))


def naca_rows(series):
    rows = table("## NACA 0012", "Set/Grid/α °/Steps/Cd/ΔCd/Cl/ΔCl/Pressure Cd/Viscous Cd/Previous Cd/y+ avg/max y+/Review")
    budget = table("## C-grid cost", "Set/Grid/α °/Cells/s/CPU s/MiB/Disk MiB")
    for name, group in series.items():
        for r in group:
            assert (r["Cl"]["ref"], r["Cd"]["ref"]) == {4.04: (0.4316, 0.00823), 10.12: (1.0707, 0.01201)}[r["angle"]]
            cd, cl = r["Cd"], r["Cl"]
            values = ["—"] * 9 if rejected(r) else [
                f"{cd['mean']:.6f}", percent(cd["mean"], cd["ref"]), f"{cl['mean']:.5f}", percent(cl["mean"], cl["ref"]),
                f"{cd['pressure']:.6f}", f"{cd['viscous']:.6f}", f"{cd['previousMean']:.6f}",
                f"{r['yPlus'][2]:.2f}", f"{r['yPlus'][1]:.2f}"]
            append(rows, name, label(r), r["angle"], r["steps"], *values, naca_screen(r))
            if "cost" in r:
                append(budget, name, label(r), r["angle"], r["cells"], *cost(r["cost"]))
    return rows + [""] + budget


def audit_ahmed(r):
    s, c = r["summary"], r["conditions"]
    setting = c["settings"]
    assert c["referenceArea"] == 0.112 and setting["processes"] == 4
    assert math.isclose(c["referenceLength"] * setting["speed"] / setting["kinematicViscosity"], 2784000)
    q_area = 0.5 * setting["density"] * setting["speed"]**2 * c["referenceArea"]
    for coef, load in (("cd", "dragN"), ("cl", "liftN"), ("cs", "sideN")):
        assert math.isclose(q_area * s[coef], s[load], rel_tol=5e-4, abs_tol=1e-6)
    assert math.isclose(s["pressureDragN"] + s["viscousDragN"], s["dragN"], rel_tol=5e-4, abs_tol=1e-6)
    for patch in ("part", "ground"):
        assert r["yPlus"][patch]["step"] == s["iterations"]
    return q_area


def ahmed_rows(series):
    rows = table("## Ahmed body", "Set/Mesh/°/Scale/Probe/Cells/Steps/Cd/ΔCd/Cl/ΔCl/Pressure Cd/Part y+ mean/Max/Floor mean/Native")
    budget = table("## Four-process cost", "Set/Mesh/°/Scale/Probe/s/CPU s/MiB/Disk MiB")
    for name, group in series.items():
        for r in group:
            q_area = audit_ahmed(r)
            s, q, y = r["summary"], r["quality"], r["yPlus"]
            key = [name, r["level"], r["slant"], r["domainScale"], r["probe"]]
            compare = r["slant"] == 25 and r["probe"] != "road"
            append(rows, *key, q["cells"], s["iterations"], f"{s['cd']:.5f}",
                   percent(s["cd"], .299) if compare else "—", f"{s['cl']:.5f}", percent(s["cl"], .345) if compare else "—",
                   f"{s['pressureDragN'] / q_area:.5f}", round(y["part"]["mean"]), round(y["part"]["max"]),
                   round(y["ground"]["mean"]), q["status"])
            append(budget, *key, *cost(r["cost"]))
    return rows + [""] + budget


def differences(series):
    pairs = {}
    for name in ("pair", "fine", "stop", "fixed"):
        cases = series.get(name, [])
        assert len(cases) % 2 == 0
        for a, b in zip(cases[::2], cases[1::2]):
            assert (a["slant"], b["slant"]) == (25, 26)
            ca, cb = a["conditions"], b["conditions"]
            for key in ("baseCellSize", "domain", "referenceArea", "referenceLength", "frame", "settings"):
                assert ca[key] == cb[key], key
            assert ca["geometryHash"] != cb["geometryHash"] and a["probe"] == b["probe"]
            key = a["level"] if a["probe"] == "preset" else a["level"] + " " + a["probe"]
            if key in pairs:
                key += " repeat"
            assert key not in pairs
            pairs[key] = (a, b)
    return pairs


def delta(pair, field):
    a, b = [v["summary"] for v in pair]
    return b[field] - a[field], a["iterationIndicator"][field] + b["iterationIndicator"][field]


def comparison(pairs):
    rows = table("## B minus A", "Mesh/Metric/Δ/Iteration/Control/Control Δ/Shift/Indicator/Screen")
    results = []
    for key, pair in pairs.items():
        for field in ("cd", "cl", "cs"):
            d, u = delta(pair, field)
            controls = []
            if key.startswith("medium"):
                controls.append(key.replace("medium", "surface"))
            if key + " repeat" in pairs:
                controls.append(key + " repeat")
            for control in controls or [None]:
                data = dict(pair=key, field=field, delta=d, iteration=u, control=control)
                if control:
                    other, v = delta(pairs[control], field)
                    shift = abs(d - other)
                    budget = max(u, v) + shift
                    data.update(other=other, shift=shift, indicator=budget)
                    status = ("Sign reversal" if d * other < 0 else
                              "Unresolved" if abs(d) <= budget else "Above observed variation")
                    cells = [control, f"{other:+.6f}", f"{shift:.6f}", f"{budget:.6f}"]
                else:
                    status = "Unresolved" if abs(d) <= u else "One pair only"
                    cells = ["—", "—", "—", f"{u:.6f}"]
                append(rows, key, field.capitalize(), f"{d:+.6f}", f"{u:.6f}", *cells, status)
                results.append(dict(**data, assessment=status))
    return rows, results


def pressure_rows(naca):
    rows = table("## Pressure integration", "Set/Grid/α °/Cp min upper/x at min/Leading Cd/Middle Cd/Rear Cd/Last pressure Cd/Upstream νt:ν")
    for group, cases in naca.items():
        for r in cases:
            if "sections" not in r or rejected(r):
                continue
            lower, upper = r["sections"]["pressure"]
            parts = [a["cd"] + b["cd"] for a, b in zip(lower["bins"], upper["bins"])]
            assert [b["until"] for b in upper["bins"]] == [.01, .05, .25, .75, 1.]
            append(rows, group, label(r), r["angle"], f"{upper['cpMin']:.4f}", f"{upper['xMin']:.4f}",
                   f"{sum(parts[:2]):.6f}", f"{sum(parts[2:4]):.6f}", f"{parts[4]:.6f}", f"{sum(parts):.6f}",
                   f"{r['sections']['upstream']['eddyRatio']:.5g}")
    rows += ["", "Pressure entries use the last field only. Group the two sides by edge midpoint at 5% and "
             "75% of chord. Boundaries are approximate across different edge counts. The upstream sample "
             "is near x = −1 chord, adjacent to the centreline. See the JSON for the actual location."]
    return rows


def diagnostics(naca, ahmed):
    rows = table("## Iterative evidence", "Set/Grid/α °/Local continuity/p initial/Max U initial/Cd range/Shift Cd/Shift Cl")
    for name, group in naca.items():
        for r in group:
            res = r["residuals"]
            append(rows, name, label(r), r["angle"], f"{float(r['continuity']):.3g}", f"{res['p']:.3g}",
                   f"{max(res['Ux'], res['Uy']):.3g}", f"{r['Cd']['band']:.3g}",
                   *(f"{abs(r[k]['mean']-r[k]['previousMean']):.3g}" for k in ("Cd", "Cl")))
    walls = table("## Wall and solver evidence", "Set/Mesh/°/Scale/Probe/Layer target/Mean layers/Local continuity/Stop/Native review")
    for name, group in ahmed.items():
        for r in group:
            q = r["quality"]
            summary = [line.split() for line in r.get("layerRows", [])
                       if line.startswith("part ") and len(line.split()) == 6]
            layers = summary[-1][2:4] if summary else ["—", "—"]
            stop = "forces" if q["forcesSettled"] else "residuals" if q["solverConverged"] else "budget"
            append(walls, name, r["level"], r["slant"], r["domainScale"], r["probe"], *layers,
                   f"{q['continuityError']:.3g}", stop,
                   ", ".join(what for what, status in q["checks"].items() if status != "passed") or "—")
    return rows + [""] + walls


def plot(filename, title, caption, rows, ref, ref_name, precision):
    """Dot and interval chart with signed axis. Draw every row, including failures."""
    top = 120
    bottom = top + 39 * len(rows)
    width, height = 1000, bottom + 76
    data = [v for _, mean, low, high, _ in rows for v in (mean, low, high)] + [ref]
    pad = (max(data)-min(data)) * .07
    lo, hi = min(data)-pad, max(data)+pad

    def x(v):
        return 277 + (v-lo)/(hi-lo) * 552

    def number(v):
        return f"{v:.{precision}f}"

    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
             f'viewBox="0 0 {width} {height}" role="img" aria-labelledby="name description">',
             f'<title id="name">{escape(title)}</title><desc id="description">{escape(caption)}</desc>',
             '<rect width="100%" height="100%" rx="12" fill="#f7fafc"/>',
             '<g font-family="DejaVu Sans, sans-serif" fill="#122843">']

    def label_at(a, b, text, size=16, anchor="start", color="#122843", weight=400):
        parts.append(f'<text x="{a:.1f}" y="{b}" font-size="{size}" font-weight="{weight}" '
                     f'text-anchor="{anchor}" fill="{color}">{escape(text)}</text>')

    label_at(28, 38, title, 24, weight=700)
    label_at(28, 69, caption, 15, color="#425467")
    for i, (name, mean, lower, upper, warn) in enumerate(rows):
        y = top + i * 39 + 15
        color = "#ae4518" if warn else "#006b72"
        if i % 2 == 0:
            parts.append(f'<rect x="14" y="{y-18}" width="970" height="37" fill="#e9f0f7"/>')
        label_at(28, y+5, name, 15)
        label_at(969, y+5, number(mean), 17, anchor="end", color=color, weight=700)
        parts.append(f'<path d="M{x(lower):.1f} {y}H{x(upper):.1f}" stroke="{color}" stroke-width="4"/>')
        parts.append(f'<circle cx="{x(mean):.1f}" cy="{y}" r="6" fill="{color}"/>')
    for i in range(5):
        val = lo + i*(hi-lo)/4
        label_at(x(val), bottom+22, number(val), 14, anchor="middle", color="#45566e")
    label_at(x(ref), 101, ref_name, 15, anchor="middle", color="#593f94", weight=700)
    parts.append(f'<path d="M{x(ref):.1f} 110V{bottom}" stroke="#593f94" stroke-dasharray="4 4" stroke-width="2"/>')
    label_at(28, bottom+54, "AeroCAD Web   /   GMK   /   OpenFOAM v2506", 14, color="#45566e")
    label_at(970, bottom+54, "Orange = numerical review required", 14, anchor="end", color="#ae4518")
    parts += ["</g>", "</svg>"]
    svg = "\n".join(parts)
    ET.fromstring(svg)
    emit(filename + ".svg", svg)


def charts(naca, pairs):
    rows = []
    for group in ("RC1", "wake", "fine", "chord", "domain", "model", "closure"):
        for r in naca.get(group, []):
            if rejected(r):
                continue  # Keep rejected diagnostics in the ledger and the raw trace only.
            if r["angle"] != 10.12 or r["reynolds"] != 6000000 or (group == "RC1" and r["lowReWall"]):
                continue
            if group in ("chord", "closure") and r["geometry"]["ni"] < 897:
                continue
            cd = r["Cd"]
            a, b = cd["mean"], cd["previousMean"]
            name = label(r).replace("wake", "W")
            if group == "RC1":
                name = f"RC1  {name}  ·  {r['steps']}"
            rows.append((name, a, min(a, b), max(a, b), naca_screen(r) != "screen passed"))
    plot("drag", "NACA 0012   /   Cd at 10.12°", "Dot = final fifth. Line reaches the previous fifth. "
         "W = wake redistribution. k0 = low-Re wall. See ledger for rejections.", rows, .01201, "Ladson  0.01201", 6)
    for field in ("cd", "cl"):
        rows = []
        for key, pair in pairs.items():
            d, u = delta(pair, field)
            rows.append((key.capitalize(), d, d-u, d+u, any(r["quality"]["status"] != "ok" for r in pair)))
        plot(field+"-pair", "Ahmed   /   Δ"+field.capitalize()+"   /   26° minus 25°",
             "Dot = signed difference. Line = sum of iteration indicators. Native review flags exclude separate y+ alerts.",
             rows, 0, "No change", 5)
    rows = []
    for key, pair in pairs.items():
        a = pair[0]
        if a["probe"] != "preset" or "repeat" in key:
            continue
        for field, ref in [("cd", .299), ("cl", .345)]:
            s = a["summary"]
            err = (s[field]/ref-1)*100
            u = s["iterationIndicator"][field]*100/ref
            rows.append((key.capitalize()+"   /   "+field.capitalize(), err, err-u, err+u, a["quality"]["status"] != "ok"))
    plot("ahmed", "Ahmed   /   25° fixed floor   /   discrepancy (%)",
         "Meile working values Cd 0.299, Cl 0.345. First runs. Lines show iteration sensitivity. All floors need y+ review.",
         rows, 0, "Reference", 2)


def main():
    rc = json.loads(Path("m5-m6-rc1.json").read_text())
    naca = {"RC1": rc["referenceCases"]["GMK-NACA"]}
    ahmed = {}
    manifest = table("## Input ledger", "Series/GMK job/Source/Measured rows")
    append(manifest, "RC1", rc["receipts"]["study"]["job"], rc["source"][:12], len(naca["RC1"]))
    for path in sorted(Path("physics").glob("*.json")):
        data = json.loads(path.read_text())
        if "series" not in data or data["series"] is None:
            continue
        assert data["status"] == "passed" and all(v == "passed" for v in data["tests"].values())
        assert data["series"] == path.stem
        group = path.stem.split("-", 1)[1]
        for prefix, cases in (("GMK-NACA", naca), ("GMK-AHMED", ahmed), ("GMK-MESH", {})):
            if prefix in data:
                cases[group] = data[prefix]
                append(manifest, f"[{path.stem}]({path.name})", data["job"], data["commit"][:12], len(data[prefix]))
    pairs = differences(ahmed)
    rows, results = comparison(pairs)
    charts(naca, pairs)
    tables = ["# Measured CFD cases", "", "Generated by the GMK physics-report study. "
              "See [methods and limitations](../m6-physics.md) before interpreting the numbers.", "",
              "Native checks exclude additional wall alerts. Relative discrepancies compare to the selected tunnel "
              "points. Blank entries mean unavailable or outside that comparison. "
              "Times cover individual cases. Memory is cgroup peak for Ahmed and maximum child RSS for NACA. "
              "Disk is final logical size for Ahmed and allocated blocks for NACA. "
              "Wake denotes redistributed downstream spacing. t counts trimmed rows and columns per cut. "
              "k0 denotes the low-Re wall experiment. Re defaults to 6 million.", ""]
    for section in (manifest, naca_rows(naca), pressure_rows(naca), ahmed_rows(ahmed), rows, diagnostics(naca, ahmed)):
        tables.extend(section + [""])
    emit("cases.md", "\n".join(tables))
    emit("comparisons.json", json.dumps(dict(comparisons=results), allow_nan=False, indent=2))


if __name__ == "__main__":
    main()
