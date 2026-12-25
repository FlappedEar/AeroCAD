// SPDX-License-Identifier: GPL-3.0-or-later
// Heat maps: a part coloured by its distance to another one, or by its wall thickness.
import type { Page } from "@playwright/test";
import { BOX, createWithScan, expect, importFile, save, test } from "./server";

/** The colour in the middle of the view. */
async function middle(page: Page) {
  const box = (await page.getByTestId("viewport").boundingBox())!;
  const clip = { x: box.x + box.width / 2, y: box.y + box.height / 2, width: 4, height: 4 };
  return (await page.screenshot({ clip })).toString("base64");
}

test("a scan is coloured by its distance to another part", async ({ app }) => {
  await createWithScan(app, "Heat");
  const view = app.getByTestId("viewport");
  await expect(view).toHaveAttribute("data-loading", "0");
  await app.getByRole("button", { name: "Heat map" }).click();
  const panel = app.getByRole("complementary", { name: "Heat map" });
  await expect(panel.getByRole("status")).toHaveText("A deviation needs a second part to compare with.");
  await expect(panel.getByRole("button", { name: "Compute" })).toBeDisabled();

  // A copy, two millimetres lower.
  await app.getByRole("button", { name: "Actions for dome_scan" }).click();
  await app.getByRole("menuitem", { name: "Duplicate" }).click();
  await expect(app.getByTestId("part")).toHaveCount(2);
  await app.getByTestId("part").nth(1).getByRole("button").nth(1).click();
  await app.keyboard.press("m");
  await app.getByLabel("Z (mm)").fill("-2");
  await app.getByRole("button", { name: "Done" }).click();
  await expect(app.getByRole("button", { name: "Undo" })).toHaveAttribute("title", /Move|Transform/);
  await expect(view).toHaveAttribute("data-loading", "0");

  const plain = await middle(app);
  await app.getByRole("button", { name: "Heat map" }).click();
  const names = await app.getByTestId("part").locator(".name").allTextContents();
  await panel.getByLabel("Measured part").selectOption(names[0]!);
  await expect(panel.getByLabel("Compared with")).toHaveText(names[1]!);
  await panel.getByLabel("Tolerance ± (mm)").fill("1.5");
  await panel.getByRole("button", { name: "Compute" }).click();
  await expect(view).toHaveAttribute("data-heat", "9375");
  const result = panel.getByLabel("Result");
  await expect(result).toContainText("Within ±1.5 mm");
  const legend = app.getByLabel("Colour scale");
  await expect(legend).toContainText("Deviation (mm)");
  await expect.poll(() => middle(app)).not.toBe(plain);

  // Another scale changes the colours and asks the server for nothing.
  let asked = 0;
  app.on("request", (r) => void (asked += Number(r.url().endsWith("/deviation"))));
  const automatic = await middle(app);
  await panel.getByLabel("Scale ± (mm)").fill("20");
  await expect(legend).toContainText("+20.000");
  await expect.poll(() => middle(app)).not.toBe(automatic);
  // Nor does a name.
  await app.getByTestId("part").first().locator(".name").dblclick();
  await app.keyboard.type("Measured");
  await app.keyboard.press("Enter");
  await expect(app.getByTestId("part").first()).toContainText("Measured");
  await expect(view).toHaveAttribute("data-heat", "9375");
  expect(asked).toBe(0);

  // The map stays while something else is open, and follows a change of a part.
  await app.keyboard.press("i");
  await expect(legend).toBeVisible();
  await app.keyboard.press("ControlOrMeta+z");
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => asked).toBe(1);
  await expect(view).toHaveAttribute("data-heat", "9375");
  await app.getByRole("button", { name: "Heat map" }).click();
  await expect(result.locator('dt:text-is("Largest") + dd')).toHaveText(/^-?0\.000 mm$/);

  // Without the other part there is nothing to compare with.
  await app.getByTestId("part").nth(1).getByRole("button").nth(1).click();
  await app.keyboard.press("Delete");
  await expect(panel.getByRole("status")).toHaveText("A deviation needs a second part to compare with.");
  await expect(view).toHaveAttribute("data-heat", "");
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(legend).toBeHidden();
  await expect(app.getByRole("button", { name: "Heat map" })).toHaveAttribute("aria-pressed", "false");
});

test("a body is coloured by its wall thickness, an open scan is refused", async ({ app }) => {
  await createWithScan(app, "Walls");
  await importFile(app, BOX);
  await app.getByRole("button", { name: "Heat map" }).click();
  const panel = app.getByRole("complementary", { name: "Heat map" });
  await panel.getByRole("button", { name: "Thickness" }).click();
  await panel.getByRole("combobox", { name: "Part", exact: true }).selectOption("box");
  await panel.getByRole("button", { name: "Compute" }).click();
  // 10 × 4 × 2
  await expect(panel.getByLabel("Result").locator('dt:text-is("Smallest") + dd')).toHaveText("2.000 mm");
  await expect(app.getByLabel("Colour scale")).toContainText("Thickness (mm)");
  await panel.getByRole("combobox", { name: "Part", exact: true }).selectOption("dome_scan");
  await panel.getByRole("button", { name: "Compute" }).click();
  await expect(panel.getByRole("status")).toContainText("open surface");
  await expect(app.getByTestId("viewport")).toHaveAttribute("data-heat", "");
});

test("the toolbar keeps the project, Wind tunnel and Save in view across label breakpoints", async ({ app }) => {
  await createWithScan(app, "Upgrade fixture");
  const wind = app.getByRole("button", { name: "Wind tunnel", exact: true });
  const button = app.getByRole("button", { name: "Save", exact: true });
  await wind.click();
  for (const saved of [false, true]) {
    if (saved) await save(app);
    for (const width of [768, 959, 960, 1023, 1024, 1279, 1280, 1361, 1440, 1679, 1680, 1920]) {
      await app.setViewportSize({ width, height: 800 });
      const heading = (await app.getByRole("heading", { name: "Upgrade fixture" }).boundingBox())!;
      expect(heading.width, `project at ${width}`).toBeGreaterThan(40);
      const box = (await button.boundingBox())!;
      expect(box.x + box.width, `save at ${width}`).toBeLessThanOrEqual(width);
      await expect(app.getByTestId("save-state")).toBeInViewport({ ratio: 1 });
      await expect(wind).toBeInViewport({ ratio: 1 });
      await expect(app.getByRole("button", { name: "Heat map" })).toBeVisible();
      if (width >= 960) expect((await wind.boundingBox())!.width).toBeGreaterThan(80);
    }
  }
});

test("Compute retries a failed request without changing any settings", async ({ app }) => {
  await createWithScan(app, "Retry map");
  await importFile(app, BOX);
  await app.getByRole("button", { name: "Heat map" }).click();
  const panel = app.getByRole("complementary", { name: "Heat map" });
  await panel.getByRole("button", { name: "Thickness" }).click();
  await panel.getByRole("combobox", { name: "Part", exact: true }).selectOption("box");
  await app.route("**/thickness", (route) => route.abort(), { times: 1 });
  const compute = panel.getByRole("button", { name: "Compute" });
  await compute.click();
  await expect(panel.getByRole("status")).toHaveClass("error");
  await compute.click();
  await expect(panel.getByLabel("Result")).toContainText("2.000 mm");
  await expect(panel.getByRole("status")).not.toHaveClass("error");
});
