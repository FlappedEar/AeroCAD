// SPDX-License-Identifier: GPL-3.0-or-later
// Fitting a surface: computed beside the other work, shown while it runs, one step when it is done.
import type { Page } from "@playwright/test";
import { createWithScan, expect, importFile, newSession, part, save, shown, test } from "./server";

const viewport = (page: Page) => page.getByTestId("viewport");
const panel = (page: Page) => page.getByRole("complementary", { name: "Select area" });
const running = (page: Page) => page.getByRole("status", { name: "Surface fit" });

/** A rough height field of 200 × 200 mm. Fitting patches to 45,000 triangles takes more than a minute. */
function waves(size: number) {
  const step = 200 / size;
  const point = (i: number, j: number) => [
    i * step - 100, j * step - 100,
    12 * Math.sin((i * step) / 9) * Math.cos((j * step) / 11) + ((i * 7919 + j * 104729) % 97) / 400,
  ];
  const buffer = Buffer.alloc(84 + 100 * size * size);
  buffer.writeUInt32LE(2 * size * size, 80);
  let at = 84;
  for (let i = 0; i < size; ++i)
    for (let j = 0; j < size; ++j)
      for (const [b, c] of [[point(i + 1, j), point(i + 1, j + 1)], [point(i + 1, j + 1), point(i, j + 1)]]) {
        [...point(i, j), ...b!, ...c!].forEach((v, k) => buffer.writeFloatLE(v, at + 12 + 4 * k));
        at += 50;
      }
  return { name: "waves.stl", mimeType: "model/stl", buffer };
}

test("a smooth surface follows the selected area, and undo takes it back", async ({ app }) => {
  await createWithScan(app, "Fit");
  await expect(viewport(app)).toHaveAttribute("data-loading", "0");
  await app.getByRole("button", { name: "Top", exact: true }).first().click();
  await app.waitForTimeout(500); // the camera arrives
  await app.getByRole("button", { name: "Select area" }).click();
  const smooth = panel(app).getByRole("button", { name: "Smooth surface" });
  await expect(smooth).toBeDisabled(); // nothing is selected

  await app.keyboard.press("3");
  await panel(app).getByLabel("Radius (mm)").fill("20");
  const box = (await viewport(app).boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(viewport(app)).not.toHaveAttribute("data-area", "0");
  await panel(app).getByLabel("Tolerance (mm)").fill("0.5");
  await smooth.click();

  await expect(app.getByRole("alert")).toContainText(/Fitted “dome_scan surface”: At most 0\.\d+ mm from the scan \(within the tolerance of 0\.5 mm\)\./);
  await expect(part(app)).toHaveText(["dome_scan", "dome_scan surface"]);
  await expect(app.getByTestId("part").nth(1)).toHaveClass(/selected/);
  await expect(app.getByTestId("deviation")).toHaveText(/^0\.\d+ mm \(allowed 0\.5\)$/);
  await expect(app.getByLabel("Properties")).toContainText("Exact CAD body");
  await expect(panel(app).getByRole("button", { name: "Patches (all)" })).toBeDisabled(); // it is one already
  // Only the surface is left to see: the scan is hidden and nothing on it is selected.
  await expect(app.getByRole("button", { name: "Show dome_scan", exact: true })).toBeVisible();
  await expect(viewport(app)).toHaveAttribute("data-area", "0");
  await expect(viewport(app)).not.toHaveAttribute("data-triangles", "9375");

  await save(app);
  await app.reload();
  await part(app).nth(1).click();
  await expect(app.getByTestId("deviation")).toHaveText(/^0\.\d+ mm/); // it is known after reopening as well
  await expect(app.getByRole("alert")).toHaveCount(0);

  await app.keyboard.press("Delete");
  await expect(part(app)).toHaveText(["dome_scan"]);
  await app.keyboard.press("ControlOrMeta+z");
  await expect(part(app)).toHaveCount(2);
  for (let step = 0; step < 3; ++step) await app.keyboard.press("ControlOrMeta+z");
  await expect(part(app)).toHaveCount(1);
  await shown(app, 9375);
});

test("a long fit leaves the project usable, goes on without the browser and can be cancelled", async ({ app, browser, server }) => {
  await app.getByLabel("Name of the new project").fill("Long fit");
  await app.keyboard.press("Enter");
  await importFile(app, waves(150));
  await shown(app, 45_000);
  await app.getByRole("button", { name: "Select area" }).click();
  await panel(app).getByLabel("Tolerance (mm)").fill("0.05");
  await panel(app).getByRole("button", { name: "Patches (all)" }).click();
  await expect(running(app)).toContainText("Fitting patches to 45,000 triangles…");
  await expect(panel(app).getByRole("button", { name: "Patches (all)" })).toBeDisabled();

  // Everything else works meanwhile.
  await part(app).click();
  await app.keyboard.press("F2");
  await app.getByLabel("Part name").fill("Waves");
  await app.keyboard.press("Enter");
  await expect(part(app)).toHaveText("Waves");
  await save(app);
  const address = app.url();
  await app.close();

  const other = await newSession(browser, server);
  await other.goto(address);
  await expect(running(other)).toBeVisible();
  await running(other).getByRole("button", { name: "Cancel" }).click();
  await expect(other.getByRole("alert")).toContainText("The surface fit was cancelled");
  await expect(running(other)).toHaveCount(0);
  await expect(part(other)).toHaveText(["Waves"]);
  await expect(other.getByRole("button", { name: "Save" })).toBeDisabled(); // nothing was changed
  await other.context().close();
});
