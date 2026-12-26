# SPDX-License-Identifier: GPL-3.0-or-later
"""Run the independent 2D reference on a verified NASA TMR C-grid in the GMK solver lab.

See docs/web/m6.md for sources, units, differences from the 3D preset and invocation.
The grid and the reference polar are public inputs. No solver samples are fabricated.
"""

import argparse
import hashlib
import json
import math
import os
import re
import resource
import statistics
import subprocess
import tempfile
import time
from pathlib import Path

GRIDS = {
    897: "7270aa58c6ca6f88f9c0fcd2c4f723c0a8a73e5e58e4a43e865554fc55297782",
    113: "669fff259b59ac4df557ad3bfef6be0794ac5eacc0f45ec1ce9715f75dfd1654",
    225: "66817d6bbc9353cb0ca9867f958da1bcce6485f7d68ec7038362a341bdb0fa8c",
    449: "52cc31698ec20c00aa1431b16cc5c8724e698fc1d4372752ab19e4ca5c0439e5",
}
# Ladson TM 4074, Re 6e6, M 0.15, tripped with 80 grit. (Cl, Cd).
REFERENCE = {4.04: (0.4316, 0.00823), 10.12: (1.0707, 0.01201)}


def write(name, body, kind="dictionary"):
    p = Path(name)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text("FoamFile\n{\n version 2.0;\n format ascii;\n class " + kind + ";\n object " +
                 p.name + ";\n}\n" + body + "\n")


def wake_spacing(x, y):
    """Spread first rows downstream only. Leave the sharp edge and every foil vertex fixed.

    Near the cut, increase spacing proportionally to streamwise distance, so
    wake aspect ratios no longer grow like dx / first-wall-spacing. Fade the
    displacement away from the wake. Lengths are in chords.
    """
    distance = max(x - 1, 0)
    if not distance:
        return x, y
    offset = 0.001 * distance * math.asinh(y / 4e-6) / (1 + (y / (0.1 * x))**2)
    return x, y + offset


def grid(path, trim, stride_j, redistribute):
    raw = path.read_bytes()
    data = raw.split()
    blocks, ni, nj = map(int, data[:3])
    if hashlib.sha256(raw).hexdigest() != GRIDS.get(ni) or path.name != f"n0012_{ni}-{nj}.p2dfmt":
        raise ValueError("Expected the matching pinned TMR 2D grid, uncompressed")
    assert blocks == 1 and len(data) == 3 + 2 * ni * nj
    xy = list(zip(map(float, data[3:3 + ni * nj]), map(float, data[3 + ni * nj:])))
    # i traverses the lower surface upstream, then the upper surface downstream.
    # Join the two wake cuts point for point, including the sharp trailing edge.
    wake = (ni - 1) * 3 // 14
    # Keep every airfoil vertex and the inner mesh exactly as published. Delete
    # matched rows from the far boundary and columns from both wake exits only.
    if not 0 <= trim < wake or (nj - 1 - trim) % stride_j:
        raise ValueError("Invalid C-grid subset")
    xy = [xy[j * ni + i] for j in range(0, nj - trim, stride_j) for i in range(trim, ni - trim)]
    ni, nj, wake = ni - 2*trim, (nj - 1 - trim)//stride_j + 1, wake - trim
    if redistribute:
        xy[ni:-ni] = [wake_spacing(x, y) for x, y in xy[ni:-ni]]
    xs, ys = zip(*xy)
    details = dict(ni=ni, nj=nj, trim=trim, strideJ=stride_j, wake=redistribute,
                   x=[min(xs), max(xs)], y=[min(ys), max(ys)],
                   exit=xy[0][0], firstRow=math.dist(xy[ni//2], xy[ni//2+ni]))
    print("GMK-GRID", json.dumps(details), flush=True)
    indices, points = [], []
    for i, point in enumerate(xy):
        if ni - 1 - wake <= i < ni:
            assert math.dist(xy[ni - 1 - i], point) < 1e-8
            indices.append(ni - 1 - i)
        else:
            indices.append(len(points))
            points.append(point)
    span = len(points)
    patches = {"foil": [], "far": [], "outlet": [], "sides": []}
    internal, pending = [], {}
    for j in range(nj - 1):
        for i in range(ni - 1):
            cell = j * (ni - 1) + i
            k = j * ni + i
            corners = [indices[p] for p in (k, k+1, k+1+ni, k+ni)]
            patches["sides"].append((cell, corners[::-1]))
            patches["sides"].append((cell, [v + span for v in corners]))
            for a, b in zip(corners, corners[1:] + corners[:1]):
                face = [a, b, b + span, a + span]
                if (b, a) in pending:
                    owner, reverse, _ = pending.pop((b, a))
                    internal.append((owner, cell, reverse))
                else:
                    # Surface and wake edges lie on the first row.
                    patch = "foil" if a <= ni - 2 - wake and b <= ni - 2 - wake else (
                        "far" if k + ni >= (nj - 1) * ni and a >= span - ni and b >= span - ni else "outlet")
                    pending[a, b] = (cell, face, patch)
    for cell, face, patch in pending.values():
        patches[patch].append((cell, face))
    assert len(patches["foil"]) == ni - 1 - 2 * wake
    assert len(patches["outlet"]) == 2 * (nj - 1)
    assert len(patches["far"]) == ni - 1
    internal.sort()
    faces = [f for _, _, f in internal]
    owners = [o for o, _, _ in internal]
    neighbours = [n for _, n, _ in internal]
    boundary = []
    for name, items in patches.items():
        kind = {"foil": "wall", "sides": "empty"}.get(name, "patch")
        boundary.append(f"{name} {{ type {kind}; nFaces {len(items)}; startFace {len(faces)}; }}")
        owners.extend(o for o, _ in items)
        faces.extend(f for _, f in items)

    def mesh_file(name, kind, entries):
        write("constant/polyMesh/" + name, f"{len(entries)}\n(\n" + "\n".join(map(str, entries)) + "\n)", kind)

    mesh_file("points", "vectorField", [f"({x} {y} {z})" for z in [0, 0.1] for x, y in points])
    mesh_file("faces", "faceList", ["4(" + " ".join(map(str, f)) + ")" for f in faces])
    mesh_file("owner", "labelList", owners)
    mesh_file("neighbour", "labelList", neighbours)
    mesh_file("boundary", "polyBoundaryMesh", boundary)
    # Preserve the C-grid logical indexing in order to locate actual checkMesh
    # flags. The owner of a face is just one of its adjacent cells.
    def locate(labels):
        indices = [divmod(label, ni - 1) for label in labels]
        over_foil = [(j, i) for j, i in indices if wake <= i < ni - 1 - wake]
        return {"count": len(indices), "foilColumns": len(over_foil),
                "foilFlags": [dict(j=j, i=i, xy=xy[j*ni+i], nextPoint=xy[j*ni+i+1], outer=xy[(j+1)*ni+i])
                              for j, i in over_foil[:6]],
                "wakeColumns": len(indices) - len(over_foil),
                "touchingFoil": sum(j == 0 for j, i in over_foil),
                "rowRange": [min(j for j, i in indices), max(j for j, i in indices)]}

    def flagged_cells():
        result = {}
        for name in ("highAspectRatioCells", "nonOrthoFaces"):
            paths = list(Path(".").glob("*/polyMesh/sets/" + name))
            if not paths:
                continue
            text = paths[0].read_text().split("}", 1)[-1]
            body = re.search(r"(\d+)\s*\(([\s0-9]*)\)", text)
            if not body:
                raise ValueError("Invalid checkMesh set " + name)
            labels = list(map(int, body[2].split()))
            if len(labels) != int(body[1]):
                raise ValueError("Incomplete checkMesh set " + name)
            if labels:
                result[name] = locate(labels if name.endswith("Cells") else [owners[i] for i in labels])
        return result

    def sections(step, c, s, nu):
        """Integrate final pressure from cell values and the actual foil edges.

        The foil has zeroGradient p. Vector area per unit span points out
        of the fluid. Keep the integrated projection separate from Cf.
        """
        def scalar(name):
            field = (Path(str(step)) / name).read_text()
            body = field.split("internalField", 1)[1].split("(", 1)[1].split(")", 1)[0]
            values = list(map(float, body.split()))
            if len(values) != (ni - 1) * (nj - 1) or not all(map(math.isfinite, values)):
                raise ValueError(f"Incomplete field {name}")
            return values

        p, nut = scalar("p"), scalar("nut")
        cuts = [0.01, 0.05, 0.25, 0.75, 1.0]
        rows = []
        for side, start, end in [("lower", wake, ni//2), ("upper", ni//2, ni - 1 - wake)]:
            parts = [dict(until=x, cd=0., cl=0., cells=0) for x in cuts]
            for i in range(start, end):
                (x0, y0), (x1, y1) = xy[i:i+2]
                dx, dy = x1-x0, y1-y0
                part = next(b for b in parts if (x0+x1)/2 <= b["until"])
                cp = p[i] / (0.5 * 50**2)
                part["cd"] += cp * (c*dy - s*dx)
                part["cl"] += cp * (-s*dy - c*dx)
                part["cells"] += 1
            minimum = min(range(start, end), key=p.__getitem__)
            rows.append(dict(side=side, cpMin=p[minimum]/(0.5 * 50**2),
                             xMin=(xy[minimum][0]+xy[minimum+1][0])/2, bins=parts))
        # A local sample on the upstream centreline, not a turbulence BC.
        j = min(range(nj - 1), key=lambda k: abs((xy[k*ni+ni//2][0]+xy[(k+1)*ni+ni//2][0])/2 + 1))
        i = j*(ni-1)+ni//2
        return dict(pressure=rows, upstream=dict(
            x=(xy[j*ni+ni//2][0]+xy[(j+1)*ni+ni//2][0])/2, eddyRatio=nut[i]/nu))

    return (ni - 1) * (nj - 1), flagged_cells, details, sections


def case(angle, steps, fixed_steps, low_re, reynolds, model):
    alpha = math.radians(angle)
    c, s = math.cos(alpha), math.sin(alpha)
    u = 50
    nu = u / reynolds
    k = 1.5 * (u * 0.00052) ** 2
    omega = k / (nu * 0.009)
    write("constant/transportProperties", f"transportModel Newtonian;\nnu {nu};")
    closure = "SpalartAllmaras" if model == "sa" else "kOmegaSST"
    sustain = (f"kOmegaSSTCoeffs {{ decayControl yes; kInf {k}; omegaInf {omega}; }}"
               if model == "sustained" else "")
    write("constant/turbulenceProperties",
          f"simulationType RAS;\nRAS {{ RASModel {closure}; turbulence on; printCoeffs on; {sustain} }}")
    write("system/controlDict", f"""
application simpleFoam;
startFrom startTime;
startTime 0;
stopAt endTime;
endTime {steps};
deltaT 1;
writeControl timeStep;
writeInterval {steps};
writePrecision 10;
functions
{{
    yPlus
    {{
        type yPlus;
        libs (fieldFunctionObjects);
        executeControl writeTime;
        writeControl writeTime;
        useWallFunction false;
    }}
    forces
    {{
        type forces;
        libs (forces);
        writeControl timeStep;
        writeInterval 1;
        log no;
        patches (foil);
        rho rhoInf;
        rhoInf 1.205;
        CofR (0.25 0 0);
    }}
    forceCoeffs
    {{
        type forceCoeffs;
        libs (forces);
        writeControl timeStep;
        writeInterval 1;
        log no;
        patches (foil);
        rho rhoInf;
        rhoInf 1.205;
        magUInf {u};
        lRef 1;
        Aref 0.1;
        CofR (0.25 0 0);
        dragDir ({c} {s} 0);
        liftDir ({-s} {c} 0);
        pitchAxis (0 0 1);
    }}
}}""")
    write("system/fvSchemes", """
ddtSchemes { default steadyState; }
gradSchemes { default Gauss linear; }
divSchemes
{
    default none;
    div(phi,U) bounded Gauss linearUpwind grad(U);
    div(phi,k) bounded Gauss upwind;
    div(phi,omega) bounded Gauss upwind;
    div(phi,nuTilda) bounded Gauss upwind;
    div((nuEff*dev2(T(grad(U))))) Gauss linear;
}
laplacianSchemes { default Gauss linear limited corrected 0.5; }
interpolationSchemes { default linear; }
snGradSchemes { default limited corrected 0.5; }
wallDist { method meshWave; }
""")
    stop = "" if fixed_steps else 'residualControl { p 1e-5; U 1e-6; "(k|omega|nuTilda)" 1e-6; }'
    write("system/fvSolution", """
solvers
{
    p { solver GAMG; smoother GaussSeidel; tolerance 1e-8; relTol 0.01; }
    "(U|k|omega|nuTilda)" { solver smoothSolver; smoother symGaussSeidel; tolerance 1e-9; relTol 0.1; }
}
SIMPLE
{
    nNonOrthogonalCorrectors 1;
    STOP
}
relaxationFactors { fields { p 0.3; } equations { U 0.7; k 0.6; omega 0.6; nuTilda 0.6; } }
""".replace("STOP", stop))
    for field, dims, value, wall in [
        ("U", "0 1 -1", f"({c*u} {s*u} 0)", "noSlip"),
        ("p", "0 2 -2", "0", "zeroGradient"),
        ("k", "0 2 -2", k, "kqRWallFunction"),
        ("omega", "0 0 -1", omega, "omegaWallFunction"),
        ("nuTilda", "0 2 -1", nu * 3, "fixedValue"),
        ("nut", "0 2 -1", nu * 0.009, "nutUSpaldingWallFunction"),
    ]:
        if (field == "nuTilda" and model != "sa") or (field in ("k", "omega") and model == "sa"):
            continue
        far = "inletOutlet; inletValue $internalField"
        outlet = "zeroGradient"
        if field == "p":
            far, outlet = "zeroGradient", "fixedValue"
        if field == "nut":
            far = outlet = "calculated"
        wall_value = "uniform 0" if field == "nuTilda" else "$internalField"
        if low_re and field in ("k", "nut"):
            wall = "fixedValue" if field == "k" else "nutLowReWallFunction"
            wall_value = "uniform 0"
        write("0/" + field, f"""
dimensions [{dims} 0 0 0 0];
internalField uniform {value};
boundaryField
{{
    foil {{ type {wall}; value {wall_value}; }}
    far {{ type {far}; value $internalField; }}
    outlet {{ type {outlet}; value $internalField; }}
    sides {{ type empty; }}
}}""", "volVectorField" if field == "U" else "volScalarField")


def execute(binary, timeout=1200):
    with open("log." + binary, "w") as log:
        proc = subprocess.run([binary], stdout=log, stderr=subprocess.STDOUT, timeout=timeout)
    output = Path("log." + binary).read_text()
    if proc.returncode or not re.search(r"(?m)^End\s*$", output):
        raise RuntimeError(output[-1600:])
    return output


def solve(path, angle, steps, fixed_steps, low_re, reynolds, trim, stride_j, redistribute, mesh_only, model):
    started = time.monotonic()
    cells, flagged_cells, geometry, sections = grid(path, trim, stride_j, redistribute)
    case(angle, steps, fixed_steps, low_re, reynolds, model)
    check = execute("checkMesh")
    print(check[-850:], flush=True)
    # The published C-grid joins a y+ wall spacing to a 500-chord wake. Preserve the
    # original cells for this diagnostic. Never treat a stretched grid as a clean pass.
    defects = [line.strip() for line in check.splitlines() if "***" in line]
    if "Mesh OK." not in check and not (
        "Failed 1 mesh checks." in check and len(defects) == 1 and "High aspect ratio cells" in defects[0]
        and "Cell volumes OK" in check and "Face pyramids OK" in check and "Non-orthogonality check OK" in check
    ):
        raise ValueError("Unexpected mesh defect")
    locations = flagged_cells()
    if defects and "highAspectRatioCells" not in locations:
        raise ValueError("Missing checkMesh aspect ratio set")
    if mesh_only:
        print("GMK-MESH", json.dumps(dict(geometry=geometry, locations=locations, warnings=defects,
              checks=[s.strip() for s in check.splitlines() if re.search("non-orthog|aspect ratio|skewness", s, re.I)])))
        return
    limit = 2700 if geometry["ni"] > 800 else 1200
    if steps > 4800:
        limit = 6600 if steps > 6400 else 4800
    log = execute("simpleFoam", timeout=limit)
    # Use the first pressure correction at the last iteration.
    residuals = {}
    last = re.split(r"(?m)^Time = \d+\s*$", log)[-1]
    for key, value in re.findall(r"Solving for (\w+), Initial residual = ([^,]+)", last):
        residuals.setdefault(key, float(value))
    variables = {"nuTilda"} if model == "sa" else {"k", "omega"}
    if not ({"Ux", "Uy", "p"} | variables).issubset(residuals):
        raise ValueError("Incomplete final solver log")
    if model == "sustained" and not re.search(r"decayControl\s+(yes|true|on|1);", log):
        raise ValueError("SST sustainment was not echoed by the solver")
    table = Path("postProcessing/forceCoeffs/0/coefficient.dat").read_text().splitlines()
    header = next(row[1:].split() for row in table if re.match(r"#\s*Time\s", row))
    # The final write on a SIMPLE stop can repeat the last iteration.
    # Give each physical sample the same weight as in the native Web result reader.
    data = []
    records = 0
    for line in table:
        if not line.strip() or line.startswith("#"):
            continue
        row = list(map(float, line.split()))
        if len(row) != len(header) or not all(math.isfinite(x) for x in row):
            raise ValueError("Invalid force record")
        while data and data[-1][0] >= row[0]:
            data.pop()
        data.append(row)
        records += 1
    if len(data) < 50:
        raise ValueError("Insufficient force history")
    result = {"meshWarnings": defects, "grid": path.name, "cells": cells, "angle": angle, "steps": len(data),
              "records": records, "residuals": residuals, "converged": "solution converged" in log,
              "continuity": re.findall("sum local = ([^,]+)", log)[-1]}
    for field, ref in zip(("Cl", "Cd"), REFERENCE[angle]):
        tail = [row[header.index(field)] for row in data[-(len(data)//5):]]
        mean = statistics.mean(tail)
        result[field] = {"mean": mean, "band": max(tail) - min(tail), "ref": ref, "errorPct": 100*(mean/ref - 1)}
    last_time = int(re.findall(r"(?m)^Time = (\d+)\s*$", log)[-1])
    if [row[0] for row in data] != list(range(1, last_time + 1)) or (fixed_steps and last_time != steps):
        raise ValueError("Load coverage differs from solver time")
    forces = Path("postProcessing/forces/0/force.dat").read_text().splitlines()
    names = next(row[1:].split() for row in forces if re.match(r"#\s*Time\s", row))
    values = {row[0]: row for line in forces if line.strip() and not line.startswith("#")
              for row in [list(map(float, line.split()))]}
    if sorted(values) != [row[0] for row in data]:
        raise ValueError("Force and coefficient times differ")
    alpha = math.radians(angle)
    c, s = math.cos(alpha), math.sin(alpha)

    def project(row, kind, x, y):
        return (x * row[names.index(kind + "_x")] + y * row[names.index(kind + "_y")]) / (0.5 * 1.205 * 50**2 * 0.1)

    tail = [values[row[0]] for row in data[-(len(data)//5):]]
    for field, x, y in (("Cd", c, s), ("Cl", -s, c)):
        for kind in ("pressure", "viscous"):
            result[field][kind] = statistics.mean(project(row, kind, x, y) for row in tail)
        split = result[field]["pressure"] + result[field]["viscous"]
        if not math.isclose(split, result[field]["mean"], abs_tol=1e-7):
            raise ValueError(f"{field} force mismatch {split} vs {result[field]}")
        result[field]["last"] = data[-1][header.index(field)]
        result[field]["previousMean"] = statistics.mean(
            row[header.index(field)] for row in data[-2*len(tail):-len(tail)])
        for checkpoint in (3200, 6400):
            if last_time > checkpoint:
                result[field][f"meanAt{checkpoint}"] = statistics.mean(
                    row[header.index(field)] for row in data[checkpoint*4//5:checkpoint])
                result[field][f"lastAt{checkpoint}"] = data[checkpoint-1][header.index(field)]
    wall = Path("postProcessing/yPlus/0/yPlus.dat").read_text()
    result["yPlus"] = list(map(float, next(row.split()[-3:] for row in reversed(wall.splitlines())
                                          if "foil" in row)))
    result.update(flagLocations=locations, reynolds=reynolds, fixedSteps=fixed_steps, lowReWall=low_re,
                  model=model,
                  meshDetail=[line.strip() for line in check.splitlines()
                              if re.search("non-orthog|aspect ratio|skewness", line, re.I)])
    result["geometry"] = geometry
    result["balanceAccepted"] = 0 <= float(result["continuity"]) <= 1e-3
    if not result["balanceAccepted"]:
        print("REJECTED: failed continuity. Retaining diagnostic loads only.", flush=True)
    result["sections"] = sections(last_time, c, s, 50 / reynolds)
    for field, a, b in (("cd", c, s), ("cl", -s, c)):
        integrated = sum(part[field] for side in result["sections"]["pressure"] for part in side["bins"])
        reference = project(values[last_time], "pressure", a, b)
        if result["balanceAccepted"] and not math.isclose(integrated, reference, abs_tol=1e-7):
            raise ValueError(f"{field} surface pressure mismatch {integrated} vs {reference}")
    result["windows"] = [{field: statistics.mean(row[header.index(field)] for row in data[i-100:i])
                          for field in ("Cl", "Cd")} for i in range(100, len(data)+1, 100)]
    children = resource.getrusage(resource.RUSAGE_CHILDREN)
    result["cost"] = dict(elapsed=time.monotonic()-started,
                          cpu=time.process_time()+children.ru_utime+children.ru_stime,
                          solverMaxRssKiB=children.ru_maxrss,
                          diskBytes=sum(p.stat().st_blocks * 512 for p in Path(".").rglob("*") if p.is_file()))
    print("GMK-NACA", json.dumps(result, allow_nan=False), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("grid", type=Path)
    parser.add_argument("--angle", type=float, choices=REFERENCE, default=4.04)
    parser.add_argument("--reynolds", type=int, choices=(6000000, 5950000), default=6000000)
    parser.add_argument("--steps", type=int, default=1800)
    parser.add_argument("--fixed-steps", action="store_true")
    parser.add_argument("--low-re", action="store_true")
    parser.add_argument("--trim", type=int, choices=(0, 4, 8, 16, 32), default=0)
    parser.add_argument("--wake", action="store_true")
    parser.add_argument("--stride-j", type=int, choices=(1, 2, 4), default=1)
    parser.add_argument("--mesh-only", action="store_true")
    parser.add_argument("--model", choices=("sst", "sa", "sustained"), default="sst")
    args = parser.parse_args()
    if os.environ.get("WM_PROJECT_VERSION") != "v2506":
        raise RuntimeError("Run inside the GMK OpenFOAM v2506 lab")
    source = args.grid.resolve()
    with tempfile.TemporaryDirectory() as work:
        os.chdir(work)
        solve(source, args.angle, args.steps, args.fixed_steps, args.low_re, args.reynolds,
              args.trim, args.stride_j, args.wake, args.mesh_only, args.model)
