// SPDX-License-Identifier: GPL-3.0-or-later
// Sketches: what clicks draw, what they snap to, and the solids that are made from the closed areas.
import type { Page } from "@playwright/test";
import { expect, newSession, part, save, saveState, shown, test } from "./server";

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
