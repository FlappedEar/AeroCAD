// SPDX-License-Identifier: GPL-3.0-or-later
// Measuring: what a click hits is decided by the engine, on the original geometry.
import type { Page } from "@playwright/test";
import { createWithScan, expect, test } from "./server";

/** Clicks relative to the middle of the view. */
async function click(page: Page, dx: number, dy: number) {
  const box = (await page.getByTestId("viewport").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy);
}

const value = async (page: Page, name: string) =>
  Number((await page.getByLabel("Result").locator(`dt:text-is("${name}") + dd`).textContent())!.replace(/[^\d.-]/g, ""));

test("measures points and the distance between them", async ({ app }) => {
  await createWithScan(app, "Measure");
  const view = app.getByTestId("viewport");
  await expect(view).toHaveAttribute("data-loading", "0");
  await app.getByRole("button", { name: "Top", exact: true }).first().click();
  await app.keyboard.press("i");
  const panel = app.getByRole("complementary", { name: "Measure" });
  await expect(panel).toBeVisible();
  await app.waitForTimeout(500); // the camera arrives

  const answers: { point: number[] }[] = [];
  app.on("response", async (r) => {
    if (!r.url().endsWith("/measure") || !r.ok()) return;
    const { a, b } = await r.json();
    answers.push(a, ...(b ? [b] : []));
  });
  await click(app, 0, 0);
  await expect(panel.getByRole("region", { name: "First" })).toContainText("dome_scan");
  await expect(view.locator(".marks circle")).toHaveCount(1);
  await click(app, 80, 0);
  await expect(panel.getByRole("region", { name: "Second" })).toBeVisible();
  await expect(view.locator(".marks circle")).toHaveCount(2);

  // From the top, right is +X: the second click is at the same Y.
  const [dx, dy, dz] = [await value(app, "ΔX"), await value(app, "ΔY"), await value(app, "ΔZ")];
  expect(dx).toBeGreaterThan(1);
  expect(Math.abs(dy)).toBeLessThan(dx / 20);
  expect(await value(app, "Distance")).toBeCloseTo(Math.hypot(dx, dy, dz), 1);
  const text = view.locator(".marks text");
  await expect(text).toHaveText(`${(await value(app, "Distance")).toFixed(2)} mm`);

  // The marks stay on the model while the view moves, and the clicks were not a selection.
  const before = Number(await text.getAttribute("x"));
  const box = (await view.boundingBox())!;
  await app.mouse.move(box.x + 60, box.y + box.height - 80);
  await app.mouse.down({ button: "middle" });
  await app.mouse.move(box.x + 160, box.y + box.height - 80, { steps: 5 });
  await app.mouse.up({ button: "middle" });
  await expect.poll(async () => Number(await text.getAttribute("x"))).toBeGreaterThan(before + 90);
  await expect(app.getByTestId("part")).not.toHaveClass(/selected/);

  // Both clicks count, also when the second comes before the answer to the first. So it does when the
  // first one hit nothing: then the second is the first thing.
  await panel.getByRole("button", { name: "Clear" }).click();
  let held = 0;
  await app.route("**/measure", async (route) => {
    if (!held++) await new Promise((r) => setTimeout(r, 700));
    await route.continue();
  });
  await click(app, 100, 0);
  await click(app, 180, 0);
  await expect(panel.getByRole("region", { name: "Second" })).toBeVisible();
  await expect(panel.getByRole("status")).toHaveText("The next click starts again.");
  expect(await value(app, "ΔX")).toBeCloseTo(dx, 0);
  await panel.getByRole("button", { name: "Clear" }).click();
  held = 0;
  await app.mouse.click(box.x + 20, box.y + 20);
  await click(app, 100, 0);
  await expect(panel.getByRole("region", { name: "First" })).toBeVisible();
  await expect(panel.getByRole("status")).toHaveText("Click a second thing for the distance.");
  await expect(panel.getByRole("region", { name: "Second" })).toBeHidden();
  // Escape while the answer is on its way drops the click.
  held = 0;
  await click(app, 180, 0);
  await expect(panel.getByRole("status")).toHaveText("Measuring…");
  await app.keyboard.press("Escape");
  await expect(panel.getByRole("status")).toHaveText("Click something in the view.");
  await app.waitForTimeout(900);
  await expect(panel.getByLabel("Result")).toHaveCount(0);
  await expect(panel.getByRole("region", { name: "First" })).toBeHidden();
  await app.unroute("**/measure");

  // Beside the model.
  await app.mouse.click(box.x + 20, box.y + 20);
  await expect(panel.getByRole("status")).toHaveText("There is no surface at this point");

  // A change of the project ends the measurement: its value could be wrong now.
  await app.getByTestId("part").getByRole("button", { name: "Hide dome_scan" }).click();
  await expect(view.locator(".marks circle")).toHaveCount(0);
  await expect(panel.getByLabel("Result")).toHaveCount(0);

  await panel.getByRole("button", { name: "Close" }).click();
  await expect(panel).toBeHidden();
});

test("a click hits the same point on a preview and on the full scan", async ({ app }) => {
  await createWithScan(app, "Same point");
  const id = app.url().split("/").pop()!;
  const ask = (lod: number) =>
    app.evaluate(
      async ([id, lod]) => {
        const { revision, parts } = await (await fetch(`/api/v1/projects/${id}`)).json();
        await (await fetch(`/api/v1/projects/${id}/parts/${parts[0].id}/mesh?revision=${revision}&lod=${lod}`)).arrayBuffer();
        const pick = { origin: [3, 4, 500], direction: [0, 0, -1], tolerance: 1, pick: "auto" };
        const body = JSON.stringify({ expectedRevision: revision, picks: [pick] });
        const headers = { "Content-Type": "application/json" };
        return (await fetch(`/api/v1/projects/${id}/measure`, { method: "POST", headers, body })).json();
      },
      [id, lod] as const,
    );
  expect((await ask(2)).a.point).toEqual((await ask(0)).a.point);
});

test("a measurement is kept in the view, saved, and follows the part", async ({ app }) => {
  await createWithScan(app, "Kept");
  const view = app.getByTestId("viewport");
  await expect(view).toHaveAttribute("data-loading", "0");
  await app.getByRole("button", { name: "Top", exact: true }).first().click();
  await app.waitForTimeout(500); // the camera arrives
  await app.keyboard.press("i");
  const panel = app.getByRole("complementary", { name: "Measure" });
  await click(app, 0, 0);
  await click(app, 80, 0);
  const distance = (await value(app, "Distance")).toFixed(2);
  await panel.getByRole("button", { name: "Keep in view" }).click();
  const kept = panel.getByRole("region", { name: "In the view" });
  await expect(kept.getByRole("listitem")).toHaveText(`Distance: ${distance} mm`);
  await expect(view.locator(".marks text")).toHaveText([`${distance} mm`]);

  // Without the panel, after a save and a reload.
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(view.locator(".marks text")).toHaveText([`${distance} mm`]);
  await app.getByRole("button", { name: "Save" }).click();
  await expect(app.getByTestId("save-state")).toContainText("Saved");
  await app.reload();
  await expect(view.locator(".marks text")).toHaveText([`${distance} mm`]);

  // Hidden together with its part: over another one it would look like a dimension of that (CAD-456).
  const rows = app.getByTestId("part").locator(".name");
  const choose = async (row: number, item: string) => {
    await rows.nth(row).click({ button: "right" });
    await app.getByRole("menu").getByRole("menuitem", { name: item }).click();
  };
  await choose(0, "Duplicate");
  await expect(rows).toHaveCount(2);
  await expect(view.locator(".marks text")).toHaveText([`${distance} mm`]);
  await choose(1, "Isolate");
  await expect(app.getByText("Isolated: dome_scan (copy)")).toBeVisible();
  await expect(view.locator(".marks text")).toHaveCount(0);
  await app.keyboard.press("i");
  await expect(kept.getByRole("listitem")).toHaveText(`Distance: ${distance} mm · part hidden`);
  await panel.getByRole("button", { name: "Close" }).click();
  await app.getByRole("button", { name: "Exit" }).click();
  await expect(view.locator(".marks text")).toHaveText([`${distance} mm`]);
  await rows.nth(1).click();
  await app.keyboard.press("Delete");
  await expect(rows).toHaveCount(1);

  // It says so when the part is gone.
  await app.getByTestId("part").getByRole("button", { name: "dome_scan", exact: true }).click();
  await app.keyboard.press("Delete");
  await expect(view.locator(".marks text")).toHaveCount(0);
  await app.keyboard.press("i");
  await expect(kept.getByRole("listitem")).toHaveText("Distance: not found");
  await app.keyboard.press("ControlOrMeta+z");
  await expect(kept.getByRole("listitem")).toHaveText(`Distance: ${distance} mm`);
  await kept.getByRole("button", { name: /^Remove Distance/ }).click();
  await expect(kept).toBeHidden();
  await expect(view.locator(".marks text")).toHaveCount(0);
});
