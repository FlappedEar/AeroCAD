// SPDX-License-Identifier: GPL-3.0-or-later
import * as T from "three";
import { geometry, type Layer } from "./WindScene";

export type Field = { points: Float32Array; indices: Uint32Array; lines: boolean; cp?: Float32Array; u?: Float32Array };
export type Quantity = "Cp" | "Pa" | "speed";
export type Range = [number, number];

export function decodeField(data: ArrayBuffer): Field {
  const [magic, flags = 0, n = 0, count = 0] = new Uint32Array(data, 0, 4);
  const lines = !!(flags & 1);
  const words = n * (3 + (flags & 2 ? 1 : 0) + (flags & 4 ? 3 : 0));
  if (magic !== 0x31464341 || flags > 7 || !n || !count || count % (lines ? 2 : 3) ||
    data.byteLength !== 4 * (4 + words + count)) throw new Error("Invalid solver field");
  let offset = 16;
  const read = (size: number) => {
    const values = new Float32Array(data, offset, size);
    offset += size * 4;
    return values;
  };
  const points = read(n * 3);
  const cp = flags & 2 ? read(n) : undefined;
  const u = flags & 4 ? read(n * 3) : undefined;
  return { points, cp, u, lines, indices: new Uint32Array(data, offset, count) };
}

export function samples(f: Field, metric: Quantity, dynamicPressure: number) {
  if (metric === "Cp") return f.cp;
  if (metric === "Pa") return f.cp?.map(v => v * dynamicPressure);
  if (!f.u) return undefined;
  const speed = new Float32Array(f.points.length / 3);
  for (let i = 0; i < speed.length; ++i) speed[i] = Math.hypot(f.u[3*i]!, f.u[3*i+1]!, f.u[3*i+2]!);
  return speed;
}

export const palette = (speed: boolean) => speed
  ? ["#243b9e", "#118bd2", "#10c8b3", "#f7e359", "#ff752e"]
  : ["#1843aa", "#319bdb", "#f1f5fa", "#fc9860", "#b21c37"];

function paint(mesh: T.BufferGeometry, values: Float32Array, range: Range, speed: boolean) {
  const [min, max] = range;
  const stops = palette(speed).map(c => new T.Color(c));
  const colors = new Float32Array(values.length * 3);
  const c = new T.Color();
  for (let i = 0; i < values.length; ++i) {
    const t = 4 * Math.max(0, Math.min(1, (values[i]! - min) / (max - min)));
    const k = Math.min(3, Math.floor(t));
    c.copy(stops[k]!).lerp(stops[k+1]!, t - k).toArray(colors, i*3);
  }
  mesh.setAttribute("color", new T.BufferAttribute(colors, 3));
}

// Compute travel time along each directed OpenFOAM polyline. Do not join separate
// tracks or cross zero-velocity gaps. Playback is slowed relative to free stream.
function particles(group: T.Group, f: Field, speed: Float32Array, duration: number) {
  const tracks: { ids: number[]; times: number[] }[] = [];
  const a = new T.Vector3(), b = new T.Vector3();
  let track: typeof tracks[number] | undefined;
  for (let i = 0; i < f.indices.length; i += 2) {
    const j = f.indices[i]!, k = f.indices[i+1]!;
    if (speed[j]! <= 1e-8 || speed[k]! <= 1e-8) { track = undefined; continue; }
    a.fromArray(f.points, 3*j);
    b.fromArray(f.points, 3*k);
    const dt = a.distanceTo(b) * 0.002 / (speed[j]! + speed[k]!);
    if (!dt) continue;
    if (!track || track.ids.at(-1) !== j) {
      track = { ids: [j], times: [0] };
      tracks.push(track);
    }
    track.ids.push(k);
    track.times.push(track.times.at(-1)! + dt);
  }
  const geo = new T.BufferGeometry();
  const dots = new T.BufferAttribute(new Float32Array(3 * tracks.length), 3);
  geo.setAttribute("position", dots);
  const points = new T.Points(geo, new T.PointsMaterial({ size: 3.5, sizeAttenuation: false, color: 0xffffff }));
  points.frustumCulled = false;
  group.add(points);
  return (elapsed: number) => {
    tracks.forEach(({ ids, times }, i) => {
      const t = (elapsed * duration + i * 0.618 * times.at(-1)!) % times.at(-1)!;
      let lo = 0, hi = times.length - 1;
      while (hi > lo + 1) {
        const mid = (lo + hi) >> 1;
        if (times[mid]! <= t) lo = mid;
        else hi = mid;
      }
      a.fromArray(f.points, 3 * ids[lo]!);
      b.fromArray(f.points, 3 * ids[hi]!);
      a.lerp(b, (t - times[lo]!) / (times[hi]! - times[lo]!));
      dots.setXYZ(i, a.x, a.y, a.z);
    });
    dots.needsUpdate = true;
  };
}

function arrows(group: T.Group, field: Field, speed: Float32Array, length: number, freeStream: number) {
  if (!field.u) return;
  const shape = new T.ConeGeometry(0.13, 1, 6);
  shape.translate(0, 0.5, 0);
  const glyphs = new T.InstancedMesh(shape, new T.MeshBasicMaterial({ color: 0x18202d }), 420);
  const transform = new T.Object3D();
  const y = new T.Vector3(0, 1, 0);
  const u = new T.Vector3();
  let count = 0;
  for (let i = 0; i < speed.length; i += Math.ceil(speed.length / 420)) {
    if (speed[i]! < 1e-6) continue;
    transform.position.fromArray(field.points, i * 3);
    transform.quaternion.setFromUnitVectors(y, u.fromArray(field.u, i * 3).normalize());
    transform.scale.setScalar(length * 0.07 * Math.min(2, speed[i]! / freeStream));
    transform.updateMatrix();
    glyphs.setMatrixAt(count++, transform.matrix);
  }
  glyphs.count = count;
  group.add(glyphs);
}

export type Display = {
  field: Field; body?: Field; values: Float32Array; speed: boolean; range: Range;
  opacity: number; vectors: boolean; animate: boolean; freeStream: number;
};

export function sceneFor(d: Display): Layer {
  const { field: f, body, opacity, values, speed, range } = d;
  const group = new T.Group();
  const object = body ?? f;
  const bounds = new T.Box3().setFromArray(object.points);
  const length = Math.max(...bounds.getSize(new T.Vector3()).toArray());
  const mesh = geometry(f.points, f.indices);
  paint(mesh, values, range, speed);
  if (body && opacity > 0) {
    const geo = geometry(body.points, body.indices);
    geo.computeVertexNormals();
    group.add(new T.Mesh(geo, new T.MeshStandardMaterial({ color: 0xafc3d6, side: T.DoubleSide,
      transparent: opacity < 1, opacity, depthWrite: opacity === 1 })));
  }
  if (f.lines) {
    group.add(new T.LineSegments(mesh, new T.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.84 })));
    if (d.animate) return { group, bounds, tick: particles(group, f, values, length / (1000 * d.freeStream)) };
  } else {
    const alpha = body ? 0.88 : opacity;
    group.add(new T.Mesh(mesh, new T.MeshBasicMaterial({ side: T.DoubleSide, vertexColors: true,
      transparent: alpha < 1, opacity: alpha, depthWrite: alpha === 1, polygonOffset: true, polygonOffsetFactor: 1 })));
    if (d.vectors && speed) arrows(group, f, values, length, d.freeStream);
  }
  return { group, bounds };
}
