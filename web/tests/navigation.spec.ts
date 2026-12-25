// SPDX-License-Identifier: GPL-3.0-or-later
// Projection, mouse schemes and touch, with real input events.
import type { Page } from "@playwright/test";
import { createWithScan, expect, newSession, part, test } from "./server";

const viewport = (page: Page) => page.getByTestId("viewport");

/** The camera when it has come to rest: position, rotation and millimetres per pixel at the model. */
async function camera(page: Page) {
  const read = async () => {
    const view = viewport(page);
    return `${await view.getAttribute("data-camera")} ${await view.getAttribute("data-scale")}`;
  };
  let last = await read();
  await expect(async () => {
    const before = last;
    await page.waitForTimeout(100);
    last = await read();
    expect(last).toBe(before);
  }).toPass();
  const values = last.split(" ").map(Number);
  return { position: values.slice(0, 3), rotation: values.slice(3, 7), scale: values[7]! };
}

async function middle(page: Page) {
  const box = (await viewport(page).boundingBox())!;
  return { left: box.x, top: box.y, x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Clicks with the Measure tool: the point the engine found and where the view marks it. */
async function hit(page: Page, x: number, y: number) {
  const answer = page.waitForResponse((r) => r.url().endsWith("/measure"));
  await page.mouse.click(x, y);
  const { a, b, distance } = await (await answer).json();
  return { point: (b ?? a).point as number[], distance: distance as number | undefined };
}

test("the orthographic view has the same size and hits the same points", async ({ app }) => {
  await createWithScan(app, "Projection");
  await app.getByRole("button", { name: "Front Right Top", exact: true }).first().click();
  const perspective = await camera(app);
  const button = app.getByRole("button", { name: "Orthographic" });
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
  const flat = await camera(app);
  expect(flat.scale).toBeCloseTo(perspective.scale, 3);
  expect(flat.rotation).toEqual(perspective.rotation);

  await app.keyboard.press("i");
  await camera(app); // the panel makes the view narrower
  const { left, top, x, y } = await middle(app);
  const circles = viewport(app).locator(".marks circle");
  const marked = async (at: number) => {
    const circle = circles.nth(at);
    return [left + Number(await circle.getAttribute("cx")), top + Number(await circle.getAttribute("cy"))] as const;
  };
  const near = (seen: readonly [number, number], px: number, py: number) =>
    expect(Math.hypot(seen[0] - px, seen[1] - py)).toBeLessThan(1.5);

  // What the engine finds lies under the pointer, also away from the middle and in depth.
  await hit(app, x - 90, y + 30);
  await expect(circles).toHaveCount(1);
  near(await marked(0), x - 90, y + 30);
  await hit(app, x + 70, y - 20);
  await expect(circles).toHaveCount(2);
  near(await marked(1), x + 70, y - 20);

  // The point under the pointer stays there while the wheel zooms.
  const before = (await hit(app, x + 60, y)).point;
  await app.mouse.wheel(0, -400);
  const closer = await camera(app);
  expect(closer.scale).toBeLessThan(flat.scale * 0.8);
  await app.keyboard.press("Escape");
  const after = (await hit(app, x + 60, y)).point;
  expect(Math.hypot(...after.map((v, i) => v - before[i]!))).toBeLessThan(closer.scale * 2);

  // Back in perspective the model keeps its size again, and the middle still shows the same point.
  await app.keyboard.press("Escape");
  const flatMiddle = (await hit(app, x, y)).point;
  await button.click();
  expect((await camera(app)).scale).toBeCloseTo(closer.scale, 3);
  await app.keyboard.press("Escape");
  const deepMiddle = (await hit(app, x, y)).point;
  expect(Math.hypot(...deepMiddle.map((v, i) => v - flatMiddle[i]!))).toBeLessThan(closer.scale * 2);
});

test("in the orthographic view pixels are millimetres everywhere, and fit and the ViewCube work", async ({ app }) => {
  await createWithScan(app, "Parallel");
  await app.getByRole("button", { name: "Orthographic" }).click();
  await app.getByRole("button", { name: "Top", exact: true }).first().click();
  await app.keyboard.press("i");
  await app.keyboard.press("F6");
  const { scale } = await camera(app);
  const { x, y } = await middle(app);
  const a = (await hit(app, x - 100, y)).point;
  const b = (await hit(app, x + 100, y)).point;
  expect(Math.abs(b[0]! - a[0]!)).toBeCloseTo(200 * scale, 1);
  const side = (await hit(app, x + 200, y)).point;
  expect(side[0]! - b[0]!).toBeCloseTo(100 * scale, 1);
  // A quarter turn keeps the scale.
  await app.getByRole("button", { name: "Turn down" }).click();
  expect((await camera(app)).scale).toBeCloseTo(scale, 3);
});

test("the middle button follows the chosen scheme, and the browser remembers it", async ({ app }) => {
  await createWithScan(app, "Schemes");
  const { x, y } = await middle(app);
  const drag = async (key?: "Shift" | "Control") => {
    const before = await camera(app);
    if (key) await app.keyboard.down(key);
    await app.mouse.move(x, y);
    await app.mouse.down({ button: "middle" });
    await app.mouse.move(x + 40, y + 40, { steps: 4 });
    await app.mouse.up({ button: "middle" });
    if (key) await app.keyboard.up(key);
    const after = await camera(app);
    const turned = after.rotation.some((v, i) => Math.abs(v - before.rotation[i]!) > 1e-3);
    if (turned) return "orbit";
    const moved = after.position.some((v, i) => Math.abs(v - before.position[i]!) > 1e-3);
    return !moved ? "nothing" : Math.abs(after.scale / before.scale - 1) > 0.05 ? "zoom" : "pan";
  };
  const mouse = app.getByLabel("Mouse");
  await expect(mouse).toHaveValue("fusion");
  expect([await drag(), await drag("Shift"), await drag("Control")]).toEqual(["pan", "orbit", "nothing"]);
  await mouse.selectOption("SolidWorks");
  expect([await drag(), await drag("Shift"), await drag("Control")]).toEqual(["orbit", "zoom", "pan"]);
  await mouse.selectOption("Blender");
  expect([await drag(), await drag("Shift"), await drag("Control")]).toEqual(["orbit", "pan", "zoom"]);
  await expect(app.locator("footer")).toContainText("Pan: Shift + right drag or Shift + middle drag.");

  await app.getByRole("button", { name: "Orthographic" }).click();
  await app.keyboard.press("ControlOrMeta+s");
  await expect(app.getByTestId("save-state")).toHaveText(/^Saved /);
  await app.reload();
  await expect(mouse).toHaveValue("blender");
  await expect(app.getByRole("button", { name: "Orthographic" })).toHaveAttribute("aria-pressed", "true");
});

test("the left button orbits, pans and zooms with a tool of the navigation bar, and still selects with a click", async ({ app }) => {
  await createWithScan(app, "Left button");
  const { x, y } = await middle(app);
  const drag = async () => {
    const before = await camera(app);
    await app.mouse.move(x, y);
    await app.mouse.down();
    await app.mouse.move(x + 30, y + 40, { steps: 5 });
    await app.mouse.up();
    const after = await camera(app);
    if (String(after.rotation) !== String(before.rotation)) return "orbit";
    return after.scale > before.scale * 1.05 ? "out" : after.scale < before.scale / 1.05 ? "in" : String(after.position) === String(before.position) ? "nothing" : "pan";
  };
  const bar = app.getByRole("toolbar", { name: "Navigation" });
  const tool = (name: string) => bar.getByRole("button", { name, exact: true });
  expect(await drag()).toBe("nothing");
  for (const [name, does] of [["Orbit", "orbit"], ["Pan", "pan"], ["Zoom", "out"]] as const) {
    await tool(name).click();
    await expect(tool(name)).toHaveAttribute("aria-pressed", "true");
    expect(await drag()).toBe(does);
  }
  await expect(app.getByTestId("part")).not.toHaveClass(/selected/); // no drag has selected anything
  await app.mouse.click(x, y);
  await expect(app.getByTestId("part")).toHaveClass(/selected/);

  // In the middle of painting an area: the view moves, and nothing is painted.
  await app.getByRole("button", { name: "Select area" }).click();
  await app.getByRole("button", { name: "Brush" }).click();
  expect(await drag()).toBe("out");
  await expect(viewport(app)).toHaveAttribute("data-area", "0");
  await tool("Zoom").click();
  await expect(tool("Zoom")).toHaveAttribute("aria-pressed", "false");
  expect(await drag()).toBe("nothing");
  await expect(viewport(app)).not.toHaveAttribute("data-area", "0");
});

test("directions can be reversed and the grid hidden, and the browser remembers it", async ({ app }) => {
  await createWithScan(app, "Reversed");
  const { x, y } = await middle(app);
  const wheel = async () => {
    const before = await camera(app);
    await app.mouse.move(x, y);
    await app.mouse.wheel(0, 200);
    return (await camera(app)).scale > before.scale ? "out" : "in";
  };
  /** How far to the right of the model the eye goes. */
  const orbit = async () => {
    await app.keyboard.press("F6");
    const before = await camera(app);
    await app.mouse.move(x, y);
    await app.mouse.down({ button: "right" });
    await app.mouse.move(x + 60, y, { steps: 4 });
    await app.mouse.up({ button: "right" });
    return Math.sign((await camera(app)).position[0]! - before.position[0]!);
  };
  expect(await wheel()).toBe("out");
  const turned = await orbit();
  expect(turned).not.toBe(0);
  await app.getByLabel("Reverse zoom").check();
  await app.getByLabel("Reverse orbit").check();
  await app.getByRole("button", { name: "Grid" }).click();
  expect(await wheel()).toBe("in");
  expect(await orbit()).toBe(-turned);
  await app.keyboard.press("ControlOrMeta+s");
  await expect(app.getByTestId("save-state")).toHaveText(/^Saved /);
  await app.reload();
  await expect(app.getByLabel("Reverse zoom")).toBeChecked();
  await expect(app.getByLabel("Reverse orbit")).toBeChecked();
  await expect(app.getByRole("button", { name: "Grid" })).toHaveAttribute("aria-pressed", "false");
  await app.waitForTimeout(400);
  expect(await wheel()).toBe("in");
});

test("one finger orbits, two pan and zoom, a tap selects", async ({ browser, server }) => {
  const page = await newSession(browser, server, { hasTouch: true });
  await createWithScan(page, "Touch");
  const { x, y } = await middle(page);
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", ...points: [number, number][]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([px, py], id) => ({ x: px, y: py, id })) });

  const start = await camera(page);
  await touch("touchStart", [x, y]);
  for (const i of [10, 20, 30, 40]) await touch("touchMove", [x + i, y]);
  await touch("touchEnd");
  const orbited = await camera(page);
  expect(orbited.rotation).not.toEqual(start.rotation);
  await expect(page.getByTestId("part")).not.toHaveClass(/selected/);

  await touch("touchStart", [x - 40, y]);
  await touch("touchStart", [x - 40, y], [x + 40, y]);
  for (const i of [50, 60, 70, 80]) await touch("touchMove", [x - i, y], [x + i, y]);
  await touch("touchEnd");
  const zoomed = await camera(page);
  expect(zoomed.rotation).toEqual(orbited.rotation);
  expect(zoomed.scale / orbited.scale).toBeLessThan(0.6);

  await touch("touchStart", [x - 40, y]);
  await touch("touchStart", [x - 40, y], [x + 40, y]);
  for (const i of [10, 20, 30]) await touch("touchMove", [x - 40, y + i], [x + 40, y + i]);
  await touch("touchEnd");
  const panned = await camera(page);
  expect(panned.rotation).toEqual(orbited.rotation);
  expect(panned.position).not.toEqual(zoomed.position);

  await touch("touchStart", [x, y]);
  await touch("touchEnd");
  await expect(page.getByTestId("part")).toHaveClass(/selected/);
  await expect(part(page)).toHaveAttribute("aria-pressed", "true");
  await page.context().close();
});

test("a second button pressed during a drag does not leave the view hanging on the pointer", async ({ app }) => {
  await createWithScan(app, "Two buttons");
  await camera(app); // the fit animation has ended
  const { x, y } = await middle(app);
  await app.mouse.move(x, y);
  await app.mouse.down({ button: "right" });
  await app.mouse.move(x + 30, y, { steps: 4 });
  await app.mouse.down({ button: "left" });
  await app.mouse.up({ button: "right" });
  await app.mouse.up({ button: "left" });
  const rest = await camera(app);
  await app.mouse.move(x + 130, y + 60, { steps: 5 }); // no button is held
  const after = await camera(app);
  expect(after.rotation).toEqual(rest.rotation);
  expect(after.position).toEqual(rest.position);
  await app.mouse.click(x, y);
  await expect(app.getByTestId("part")).toHaveClass(/selected/);
});
