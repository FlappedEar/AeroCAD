// SPDX-License-Identifier: GPL-3.0-or-later
// Where the Move tool has put a part that is not applied yet: scaled and turned about its middle, then moved.
import * as THREE from "three";
import type { FeatureOrder, Plane, Ray, Turn, Vec3 } from "./api";

export type Placement = { translate: Vec3; rotation: THREE.Quaternion; scale: number };

export const STILL: Placement = { translate: [0, 0, 0], rotation: new THREE.Quaternion(), scale: 1 };

const angleOf = (q: THREE.Quaternion) => 2 * Math.atan2(Math.hypot(q.x, q.y, q.z), Math.abs(q.w));

export const isStill = ({ translate, rotation, scale }: Placement) =>
  Math.hypot(...translate) < 1e-9 && angleOf(rotation) < 1e-9 && Math.abs(scale - 1) < 1e-9;

export function matrixOf({ translate, rotation, scale }: Placement, center: THREE.Vector3) {
  const position = center.clone().multiplyScalar(-scale).applyQuaternion(rotation).add(center).add(new THREE.Vector3(...translate));
  return new THREE.Matrix4().compose(position, rotation, new THREE.Vector3(scale, scale, scale));
}

/** As the engine takes it: an axis and degrees. */
export function toTurn({ translate, rotation, scale }: Placement): Turn {
  const axis = new THREE.Vector3(rotation.x, rotation.y, rotation.z);
  if (rotation.w < 0) axis.negate();
  const none = axis.length() < 1e-12;
  return {
    translate, scale,
    axis: none ? [0, 0, 1] : axis.normalize().toArray(),
    angle: none ? 0 : THREE.MathUtils.radToDeg(angleOf(rotation)),
  };
}

/** The same for a body of the timeline: a feature that turns it about the middle it has now. The axis is always
 * there and by its name when it has one, so that the dialog of the step shows this turn, as in the desktop application. */
export function toFeature(body: number, placement: Placement, center: Vec3): FeatureOrder {
  const { translate, axis, angle, scale } = toTurn(placement);
  const named = axis.findIndex((_, i) => axis.every((v, j) => i === j || Math.abs(v) < 1e-12));
  return {
    type: "move",
    params: {
      body, center, translate, scale,
      axis: named < 0 ? axis : "XYZ"[named],
      angle: named >= 0 && axis[named]! < 0 ? -angle : angle,
    },
  };
}

export function fromTurn({ translate, axis, angle, scale }: Turn): Placement {
  const about = new THREE.Vector3(...axis).normalize();
  return { translate, scale, rotation: new THREE.Quaternion().setFromAxisAngle(about, THREE.MathUtils.degToRad(angle)) };
}

/** Degrees about the X, then the Y, then the Z axis of the world, as in the desktop application. */
export const toDegrees = (rotation: THREE.Quaternion): Vec3 => {
  const { x, y, z } = new THREE.Euler().setFromQuaternion(rotation, "ZYX");
  return [x, y, z].map(THREE.MathUtils.radToDeg) as Vec3;
};
export const fromDegrees = (degrees: Vec3) =>
  new THREE.Quaternion().setFromEuler(new THREE.Euler(...(degrees.map(THREE.MathUtils.degToRad) as Vec3), "ZYX"));

/** A click on the part where it is drawn, as one on the part where the engine has it. */
export function unplaced(ray: Ray, section: Plane | null, at: Placement, center: Vec3) {
  const back = matrixOf(at, new THREE.Vector3(...center)).invert();
  const point = (p: Vec3) => new THREE.Vector3(...p).applyMatrix4(back).toArray();
  const direction = (d: Vec3) => new THREE.Vector3(...d).applyQuaternion(at.rotation.clone().invert()).toArray();
  return {
    origin: point(ray.origin),
    direction: direction(ray.direction),
    section: section && { origin: point(section.origin), normal: direction(section.normal) },
  };
}
