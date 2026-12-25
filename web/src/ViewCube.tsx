// SPDX-License-Identifier: GPL-3.0-or-later
// The cube in the corner of the view (docs/ui.md): a click on a face, edge or corner looks from
// there, a drag orbits, the arrows turn by 90°. Drawn by the browser itself with CSS transforms, so
// its parts are plain buttons.
import { useRef, type PointerEvent, type RefObject } from "react";
import { Matrix4, Quaternion, Vector3 } from "three";
import type { Vec3 } from "./api";
import { Icon } from "./icons";
import type { View } from "./view";

type Face = { name: string; normal: Vec3; right: Vec3; up: Vec3 };
const FACES: Face[] = [
  { name: "Front", normal: [0, -1, 0], right: [1, 0, 0], up: [0, 0, 1] },
  { name: "Right", normal: [1, 0, 0], right: [0, 1, 0], up: [0, 0, 1] },
  { name: "Back", normal: [0, 1, 0], right: [-1, 0, 0], up: [0, 0, 1] },
  { name: "Left", normal: [-1, 0, 0], right: [0, -1, 0], up: [0, 0, 1] },
  { name: "Top", normal: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0] },
  { name: "Bottom", normal: [0, 0, -1], right: [1, 0, 0], up: [0, -1, 0] },
];
const STEPS = [
  { name: "Turn up", icon: "▲", right: 0, up: 1 },
  { name: "Turn down", icon: "▼", right: 0, up: -1 },
  { name: "Turn left", icon: "◀", right: -1, up: 0 },
  { name: "Turn right", icon: "▶", right: 1, up: 0 },
];
/** Half an edge of the cube in pixels, see .cube in style.css. */
const HALF = 30;

const css = (m: Matrix4) => `matrix3d(${m.elements.map((v) => v.toFixed(6)).join(",")})`;

/** Lays a face out: x to the right and, as always in CSS, y down. */
function place({ normal, right, up }: Face) {
  const n = new Vector3(...normal);
  const matrix = new Matrix4().makeBasis(new Vector3(...right), new Vector3(...up).negate(), n);
  return css(matrix.setPosition(n.multiplyScalar(HALF)));
}

/** The nine fields of a face: its middle, four edges and four corners, row by row. */
const fields = (face: Face) =>
  [1, 0, -1].flatMap((up) =>
    [-1, 0, 1].map((right) => {
      const from = face.normal.map((n, i) => n + face.right[i]! * right + face.up[i]! * up) as Vec3;
      const name = FACES.filter((f) => f.normal.some((n, i) => n !== 0 && n === from[i])).map((f) => f.name);
      return { from, middle: !right && !up, name: name.join(" ") };
    }),
  );

export function turnCube(cube: HTMLElement, camera: Quaternion) {
  const matrix = new Matrix4().makeRotationFromQuaternion(camera.clone().invert());
  cube.style.transform = css(new Matrix4().makeScale(1, -1, 1).multiply(matrix));
}

export function ViewCube({ view, cube }: { view: RefObject<View | null>; cube: RefObject<HTMLDivElement | null> }) {
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const down = (e: PointerEvent) => {
    if (e.button === 0) drag.current = { x: e.clientX, y: e.clientY, moved: false };
  };
  const move = (e: PointerEvent) => {
    const from = drag.current;
    if (!from) return;
    if (!(e.buttons & 1)) return void (drag.current = null); // released where the cube did not see it
    const [dx, dy] = [e.clientX - from.x, e.clientY - from.y];
    if (!from.moved && Math.hypot(dx, dy) < 4) return;
    // Only now: a captured pointer would take the click away from the button.
    if (!from.moved) e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, moved: true };
    view.current?.drag(dx * 2, dy * 2);
  };
  return (
    <div className="viewcube" role="group" aria-label="View" data-testid="viewcube">
      <div className="stage" onPointerDown={down} onPointerMove={move}
        onPointerUp={() => (drag.current = null)} onPointerCancel={() => (drag.current = null)}>
        <div className="cube" ref={cube}>
          {FACES.map((face) => (
            <div key={face.name} className="face" style={{ transform: place(face) }}>
              {fields(face).map(({ from, middle, name }) => (
                <button key={name} title={name} aria-label={name} tabIndex={middle ? 0 : -1}
                  onClick={() => view.current?.look(from)}>
                  {middle && name}
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>
      {STEPS.map(({ name, icon, right, up }) => (
        <button key={name} className="turn" title={name} aria-label={name} onClick={() => view.current?.turn(right, up)}>
          {icon}
        </button>
      ))}
      <button className="tool turn" title="Home view" aria-label="Home view" onClick={() => view.current?.look()}>
        <Icon name="home" />
      </button>
    </div>
  );
}
