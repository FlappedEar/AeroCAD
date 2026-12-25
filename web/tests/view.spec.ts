// SPDX-License-Identifier: GPL-3.0-or-later
// Looking around, and what can be done with a part.
import type { Page } from "@playwright/test";
import { createWithScan, expect, part, save, shown, test } from "./server";

type Vec3 = [number, number, number];

/** Where the camera looks and how far the model is from the middle of the picture (0 = in it). */
async function camera(page: Page) {
  const [px, py, pz, x, y, z, w] = (await page.getByTestId("viewport").getAttribute("data-camera"))!.split(" ").map(Number) as [
    number, number, number, number, number, number, number,
  ];
  const forward: Vec3 = [-2 * (x * z + w * y), -2 * (y * z - w * x), -(1 - 2 * (x * x + y * y))];
  const to: Vec3 = [0 - px, 0 - py, 31.05 - pz]; // the middle of dome_scan.stl
  const along = to.reduce((sum, v, i) => sum + v * forward[i]!, 0);
  return { forward, off: Math.sqrt(Math.max(0, Math.hypot(...to) ** 2 - along ** 2)) / Math.hypot(...to) };
}

async function looks(page: Page, direction: Vec3) {
  const length = Math.hypot(...direction);
  await expect(async () => {
    const { forward, off } = await camera(page);
    forward.forEach((v, i) => expect(v).toBeCloseTo(direction[i]! / length, 2));
    expect(off).toBeLessThan(0.01);
  }).toPass({ timeout: 5000 });
}

test("the ViewCube looks from every side and orbits", async ({ app }) => {
  await createWithScan(app, "Cube");
  const cube = app.getByTestId("viewcube");
  const press = (name: string) => cube.getByRole("button", { name, exact: true }).first().click();
  await press("Front");
  await looks(app, [0, 1, 0]);
  await press("Turn right");
  await looks(app, [-1, 0, 0]);
  await press("Turn right");
  await looks(app, [0, -1, 0]);
  await press("Turn up");
  await looks(app, [0, 0, -1]);
  await press("Home view");
  await looks(app, [-Math.SQRT1_2, Math.SQRT1_2, -Math.tan(Math.PI / 6)]);
  // A click in the view on the way there selects, and the camera still arrives.
  const middle = (await app.getByTestId("viewport").boundingBox())!;
  await press("Front");
  await app.mouse.click(middle.x + middle.width / 2, middle.y + middle.height / 2);
  await looks(app, [0, 1, 0]);
  // Fit all and a second turn, both before the first turn has ended.
  await press("Front Top");
  await app.keyboard.press("F6");
  await looks(app, [0, 1, -1]);
  await press("Front");
  await looks(app, [0, 1, 0]);
  await press("Turn right");
  await press("Turn right");
  await looks(app, [0, -1, 0]);
  await press("Home view");
  await looks(app, [-Math.SQRT1_2, Math.SQRT1_2, -Math.tan(Math.PI / 6)]);
  await press("Front Right Top");
  await looks(app, [-1, 1, -1]);
  await press("Front Top");
  await looks(app, [0, 1, -1]);
  await press("Top");
  await looks(app, [0, 0, -1]);
  // The opposite side: the camera goes around the model, not through it.
  await cube.getByRole("button", { name: "Front", exact: true }).focus();
  await app.keyboard.press("Enter");
  await looks(app, [0, 1, 0]);

  const box = (await cube.boundingBox())!;
  const before = await camera(app);
  await app.mouse.move(box.x + 66, box.y + 66);
  await app.mouse.down();
  await app.mouse.move(box.x + 96, box.y + 66, { steps: 5 });
  await app.mouse.up();
  await expect(async () => expect((await camera(app)).forward[0]).not.toBeCloseTo(before.forward[0], 1)).toPass();
  const after = await camera(app);
  expect(after.off).toBeLessThan(0.01);
  await app.waitForTimeout(400);
  expect(await camera(app)).toEqual(after); // the drag did not also press a face
});

test("the part under the pointer is highlighted", async ({ app }) => {
  await createWithScan(app, "Hover");
  const view = app.getByTestId("viewport");
  await expect(view).toHaveAttribute("data-loading", "0");
  await app.waitForTimeout(400); // the fit animation
  const box = (await view.boundingBox())!;
  await app.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(view).toHaveAttribute("data-hovered", /^\d+$/);
  await app.mouse.move(box.x + 20, box.y + 20);
  await expect(view).toHaveAttribute("data-hovered", "");
  await app.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(view).toHaveAttribute("data-hovered", /^\d+$/);
  await part(app).hover();
  await expect(view).toHaveAttribute("data-hovered", "");
});

test("isolate, colour, duplicate and delete a part from its menu", async ({ app }) => {
  await createWithScan(app, "Menu");
  const rows = app.getByTestId("part").locator(".name");
  const menu = app.getByRole("menu");
  const choose = async (row: number, item: string) => {
    await rows.nth(row).click({ button: "right" });
    await menu.getByRole("menuitem", { name: item }).click();
    await expect(menu).toBeHidden();
  };
  const other = await app.context().newPage();
  await other.goto(app.url());

  // In the view: a right click opens the menu, a right drag orbits.
  const view = app.getByTestId("viewport");
  await expect(view).toHaveAttribute("data-loading", "0");
  await app.waitForTimeout(400); // the fit animation
  const box = (await view.boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await app.mouse.move(x, y);
  await app.mouse.down({ button: "right" });
  await app.mouse.move(x + 60, y, { steps: 4 });
  await app.mouse.up({ button: "right" });
  await expect(menu).toBeHidden();
  await app.mouse.click(x, y, { button: "right" });
  await menu.getByRole("menuitem", { name: "Duplicate" }).click();
  await expect(rows).toHaveText(["dome_scan", "dome_scan (copy)"]);
  await shown(app, 2 * 9375);

  await choose(0, "Isolate");
  await expect(app.getByText("Isolated: dome_scan")).toBeVisible();
  await expect(other.getByText("Isolated: dome_scan")).toBeVisible();
  await shown(app, 9375);
  await save(app);
  await app.reload();
  await app.getByRole("button", { name: "Exit" }).click();
  await expect(app.getByText("Isolated:")).toBeHidden();
  await shown(app, 2 * 9375);
  // From one isolated part to another: both ways back lead to the whole scene.
  await choose(0, "Isolate");
  await choose(1, "Isolate");
  await expect(app.getByText("Isolated: dome_scan (copy)")).toBeVisible();
  await choose(1, "Unisolate");
  await shown(app, 2 * 9375);

  // The isolated part is deleted: the way back stays, and what was hidden before stays hidden.
  await choose(1, "Duplicate");
  await expect(rows).toHaveCount(3);
  const third = app.getByTestId("part").nth(2);
  await rows.nth(1).click();
  await app.keyboard.press("v");
  await shown(app, 2 * 9375);
  await choose(2, "Isolate");
  await shown(app, 9375);
  await app.keyboard.press("Delete");
  await expect(third).toBeHidden();
  await expect(app.getByText("Isolated: a deleted part")).toBeVisible();
  await app.getByRole("button", { name: "Exit" }).click();
  await expect(app.getByText("Isolated:")).toBeHidden();
  await shown(app, 9375);
  await rows.nth(1).click();
  await app.keyboard.press("v");
  await shown(app, 2 * 9375);

  await rows.nth(1).click({ button: "right" });
  await menu.getByRole("menuitemradio", { name: "#c94f45" }).click();
  const icon = app.getByTestId("part").nth(1).locator("> .icon");
  await expect(icon).toHaveCSS("background-color", "rgb(201, 79, 69)");

  await rows.nth(0).click();
  await app.keyboard.press("Delete");
  await expect(rows).toHaveText(["dome_scan (copy)"]);
  await expect(other.getByTestId("part")).toHaveCount(1);
  await app.keyboard.press("ControlOrMeta+z");
  await expect(rows).toHaveText(["dome_scan", "dome_scan (copy)"]);

  // The keyboard alone is enough.
  await app.getByRole("button", { name: "Actions for dome_scan (copy)" }).focus();
  await app.keyboard.press("Enter");
  await expect(menu.getByRole("menuitem", { name: "Hide" })).toBeFocused();
  await app.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Isolate" })).toBeFocused();
  await app.keyboard.press("Escape");
  await expect(menu).toBeHidden();
});

test("the view comes back by itself after the graphics context was lost", async ({ app }) => {
  await createWithScan(app, "Lost context");
  const view = app.getByTestId("viewport");
  await expect(view).toHaveAttribute("data-loading", "0");
  await app.waitForTimeout(500); // the fit animation
  const box = (await view.boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await app.mouse.move(x, y);
  await expect(view).toHaveAttribute("data-hovered", /^\d+$/);
  await app.mouse.move(5, 5);
  await expect(view).toHaveAttribute("data-hovered", "");
  await app.waitForTimeout(200);
  const before = await view.screenshot();

  await app.evaluate(async () => {
    const canvas = document.querySelector<HTMLCanvasElement>(".viewport canvas")!;
    const extension = canvas.getContext("webgl2")!.getExtension("WEBGL_lose_context")!;
    (window as unknown as { lost: WEBGL_lose_context }).lost = extension;
    const gone = new Promise((r) => canvas.addEventListener("webglcontextlost", r, { once: true }));
    extension.loseContext();
    await gone;
  });
  await app.mouse.move(x, y, { steps: 3 }); // the pointer goes on meanwhile
  await app.waitForTimeout(100);
  await app.mouse.move(5, 5);
  await app.evaluate(async () => {
    const canvas = document.querySelector<HTMLCanvasElement>(".viewport canvas")!;
    const back = new Promise((r) => canvas.addEventListener("webglcontextrestored", r, { once: true }));
    (window as unknown as { lost: WEBGL_lose_context }).lost.restoreContext();
    await back;
  });
  await expect(async () => expect((await view.screenshot()).equals(before)).toBe(true)).toPass({ timeout: 5000 });
  await app.mouse.move(x, y);
  await expect(view, "what is under the pointer is found again").toHaveAttribute("data-hovered", /^\d+$/);
});

test("the view is as sharp as the screen after the pixel ratio changes", async ({ app }) => {
  await createWithScan(app, "Sharp");
  const ratio = () => app.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>(".viewport canvas")!;
    return canvas.width / canvas.clientWidth;
  });
  expect(await ratio()).toBeCloseTo(1, 1);
  const cdp = await app.context().newCDPSession(app);
  // As after a zoom of the browser: fewer and bigger CSS pixels. The emulation tells nobody of another ratio alone.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 700, deviceScaleFactor: 2, mobile: false });
  await expect.poll(() => app.evaluate(() => devicePixelRatio)).toBe(2);
  await expect.poll(ratio).toBeCloseTo(2, 1);
});
