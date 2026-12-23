// SPDX-License-Identifier: GPL-3.0-or-later
// The section view: the graphics card cuts, the engine says what was cut.
import path from "node:path";
import { createWithScan, expect, importFile, SCAN, shown, test } from "./server";

test("a section cuts the view, fills closed parts and hides the other half from clicks", async ({ app }) => {
  await createWithScan(app, "Section");
  await importFile(app, path.join(path.dirname(SCAN), "dome.step"));
  const rows = app.getByTestId("part");
  await expect(rows).toHaveCount(2);
  const view = app.getByTestId("viewport");
  await expect(view).toHaveAttribute("data-loading", "0");
  await rows.nth(0).getByRole("button", { name: "Hide dome_scan" }).click();

  const panel = app.getByRole("complementary", { name: "Section" });
  await app.getByRole("button", { name: "Section", exact: true }).click();
  const solid = panel.getByRole("region").first();
  await expect(solid).toContainText("mm²");
  await expect(view).toHaveAttribute("data-cut", /^[1-9]\d* [1-9]\d*$/);

  // In the start view, the lower middle of the model is in the half that is cut away.
  const position = panel.getByLabel("Y (mm)");
  const box = (await view.boundingBox())!;
  const below = [box.x + box.width / 2, box.y + box.height * 0.62] as const;
  await app.mouse.click(...below);
  await expect(rows.nth(1)).not.toHaveClass(/selected/);
  await panel.getByLabel("Show the other half").check();
  await app.mouse.click(...below);
  await expect(rows.nth(1)).toHaveClass(/selected/);

  // Beside the part there is nothing to cut; the slider brings the plane back.
  await position.fill("5000");
  await expect(panel.getByRole("status")).toHaveText("The plane does not cut a visible part.");
  await expect(view).toHaveAttribute("data-cut", "0 0");
  await panel.getByLabel("Position").fill("0");
  await expect(solid).toContainText("mm²");
  await panel.getByLabel("Plane").selectOption("xy");
  await expect(panel.getByLabel("Z (mm)")).toBeVisible();
  await expect(solid).toContainText("mm²");

  // It stays for measuring, follows the project, and an open scan is not filled.
  await panel.getByLabel("Plane").selectOption("xz");
  await app.keyboard.press("Escape");
  await app.getByRole("button", { name: "Measure" }).click();
  await expect(app.getByRole("button", { name: "Section", exact: true })).toHaveAttribute("aria-pressed", "true");
  await rows.nth(1).getByRole("button", { name: "Hide dome", exact: true }).click();
  await rows.nth(0).getByRole("button", { name: "Show dome_scan" }).click();
  await shown(app, 9375);
  await expect(view).toHaveAttribute("data-cut", /^0 [1-9]\d*$/);
  await app.getByRole("button", { name: "Section", exact: true }).click();
  await expect(panel.getByRole("region", { name: "dome_scan" })).toContainText("none (open surface)");

  await panel.getByRole("button", { name: "Close" }).click();
  await expect(view).toHaveAttribute("data-cut", "");
  await expect(app.getByRole("button", { name: "Section", exact: true })).toHaveAttribute("aria-pressed", "false");
});
