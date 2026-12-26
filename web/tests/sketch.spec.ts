// SPDX-License-Identifier: GPL-3.0-or-later
// Sketches: what clicks draw, what they snap to, and the solids that are made from the closed areas.
import type { Page } from "@playwright/test";
import { createWithScan, expect, importFile, newSession, part, save, saveState, shown, test } from "./server";

const view = (page: Page) => page.getByTestId("viewport");
const panel = (page: Page, name: string) => page.getByRole("complementary", { name, exact: true });
const timeline = (page: Page) => page.getByRole("region", { name: "Timeline" });
const chip = (page: Page, name: string) => timeline(page).getByRole("button", { name, exact: true });
const curves = (page: Page) => page.getByTestId("curves");
const profiles = (page: Page) => page.getByTestId("profiles");
const tool = (page: Page, name: string) => page.getByRole("toolbar", { name: "Sketch tools" }).getByRole("button", { name, exact: true });
const size = (page: Page) => page.getByTestId("size");

async function create(page: Page, name: string) {
  await page.getByLabel("Name of the new project").fill(name);
  await page.keyboard.press("Enter");
  await expect(timeline(page)).toBeVisible();
}

async function open(page: Page, menu: "Create" | "Modify", kind: string) {
  await page.getByRole("button", { name: menu, exact: true }).click();
  await page.getByRole("menuitem", { name: kind, exact: true }).click();
  await expect(panel(page, kind)).toBeVisible();
}

/** The camera has arrived. */
async function still(page: Page) {
  let last = "";
  await expect(async () => {
    const now = (await view(page).getAttribute("data-camera"))!;
    const before = last;
    last = now;
    expect(now).toBe(before);
  }).toPass({ intervals: [150] });
}

/** An opened sketch fills the view; this leaves room beside it, at least 0.12 mm for each pixel. */
async function room(page: Page) {
  const box = (await view(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(async () => {
    await page.mouse.wheel(0, 200);
    await still(page);
    expect(Number((await view(page).getAttribute("data-board"))!.split(" ")[2])).toBeGreaterThan(0.12);
  }).toPass({ intervals: [50], timeout: 15_000 });
}

async function sketchOn(page: Page, plane: string) {
  await open(page, "Create", "Sketch");
  await panel(page, "Sketch").getByRole("button", { name: plane }).click();
  await expect(curves(page)).toHaveText("0");
  await still(page);
}

/** A place on the sketch that is looked at straight, in the window. */
async function pixel(page: Page, u: number, v: number) {
  const box = (await view(page).boundingBox())!;
  const [x, y, mm] = (await view(page).getAttribute("data-board"))!.split(" ").map(Number);
  return [box.x + x! + u / mm!, box.y + y! - v / mm!] as const;
}
async function click(page: Page, ...places: [number, number][]) {
  for (const [u, v] of places) await page.mouse.click(...(await pixel(page, u, v)));
}

test("curves are drawn with clicks, drags and typed sizes, and turning the view draws nothing", async ({ app }) => {
  await create(app, "Draw");
  await sketchOn(app, "XY");
  const sketch = panel(app, "Sketch");

  // Lines go on from each other until they meet an existing point.
  await click(app, [0.4, -0.3], [40, 0]);
  await expect(curves(app)).toHaveText("1");
  const camera = await view(app).getAttribute("data-camera");
  const [x, y] = await pixel(app, 60, 40);
  await app.mouse.move(x, y);
  await app.mouse.down({ button: "right" });
  await app.mouse.move(x + 60, y + 30, { steps: 4 });
  await app.mouse.up({ button: "right" });
  await app.mouse.wheel(0, 200);
  await app.keyboard.down("Shift");
  await app.mouse.down({ button: "middle" });
  await app.mouse.move(x, y, { steps: 4 });
  await app.mouse.up({ button: "middle" });
  await app.keyboard.up("Shift");
  await still(app);
  expect(await view(app).getAttribute("data-camera")).not.toBe(camera);
  await expect(curves(app)).toHaveText("1");
  await chip(app, "Sketch1").dblclick(); // it is open already, and stays as it is
  await expect(curves(app)).toHaveText("1");
  await sketch.getByRole("button", { name: "Finish sketch" }).click();
  await chip(app, "Sketch1").dblclick();
  await expect(curves(app)).toHaveText("1");
  await still(app);
  await click(app, [40, 0], [40, 30], [0, 30], [0, 0]);
  await expect(curves(app)).toHaveText("4");
  await expect(profiles(app)).toHaveText("1");
  await click(app, [70, 30]);
  await expect(curves(app), "the chain has ended, so this only starts another").toHaveText("4");
  await app.keyboard.press("Escape");

  // A circle with a typed diameter, which can be an expression, and a drag for a rectangle.
  await app.keyboard.press("c");
  await click(app, [20, 15]);
  await app.keyboard.type("2 * 5");
  await expect(sketch.getByLabel("Diameter")).toHaveValue("2 * 5");
  await app.keyboard.press("Enter");
  await expect(curves(app)).toHaveText("5");
  await expect(profiles(app)).toHaveText("2");
  await app.keyboard.press("r");
  await app.mouse.move(...(await pixel(app, -60, 0)));
  await app.mouse.down();
  await app.mouse.move(...(await pixel(app, -50, 10)), { steps: 3 });
  await app.mouse.move(...(await pixel(app, -40, 20)), { steps: 3 });
  await app.mouse.up();
  await expect(curves(app)).toHaveText("9");
  await expect(profiles(app)).toHaveText("3");

  // Undo takes back one curve at a time, and Delete the chosen ones, never a part.
  await app.keyboard.press("ControlOrMeta+z");
  await expect(curves(app)).toHaveText("5");
  await app.keyboard.press("Escape");
  await click(app, [25, 15]);
  await expect(sketch.getByRole("status")).toContainText("1 chosen");
  await app.keyboard.press("Delete");
  await expect(curves(app)).toHaveText("4");
  await app.keyboard.press("Delete");
  await expect(chip(app, "Sketch1")).toBeVisible();
  await expect(curves(app)).toHaveText("4");
  await app.keyboard.press("Escape");
  await expect(sketch).toBeHidden();
});

test("the view stays where it is while curves are added quickly", async ({ app }) => {
  await create(app, "Quick");
  await sketchOn(app, "XY");
  await click(app, [0, 0], [40, 0]);
  await expect(curves(app)).toHaveText("1");
  await still(app);
  const camera = await view(app).getAttribute("data-camera");
  // The next curve overtakes the mesh of the one before, so the server refuses that as out of date.
  await app.route(/\/mesh\?/, (route) =>
    route.fulfill({ status: 409, json: { error: { code: "stale_revision", message: "The part has changed" } } }));
  const refused = app.waitForResponse((r) => r.url().includes("/mesh?") && r.status() === 409);
  await click(app, [40, 30]);
  await refused;
  await app.unroute(/\/mesh\?/);
  await click(app, [0, 30]);
  await expect(curves(app)).toHaveText("3");
  await still(app);
  expect(await view(app).getAttribute("data-camera")).toBe(camera);
  await click(app, [0, 0]);
  await expect(profiles(app)).toHaveText("1");
});

test("a finger draws with taps and turns the view without drawing", async ({ browser, server }) => {
  const page = await newSession(browser, server, { hasTouch: true });
  await create(page, "Tap");
  await sketchOn(page, "XY");
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", ...points: (readonly [number, number])[]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  await tool(page, "Rectangle").click();
  await page.touchscreen.tap(...(await pixel(page, 0, 0)));
  const camera = await view(page).getAttribute("data-camera");
  const [x, y] = await pixel(page, 40, 20);
  await touch("touchStart", [x, y]);
  for (const i of [10, 20, 30]) await touch("touchMove", [x + i, y]);
  await touch("touchEnd");
  await touch("touchStart", [x - 40, y]);
  await touch("touchStart", [x - 40, y], [x + 40, y]);
  for (const i of [10, 20]) await touch("touchMove", [x - 40 - i, y], [x + 40 + i, y]);
  await touch("touchEnd");
  await still(page);
  expect(await view(page).getAttribute("data-camera")).not.toBe(camera);
  await expect(curves(page)).toHaveText("0");
  await page.touchscreen.tap(x, y);
  await expect(curves(page)).toHaveText("4");

  // A tool of the navigation bar takes the drags and leaves the clicks.
  await page.getByRole("button", { name: "Pan", exact: true }).click();
  await page.mouse.move(x - 150, y);
  await page.mouse.down();
  await page.mouse.move(x - 100, y + 30, { steps: 4 });
  await page.mouse.up();
  await expect(curves(page)).toHaveText("4");
  await page.mouse.click(x - 150, y + 100);
  await page.mouse.click(x - 200, y + 150);
  await expect(curves(page)).toHaveText("8");
  await page.context().close();
});

test("every tool makes its curve", async ({ app }) => {
  await create(app, "Tools");
  await sketchOn(app, "XZ");
  let count = 0;
  const draw = async (name: string, more: number, ...places: [number, number][]) => {
    await tool(app, name).click();
    await click(app, ...places);
    await expect(curves(app), name).toHaveText(String((count += more)));
  };
  await draw("Line", 1, [-60, 40], [-40, 40]);
  await draw("Tangent arc", 1, [-40, 40], [-30, 50]);
  await draw("Center rectangle", 4, [0, 40], [10, 45]);
  await draw("3-point rectangle", 4, [30, 40], [40, 50], [30, 60]);
  await draw("2-point circle", 1, [60, 40], [70, 40]);
  await draw("3-point circle", 1, [-60, 10], [-50, 20], [-40, 10]);
  await draw("3-point arc", 1, [-20, 10], [0, 10], [-10, 15]);
  await draw("Center arc", 1, [20, 10], [30, 10], [20, 20]);
  await draw("Polygon", 6, [50, 10], [60, 10]);
  await draw("Slot", 4, [-60, -20], [-40, -20], [-40, -15]);
  await draw("Ellipse", 1, [0, -20], [20, -20], [0, -10]);
  await draw("Point", 1, [40, -20]);
  await tool(app, "Spline").click();
  await click(app, [-60, -50], [-50, -40], [-40, -50], [-60, -50]);
  await expect(curves(app), "the first point closes it").toHaveText(String((count += 1)));
  await click(app, [0, -50], [10, -40], [20, -50]);
  await app.keyboard.press("Enter");
  await expect(curves(app)).toHaveText(String((count += 1)));
  await expect(app.getByRole("alert")).toHaveCount(0);
  await tool(app, "Rectangle").click();
  await click(app, [40, -60]);
  await app.keyboard.type("0.5 in");
  await app.keyboard.press("Tab");
  await app.keyboard.type("nothing");
  await app.keyboard.press("Enter");
  await expect(panel(app, "Sketch").getByRole("status")).toHaveClass(/error/);
  await panel(app, "Sketch").getByLabel("Height").fill("5");
  await app.keyboard.press("Enter");
  await expect(curves(app)).toHaveText(String((count += 4)));
});

test("the other curves and the variants of polygon and slot are drawn", async ({ app }) => {
  await create(app, "More tools");
  await sketchOn(app, "XY");
  const sketch = panel(app, "Sketch");
  let count = 0;
  const added = async (more: number, name: string) => {
    await expect(curves(app), name).toHaveText(String((count += more)));
    await expect(app.getByRole("alert")).toHaveCount(0);
  };
  const draw = async (name: string, more: number, places: [number, number][], type?: string) => {
    await tool(app, name).click();
    if (type) await sketch.getByLabel("Type").selectOption(type);
    await click(app, ...places);
    await added(more, `${name} ${type ?? ""}`);
  };
  await draw("Polygon", 6, [[-60, 40], [-50, 40]], "Circumscribed");
  await draw("Polygon", 6, [[-30, 30], [-20, 30]], "Edge");
  await draw("Slot", 4, [[0, 40], [30, 40], [30, 45]], "Overall");
  await draw("Slot", 4, [[60, 40], [70, 40], [70, 45]], "Center point");
  await draw("Arc slot", 4, [[-60, 0], [-40, 0], [-60, 20], [-35, 0]]);
  await draw("3-point arc slot", 4, [[-20, 0], [0, 0], [-10, 10], [-10, 16]]);
  await draw("Elliptical arc", 1, [[30, 0], [50, 0], [30, 10], [50, 0], [30, 10]]);
  await draw("Conic curve", 1, [[60, 0], [80, 0], [70, 10]]);
  await tool(app, "Control point spline").click();
  await click(app, [-60, -40], [-50, -20], [-40, -40]);
  await app.keyboard.press("Enter");
  await added(1, "Control point spline");
  await click(app, [-20, -40], [-20, -20], [0, -20], [0, -40], [-20, -40]);
  await added(1, "closed by its first point");

  // Rho is typed, and has its limits.
  await tool(app, "Conic curve").click();
  await click(app, [20, -40], [40, -40]);
  await app.mouse.move(...(await pixel(app, 30, -30)));
  await sketch.getByLabel(/^Rho/).fill("1.5");
  await app.keyboard.press("Enter");
  await expect(sketch.getByRole("status")).toHaveText("Rho must be between 0 and 1.");
  await sketch.getByLabel(/^Rho/).fill("3 / 4");
  await app.keyboard.press("Enter");
  await added(1, "Conic curve with rho");

  // Letters are written and are no shortcuts; the picture comes from the engine.
  await tool(app, "Text").click();
  const words = sketch.getByRole("textbox", { name: "Text" });
  await click(app, [20, -60], [20, -50]);
  await expect(sketch.getByRole("status")).toHaveText("Type the text first.");
  await app.keyboard.type("LCR");
  await expect(words).toHaveValue("LCR");
  const before = Number(await profiles(app).textContent());
  await click(app, [20, -50]);
  await added(1, "Text");
  await expect(profiles(app)).toHaveText(String(before + 3));

  await tool(app, "Airfoil").click();
  await click(app, [-60, -60], [-20, -60]);
  await expect(sketch.getByRole("status")).toHaveClass(/error/);
  await app.keyboard.type("2412");
  await click(app, [-20, -60]);
  await expect(curves(app)).not.toHaveText(String(count));
  count = Number(await curves(app).textContent());
  await sketch.getByLabel("Or a .dat file with its coordinates").setInputFiles({
    name: "plate.dat", mimeType: "text/plain",
    buffer: Buffer.from("Plate\n1 0\n0.5 0.06\n0.1 0.04\n0 0\n0.1 -0.03\n0.5 -0.04\n1 0\n"),
  });
  await click(app, [-60, -80], [-20, -80]);
  await expect(curves(app)).not.toHaveText(String(count));
  await expect(app.getByRole("alert")).toHaveCount(0);
});

test("a circle touches two or three curves", async ({ app }) => {
  await create(app, "Tangent");
  await sketchOn(app, "XY");
  await tool(app, "Line").click();
  await click(app, [0, 0], [60, 0]);
  await app.keyboard.press("Escape");
  await click(app, [0, 60], [0, 0]);
  await click(app, [60, 0], [0, 60]);
  await expect(curves(app)).toHaveText("3");
  await tool(app, "2-tangent circle").click();
  await click(app, [30, 0], [30, 0]);
  await expect(panel(app, "Sketch").getByRole("status")).toHaveText("This curve is chosen already.");
  await click(app, [0, 30]);
  await app.mouse.move(...(await pixel(app, 5, 5)));
  await expect(view(app).locator(".marks .curve.new")).toHaveCount(1);
  await expect(curves(app), "a preview only").toHaveText("3");
  await click(app, [5, 5]);
  await expect(curves(app)).toHaveText("4");
  await tool(app, "3-tangent circle").click();
  await click(app, [40, 0], [0, 40], [30, 30]);
  await expect(curves(app)).toHaveText("5");
  await expect(app.getByRole("alert")).toHaveCount(0);
});

test("a sketch lies over a scan or a curved body, and stands across the scan for a fin", async ({ app }) => {
  await createWithScan(app, "Surfaces");
  const pick = async (fin = false) => {
    await open(app, "Create", "Sketch");
    if (fin) await panel(app, "Sketch").getByLabel("Across the surface, for a fin").check();
    const box = (await view(app).boundingBox())!;
    await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(curves(app)).toHaveText("0");
    await still(app);
  };
  const line = view(app).locator(".marks .curve.surface");
  await pick();
  await expect(line).toHaveCount(0);
  await tool(app, "Rectangle").click();
  await click(app, [-10, -10], [10, 10]);
  await expect(profiles(app)).toHaveText("1");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();

  // Its line shows where the scan is, and the origin is on it.
  await app.keyboard.press("F6");
  await still(app);
  await pick(true);
  await expect(line).not.toHaveCount(0);
  await app.screenshot({ path: test.info().outputPath("surface-sketch.png") });
  await tool(app, "Rectangle").click();
  await click(app, [-2, -10], [20, 10]);
  await expect(profiles(app)).toHaveText("1");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();

  // The round side of a cylinder: the sketch faces the viewer.
  await part(app).first().click();
  await app.keyboard.press("Delete");
  await expect(part(app)).toHaveCount(2);
  await open(app, "Create", "Cylinder");
  await panel(app, "Cylinder").getByLabel("Height").fill("90");
  await app.keyboard.press("Enter");
  await expect(chip(app, "Cylinder1")).toBeVisible();
  // Fit all includes the two old sketches. Its centre ray can miss this 10 mm radius.
  await expect(part(app).filter({ hasText: "Body1" })).toHaveAttribute("aria-pressed", "true");
  await expect(view(app)).toHaveAttribute("data-loading", "0");
  await app.getByRole("button", { name: "Front", exact: true }).first().dispatchEvent("click");
  await app.getByRole("button", { name: "Zoom to selection" }).click();
  await still(app);
  await pick();
  const project = await (await app.request.get("/api/v1/projects/" + app.url().split("/").pop())).json();
  const cylinder = project.parts.find((p: { kind: string }) => p.kind === "body");
  expect(project.timeline.features.at(-1).over).toEqual({ part: cylinder.id, across: false });
  await tool(app, "Circle").click();
  await click(app, [0, 0], [4, 0]);
  await expect(profiles(app)).toHaveText("1");
});

test("a sketch on a plane shows all of a big part, and lies visibly on a scan", async ({ app }) => {
  await createWithScan(app, "Frame");
  await sketchOn(app, "XY");
  const state = async () => (await app.request.get(`/api/v1/projects/${app.url().split("/").pop()}`)).json();
  const { size, min, max } = (await state()).bounds;
  const box = (await view(app).boundingBox())!;
  for (const [u, v] of [[min[0], min[1]], [max[0], max[1]]] as const) {
    const [x, y] = await pixel(app, u, v);
    expect(x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height, `${u}, ${v} of ${size} is in view`).toBe(true);
  }
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();

  // Its lines are drawn over the scan that they were projected onto.
  await open(app, "Create", "Sketch");
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(curves(app)).toHaveText("0");
  await still(app);
  await tool(app, "Rectangle").click();
  await click(app, [-30, -20], [30, 20]);
  await expect(curves(app)).toHaveText("4");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await expect(view(app)).toHaveAttribute("data-loading", "0");
  await still(app);
  const at = async () => (await view(app).screenshot()).toString("base64");
  const drawn = await at();
  await app.getByRole("button", { name: "Hide Sketch2", exact: true }).click();
  await expect(async () => expect(await at()).not.toBe(drawn)).toPass();
  const share = await app.evaluate(async ([a, b]) => {
    const pixels = await Promise.all([a, b].map(async (data) => {
      const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data!), (c) => c.charCodeAt(0))], { type: "image/png" }));
      const canvas = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
      canvas.drawImage(image, 0, 0);
      return canvas.getImageData(0, 0, image.width, image.height).data;
    }));
    let changed = 0;
    for (let i = 0; i < pixels[0]!.length; i += 4) changed += Math.abs(pixels[0]![i]! - pixels[1]![i]!) > 12 ? 1 : 0;
    return changed;
  }, [drawn, await at()]);
  expect(share, "pixels that the sketch covers").toBeGreaterThan(400);
});

test("closed areas are extruded and revolved, and the sketch is edited without them", async ({ app }) => {
  await create(app, "Solids");
  await sketchOn(app, "XY");
  await tool(app, "Rectangle").click();
  await click(app, [0, 0], [40, 20]);
  await tool(app, "Circle").click();
  await click(app, [10, 10], [15, 10]);
  await tool(app, "Line").click();
  await click(app, [60, 0], [60, 40]);
  await expect(profiles(app)).toHaveText("2");
  await app.keyboard.press("Escape");
  await app.keyboard.press("e");
  const extrude = panel(app, "Extrude");
  await expect(extrude.getByRole("status")).toHaveText("Click closed areas of the sketch.");
  await expect(view(app)).toHaveAttribute("data-profiles", "0 of 2");
  // Still seen straight from above, with the origin in the middle.
  const box = (await view(app).boundingBox())!;
  const scale = Number(await view(app).getAttribute("data-scale"));
  const at = (u: number, v: number) => [box.x + box.width / 2 + u / scale, box.y + box.height / 2 - v / scale] as const;
  await app.mouse.click(...at(30, 10));
  await expect(view(app)).toHaveAttribute("data-profiles", "1 of 2");
  await app.mouse.click(...at(10, 10));
  await expect(view(app)).toHaveAttribute("data-profiles", "2 of 2");
  await app.mouse.click(...at(10, 10));
  await expect(view(app)).toHaveAttribute("data-profiles", "1 of 2");
  await expect.poll(() => view(app).getAttribute("data-preview")).not.toBe("");
  await extrude.getByLabel("Extent").selectOption("Symmetric");
  await extrude.getByLabel("Distance", { exact: true }).fill("5");
  await expect(extrude.getByRole("status")).not.toHaveClass(/error/);
  await extrude.getByRole("button", { name: "OK" }).click();
  await expect(chip(app, "Extrude1")).toBeVisible();
  await expect(size(app)).toHaveText("40 × 20 × 10 mm");

  await open(app, "Create", "Revolve");
  const revolve = panel(app, "Revolve");
  await expect(view(app)).toHaveAttribute("data-profiles", "0 of 2");
  await app.mouse.click(...at(10, 10));
  await revolve.getByRole("button", { name: "Click a line" }).click();
  await app.mouse.click(...at(60, 30));
  await expect(revolve.getByLabel("Axis", { exact: true })).toHaveValue("free");
  await revolve.getByLabel("Angle (°)").fill("90");
  await revolve.getByRole("button", { name: "OK" }).click();
  await expect(chip(app, "Revolve1")).toBeVisible();
  await expect(part(app)).toHaveCount(3);

  // The arrow changes the distance; past the sketch it turns the direction round.
  await chip(app, "Extrude1").dblclick();
  await expect(extrude.getByLabel("Distance", { exact: true })).toHaveValue("5");
  await extrude.getByLabel("Extent").selectOption("One side");
  await app.getByRole("button", { name: "Front", exact: true }).first().dispatchEvent("click");
  await still(app);
  const tip = (await view(app).locator(".marks .size polygon").boundingBox())!;
  const start = [tip.x + tip.width / 2, tip.y + tip.height / 2] as const;
  await app.mouse.move(...start);
  await app.mouse.down();
  await app.mouse.move(start[0], start[1] + 60, { steps: 5 });
  await app.mouse.up();
  await expect(extrude.getByLabel("Flip the direction")).toBeChecked();
  await extrude.getByLabel("Distance", { exact: true }).fill("8");
  await extrude.getByRole("button", { name: "OK" }).click();
  await expect(extrude).toBeHidden();
  await part(app).filter({ hasText: "Body1" }).first().click();
  await expect(size(app)).toHaveText("40 × 20 × 8 mm");

  // While the sketch is edited what was made from it is gone, for another tab too, and a save keeps everything.
  await chip(app, "Sketch1").dblclick();
  await expect(timeline(app).locator('[data-status="rolled_back"]')).toHaveCount(2);
  await expect(part(app)).toHaveCount(1);
  await still(app);
  await tool(app, "Circle").click();
  await click(app, [30, 10], [35, 10]);
  await expect(profiles(app)).toHaveText("3");
  await save(app);
  await app.reload();
  await expect(app.getByText(/timeline is rolled back while “Sketch1”/)).toBeVisible();
  await app.getByRole("button", { name: "Open the sketch" }).click();
  await expect(curves(app)).toHaveText("7");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await expect(timeline(app).locator('[data-status="ok"]')).toHaveCount(3);
  await expect(part(app)).toHaveCount(3);
  await expect(app.getByText(/timeline is rolled back/)).toBeHidden();
  await expect(saveState(app)).toHaveText("Unsaved changes");
});

test("a sketch on a face cuts the body and goes up to another one", async ({ app }) => {
  await create(app, "Face");
  await open(app, "Create", "Box");
  await panel(app, "Box").getByRole("button", { name: "OK" }).click();
  await shown(app, 12);
  await app.getByRole("button", { name: "Top", exact: true }).first().dispatchEvent("click");
  await still(app);
  await open(app, "Create", "Sketch");
  const { x, y, width, height } = (await view(app).boundingBox())!;
  await app.mouse.click(x + width / 2, y + height / 2);
  await expect(curves(app)).toHaveText("0");
  await still(app);
  await tool(app, "Circle").click();
  await click(app, [0, 0], [4, 0]);
  await expect(profiles(app)).toHaveText("1");
  await panel(app, "Sketch").getByRole("button", { name: "Extrude" }).click();
  const extrude = panel(app, "Extrude");
  await expect(view(app), "the only area is chosen").toHaveAttribute("data-profiles", "1 of 1");
  await expect(extrude.getByLabel("Operation"), "it lies on a face").toHaveValue("join");
  await extrude.getByLabel("Operation").selectOption("Cut");
  await extrude.getByLabel("Extent").selectOption("Through all");
  await extrude.getByLabel("Flip the direction").check();
  await expect(extrude.getByRole("status")).not.toHaveClass(/error/);
  await extrude.getByRole("button", { name: "OK" }).click();
  await expect(chip(app, "Extrude1")).toBeVisible();
  await expect.poll(async () => Number(await view(app).getAttribute("data-triangles"))).toBeGreaterThan(12);
  await part(app).first().click();
  await expect(size(app)).toHaveText("20 × 20 × 20 mm");

  // From the ground below up to the underside of a body above it.
  await open(app, "Create", "Box");
  const box = panel(app, "Box");
  await box.getByLabel("Corner X").fill("30");
  await box.getByLabel("Corner Z").fill("50");
  await box.getByRole("button", { name: "OK" }).click();
  await expect(part(app)).toHaveText(["Body1", /Sketch/, "Body2"]);
  await sketchOn(app, "XY");
  await tool(app, "Rectangle").click();
  await click(app, [35, 5], [45, 15]);
  await expect(profiles(app)).toHaveText("1");
  await app.keyboard.press("Escape");
  await app.keyboard.press("e");
  await expect(view(app)).toHaveAttribute("data-profiles", "1 of 1");
  await extrude.getByLabel("Extent").selectOption("To an object");
  await extrude.getByRole("button", { name: "Click in the view" }).click();
  await app.getByRole("button", { name: "Bottom", exact: true }).first().dispatchEvent("click");
  await still(app);
  await part(app).filter({ hasText: "Body2" }).click();
  await app.getByRole("button", { name: "Zoom to selection" }).click();
  await still(app);
  const now = (await view(app).boundingBox())!;
  await app.mouse.click(now.x + now.width / 2 + 60, now.y + now.height / 2 + 60);
  await expect(extrude.getByRole("button", { name: "A face of Body2" })).toBeVisible();
  await expect(extrude.getByRole("status")).not.toHaveClass(/error/);
  await extrude.getByRole("button", { name: "OK" }).click();
  await expect(chip(app, "Extrude2")).toBeVisible();
  await part(app).filter({ hasText: "Body3" }).click();
  await expect(size(app)).toHaveText("10 × 10 × 50 mm");
});

const bar = (page: Page, group: "Constraints" | "Modify", name: string) =>
  page.getByRole("toolbar", { name: group }).getByRole("button", { name, exact: true });
const freedom = (page: Page) => page.getByTestId("freedom");
const rows = (page: Page) => page.getByRole("list", { name: "Constraints of the sketch" }).getByRole("listitem");
const label = (page: Page, text: string) => view(page).locator(".marks .label", { hasText: text });
async function drag(page: Page, from: [number, number], ...to: [number, number][]) {
  await page.mouse.move(...(await pixel(page, ...from)));
  await page.mouse.down();
  for (const place of to) await page.mouse.move(...(await pixel(page, ...place)), { steps: 3 });
}

test("constraints and dimensions are clicked, seen, edited and removed", async ({ app }) => {
  await create(app, "Constrain");
  await sketchOn(app, "XY");
  const sketch = panel(app, "Sketch");
  const status = sketch.getByRole("status");
  await click(app, [0, 0], [40, 10], [50, 40]);
  await app.keyboard.press("Escape");
  await expect(curves(app)).toHaveText("2");
  await expect(freedom(app)).toHaveText("6 degrees of freedom");

  await bar(app, "Constraints", "Coincident").click();
  await click(app, [0, 0], [0, 0]); // the start of the line, and then the origin below it
  await expect(rows(app)).toHaveCount(1);
  await expect(freedom(app)).toHaveText("4 degrees of freedom");
  await bar(app, "Constraints", "Horizontal").click();
  await expect(status).toHaveText("Horizontal: click a line, an ellipse or a point.");
  await click(app, [20, 5]);
  await expect(rows(app)).toHaveCount(2);
  await expect(label(app, "H")).toBeVisible();
  await bar(app, "Constraints", "Perpendicular").click();
  await click(app, [20, 0]);
  await expect(status).toHaveText("Perpendicular: click a second line.");
  await click(app, [45, 20]);
  await expect(rows(app)).toHaveCount(3);
  await expect(freedom(app)).toHaveText("2 degrees of freedom");

  // The value is offered as drawn, and can be an expression.
  await app.keyboard.press("d");
  await click(app, [20, 0]);
  const value = sketch.getByLabel("Value (mm)");
  await expect(value).toBeFocused();
  await expect(value).not.toHaveValue("");
  await app.keyboard.type("6 * 5");
  await app.keyboard.press("Enter");
  await expect(label(app, "6 * 5 = 30.00")).toBeVisible();
  await expect(freedom(app)).toHaveText("1 degree of freedom");

  // A refused one says why, and changes nothing.
  await bar(app, "Constraints", "Vertical").click();
  await click(app, [15, 0]);
  await expect(app.getByRole("alert")).toBeVisible();
  await expect(rows(app)).toHaveCount(4);
  await app.getByRole("alert").getByRole("button").click();

  // A dimension is edited from its label, and removed with Delete or in the list.
  await app.keyboard.press("Escape");
  const edited = sketch.getByLabel("Length: value");
  await expect(async () => {
    // The labels are drawn anew with every frame, so the box can be gone.
    const box = (await label(app, "30.00").boundingBox())!;
    await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(edited).toBeVisible({ timeout: 500 });
  }).toPass();
  await expect(edited).toHaveValue("6 * 5");
  await edited.fill("20");
  await app.keyboard.press("Enter");
  await expect(label(app, "20.00")).toBeVisible();
  await rows(app).nth(3).getByRole("button", { name: "Length", exact: true }).click();
  await app.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(rows(app)).toHaveCount(3);
  await sketch.getByRole("button", { name: "Remove perpendicular" }).click();
  await expect(rows(app)).toHaveCount(2);
  await app.keyboard.press("ControlOrMeta+z");
  await expect(rows(app)).toHaveCount(3);
});

test("a point is dragged, the constraints hold, and the drag is one step", async ({ app }) => {
  await create(app, "Drag");
  await sketchOn(app, "XY");
  await app.keyboard.press("r");
  await click(app, [0, 0], [30, 20]);
  await expect(curves(app)).toHaveText("4");
  await app.keyboard.press("Escape");
  const area = async () => Number((await view(app).locator(".marks .curve").nth(2).getAttribute("points"))!.split(" ")[1]!.split(",")[0]);
  const before = await area();
  const camera = await view(app).getAttribute("data-camera");

  // Escape puts it back.
  const sent: string[] = [];
  app.on("request", (r) => r.url().endsWith("/commands") && sent.push(r.postData()!));
  await drag(app, [30, 20], [40, 20], [50, 30]);
  await expect.poll(area).toBeGreaterThan(before + 5);
  await app.keyboard.press("Escape");
  await expect.poll(area).toBe(before);
  await app.mouse.up();
  await drag(app, [30, 20], [40, 20], [50, 30]);
  await app.mouse.up();
  await expect.poll(() => sent.length).toBe(1);
  await expect.poll(area).toBeGreaterThan(before + 5);
  const [right] = await pixel(app, 50, 0);
  const [corner] = await pixel(app, 0, 0);
  const left = (await view(app).boundingBox())!.x;
  await expect.poll(area).toBeCloseTo(right - left, 0);
  expect(corner).toBeLessThan(right);
  expect(await view(app).getAttribute("data-camera")).toBe(camera);
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(area).toBe(before);
});

test("the modify tools change the curves and show it before", async ({ app }) => {
  await create(app, "Modify");
  await sketchOn(app, "XY");
  const sketch = panel(app, "Sketch");
  const status = sketch.getByRole("status");
  const fresh = view(app).locator(".marks .curve.new");
  const count = async (n: number, what: string) => expect(curves(app), what).toHaveText(String(n));
  await app.keyboard.press("r");
  await click(app, [0, 0], [40, 30]);
  await count(4, "rectangle");

  // The corner is shown rounded before the click; its radius is a dimension afterwards.
  await bar(app, "Modify", "Fillet").click();
  await sketch.getByLabel("Radius (mm)").fill("2 + 3");
  await bar(app, "Modify", "Chamfer").click();
  await bar(app, "Modify", "Fillet").click();
  await expect(sketch.getByLabel("Radius (mm)")).toHaveValue("2 + 3");
  await app.mouse.move(...(await pixel(app, 40, 30)));
  await expect(fresh).not.toHaveCount(0);
  await click(app, [40, 30]);
  await count(5, "fillet");
  await expect(label(app, "R5.00")).toBeVisible();
  await bar(app, "Modify", "Chamfer").click();
  await sketch.getByLabel("Distance (mm)").fill("4");
  await click(app, [0, 0]);
  await count(8, "chamfer with its two construction lines");
  await click(app, [20, 12]);
  await expect(status).toHaveText("Click a point where two lines meet.");

  // Trim, break and extend act on what is under the pointer.
  await app.keyboard.press("l");
  await click(app, [20, -10], [20, 40]);
  await app.keyboard.press("Escape");
  await count(9, "line");
  await app.keyboard.press("t");
  await app.mouse.move(...(await pixel(app, 20, 36)));
  await expect(view(app).locator(".marks .curve.cut")).toHaveCount(1);
  await click(app, [20, 36]);
  await count(9, "the end is gone");
  await app.keyboard.press("l");
  await click(app, [60, 0], [60, 20]);
  await count(10, "a line that nothing crosses");
  await app.keyboard.press("t");
  await app.mouse.move(...(await pixel(app, 60, 10)));
  await expect(view(app).locator(".marks .curve.cut")).toHaveCount(1);
  await click(app, [60, 10]);
  await count(9, "it is trimmed away whole");
  await bar(app, "Modify", "Break").click();
  await click(app, [30, 0]);
  await count(10, "break");
  await bar(app, "Modify", "Extend").click();
  await app.mouse.move(...(await pixel(app, 20, -8)));
  await expect(status).toHaveClass(/error/);

  // Those with settings show their result until OK.
  await app.keyboard.press("Escape");
  await app.keyboard.press("c");
  await click(app, [80, 0], [85, 0]);
  await count(11, "circle");
  await app.keyboard.press("o");
  await click(app, [85, 0]);
  await expect(fresh).toHaveCount(1);
  await sketch.getByLabel("Distance (mm)").fill("1 + 1");
  await sketch.getByRole("button", { name: "OK" }).click();
  await count(12, "offset");
  const pick = async (name: string) => {
    await expect(sketch.getByRole("button", { name: "Select" })).toHaveAttribute("aria-pressed", "true");
    await click(app, [85, 0]);
    await expect(status).toContainText("1 chosen");
    await bar(app, "Modify", name).click();
  };
  await pick("Move/Copy");
  await sketch.getByRole("checkbox", { name: "Copy" }).check();
  await click(app, [80, 0], [80, 40]);
  await count(13, "copy");
  await pick("Circular pattern");
  await click(app, [80, 20]);
  await sketch.getByLabel("Count").fill("4");
  await expect(fresh).toHaveCount(3);
  await sketch.getByRole("button", { name: "OK" }).click();
  await count(16, "circular pattern");
  await pick("Rectangular pattern");
  await expect(sketch.getByLabel("Spacing x (mm)")).toHaveValue("15");
  await sketch.getByLabel("Count along x").fill("2");
  await sketch.getByLabel("Count along y").fill("2");
  await sketch.getByLabel("Spacing y (mm)").fill("-20");
  await sketch.getByLabel("Spacing y (mm)").press("Enter");
  await count(19, "rectangular pattern");
  await pick("Mirror");
  await click(app, [0, 15]);
  await expect(fresh).toHaveCount(1);
  await sketch.getByRole("button", { name: "OK" }).click();
  await count(20, "mirror");
  await pick("Scale");
  await sketch.getByLabel("Factor").fill("0.5");
  await sketch.getByRole("button", { name: "OK" }).click();
  await expect(status).toContainText("drag a point");
  await bar(app, "Modify", "Stretch").click();
  await click(app, [70, 30], [90, 50], [80, 40], [80, 60]);
  await expect(status).toContainText("drag a point");
  await count(20, "scale and stretch add nothing");
  await expect(app.getByRole("alert")).toHaveCount(0);

  await click(app, [20, 3]); // at once: the sketch that is on its way does not take the choice back
  await app.keyboard.press("x");
  await expect(view(app).locator(".marks .curve.construction")).toHaveCount(3);
});

test("edges of a body are projected into a sketch", async ({ app }) => {
  await create(app, "Project");
  await open(app, "Create", "Box");
  await panel(app, "Box").getByRole("button", { name: "OK" }).click();
  await expect(chip(app, "Box1")).toBeVisible();
  await sketchOn(app, "XY");
  await app.keyboard.press("p");
  await expect(panel(app, "Sketch").getByRole("status")).toContainText("click edges of a body");
  await click(app, [5, 1]);
  await expect(curves(app)).toHaveText("1");
  await bar(app, "Modify", "Intersect").click();
  await click(app, [5, 5]);
  await expect(app.getByRole("alert")).toHaveCount(0);
  await expect(curves(app)).toHaveText("5");
});

test("Escape discards a late surface pick without adding a sketch", async ({ app }) => {
  await createWithScan(app, "Late face");
  await open(app, "Create", "Sketch");
  let picked!: () => void, release!: () => void;
  const pending = new Promise<void>((resolve) => (picked = resolve));
  const resume = new Promise<void>((resolve) => (release = resolve));
  let created = 0;
  app.on("request", (request) => {
    if (request.url().endsWith("/commands") && request.postDataJSON().command.action === "create_sketch") created++;
  });
  await app.route("**/pick", async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    picked();
    await resume;
    await route.fulfill({ response });
  }, { times: 1 });
  const box = (await view(app).boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await pending;
  await app.keyboard.press("Escape");
  await expect(panel(app, "Sketch")).toBeHidden();
  const answered = app.waitForResponse("**/pick");
  release();
  await (await answered).finished();
  await save(app);
  await expect(chip(app, "Sketch1")).toHaveCount(0);
  expect(created).toBe(0);
});

for (const fin of [false, true]) {
  const title = fin ? "Fin on surface" : "Part on surface";
  test(`${title} follows a scan sketch through preview, edit and reopen`, async ({ app }) => {
    await createWithScan(app, title);
    await open(app, "Create", "Sketch");
    if (fin) await panel(app, "Sketch").getByLabel("Across the surface, for a fin").check();
    const box = (await view(app).boundingBox())!;
    await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(curves(app)).toHaveText("0");
    await still(app);
    await tool(app, "Rectangle").click();
    await click(app, fin ? [-3, -10] : [-15, -10], fin ? [20, 10] : [15, 10]);
    await expect(profiles(app)).toHaveText("1");
    await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();

    const dialog = panel(app, title);
    const step = chip(app, fin ? "Fin1" : "PartOnSurface1");
    const thickness = dialog.getByLabel("Thickness", { exact: true });
    await open(app, "Create", title);
    await expect(view(app)).toHaveAttribute("data-preview", /.+/);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(step).toHaveCount(0);
    await expect(part(app)).toHaveCount(2);
    await open(app, "Create", title);
    if (fin) {
      await dialog.getByLabel("Root fillet").fill("1");
      await dialog.getByLabel("Count").fill("2");
      await dialog.getByLabel("Spacing").fill("8");
    } else {
      await dialog.getByRole("combobox", { name: "Side", exact: true }).selectOption("outside");
      await dialog.getByLabel("Ridge height").fill("1");
      await dialog.getByLabel("Fade out").fill("5");
      await dialog.getByLabel("End thickness").fill("1.5");
    }
    await dialog.getByRole("button", { name: "OK" }).click();
    // A scan fit may be queued behind its current preview. Wait for the committed operation.
    await expect(dialog).toBeHidden({ timeout: 20_000 });
    await expect(step).toBeVisible();
    await expect(part(app)).toHaveCount(fin ? 4 : 3);
    await app.getByRole("button", { name: "Undo" }).click();
    await expect(step).toHaveCount(0);
    await app.getByRole("button", { name: "Redo" }).click();
    await step.dblclick();
    await thickness.fill("3");
    await dialog.getByRole("button", { name: "OK" }).click();
    await expect(dialog).toBeHidden({ timeout: 20_000 });
    await save(app);
    await app.reload();
    await step.dblclick();
    await expect(thickness).toHaveValue("3");
    await expect(dialog.getByLabel(fin ? "Spacing" : "Fade out")).toHaveValue(fin ? "8" : "5");
    await expect(view(app)).toHaveAttribute("data-loading", "0");
    await app.screenshot({ path: test.info().outputPath(fin ? "fin.png" : "lip.png") });
  });
}

test("duplicate the dome, add a lip only in B and keep the view across switches", async ({ app, server }) => {
  await createWithScan(app, "Design variants");
  const variants = app.getByRole("region", { name: "Design variants" });
  const active = variants.getByLabel("Active variant");
  const toggle = variants.getByRole("button", { name: "Toggle A/B" });
  expect(await variants.getByRole("button").evaluateAll((buttons) =>
    buttons.every((b) => b.scrollWidth <= b.clientWidth && b.scrollHeight <= b.clientHeight))).toBe(true);
  await expect(active).toHaveValue("1");
  await variants.getByRole("button", { name: "Duplicate variant" }).click();
  await expect(active).toHaveValue("2");
  await variants.getByRole("button", { name: "Rename variant" }).click();
  await variants.getByLabel("Variant name").fill("Lip");
  await variants.getByRole("button", { name: "Apply name" }).click();
  await expect(active.locator("option:checked")).toHaveText("Lip");

  await open(app, "Create", "Sketch");
  const box = (await view(app).boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(curves(app)).toHaveText("0");
  await still(app);
  await tool(app, "Rectangle").click();
  await click(app, [-15, -10], [15, 10]);
  // The first sketch and the first switch both have ID 1. Only one editor may survive.
  await expect(profiles(app)).toHaveText("1");
  await expect(panel(app, "Sketch")).toHaveCount(1);
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await open(app, "Create", "Part on surface");
  const lip = panel(app, "Part on surface");
  await lip.getByLabel("Thickness", { exact: true }).fill("2");
  await lip.getByRole("button", { name: "OK" }).click();
  await expect(lip).toBeHidden({ timeout: 20_000 });
  await expect(chip(app, "PartOnSurface1")).toBeVisible();
  await variants.getByRole("button", { name: "Compare variants" }).click();
  await expect(variants).toContainText("PartOnSurface1 · Added");
  await still(app);
  const camera = (await view(app).getAttribute("data-camera"))!;
  await toggle.click();
  await expect(active).toHaveValue("1");
  await expect(part(app)).toHaveText("dome_scan");
  await expect(chip(app, "PartOnSurface1")).toHaveCount(0);
  await expect(view(app)).toHaveAttribute("data-camera", camera);
  await open(app, "Create", "Box");
  await panel(app, "Box").getByRole("button", { name: "OK" }).click();
  await expect(chip(app, "Box1")).toBeVisible();
  await active.selectOption("2");
  await expect(chip(app, "PartOnSurface1")).toBeVisible();
  await expect(chip(app, "Box1")).toHaveCount(0);
  await save(app);
  await server.restart();
  await app.reload();
  await expect(active.locator("option:checked")).toHaveText("Lip");
  await expect(chip(app, "PartOnSurface1")).toBeVisible();
  await active.selectOption("1");
  await expect(chip(app, "Box1")).toBeVisible();
  await expect(chip(app, "PartOnSurface1")).toHaveCount(0);
});

test("a delayed A preview cannot cover B or leave its editor open", async ({ app }) => {
  await createWithScan(app, "Delayed preview");
  const variants = app.getByRole("region", { name: "Design variants" });
  let ready!: () => void, release!: () => void;
  const pending = new Promise<void>((resolve) => (ready = resolve));
  const resume = new Promise<void>((resolve) => (release = resolve));
  await app.route("**/preview", async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    ready();
    await resume;
    await route.fulfill({ response });
  }, { times: 1 });
  await open(app, "Create", "Box");
  await pending;
  await variants.getByRole("button", { name: "Duplicate variant" }).click();
  await expect(variants.getByLabel("Active variant")).toHaveValue("2");
  await expect(panel(app, "Box")).toBeHidden();
  const answered = app.waitForResponse("**/preview");
  release();
  await (await answered).finished();
  await save(app);
  await expect(view(app)).not.toHaveAttribute("data-preview", /.+/);
  await expect(part(app)).toHaveText("dome_scan");
  await expect(chip(app, "Box1")).toHaveCount(0);
});

test("check and download a modified lip, then reimport STL and STEP in millimetres", async ({ app }) => {
  await createWithScan(app, "Export a lip");
  await app.getByRole("button", { name: "Duplicate variant" }).click();
  await expect(app.getByLabel("Active variant")).toHaveValue("2");
  const guide = app.getByRole("region", { name: "On the scan" });
  await guide.getByRole("button", { name: "Draw on scan" }).click();
  const box = (await view(app).boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(curves(app)).toHaveText("0");
  await still(app);
  await tool(app, "Rectangle").click();
  await click(app, [-15, -10], [15, 10]);
  await expect(profiles(app)).toHaveText(["1"]);
  await click(app, [22, -5], [30, 5]);
  await expect(profiles(app)).toHaveText("2");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await guide.getByRole("button", { name: "Make a lip" }).click();
  const lip = panel(app, "Part on surface");
  await lip.getByLabel("Thickness", { exact: true }).fill("2");
  await lip.getByLabel("Outline 2").uncheck();
  await expect(lip).toContainText("1 of 2 chosen");
  await lip.getByLabel("Ridge height").fill("1");
  await lip.getByLabel("End thickness").fill("1.5");
  await lip.getByLabel("Fade out").fill("5");
  await lip.getByRole("button", { name: "OK" }).click();
  await expect(lip).toBeHidden({ timeout: 20_000 });
  await save(app);

  const state = async () => (await app.request.get(`/api/v1/projects/${app.url().split("/").pop()}`)).json();
  const original = await state();
  expect(original.timeline.features.at(-1).params.points, "by a place, which stays when outlines are added").toHaveLength(1);
  expect(original.timeline.features.at(-1).params.profiles).toBeUndefined();
  const solid = original.parts.find((p: { kind: string }) => p.kind === "body");
  const dialog = panel(app, "Export");
  const choose = dialog.getByLabel("Part to export");
  const format = dialog.getByLabel("File format");
  const check = dialog.getByRole("button", { name: "Check export" });
  const download = dialog.getByRole("button", { name: /Download/ });
  await guide.getByRole("button", { name: "Review STL or STEP" }).click();
  await expect(dialog).toContainText(original.variants.items[1].name);
  await choose.selectOption(String(original.parts[0].id));
  await format.selectOption("step");
  await check.click();
  await expect(dialog.getByRole("alert")).toContainText("STEP needs exact geometry");
  await expect(download).toHaveCount(0);
  await format.selectOption("stl");
  await check.click();
  const accept = dialog.getByRole("checkbox");
  await expect(download).toBeDisabled();
  await accept.check();
  await expect(download).toBeEnabled();
  await choose.selectOption(String(solid.id));
  const files = [];
  for (const ext of ["stl", "step"]) {
    await format.selectOption(ext);
    await expect(download).toHaveCount(0);
    await check.click();
    await expect(download).toBeVisible({ timeout: 20_000 });
    await expect(dialog).toContainText("Watertight mesh · Yes");
    if (await accept.count()) {
      await expect(accept).not.toBeChecked();
      await accept.check();
    }
    await expect(dialog.getByText(/Largest sampled facet deviation/)).toHaveCount(ext === "stl" ? 1 : 0);
    await app.screenshot({ path: test.info().outputPath(`export-${ext}.png`) });
    const waiting = app.waitForEvent("download");
    await download.click();
    const file = await waiting;
    expect(file.suggestedFilename()).toBe(`${solid.name} - ${original.variants.items[1].name}.${ext}`);
    const path = test.info().outputPath(file.suggestedFilename());
    await file.saveAs(path);
    files.push({ ext, path });
  }
  expect((await state()).revision).toBe(original.revision);
  for (const { ext, path } of files) {
    await app.getByTitle("All projects").click();
    await create(app, `Imported lip ${ext}`);
    await importFile(app, path);
    await expect(part(app)).toHaveCount(1, { timeout: 20_000 });
    const opened = await state();
    expect(opened.units).toBe("mm");
    const [copy] = opened.parts;
    expect(copy.exact).toBe(ext === "step");
    for (const axis of [0, 1, 2]) {
      expect(Math.abs(copy.bounds.size[axis] - solid.bounds.size[axis])).toBeLessThanOrEqual(0.1);
    }
    await app.getByRole("button", { name: "Export", exact: true }).click();
    await format.selectOption(ext);
    await check.click();
    await expect(dialog).toContainText("Watertight mesh · Yes");
    if (ext === "step") await expect(dialog).toContainText("Valid B-rep · Yes");
    await save(app);
  }
});

test("trim a fitted surface with one outline and edit the choice", async ({ app }) => {
  await createWithScan(app, "Trim a surface");
  await app.getByRole("button", { name: "Top", exact: true }).first().click();
  await still(app);
  await app.getByRole("button", { name: "Select area" }).click();
  await app.keyboard.press("3");
  await app.getByLabel("Radius (mm)").fill("25");
  const box = (await view(app).boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(view(app)).not.toHaveAttribute("data-area", "0");
  await app.getByLabel("Method").selectOption("plane");
  await app.getByRole("button", { name: "Smooth surface" }).click();
  await expect(part(app)).toHaveCount(2);
  await sketchOn(app, "XY");
  await tool(app, "Rectangle").click();
  await click(app, [-12, -6], [-4, 6]);
  await expect(profiles(app)).toHaveText("1");
  await click(app, [4, -4], [12, 4]);
  await expect(profiles(app)).toHaveText("2");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await open(app, "Modify", "Trim surface");
  const trim = panel(app, "Trim surface");
  await trim.getByLabel("Outline 2").uncheck();
  await expect(trim).toContainText("1 of 2 chosen");
  await expect(view(app)).toHaveAttribute("data-preview", /.+/);
  await trim.getByRole("button", { name: "OK" }).click();
  await expect(part(app)).toHaveCount(4);
  await save(app);
  await app.reload();
  await timeline(app).getByRole("button", { name: /Trim/i }).last().dblclick();
  await expect(trim.getByLabel("Outline 1")).toBeChecked();
  await expect(trim.getByLabel("Outline 2")).not.toBeChecked();
  await trim.getByLabel("Outline 2").check();
  await trim.getByLabel("Outline 1").uncheck();
  await trim.getByRole("button", { name: "OK" }).click();
  await expect(trim).toBeHidden();
  await expect(part(app)).toHaveCount(4);
});

test("a trimmed surface keeps its outline when another one is drawn later", async ({ app }) => {
  await createWithScan(app, "Outline stays");
  await app.getByRole("button", { name: "Top", exact: true }).first().click();
  await still(app);
  await app.getByRole("button", { name: "Select area" }).click();
  await app.keyboard.press("3");
  await app.getByLabel("Radius (mm)").fill("25");
  const box = (await view(app).boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(view(app)).not.toHaveAttribute("data-area", "0");
  await app.getByLabel("Method").selectOption("plane");
  await app.getByRole("button", { name: "Smooth surface" }).click();
  await expect(part(app)).toHaveCount(2);
  await sketchOn(app, "XY");
  await tool(app, "Rectangle").click();
  await click(app, [4, -4], [12, 4]);
  await click(app, [4, 8], [12, 14]);
  await expect(profiles(app)).toHaveText("2");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await open(app, "Modify", "Trim surface");
  const trim = panel(app, "Trim surface");
  await expect(trim).toContainText("2 of 2 chosen");
  await trim.getByRole("checkbox", { name: "Outline 2" }).uncheck(); // while all are chosen, later ones belong to it too
  await expect(trim).toContainText("1 of 2 chosen");
  await trim.getByRole("button", { name: "OK" }).click();
  await expect(trim).toBeHidden();
  await expect(part(app)).toHaveCount(4);

  const state = async () => (await app.request.get(`/api/v1/projects/${app.url().split("/").pop()}`)).json();
  const made = await state();
  const step = made.timeline.features.at(-1).id;
  const before = made.parts.find((p: { body: number | null }) => p.body === step);
  expect(before.bounds.min[0]).toBeGreaterThan(3);

  await chip(app, "Sketch1").dblclick();
  await expect(curves(app)).toHaveText("8");
  await still(app);
  await room(app);
  await tool(app, "Rectangle").click();
  await click(app, [-12, -6], [-4, 6]);
  await expect(profiles(app)).toHaveText("3");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  // The panel closes first; what was made from the sketch comes back with a command of its own.
  await expect.poll(async () => (await state()).timeline.editing ?? null, { timeout: 20_000 }).toBeNull();

  const now = await state();
  expect(now.timeline.features.at(-1).status).toBe("ok");
  const after = now.parts.find((p: { body: number | null }) => p.body === step);
  for (const axis of [0, 1]) {
    expect(after.bounds.min[axis]).toBeCloseTo(before.bounds.min[axis], 1);
    expect(after.bounds.max[axis]).toBeCloseTo(before.bounds.max[axis], 1);
  }
});

test("switching variants waits for the local visibility response", async ({ app }) => {
  await createWithScan(app, "Visibility before switch");
  const active = app.getByLabel("Active variant");
  await app.getByRole("button", { name: "Duplicate variant" }).click();
  await expect(active).toHaveValue("2");
  await expect(active).toBeEnabled();
  let release!: () => void;
  const hold = new Promise<void>((done) => { release = done; });
  let received!: () => void;
  const committed = new Promise<void>((done) => { received = done; });
  await app.route("**/commands", async (route) => {
    const response = await route.fetch();
    received();
    await hold;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await part(app).click();
    await app.keyboard.press("v");
    await committed;
    await expect(active).toBeDisabled();
  } finally {
    release();
  }
  await active.selectOption("1");
  await expect(active).toHaveValue("1");
  await expect(app.getByRole("button", { name: "Hide dome_scan", exact: true })).toBeVisible();
  await active.selectOption("2");
  await expect(app.getByRole("button", { name: "Show dome_scan", exact: true })).toBeVisible();
  await expect(app.getByText("The project changed. Choose the variant again.")).toHaveCount(0);
});

test("the variant controls keep the keyboard after a switch", async ({ app }) => {
  await createWithScan(app, "Keyboard and variants");
  const active = app.getByLabel("Active variant");
  await app.getByRole("button", { name: "Duplicate variant" }).click();
  await expect(active).toHaveValue("2");
  await expect(active).toBeEnabled();
  const toggle = app.getByRole("button", { name: "Toggle A/B" });
  await toggle.focus();
  for (const variant of ["1", "2"]) {
    await app.keyboard.press("Enter");
    await expect(active).toHaveValue(variant);
    await expect(toggle).toBeEnabled();
    await expect(toggle).toBeFocused();
  }
});

test("a save asked for while the variant is being switched is carried out", async ({ app }) => {
  await createWithScan(app, "Save behind a switch");
  const variants = app.getByRole("region", { name: "Design variants" });
  const active = variants.getByLabel("Active variant");
  await variants.getByRole("button", { name: "Duplicate variant" }).click();
  await expect(active).toHaveValue("2");
  await expect(saveState(app)).not.toHaveText(/^Saved /);
  await app.route("**/commands", async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  }, { times: 1 });
  const switching = app.waitForRequest("**/commands");
  await variants.getByRole("button", { name: "Toggle A/B" }).click();
  await switching;
  await app.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await app.keyboard.press("ControlOrMeta+s");
  await expect(active).toHaveValue("1");
  await expect(saveState(app)).toHaveText(/^Saved /);
});

for (const long of [false, true]) test("files exported from two variants can be told apart" +
  (long ? " even with a long part name" : ""), async ({ app }) => {
  await create(app, "Export names");
  await open(app, "Create", "Box");
  await panel(app, "Box").getByRole("button", { name: "OK" }).click();
  await expect(chip(app, "Box1")).toBeVisible();
  if (long) {
    const name = "Deflector".repeat(14);
    await part(app).dblclick();
    await app.getByLabel("Part name").fill(name);
    await app.getByLabel("Part name").press("Enter");
    await expect(part(app)).toHaveText(name);
  }
  const variants = app.getByRole("region", { name: "Design variants" });
  const active = variants.getByLabel("Active variant");
  await variants.getByRole("button", { name: "Duplicate variant" }).click();
  await expect(active).toHaveValue("2");
  const dialog = panel(app, "Export");
  const names: string[] = [];
  for (const id of ["2", "1"]) {
    if ((await active.inputValue()) !== id) await active.selectOption(id);
    await expect(active).toHaveValue(id);
    await app.getByRole("button", { name: "Export", exact: true }).click();
    await dialog.getByRole("button", { name: "Check export" }).click();
    const download = dialog.getByRole("button", { name: /Download/ });
    await expect(download).toBeVisible({ timeout: 20_000 });
    const accept = dialog.getByRole("checkbox");
    if (await accept.count()) await accept.check();
    const waiting = app.waitForEvent("download");
    await download.click();
    names.push((await waiting).suggestedFilename());
    await dialog.getByRole("button", { name: "Close export" }).click();
  }
  expect(names[0]).not.toBe(names[1]);
  expect(names[0]).toMatch(/ - B\.stl$/);
  expect(names[1]).toMatch(/ - A\.stl$/);
});

test("a lip stays on its outline when the sketch gets another one before it", async ({ app }) => {
  await createWithScan(app, "Stable outline");
  const guide = app.getByRole("region", { name: "On the scan" });
  await guide.getByRole("button", { name: "Draw on scan" }).click();
  const box = (await view(app).boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(curves(app)).toHaveText("0");
  await still(app);
  await tool(app, "Rectangle").click();
  await click(app, [-15, -10], [15, 10]);
  await expect(profiles(app)).toHaveText("1");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await guide.getByRole("button", { name: "Make a lip" }).click();
  const lip = panel(app, "Part on surface");
  await lip.getByLabel("Thickness", { exact: true }).fill("2");
  await lip.getByRole("button", { name: "OK" }).click();
  await expect(lip).toBeHidden({ timeout: 20_000 });

  type Box = { min: number[]; max: number[] };
  const state = async () => (await app.request.get(`/api/v1/projects/${app.url().split("/").pop()}`)).json();
  const solid = (s: { parts: { kind: string; bounds: Box }[] }) => s.parts.find((p) => p.kind === "body")!.bounds;
  const before = solid(await state());

  await chip(app, "Sketch1").dblclick();
  await expect(curves(app)).toHaveText("4");
  await still(app);
  await room(app);
  await tool(app, "Rectangle").click();
  await click(app, [-30, -5], [-22, 5]);
  await expect(curves(app)).toHaveText("8");
  await expect(profiles(app)).toHaveText("2");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await expect.poll(async () => (await state()).timeline.editing ?? null, { timeout: 20_000 }).toBeNull();
  // The first outline is still part of the lip, whether or not the new one joined it.
  // All axes, so that the direction of the sketch in the world does not matter.
  const after = solid(await state());
  for (const axis of [0, 1, 2]) {
    expect(after.min[axis]!).toBeLessThan(before.min[axis]! + 0.5);
    expect(after.max[axis]!).toBeGreaterThan(before.max[axis]! - 0.5);
  }
});

test("editing thickness preserves an explicit outline even when it is the only one left", async ({ app }) => {
  await createWithScan(app, "Keep the chosen rectangle");
  const path = "/api/v1/projects/" + app.url().split("/").pop();
  const state = async () => (await app.request.get(path)).json();
  const run = async (command: object) => {
    const reply = await app.request.post(path + "/commands", {
      headers: { Origin: new URL(app.url()).origin },
      data: { expectedRevision: (await state()).revision, requestId: crypto.randomUUID(), command },
    });
    expect(reply.ok()).toBe(true);
    return (await reply.json()).project;
  };
  const scan = (await state()).parts[0];
  const { min, max } = scan.bounds;
  const on = { part: scan.id, point: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, max[2]], across: false };
  const sketch = (await run({ action: "create_sketch", on })).timeline.features.at(-1).id;
  const rectangle = (corner: number[]) =>
    run({ action: "add_curves", sketch, curves: [{ type: "rectangle", corner, width: 12, height: 8 }] });
  await rectangle([-15, -10]);
  await rectangle([10, 10]);
  const params = { sketch, side: "outside", points: [[-9, -6]], thickness: 2 };
  await run({ action: "add_feature", feature: { type: "part_on_surface", params } });
  const single = await run({ action: "delete_curves", sketch, curves: [4, 5, 6, 7] });
  expect(single.timeline.features.at(-1).status).toBe("ok");
  await app.reload();
  await chip(app, "PartOnSurface1").dblclick();
  const lip = panel(app, "Part on surface");
  await expect(lip).toContainText("1 of 1 chosen");
  await lip.getByLabel("Thickness", { exact: true }).fill("3");
  await lip.getByRole("button", { name: "OK" }).click();
  await expect(lip).toBeHidden({ timeout: 20_000 });
  const edited = await state();
  const extended = await rectangle([10, 10]);
  await app.reload();
  await chip(app, "PartOnSurface1").dblclick();
  await expect(lip.getByRole("checkbox", { name: "Outline 2" })).toBeVisible();
  await still(app);
  await app.screenshot({ path: test.info().outputPath("outline.png") });
  expect.soft(edited.timeline.features.at(-1).params).toMatchObject({ thickness: 3, points: params.points });
  await expect.soft(lip).toContainText("1 of 2 chosen");
  expect(extended.timeline.features.at(-1).status).toBe("ok");
  const bodies = (project: { parts: { kind: string; bounds: unknown }[] }) =>
    project.parts.filter(p => p.kind === "body").map(p => p.bounds);
  expect(bodies(edited)).toHaveLength(1);
  expect(bodies(extended)).toEqual(bodies(edited));
});

test("a lip that has lost its outline gets another one", async ({ app }) => {
  await createWithScan(app, "Lost outline");
  const guide = app.getByRole("region", { name: "On the scan" });
  await guide.getByRole("button", { name: "Draw on scan" }).click();
  const box = (await view(app).boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(curves(app)).toHaveText("0");
  await still(app);
  await tool(app, "Rectangle").click();
  await click(app, [-15, -6], [-5, 6]);
  await expect(profiles(app)).toHaveText("1");
  await click(app, [3, -8], [15, -2]);
  await expect(profiles(app)).toHaveText("2");
  await click(app, [3, 2], [15, 8]);
  await expect(profiles(app)).toHaveText("3");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await guide.getByRole("button", { name: "Make a lip" }).click();
  const lip = panel(app, "Part on surface");
  await lip.getByLabel("Thickness", { exact: true }).fill("2");
  await lip.getByRole("checkbox", { name: "Outline 2" }).uncheck();
  await lip.getByRole("checkbox", { name: "Outline 3" }).uncheck();
  await lip.getByRole("button", { name: "OK" }).click();
  await expect(lip).toBeHidden({ timeout: 20_000 });

  const at = `/api/v1/projects/${app.url().split("/").pop()}`;
  const state = async () => (await app.request.get(at)).json();
  const run = async (command: object) => {
    const answer = await app.request.post(`${at}/commands`, {
      headers: { Origin: new URL(app.url()).origin },
      data: { expectedRevision: (await state()).revision, requestId: crypto.randomUUID(), command },
    });
    expect(answer.ok()).toBe(true);
    return (await answer.json()).project.timeline.features;
  };
  // The outlines are listed by place and the curves in the order they were drawn: find the one of the lip.
  let lost = false;
  for (const first of [0, 4, 8]) {
    const features = await run({ action: "delete_curves", sketch: (await state()).timeline.features[0].id, curves: [0, 1, 2, 3].map((i) => first + i) });
    lost = features.at(-1).status === "error";
    if (lost) break;
    await run({ action: "undo" });
  }
  expect(lost).toBe(true);
  await app.reload();

  await chip(app, "PartOnSurface1").dblclick();
  await expect(lip).toContainText("0 of 2 chosen");
  await lip.getByRole("checkbox", { name: "Outline 1" }).check();
  await expect(lip).toContainText("1 of 2 chosen");
  await lip.getByRole("button", { name: "OK" }).click();
  await expect(lip).toBeHidden({ timeout: 20_000 });
  const step = (await state()).timeline.features.at(-1);
  expect(step.status).toBe("ok");
  expect(step.params.points).toHaveLength(1);
});

test("a lip stands out of the scan unless told otherwise", async ({ app }) => {
  await createWithScan(app, "Outside by default");
  const guide = app.getByRole("region", { name: "On the scan" });
  await guide.getByRole("button", { name: "Draw on scan" }).click();
  const box = (await view(app).boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(curves(app)).toHaveText("0");
  await still(app);
  await tool(app, "Rectangle").click();
  await click(app, [-15, -10], [15, 10]);
  await expect(profiles(app)).toHaveText("1");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await guide.getByRole("button", { name: "Make a lip" }).click();
  const lip = panel(app, "Part on surface");
  // By role: the text of a label around a select contains its options, so getByLabel(exact) never matches.
  await expect(lip.getByRole("combobox", { name: "Side", exact: true })).toHaveValue("outside");
  await lip.getByLabel("Thickness", { exact: true }).fill("3");
  await lip.getByRole("button", { name: "OK" }).click();
  await expect(lip).toBeHidden({ timeout: 20_000 });
  const { parts } = await (await app.request.get(`/api/v1/projects/${app.url().split("/").pop()}`)).json();
  const top = (kind: string) => parts.find((p: { kind: string }) => p.kind === kind).bounds.max[2];
  expect(top("body")).toBeGreaterThan(top("imported") + 1);
});

test("a sketch on a scan faces the viewer also when the scan's normals point inwards", async ({ app }) => {
  await createWithScan(app, "Inside out");
  const id = app.url().split("/").pop();
  const state = async () => (await app.request.get(`/api/v1/projects/${id}`)).json();
  const before = await state();
  const flipped = await app.request.post(`/api/v1/projects/${id}/commands`, {
    headers: { Origin: new URL(app.url()).origin },
    data: { expectedRevision: before.revision, requestId: crypto.randomUUID(), command: { action: "flip_normals", part: before.parts[0].id } },
  });
  expect(flipped.ok()).toBe(true);
  await app.reload();
  await shown(app, 9375);
  await app.getByRole("button", { name: "Top", exact: true }).first().dispatchEvent("click");
  await still(app);
  const guide = app.getByRole("region", { name: "On the scan" });
  await guide.getByRole("button", { name: "Draw on scan" }).click();
  const box = (await view(app).boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(curves(app)).toHaveText("0");
  await still(app);
  await tool(app, "Rectangle").click();
  await click(app, [-15, -10], [15, 10]);
  await expect(profiles(app)).toHaveText("1");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await guide.getByRole("button", { name: "Make a lip" }).click();
  const lip = panel(app, "Part on surface");
  await lip.getByRole("combobox", { name: "Side", exact: true }).selectOption("outside");
  await lip.getByLabel("Thickness", { exact: true }).fill("3");
  await lip.getByRole("button", { name: "OK" }).click();
  await expect(lip).toBeHidden({ timeout: 20_000 });
  const { parts } = await state();
  const body = parts.find((p: { kind: string }) => p.kind === "body");
  expect(body.bounds.max[2]).toBeGreaterThan(before.parts[0].bounds.max[2] + 1);
});

test("the scan guide offers a lip or fins only for a sketch that is on the scan", async ({ app }) => {
  await createWithScan(app, "Plain plane");
  await sketchOn(app, "XY");
  await tool(app, "Rectangle").click();
  await click(app, [-10, -10], [10, 10]);
  await expect(profiles(app)).toHaveText("1");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  const guide = app.getByRole("region", { name: "On the scan" });
  await expect(guide).toBeVisible();
  await expect(guide.getByRole("button", { name: "Make a lip" })).toHaveCount(0);
  await expect(guide.getByRole("button", { name: "Make fins" })).toHaveCount(0);
  await expect(guide.getByRole("button", { name: "Draw on scan" })).toBeVisible();
});

test("undo while a circle looks for its third curve keeps the editor", async ({ app }) => {
  await create(app, "Tangent undo");
  await sketchOn(app, "XY");
  await tool(app, "Line").click();
  await click(app, [0, 0], [60, 0]);
  await app.keyboard.press("Escape");
  await click(app, [0, 60], [0, 0]);
  await click(app, [60, 0], [0, 60]);
  await expect(curves(app)).toHaveText("3");
  await tool(app, "3-tangent circle").click();
  await click(app, [40, 0], [0, 40]);
  await app.mouse.move(...(await pixel(app, 30, 30)));
  await expect(view(app).locator(".marks .curve.new")).toHaveCount(1);
  await app.keyboard.press("ControlOrMeta+z");
  await expect(curves(app)).toHaveText("2");
  await expect(panel(app, "Sketch")).toBeVisible();
  // The app fixture also fails on any uncaught page error.
});

/** The next command waits until the returned function is called. */
async function holdCommand(page: Page) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/commands", async (route) => {
    await held;
    await route.continue();
  }, { times: 1 });
  return () => release();
}
/** The heights of the first points of all curves of the first sketch, as the engine has them. */
const heights = (page: Page) => page.evaluate(async () => {
  const at = `/api/v1/projects/${location.hash.split("/").at(-1)}`;
  const project = await (await fetch(at)).json();
  const bytes = await (await fetch(`${at}/sketches/${project.timeline.features[0].id}?revision=${project.revision}`)).arrayBuffer();
  const size = new DataView(bytes).getUint32(0, true);
  const { curves } = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, size)));
  return curves.map((c: { points: number[][] }) => Math.round(c.points[0]![1]!)) as number[];
});

test("a second trim never cuts a curve that was not clicked", async ({ app }) => {
  await create(app, "Quick trims");
  await sketchOn(app, "XY");
  for (const [i, y] of [0, 20, 40].entries()) {
    await click(app, [0, y], [60, y]);
    await app.keyboard.press("Escape");
    await expect(curves(app)).toHaveText(String(i + 1));
  }
  await bar(app, "Modify", "Trim").click();
  const release = await holdCommand(app);
  const asked = app.waitForRequest("**/commands");
  await click(app, [30, 0]);
  await asked;
  await click(app, [30, 20]); // the sketch on the screen is still the old one
  release();
  await expect(curves(app)).not.toHaveText("3");
  await app.waitForTimeout(1500); // a second command, if there is one, has been answered
  const left = await heights(app);
  expect(left).not.toContain(0);
  expect(left, "nobody clicked this one").toContain(40);
});

test("a double click on the bin of a constraint removes that one only", async ({ app }) => {
  await create(app, "Double remove");
  await sketchOn(app, "XY");
  const sketch = panel(app, "Sketch");
  await click(app, [0, 0], [40, 10], [50, 40]);
  await app.keyboard.press("Escape");
  await expect(curves(app)).toHaveText("2");
  await bar(app, "Constraints", "Coincident").click();
  await click(app, [0, 0], [0, 0]);
  await expect(rows(app)).toHaveCount(1);
  await bar(app, "Constraints", "Horizontal").click();
  await click(app, [20, 5]);
  await expect(rows(app)).toHaveCount(2);
  await bar(app, "Constraints", "Perpendicular").click();
  await click(app, [20, 0]);
  await click(app, [45, 20]);
  await expect(rows(app)).toHaveCount(3);
  const release = await holdCommand(app);
  await rows(app).nth(0).getByRole("button", { name: /^Remove/ }).dblclick();
  release();
  await expect(rows(app)).not.toHaveCount(3);
  await app.waitForTimeout(1500);
  await expect(rows(app)).toHaveCount(2);
  await expect(sketch.getByRole("button", { name: "Remove horizontal" })).toBeVisible();
  await expect(sketch.getByRole("button", { name: "Remove perpendicular" })).toBeVisible();
});

test("a typed size is used or refused when the second point is clicked, never dropped", async ({ app }) => {
  await create(app, "Typed and clicked");
  await sketchOn(app, "XY");
  const sketch = panel(app, "Sketch");
  await app.keyboard.press("c");
  await click(app, [0, 0]);
  await app.keyboard.type("12x");
  await expect(sketch.getByLabel("Diameter")).toHaveValue("12x");
  await click(app, [30, 0]);
  await app.waitForTimeout(800);
  await expect(curves(app), "not a circle of 60 mm").toHaveText("0");
  await expect(sketch.getByRole("status")).toHaveClass(/error/);

  // Only with the decimal comma accepted; drop this part when it is refused instead.
  await app.keyboard.press("Escape");
  await click(app, [0, 0]);
  await app.keyboard.type("12,5");
  await click(app, [30, 0]);
  await expect(curves(app)).toHaveText("1");
  const radius = await app.evaluate(async () => {
    const at = `/api/v1/projects/${location.hash.split("/").at(-1)}`;
    const project = await (await fetch(at)).json();
    const id = project.timeline.features[0].id;
    const bytes = await (await fetch(`${at}/sketches/${id}?revision=${project.revision}`)).arrayBuffer();
    const size = new DataView(bytes).getUint32(0, true);
    return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, size))).curves[0].radius;
  });
  expect(radius).toBeCloseTo(6.25, 6);
});

test("the sides of a polygon can be typed key by key", async ({ app }) => {
  await create(app, "Twelve sides");
  await sketchOn(app, "XY");
  await tool(app, "Polygon").click();
  const sides = panel(app, "Sketch").getByLabel("Sides", { exact: true });
  await sides.click();
  await sides.press("ControlOrMeta+a");
  await sides.pressSequentially("12");
  await expect(sides).toHaveValue("12");
  await click(app, [0, 0], [30, 0]);
  await expect(curves(app)).toHaveText("12");
});

for (const colorScheme of ["light", "dark"] as const)
  test(`a sketch over a scan can be told from the scan in the ${colorScheme} theme`, async ({ app }) => {
    await app.emulateMedia({ colorScheme });
    await createWithScan(app, `Contrast ${colorScheme}`);
    await sketchOn(app, "XY");
    await click(app, [-40, 0], [40, 0]);
    await expect(curves(app)).toHaveText("1");
    await app.keyboard.press("Escape");
    await app.keyboard.press("Escape");
    const contrast = await app.evaluate(() => {
      const host = document.querySelector<HTMLElement>(".viewport")!;
      const luminance = (color: string) => {
        const [r, g, b] = color.match(/[\d.]+/g)!.map((v) => Number(v) / 255)
          .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const probe = host.appendChild(document.createElement("i"));
      probe.style.color = "var(--mesh)";
      const mesh = luminance(getComputedStyle(probe).color);
      probe.remove();
      // The line itself, or a casing that is drawn below it.
      const lines = [...host.querySelectorAll(".marks .casing, .marks .curve:not(.axis-x):not(.axis-y):not(.surface)")];
      return Math.max(...lines.map((line) => {
        const own = luminance(getComputedStyle(line).stroke);
        return (Math.max(own, mesh) + 0.05) / (Math.min(own, mesh) + 0.05);
      }));
    });
    expect(contrast).toBeGreaterThan(3);
  });

/** A lip on the scan that only variant B has. */
async function lipInB(page: Page) {
  const variants = page.getByRole("region", { name: "Design variants" });
  await variants.getByRole("button", { name: "Duplicate variant" }).click();
  await expect(variants.getByLabel("Active variant")).toHaveValue("2");
  const guide = page.getByRole("region", { name: "On the scan" });
  await guide.getByRole("button", { name: "Draw on scan" }).click();
  const box = (await view(page).boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(curves(page)).toHaveText("0");
  await still(page);
  await tool(page, "Rectangle").click();
  await click(page, [-15, -10], [15, 10]);
  await expect(profiles(page)).toHaveText("1");
  await panel(page, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await guide.getByRole("button", { name: "Make a lip" }).click();
  const lip = panel(page, "Part on surface");
  await lip.getByLabel("Thickness", { exact: true }).fill("2");
  await lip.getByRole("button", { name: "OK" }).click();
  await expect(lip).toBeHidden({ timeout: 20_000 });
  await expect(chip(page, "PartOnSurface1")).toBeVisible();
  return variants;
}

test("a scan that a hidden variant is built on is removed only after a question, and one undo brings all back", async ({ app }) => {
  await createWithScan(app, "Remove a scan");
  const variants = await lipInB(app);
  const active = variants.getByLabel("Active variant");
  const lip = (await part(app).allTextContents()).at(-1)!;
  await active.selectOption("1");
  await expect(part(app)).toHaveText(["dome_scan"]);
  const state = async () => (await app.request.get(`/api/v1/projects/${app.url().split("/").pop()}`)).json();
  const before = await state();
  const dialog = app.getByRole("dialog", { name: "Remove part" });

  // Enter, Escape and Cancel keep the scan.
  for (const leave of ["Enter", "Escape", "Cancel"]) {
    await part(app).first().click();
    await app.keyboard.press("Delete");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    if (leave === "Cancel") await dialog.getByRole("button", { name: "Cancel" }).click();
    else await app.keyboard.press(leave);
    await expect(dialog).toBeHidden();
    expect((await state()).revision, leave).toBe(before.revision);
  }

  await part(app).first().click({ button: "right" });
  await app.getByRole("menuitem", { name: "Delete" }).click();
  const list = dialog.getByRole("region", { name: "Variant B" });
  await expect(list).toContainText(lip);
  await expect(list.getByRole("listitem")).toHaveText(["PartOnSurface1"]);
  await expect(dialog.getByRole("region")).toHaveCount(1);
  await app.screenshot({ path: test.info().outputPath("remove-scan.png") });
  await dialog.getByRole("button", { name: "Remove anyway" }).click();
  await expect(dialog).toBeHidden();
  await expect(part(app)).toHaveCount(0);

  await app.keyboard.press("ControlOrMeta+z");
  await expect(part(app)).toHaveText(["dome_scan"]);
  await active.selectOption("2");
  await expect(part(app)).toHaveText(["dome_scan", "Sketch1", lip]);
  await expect(timeline(app).locator("[data-status=error]")).toHaveCount(0);
  expect((await state()).timeline.features.map((f: { status: string }) => f.status)).toEqual(["ok", "ok"]);
});

test("variants keep what is hidden and named in them, and the comparison tells order and marker", async ({ app }) => {
  await create(app, "Variant display");
  for (const name of ["Box", "Cylinder"]) {
    await open(app, "Create", name);
    await panel(app, name).getByRole("button", { name: "OK" }).click();
    await expect(chip(app, `${name}1`)).toBeVisible();
  }
  const variants = app.getByRole("region", { name: "Design variants" });
  const active = variants.getByLabel("Active variant");
  const names = await part(app).allTextContents();
  await variants.getByRole("button", { name: "Duplicate variant" }).click();
  await expect(active).toHaveValue("2");
  await part(app).first().dblclick();
  await app.getByLabel("Part name").fill("Splitter");
  await app.getByLabel("Part name").press("Enter");
  await expect(part(app).first()).toHaveText("Splitter");
  await part(app).nth(1).click();
  await app.keyboard.press("v");
  const hidden = () => app.request.get(`/api/v1/projects/${app.url().split("/").pop()}`)
    .then((r) => r.json()).then((s) => s.parts.map((p: { visible: boolean }) => !p.visible));
  await expect.poll(hidden).toEqual([false, true]);
  await active.selectOption("1");
  await expect(part(app)).toHaveText(names);
  expect(await hidden()).toEqual([false, false]);
  await active.selectOption("2");
  await expect(part(app).first()).toHaveText("Splitter");
  expect(await hidden()).toEqual([false, true]);

  await variants.getByRole("button", { name: "Compare variants" }).click();
  await expect(variants).toContainText("No feature or parameter changes reported");
  await chip(app, "Box1").click({ button: "right" });
  await app.getByRole("menuitem", { name: "Rename" }).click();
  await app.getByLabel("Feature name").fill("Base");
  await app.getByLabel("Feature name").press("Enter");
  await expect(variants).toContainText("Box1 → Base");
  await chip(app, "Base").click({ button: "right" });
  await app.getByRole("menuitem", { name: "Roll back to here" }).click();
  await expect(variants).toContainText("Timeline marker 2 of 2 steps → 1 of 2 steps");

  await variants.getByRole("button", { name: "Delete a variant" }).click();
  await variants.getByRole("button", { name: "Delete “A”" }).click();
  await expect(active.locator("option")).toHaveText(["B"]);
  await expect(variants.getByRole("button", { name: "Delete a variant" })).toBeDisabled();
  await app.keyboard.press("ControlOrMeta+z");
  await expect(active.locator("option")).toHaveText(["A", "B"]);
  await active.selectOption("1");
  await expect(part(app)).toHaveText(names);
});
