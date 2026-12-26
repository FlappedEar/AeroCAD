// SPDX-License-Identifier: GPL-3.0-or-later
// Scan tools: what they find, change and report. The numbers come from the engine.
import type { Page } from "@playwright/test";
import { BOX, createWithScan, expect, importFile, part, shown, test } from "./server";

/** A box of 10 × 20 × 30 whose top is missing, with one triangle turned over and one there twice. */
function brokenBox() {
  const corner = (i: number) => [i & 4 ? 10 : 0, i & 2 ? 20 : 0, i & 1 ? 30 : 0];
  const faces = ["026", "064", "045", "051", "237", "276", "013", "032", "467", "457", "467"];
  const buffer = Buffer.alloc(84 + 50 * faces.length);
  buffer.writeUInt32LE(faces.length, 80);
  faces.forEach((face, f) =>
    [...face].flatMap((i) => corner(Number(i))).forEach((v, i) => buffer.writeFloatLE(v, 84 + 50 * f + 12 + 4 * i)),
  );
  return { name: "box.stl", mimeType: "model/stl", buffer };
}

async function click(page: Page, dx: number, dy: number) {
  const box = (await page.getByTestId("viewport").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy);
}

test("checks and repairs a broken mesh", async ({ app }) => {
  await app.getByLabel("Name of the new project").fill("Repair");
  await app.keyboard.press("Enter");
  await importFile(app, brokenBox());
  await shown(app, 11);
  await app.getByRole("button", { name: "Scan tools" }).click();
  const panel = app.getByRole("complementary", { name: "Scan tools" });
  await expect(panel).toContainText("Select an imported part");
  await part(app).click();
  const mesh = panel.getByRole("region", { name: "Mesh" });
  const row = (name: string) => mesh.locator(`dt:text-is("${name}") + dd`);
  await expect(row("Duplicate triangles")).toHaveText("1");
  await expect(row("Open boundaries")).not.toContainText("closed");

  await panel.getByRole("button", { name: "Repair" }).click();
  await expect(panel.getByRole("status")).toHaveText("Repaired: filled 1 hole, flipped 1 triangle, removed 1 duplicate.");
  await expect(row("Open boundaries")).toHaveText("0 (closed)");
  await expect(row("Triangles")).toHaveText("12");
  await shown(app, 12);
  await panel.getByRole("button", { name: "Repair" }).click();
  await expect(panel.getByRole("status")).toHaveText("Repair: nothing to fix.");

  /** How far the camera is from the origin, where one corner of the box stays. */
  const distance = async () =>
    Math.hypot(...(await app.getByTestId("viewport").getAttribute("data-camera"))!.split(" ").slice(0, 3).map(Number));
  await app.waitForTimeout(500); // the camera arrives
  const near = await distance();
  const unlikely = panel.getByRole("note").filter({ hasText: "An unlikely size" });
  await expect(unlikely).toHaveCount(0);
  await panel.getByLabel("This part is in").selectOption("um");
  await panel.getByRole("button", { name: "Convert" }).click();
  await expect(unlikely).toContainText("0.03 mm");
  await app.keyboard.press("ControlOrMeta+z");
  await expect(unlikely).toHaveCount(0);
  await app.waitForTimeout(500);
  await panel.getByLabel("This part is in").selectOption("cm");
  await panel.getByRole("button", { name: "Convert" }).click();
  await expect(panel.getByRole("status")).toHaveText("Converted from cm to mm (scaled by 10).");
  await expect(app.getByTestId("size")).toHaveText("100 × 200 × 300 mm");
  await expect.poll(async () => (await distance()) / near, "the view follows the part").toBeCloseTo(10, 0);
  await app.keyboard.press("ControlOrMeta+z");
  await expect(app.getByTestId("size")).toHaveText("10 × 20 × 30 mm");

  await importFile(app, BOX);
  await app.getByTestId("part").nth(1).locator(".name").click();
  await expect(panel).toContainText("An exact CAD body needs no mesh repair.");
  await expect(panel.getByRole("button", { name: "Repair" })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "Place on floor" })).toBeEnabled();
});

test("scales and orients a scan with picked points", async ({ app }) => {
  await createWithScan(app, "Orient");
  const view = app.getByTestId("viewport");
  await expect(view).toHaveAttribute("data-loading", "0");
  await app.getByRole("button", { name: "Top", exact: true }).first().click();
  await part(app).click();
  await app.getByRole("button", { name: "Scan tools" }).click();
  const panel = app.getByRole("complementary", { name: "Scan tools" });
  const units = panel.getByRole("region", { name: "Units and scale" });
  await app.waitForTimeout(500); // the camera arrives

  await units.getByRole("button", { name: "Pick 2 points" }).click();
  await click(app, 0, 0);
  await expect(units).toContainText("1 of 2");
  await click(app, 80, 0);
  const between = units.getByText(/^\d+\.\d{3} mm$/);
  await expect(between).toBeVisible();
  await expect(view.locator(".marks circle")).toHaveCount(2);
  const distance = parseFloat((await between.textContent())!);
  const size = async () => parseFloat((await app.getByTestId("size").textContent())!.replace(/,/g, ""));
  const before = await size();
  await units.getByLabel("True distance").fill(String(distance * 2));
  await units.getByRole("button", { name: "Scale" }).click();
  await expect(panel.getByRole("status")).toHaveText(/^Scaled by (2\.0000|1\.9999)/);
  expect((await size()) / before).toBeCloseTo(2, 2);
  await expect(view.locator(".marks circle")).toHaveCount(0);
  await expect(view).toHaveAttribute("data-loading", "0");
  await app.waitForTimeout(500);

  // Esc ends the picking, not the selection.
  const orient = panel.getByRole("region", { name: "Orient" });
  await orient.getByRole("button", { name: "Pick points" }).click();
  await click(app, 0, 0);
  await expect(orient).toContainText("1 point");
  await app.keyboard.press("Escape");
  await expect(view.locator(".marks circle")).toHaveCount(0);
  await expect(app.getByTestId("part")).toHaveClass(/selected/);

  await orient.getByRole("button", { name: "Pick points" }).click();
  await expect(orient.getByRole("button", { name: "Align" })).toBeDisabled();
  const marks = view.locator(".marks circle");
  for (const [dx, dy, count] of [[0, 0, 1], [60, 0, 2], [0, 60, 3]] as const) {
    await click(app, dx, dy);
    await expect(marks).toHaveCount(count);
  }
  await orient.getByLabel("Plane").selectOption("xz");
  await orient.getByRole("button", { name: "Align" }).click();
  await expect(panel.getByRole("status")).toHaveText(/^Aligned\. The points are 0\.0000 mm/);
  await orient.getByRole("button", { name: "Place on floor" }).click();
  await expect(panel.getByRole("status")).toHaveText("Centred, resting on the floor (Z = 0).");
  await expect(app.getByRole("button", { name: "Undo" })).toHaveAttribute("title", /Undo Place dome_scan/);
});

test("undo shows the scan from before without sending it again", async ({ app }) => {
  await createWithScan(app, "Again");
  const meshes = () => app.evaluate(() => performance.getEntriesByType("resource")
    .filter((e) => e.name.includes("/mesh?")).map((e) => (e as PerformanceResourceTiming).transferSize));
  await expect(app.getByTestId("viewport")).toHaveAttribute("data-loading", "0");
  const [first] = await meshes();
  expect(first).toBeGreaterThan(10_000);
  await part(app).click();
  await app.getByRole("button", { name: "Scan tools" }).click();
  await app.getByRole("button", { name: "Place on floor" }).click();
  await expect.poll(async () => (await meshes()).length).toBe(2);
  await app.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => (await meshes()).length).toBe(3);
  await shown(app, 9375);
  expect((await meshes())[2]).toBeLessThan(2000);
});
