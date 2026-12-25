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
  await expect(profiles(app)).toHaveText("1");
  await panel(app, "Sketch").getByRole("button", { name: "Finish sketch" }).click();
  await open(app, "Modify", "Trim surface");
  const trim = panel(app, "Trim surface");
  await expect(trim).toContainText("1 of 1 chosen");
  await trim.getByRole("button", { name: "OK" }).click();
  await expect(trim).toBeHidden();
  await expect(part(app)).toHaveCount(4);

  const state = async () => (await app.request.get(`/api/v1/projects/${app.url().split("/").pop()}`)).json();
  const made = await state();
  const step = made.timeline.features.at(-1).id;
  const before = made.parts.find((p: { body: number | null }) => p.body === step);
  expect(before.bounds.min[0]).toBeGreaterThan(3);

  await chip(app, "Sketch1").dblclick();
  await expect(curves(app)).toHaveText("4");
  await still(app);
  await room(app);
  await tool(app, "Rectangle").click();
  await click(app, [-12, -6], [-4, 6]);
  await expect(profiles(app)).toHaveText("2");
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
