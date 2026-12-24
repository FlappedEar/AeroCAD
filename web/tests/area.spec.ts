// SPDX-License-Identifier: GPL-3.0-or-later
// Selecting an area: drawn in the browser, decided by the engine on the original mesh.
import type { Page } from "@playwright/test";
import { createWithScan, expect, part, rename, save, test } from "./server";

const viewport = (page: Page) => page.getByTestId("viewport");
const panel = (page: Page) => page.getByRole("complementary", { name: "Select area" });

async function middle(page: Page) {
  const box = (await viewport(page).boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2] as const;
}

async function drag(page: Page, points: [number, number][]) {
  const [x, y] = await middle(page);
  await page.mouse.move(x + points[0]![0], y + points[0]![1]);
  await page.mouse.down();
  for (const [dx, dy] of points.slice(1)) await page.mouse.move(x + dx, y + dy, { steps: 4 });
}

/** The number in the panel, once the view has drawn as many triangles. */
async function selected(page: Page, not?: number) {
  const field = panel(page).locator('dt:text-is("Triangles") + dd');
  let count = 0;
  await expect(async () => {
    count = Number((await field.textContent())!.replace(/ of .*|,/g, ""));
    if (not !== undefined) expect(count).not.toBe(not);
    await expect(viewport(page)).toHaveAttribute("data-area", String(count), { timeout: 200 });
  }).toPass({ timeout: 10_000 });
  return count;
}

async function open(page: Page, name: string) {
  await createWithScan(page, name);
  await expect(viewport(page)).toHaveAttribute("data-loading", "0");
  await page.getByRole("button", { name: "Top", exact: true }).first().click();
  await page.getByRole("button", { name: "Select area" }).click();
  await expect(panel(page)).toBeVisible();
  await page.waitForTimeout(500); // the camera arrives
}

test("brush, lasso and region select, add and remove", async ({ app }) => {
  await open(app, "Area");
  const press = (name: string) => panel(app).getByRole("button", { name, exact: true }).click();
  await app.keyboard.press("3");
  await expect(panel(app).getByRole("button", { name: "Brush" })).toHaveAttribute("aria-pressed", "true");
  await drag(app, [[-60, 0], [60, 0]]);
  // The stroke is there before the button is released, and the camera has not moved.
  await expect(viewport(app).locator(".marks polyline")).toHaveCount(1);
  await expect(viewport(app).locator(".marks circle.brush")).toHaveCount(1);
  const camera = await viewport(app).getAttribute("data-camera");
  await app.mouse.up();
  const painted = await selected(app, 0);
  expect(painted).toBeGreaterThan(20);
  await expect(viewport(app).locator(".marks polyline")).toHaveCount(0);
  expect(await viewport(app).getAttribute("data-camera")).toBe(camera);
  await expect(app.getByTestId("part")).toHaveClass(/selected/);

  // A bigger brush over the same way selects more.
  const radius = panel(app).getByLabel("Radius (mm)");
  const before = Number(await radius.inputValue());
  await app.keyboard.press("]");
  await app.keyboard.press("]");
  expect(Number(await radius.inputValue())).toBeGreaterThan(before * 1.4);
  await drag(app, [[-60, 0], [60, 0]]);
  await app.mouse.up();
  const wider = await selected(app, painted);
  expect(wider).toBeGreaterThan(painted);

  await app.keyboard.press("2");
  await press("Remove");
  await drag(app, [[0, -80], [200, -80], [200, 80], [0, 80]]);
  await expect(viewport(app).locator(".marks polygon")).toHaveCount(1);
  await app.mouse.up();
  const half = await selected(app, wider);
  expect(half).toBeGreaterThan(wider * 0.3);
  expect(half).toBeLessThan(wider * 0.7);

  await press("Grow");
  const grown = await selected(app, half);
  expect(grown).toBeGreaterThan(half);
  await press("Shrink");
  const shrunk = await selected(app, grown);
  expect(shrunk).toBeLessThan(grown);
  await app.keyboard.press("ControlOrMeta+z");
  expect(await selected(app, shrunk)).toBe(grown);
  await press("Invert");
  expect(await selected(app, grown)).toBe(9375 - grown);

  // Kept with the project.
  await save(app);
  await app.reload();
  await expect(viewport(app)).toHaveAttribute("data-area", String(9375 - grown));
  await app.getByRole("button", { name: "Select area" }).click();
  await press("Clear");
  expect(await selected(app, 9375 - grown)).toBe(0);

  await press("Region");
  await app.mouse.click(...(await middle(app)));
  const smooth = await selected(app, 0);
  expect(smooth).toBeGreaterThan(5000);
  await panel(app).getByLabel("Bend (°)").fill("0");
  await app.mouse.click(...(await middle(app)));
  expect(await selected(app, smooth)).toBeLessThan(5000);
  const box = (await viewport(app).boundingBox())!;
  await app.mouse.click(box.x + 15, box.y + 15);
  await expect(app.getByRole("alert")).toContainText("There is no surface at this point");

  // Without the tool a click selects parts again.
  await app.keyboard.press("Escape");
  await expect(panel(app)).toBeHidden();
  await app.mouse.click(box.x + 15, box.y + 15);
  await expect(app.getByTestId("part")).not.toHaveClass(/selected/);
});

test("the same stroke selects the same triangles in both projections, and turning the view does not draw", async ({ app }) => {
  await open(app, "Strokes");
  await app.keyboard.press("3");
  const paint = async () => {
    await drag(app, [[-20, 0], [20, 0]]);
    await app.mouse.up();
  };
  await paint();
  const deep = await selected(app, 0);
  await app.getByRole("button", { name: "Orthographic" }).click();
  await panel(app).getByRole("button", { name: "Clear" }).click();
  await selected(app, deep);
  await paint();
  const flat = await selected(app, 0);
  expect(Math.abs(flat - deep) / deep).toBeLessThan(0.1);

  const camera = await viewport(app).getAttribute("data-camera");
  const [x, y] = await middle(app);
  await app.mouse.move(x, y);
  await app.mouse.down({ button: "right" });
  await app.mouse.move(x + 60, y + 30, { steps: 4 });
  await app.mouse.up({ button: "right" });
  await expect(viewport(app)).not.toHaveAttribute("data-camera", camera!);
  expect(await selected(app)).toBe(flat);
});

test("the area of a hidden part stays hidden when the project is opened", async ({ app }) => {
  await open(app, "Hidden area");
  await panel(app).getByRole("button", { name: "Region", exact: true }).click();
  await app.mouse.click(...(await middle(app)));
  const area = await selected(app, 0);
  await app.keyboard.press("Escape");
  await app.getByRole("button", { name: "Hide dome_scan" }).click();
  await expect(viewport(app)).toHaveAttribute("data-area", "0");
  await save(app);

  const answer = app.waitForResponse(/\/selection\?/);
  await app.reload();
  await (await answer).finished();
  await app.waitForTimeout(500); // the view has drawn it, if it wants to
  await expect(viewport(app)).toHaveAttribute("data-area", "0");
  await app.getByRole("button", { name: "Show dome_scan" }).click();
  await expect(viewport(app)).toHaveAttribute("data-area", String(area));
});

test("an area whose request was overtaken by another change is asked for again", async ({ app }) => {
  await open(app, "Overtaken");
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const statuses: number[] = [];
  app.on("response", (r) => void (r.url().includes("/selection?") && statuses.push(r.status())));
  await app.route(/\/selection\?/, async (route) => {
    await held;
    await route.continue();
  }, { times: 1 });
  await panel(app).getByRole("button", { name: "Region", exact: true }).click();
  await app.mouse.click(...(await middle(app)));
  const count = panel(app).locator('dt:text-is("Triangles") + dd');
  await expect(count).not.toHaveText(/^0/);
  await rename(app, "Renamed");
  await expect(part(app)).toHaveText("Renamed");
  release();
  await expect.poll(() => statuses).toEqual([409, 200]);
  await expect(viewport(app)).toHaveAttribute("data-area", (await count.textContent())!.replace(/ of .*|,/g, ""));
});

for (const [tool, key] of [["Brush", "3"], ["Lasso", "2"]] as const)
  test(`a stroke that begins while the camera moves stops it: ${tool}`, async ({ app }) => {
    await open(app, `Moving ${tool}`);
    const front = app.getByRole("button", { name: "Front", exact: true }).first();
    const camera = () => viewport(app).getAttribute("data-camera");
    await app.keyboard.press(key);
    await expect(panel(app).getByRole("button", { name: tool })).toHaveAttribute("aria-pressed", "true");
    const above = await camera();

    // The clock stands still, so the view is caught in the middle of its 250 ms.
    await app.clock.install();
    await app.clock.pauseAt(Date.now() + 60_000);
    await front.dispatchEvent("click"); // edge-on from here
    await app.clock.runFor(100);
    await drag(app, [[-60, -40]]);
    await app.clock.runFor(20); // the frame that is drawn next
    const between = await camera();
    expect(between).not.toBe(above);
    const [x, y] = await middle(app);
    await app.mouse.move(x + 60, y - 40, { steps: 4 });
    await app.clock.runFor(400);
    await app.mouse.wheel(0, -300); // neither does the wheel move it now
    await app.mouse.move(x + 60, y + 40, { steps: 4 });
    await app.mouse.move(x - 60, y + 40, { steps: 4 });
    await app.clock.runFor(400);
    expect(await camera()).toBe(between);
    await app.mouse.up();
    await app.clock.resume();
    expect(await selected(app, 0)).toBeGreaterThan(20);
    expect(await camera()).toBe(between);

    // Afterwards the view moves again.
    await front.dispatchEvent("click"); // edge-on from here
    await expect.poll(camera).not.toBe(between);
  });
