// SPDX-License-Identifier: GPL-3.0-or-later
// The section view: the graphics card cuts, the engine says what was cut.
import path from "node:path";
import { BOX, createWithScan, expect, importFile, SCAN, shown, test } from "./server";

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

test("a click on the filled cut selects the part that was cut, not one behind it", async ({ app }) => {
  await app.getByLabel("Name of the new project").fill("Cut in front");
  await app.keyboard.press("Enter");
  const rows = app.getByTestId("part");
  // One corner in common: 100 × 40 × 20 mm inside 254 × 101.6 × 50.8 mm.
  for (const [i, units] of ["cm", "in"].entries()) {
    const chooser = app.waitForEvent("filechooser");
    await app.getByRole("button", { name: "Import" }).click();
    await (await chooser).setFiles(BOX);
    await app.getByRole("dialog").getByRole("combobox").selectOption(units);
    await app.getByRole("dialog").getByRole("button", { name: "Import" }).click();
    await expect(rows).toHaveCount(i + 1);
  }
  const view = app.getByTestId("viewport");
  await expect(view).toHaveAttribute("data-loading", "0");
  await app.getByRole("button", { name: "Section", exact: true }).click();
  const panel = app.getByRole("complementary", { name: "Section" });
  await panel.getByLabel("Plane").selectOption("xy");
  await panel.getByLabel("Z (mm)").fill("35");
  await expect(panel.getByRole("region")).toHaveCount(1);
  await expect(view).toHaveAttribute("data-cut", /^[1-9]/);
  await app.getByRole("button", { name: "Top", exact: true }).first().click();
  await app.waitForTimeout(500); // the camera arrives

  /** Where a point of the cut is on the screen; the camera looks down, +X is to the right. */
  const box = (await view.boundingBox())!;
  const at = async (x: number, y: number) => {
    const [cx, cy, cz] = (await view.getAttribute("data-camera"))!.split(/[ ,]/).map(Number) as [number, number, number];
    const scale = box.height / 2 / ((cz - 35) * Math.tan((20 * Math.PI) / 180));
    return [box.x + box.width / 2 + (x - cx) * scale, box.y + box.height / 2 + (cy - y) * scale] as const;
  };
  for (const [x, y] of [[50, 20], [200, 80]] as const) {
    await app.mouse.click(...(await at(x, y)));
    await expect(rows.nth(1)).toHaveClass(/selected/);
    await rows.nth(0).locator(".name").click();
  }
  // Without the outer part the same click hits the inner one, so it was behind the cut.
  await rows.nth(1).getByRole("button", { name: /^Hide/ }).click();
  // Hide is a server command. The new revision must remove the outer mesh and its cap
  // before the control click can prove that the inner part is reachable.
  await shown(app, 12);
  await expect(view).toHaveAttribute("data-cut", "0 0");
  await rows.nth(1).locator(".name").click();
  await app.mouse.click(...(await at(50, 20)));
  await expect(rows.nth(0)).toHaveClass(/selected/);
});

test("the position of a section can be typed key by key, also below zero", async ({ app }) => {
  await createWithScan(app, "Typed section");
  await app.getByRole("button", { name: "Section", exact: true }).click();
  const position = app.getByRole("complementary", { name: "Section" }).getByLabel("Y (mm)");
  await position.fill("12");
  await position.press("ControlOrMeta+a");
  await position.pressSequentially("-5");
  await expect(position).toHaveValue("-5");
  await position.press("ControlOrMeta+a");
  await position.pressSequentially("1.5");
  await expect(position).toHaveValue("1.5");
});
