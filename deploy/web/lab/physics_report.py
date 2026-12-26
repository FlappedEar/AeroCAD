# SPDX-License-Identifier: GPL-3.0-or-later
"""Reproduce the physics audit from the retained GMK reductions inside the isolated lab."""

import json
import math
import xml.etree.ElementTree as ET
from html import escape
from pathlib import Path


def emit(name, content):
    # Writing the logged content verbatim should reproduce the tracked UTF-8 files.
    content = content.rstrip("\n") + "\n"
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
                                  "5.95M" if r["reynolds"] == 5950000 else "",
                                  str(r["steps"]) if r["steps"] > 3200 else ""]))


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


def floor_profiles(ahmed):
    rows = table("## Ahmed floor controls", "Probe/Line/Distinct Ux samples/1 mm/11 mm/21 mm/31 mm/41 mm/71 mm/101 mm")
    assert {r["probe"] for r in ahmed["floor"]} == {"profile", "floor", "passage", "combined"}
    for r in ahmed["floor"]:
        assert r["summary"]["iterations"] == 500
        for line, samples in r["profiles"].items():
            ux = {round(s["heightMm"]): s["ux"] for s in samples}
            assert len(ux) == (21 if line == "approach" else 25)
            assert all(math.isfinite(x) for x in ux.values())
            append(rows, r["probe"], line, len(set(ux.values())),
                   *(f"{ux[h]:.3f}" if h in ux else "—" for h in (1, 11, 21, 31, 41, 71, 101)))
    return rows + ["", "Streamwise cell velocity in m/s by height above the stationary road. The approach line "
                   "is 400 mm ahead of the nose. The gap line is close to mid-length. Distinct sampled "
                   "values expose coarse spatial sampling. These counts do not measure boundary-layer thickness."]


def checkpoints(naca):
    rows = table("## RC1 checkpoints on unchanged grids",
                 "Grid/RC1 Cd/Repeat Cd/RC1 Cl/Repeat Cl/6400 Cd/6400 Cl/Review at 6400")
    for r in naca["budget"]:
        if r["geometry"]["wake"]:
            continue
        old, = [a for a in naca["RC1"] if a["angle"] == r["angle"] and a["grid"] == r["grid"]
                and a["steps"] == 3200 and a["reynolds"] == r["reynolds"] and a["lowReWall"] == r["lowReWall"]]
        for field in ("Cd", "Cl"):
            assert math.isclose(r[field]["meanAt3200"], old[field]["mean"], abs_tol=1e-7)
            assert math.isclose(r[field]["lastAt3200"], old[field]["last"], abs_tol=1e-7)
        append(rows, dimensions(r), f"{old['Cd']['mean']:.8f}", f"{r['Cd']['meanAt3200']:.8f}",
               f"{old['Cl']['mean']:.8f}", f"{r['Cl']['meanAt3200']:.8f}",
               f"{r['Cd']['mean']:.8f}", f"{r['Cl']['mean']:.8f}", naca_screen(r))
    rows += ["", "Use steps 2,561–3,200 and 5,121–6,400 for the respective means. The repeat also checks "
             "the individual last sample at 3,200. The same solver and grid can reproduce a biased result."]
    return rows


def confirmation(naca):
    rows = table("## Refined 10.12° controls",
                 "Grid/Model/Re/Wake exit/Cd at 3200/Cd at 6400/Cd at 9600/Pressure Cd/Viscous Cd/Cl at 9600/Review")
    for r in naca["confirm"]:
        assert r["steps"] == 9600
        if not r["geometry"]["trim"] and r["reynolds"] == 6000000:
            for name in ("chord", "closure"):
                for earlier in naca[name]:
                    if earlier["model"] != r["model"] or earlier["geometry"] != r["geometry"]:
                        continue
                    assert r["angle"] == earlier["angle"] and r["lowReWall"] == earlier["lowReWall"]
                    for field in ("Cd", "Cl"):
                        stats = earlier[field]
                        assert math.isclose(r[field]["meanAt" + str(earlier["steps"])], stats["mean"], abs_tol=1e-7)
                        assert math.isclose(r[field]["lastAt" + str(earlier["steps"])], stats["last"], abs_tol=1e-7)
        cd = r["Cd"]
        append(rows, dimensions(r), r["model"].upper(), r["reynolds"], f"{r['geometry']['exit']:.2f}",
               *(f"{cd[k]:.7f}" for k in ("meanAt3200", "meanAt6400", "mean", "pressure", "viscous")),
               f"{r['Cl']['mean']:.6f}", naca_screen(r))
    return rows + ["", "Each column averages the preceding fifth of the indicated budget. "
                   "Pressure and viscous contributions use steps 7,681–9,600."]


def convergence(naca):
    # Compare continuations against earlier runs at the same budget. These
    # are independent cold starts, with no inheritance from another case.
    runs = naca["closure"]
    rows = table("## Cold starts at twice the budget",
                 "Grid/Steps/Cd at 3200/Repeat at 3200/Last fifth Cd/Last 100 Cd/Last fifth Cl/Review")
    traces = []
    for r in runs:
        if rejected(r) or (r["geometry"]["nj"] != 129 and r["steps"] != 6400):
            continue
        if r["steps"] == 6400:
            original, = [a for name in ("chord", "fine") for a in naca[name]
                         if a["angle"] == r["angle"] and a["geometry"] == r["geometry"]]
            assert original["model"] == r["model"] and original["lowReWall"] == r["lowReWall"]
            assert original["reynolds"] == r["reynolds"] and original["steps"] == 3200
            append(rows, dimensions(r), r["steps"], f"{original['windows'][31]['Cd']:.8f}",
                   f"{r['windows'][31]['Cd']:.8f}", f"{r['Cd']['mean']:.8f}",
                   f"{r['windows'][-1]['Cd']:.8f}", f"{r['Cl']['mean']:.7f}", naca_screen(r))
        trace = r
        if dimensions(r) == "897×129":
            trace, = [v for v in naca["confirm"] if v["geometry"] == r["geometry"] and
                      v["reynolds"] == r["reynolds"] and v["model"] == r["model"]]
        points = [(100*i, w["Cd"]) for i, w in enumerate(trace["windows"], start=1) if i >= 20]
        traces.append((dimensions(r) + " " + r["model"].upper(), points))
    assert len(traces) == 4
    rows.extend(["", "Both entries at 3,200 use just steps 3,101–3,200. The last fifth at 6,400 uses "
                 "5,121–6,400. The 100-step means help diagnose a slow approach to a steady state."])
    values = [value for _, trace in traces for _, value in trace]
    lo, hi = min(values + [.01201]) - .001, max(values + [.01201]) + .001

    def x(i):
        return 116 + 835 * (i - 2000) / 7600

    def y(v):
        return 422 - 290 * (v - lo) / (hi - lo)

    svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="533" viewBox="0 0 1000 533" role="img">',
           '<title>Drag coefficient by SIMPLE iteration for NACA 0012 at 10.12 degrees</title>',
           '<rect width="100%" height="100%" rx="12" fill="#f7fafc"/>',
           '<g font-family="DejaVu Sans, sans-serif" font-size="15" fill="#122843">',
           '<text x="28" y="41" font-size="24" font-weight="700">NACA 0012   /   Cd during iteration at 10.12°</text>',
           '<text x="28" y="70">100-step means from step 2,000. Re = 6 million. Same wake redistribution. '
           'Dashed line = Ladson 0.01201.</text>']
    for i in range(6):
        v = lo + i*(hi-lo)/5
        svg.append(f'<path d="M116 {y(v)}H951" stroke="#cfdae5"/>')
        svg.append(f'<text x="101" y="{y(v)+5}" text-anchor="end">{v:.5f}</text>')
    for i in (2000, 2600, 3200, 4000, 4800, 5600, 6400, 7200, 8000, 8800, 9600):
        svg.append(f'<text x="{x(i)}" y="456" text-anchor="middle">{i}</text>')
    svg.append(f'<path d="M116 {y(.01201)}H951" stroke="#593f94" stroke-dasharray="4 4" stroke-width="2"/>')
    for index, (name, trace) in enumerate(sorted(traces)):
        color = ["#8d4790", "#ce5400", "#176d9c", "#00805c"][index]
        points = " ".join(f"{x(i):.1f},{y(v):.1f}" for i, v in trace)
        svg.append(f'<polyline points="{points}" fill="none" stroke="{color}" stroke-width="3"/>')
        svg.append(f'<text x="{100+index*220}" y="104" fill="{color}" font-weight="700">{escape(name)}</text>')
    svg += ['<text x="532" y="494" text-anchor="middle">SIMPLE iteration   /   449×129 and 897×65 end at 6,400. '
            '897×129 continues to 9,600.</text>', '</g>', '</svg>']
    content = "\n".join(svg)
    ET.fromstring(content)
    emit("iterations.svg", content)
    return rows


def charts(naca, pairs):
    rows = []
    for group in ("RC1", "budget", "wake", "fine", "chord", "domain", "model", "closure", "confirm"):
        for r in naca.get(group, []):
            if rejected(r):
                continue  # Keep rejected diagnostics in the ledger and the raw trace only.
            if r["angle"] != 10.12 or r["reynolds"] != 6000000 or (group == "RC1" and r["lowReWall"]):
                continue
            if group == "budget" and r["geometry"]["wake"]:
                continue
            if group in ("chord", "closure") and r["geometry"]["ni"] < 897 and r["steps"] != 6400:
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


def installed():
    checks = json.loads(Path("physics/verification.json").read_text())
    rc, old = checks["acceptance"]
    assert rc["commit"] == old["commit"]
    assert rc["previous"] == checks["base"]["application"]
    assert old["previous"] == "4ed31f87c5cb7c08b9a4ac7da654e91d894b55e4"
    for job in (rc, old):
        assert job["status"] == "passed" and all(v == "passed" for v in job["tests"].values())
        assert {"backup-restore", "rollback", "openfoam", "gateway"} <= job["tests"].keys()
        assert {c["road"] for c in job["GMK-CONTROL"]} == {True, False}
        assert all(c["maxError"] < 1e-8 for c in job["GMK-CONTROL"])
    for label, phases in (("original", ["original", "upgrade", "rollback", "return"]),
                          ("upgrade", ["upgrade", "return"])):
        cases = [v for v in rc["GMK-COMPAT"] if v["label"] == label]
        assert [v["phase"] for v in cases] == phases
        assert all(c["signature"] == cases[0]["signature"] for c in cases)
    report, = rc["GMK-PAIR"]
    a, b, x, y = report["cases"]
    for first, second in ((a, x), (b, y)):
        assert first["conditions"]["geometryHash"] == second["conditions"]["geometryHash"]
        assert first["conditions"]["domain"] == second["conditions"]["domain"]
    assert a["conditions"]["geometryHash"] != b["conditions"]["geometryHash"]
    assert all(c["summary"]["iterations"] == 300 and c["conditions"]["settings"]["fixedIterations"]
               for c in report["cases"])
    for k in ("cd", "cl", "cs"):
        row, = [v for v in report["rows"] if v["name"] == k.capitalize()]
        d, u = delta([a, b], k)
        e, v = delta([x, y], k)
        assert math.isclose(d, row["delta"]) and math.isclose(e, row["other"])
        assert math.isclose(abs(d-e) + max(u, v), row["indicator"])
    return ["## Installed controls", "", "Both full builds passed. The retained box fields, historical loads "
            "and four-run export passed the independent replay in this study. "
            "See [verification, including earlier failures](verification.json)."]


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
    sections = sum(len(v) for v in naca.values())
    vehicles = sum(len(v) for v in ahmed.values())
    tables = ["# Measured CFD cases", "", "Generated by the GMK physics-report study. "
              f"{sections} section records including RC1 and {vehicles} vehicle records including repeats. "
              "See [methods and limitations](../m6-physics.md) before interpreting the numbers.", "",
              "Native checks exclude additional wall alerts. Relative discrepancies compare to the selected tunnel "
              "points. Blank entries mean unavailable or outside that comparison. "
              "Times cover individual cases. Memory is cgroup peak for Ahmed and maximum child RSS for NACA. "
              "Disk is final logical size for Ahmed and allocated blocks for NACA. "
              "Wake denotes redistributed downstream spacing. t counts trimmed rows and columns per cut. "
              "k0 denotes the low-Re wall experiment. Re defaults to 6 million.", ""]
    for section in (manifest, naca_rows(naca), pressure_rows(naca), checkpoints(naca), convergence(naca), confirmation(naca),
                    ahmed_rows(ahmed), floor_profiles(ahmed), rows, diagnostics(naca, ahmed), installed()):
        tables.extend(section + [""])
    emit("cases.md", "\n".join(tables))
    emit("comparisons.json", json.dumps(dict(comparisons=results), allow_nan=False, indent=2))


if __name__ == "__main__":
    main()
