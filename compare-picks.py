# SPDX-License-Identifier: GPL-3.0-or-later
"""One visible scan behind a box, clicked while editing its open shell."""
import json
import os
from pathlib import Path
import statistics
import struct
import subprocess
import time

root = Path(os.environ["RUNNER_TEMP"])
mesh = root / "grid.stl"
face = struct.Struct("<12fH")
with mesh.open("wb") as stream:
    stream.write(bytes(80) + struct.pack("<I", 1_000_000))
    for x in range(-500, 500):
        for y in range(-250, 250):
            a, b = (x, y, -10), (x + 1, y + 1, -10)
            stream.write(face.pack(0, 0, 1, *a, x+1, y, -10, *b, 0))
            stream.write(face.pack(0, 0, 1, *a, *b, x, y+1, -10, 0))

prefix = struct.Struct("<IQ")
def check(sha):
    proc = subprocess.Popen([root / ("worker-" + sha)], cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    def ask(op, **params):
        msg = json.dumps(dict(id=1, op=op, **params)).encode()
        proc.stdin.write(prefix.pack(len(msg), 0) + msg)
        proc.stdin.flush()
        length, size = prefix.unpack(proc.stdout.read(prefix.size))
        reply = json.loads(proc.stdout.read(length))
        assert not size and reply["ok"], reply
        return reply["data"]
    def cmd(name, **params):
        return ask("execute", name=name, params=params)["id"]

    scan = cmd("document.import", path=str(mesh))
    box = cmd("feature.box", size=[20, 10, 5])
    top = {"point": [10, 5, 5]}
    shell = cmd("feature.shell", body=box, faces=[top], thickness=1)
    before = ask("state")
    ray = dict(origin=[10, 5, 50], direction=[0, 0, -1], kind="face", among=[top])
    inside = ask("pick", **ray)
    assert abs(inside["point"][2] - 1) < 1e-6, inside
    times = []
    for _ in range(25):
        start = time.perf_counter()
        hit = ask("pick", before=shell, **ray)
        times.append(round(1000 * (time.perf_counter() - start), 2))
        assert hit["point"] == top["point"] and hit["body"] == box and hit["same"] == [0], hit
    assert ask("pick", **ray) == inside
    assert ask("state") == before
    assert ask("pick", origin=[35.25, 5.5, 50], direction=[0, 0, -1], kind="face")["part"] == scan
    proc.stdin.close()
    assert proc.wait(timeout=20) == 0
    print(f"{sha} samples_ms={times} median_ms={statistics.median(times)} p95_ms={sorted(times)[23]} max_ms={max(times)} unchanged=true", flush=True)

for commit in ("2c69294", "9299486", "2cc57c8", "2cc57c8", "9299486", "2c69294"):
    check(commit)
