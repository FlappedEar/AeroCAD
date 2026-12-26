// SPDX-License-Identifier: GPL-3.0-or-later
import path from "node:path";
import type { Page } from "@playwright/test";
import { BOX, createWithScan, expect, importFile, newSession, part, rename, save, saveState, SCAN, shown, test } from "./server";

test("import, inspect, rename, undo, redo, save, restart and reopen", async ({ browser, server, app }) => {
  await createWithScan(app, "Journey");
  await expect(app.locator("footer")).toContainText("234 × 234 × 29.57 mm");
  await expect(app.locator("footer")).toContainText("Z up");
  await expect(saveState(app)).toHaveText("Unsaved changes");

  // A click on the drawn scan selects it; one on the background clears the selection.
  const box = (await app.getByTestId("viewport").boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(app.getByTestId("part")).toHaveClass("selected");
  await expect(app.getByTestId("triangles")).toHaveText("9,375");
  await expect(app.getByTestId("size")).toHaveText("234 × 234 × 29.57 mm");
  await app.mouse.click(box.x + 20, box.y + 20);
  await expect(app.getByTestId("part")).not.toHaveClass("selected");

  await rename(app, "Front bumper");
  await expect(part(app)).toHaveText("Front bumper");
  await app.keyboard.press("ControlOrMeta+z");
  await expect(part(app)).toHaveText("dome_scan");
  await app.keyboard.press("ControlOrMeta+Shift+z");
  await expect(part(app)).toHaveText("Front bumper");
  await save(app);
  const address = app.url();
  const project = address.split("/").at(-1)!;
  await app.context().close();

  await server.restart();
  const later = await newSession(browser, server);
  await later.locator(`a[href="${new URL(address).hash}"]`).click();
  expect(later.url()).toBe(address);
  await expect(part(later)).toHaveText("Front bumper");
  await shown(later, 9375);
  await part(later).click();
  await expect(later.getByTestId("size")).toHaveText("234 × 234 × 29.57 mm");
  await expect(saveState(later)).toHaveText(/^Saved /);

  if (!server.external) {
    const state = await (await later.request.get(`/api/v1/projects/${project}`)).json();
    const [opened, parts, bounds] = server.native(project);
    expect(opened.ok).toBe(true);
    const native = JSON.stringify([parts, bounds]);
    expect(native).toContain('"name":"Front bumper"');
    expect(native).toContain('"triangles":9375');
    for (const v of [...state.bounds.min, ...state.bounds.max]) expect(native).toContain(String(v));
  }
  await later.context().close();
});

test("leaving a project ends its view without an error", async ({ app }) => {
  await createWithScan(app, "Left");
  const canvas = app.getByTestId("viewport");
  await app.getByRole("link", { name: "All projects" }).click();
  await expect(canvas).toBeHidden();
  // Whatever was still to be drawn; the fixture fails the test when that throws.
  await app.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
});

test("navigation with a real mouse", async ({ app }) => {
  await createWithScan(app, "Navigation");
  const viewport = app.getByTestId("viewport");
  const camera = async () => (await viewport.getAttribute("data-camera"))!.split(" ").map(Number);
  const settled = async () => {
    let before: number[];
    do {
      before = await camera();
      await app.waitForTimeout(120);
    } while (String(before) !== String(await camera()));
    return before;
  };
  const distance = (a: number[], b: number[]) => Math.hypot(...a.map((v, i) => v - b[i]!));
  const box = (await viewport.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const drag = async (button: "left" | "right" | "middle", shift = false) => {
    if (shift) await app.keyboard.down("Shift");
    await app.mouse.move(x, y);
    await app.mouse.down({ button });
    await app.mouse.move(x + 100, y + 40, { steps: 5 });
    await app.mouse.up({ button });
    if (shift) await app.keyboard.up("Shift");
    return settled();
  };

  const home = await settled();
  expect(home[2], "the camera looks from above").toBeGreaterThan(0);

  const orbited = await drag("right");
  expect(distance(orbited.slice(3), home.slice(3)), "orbit turns").toBeGreaterThan(0.1);
  // Fit brings the model back but keeps the direction.
  const panned = await drag("middle");
  expect(distance(panned.slice(3), orbited.slice(3)), "pan does not turn").toBeLessThan(1e-3);
  expect(distance(panned.slice(0, 3), orbited.slice(0, 3))).toBeGreaterThan(10);
  const shifted = await drag("right", true);
  expect(distance(shifted.slice(3), panned.slice(3)), "Shift + right pans").toBeLessThan(1e-3);
  expect(await drag("left"), "a left drag does not move the view").toEqual(shifted);

  await app.keyboard.press("F6");
  const fitted = await settled();
  expect(distance(fitted.slice(3), panned.slice(3))).toBeLessThan(1e-3);
  await app.mouse.move(x, y);
  await app.mouse.wheel(0, -400);
  const zoomed = await settled();
  expect(distance(zoomed.slice(0, 3), fitted.slice(0, 3)), "zoom moves closer").toBeGreaterThan(50);
  await app.mouse.dblclick(x, y);
  expect(distance(await settled(), fitted), "a double click fits the part").toBeLessThan(1);
  await app.getByRole("button", { name: "Home view" }).click();
  expect(distance(await settled(), home)).toBeLessThan(0.1);
});

test("hidden parts disappear, and keys typed into a name stay there", async ({ app }) => {
  await createWithScan(app, "Visibility");
  await part(app).click();
  await app.keyboard.press("v");
  await shown(app, 0);
  await app.keyboard.press("v");
  await shown(app, 9375);
  await rename(app, "v shaped");
  await expect(part(app)).toHaveText("v shaped");
  await shown(app, 9375);
  await part(app).dblclick();
  await app.getByLabel("Part name").fill("never");
  await app.keyboard.press("Escape");
  await expect(part(app)).toHaveText("v shaped");
});

test("a file without a unit asks for it", async ({ app }) => {
  await app.getByLabel("Name of the new project").fill("Inches");
  await app.keyboard.press("Enter");
  const choose = async (file: string) => {
    const chooser = app.waitForEvent("filechooser");
    await app.getByRole("button", { name: "Import" }).click();
    await (await chooser).setFiles(file);
  };
  const dialog = app.getByRole("dialog");
  const unit = dialog.getByLabel("Unit of the file");
  await choose(BOX);
  await unit.selectOption("Inches");
  await dialog.getByRole("button", { name: "Import" }).click();
  await part(app).click();
  await expect(app.getByTestId("size")).toHaveText("254 × 101.6 × 50.8 mm"); // 10 × 4 × 2 in

  for (const [file, asks] of [["dome.stl", true], ["dome.obj", true], ["dome.step", false], ["dome.3mf", false]] as const) {
    await choose(path.join(path.dirname(SCAN), file));
    await expect(dialog).toContainText(file);
    await expect(unit).toHaveCount(asks ? 1 : 0);
    await dialog.getByRole("button", { name: "Cancel" }).click();
  }
});

test("a big scan is shown reduced, says so, and can be shown in full", async ({ app }) => {
  // A wavy sheet with more triangles than the browser gets at once.
  const n = 480;
  const triangles = 2 * n * n;
  const stl = Buffer.alloc(84 + 50 * triangles);
  stl.writeUInt32LE(triangles, 80);
  let at = 84;
  const corner = (i: number, j: number) => [i, j, 20 * Math.sin(i / 40) * Math.cos(j / 60)];
  for (let i = 0; i < n; ++i)
    for (let j = 0; j < n; ++j)
      for (const triangle of [
        [corner(i, j), corner(i + 1, j), corner(i + 1, j + 1)],
        [corner(i, j), corner(i + 1, j + 1), corner(i, j + 1)],
      ]) {
        triangle.flat().forEach((v, k) => stl.writeFloatLE(v, at + 12 + 4 * k));
        at += 50;
      }
  await app.getByLabel("Name of the new project").fill("Big scan");
  await app.keyboard.press("Enter");
  // The full mesh is held back, to see what the user sees until it arrives.
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await app.route(/lod=0/, async (route) => {
    await held;
    await route.continue();
  });
  await importFile(app, { name: "sheet.stl", mimeType: "model/stl", buffer: stl });
  await expect(app.getByTestId("reduced")).toContainText("of 460,800 triangles", { timeout: 30_000 }); // 23 MB are sent and read
  await app.getByRole("button", { name: "Show full detail" }).click({ trial: true });
  await part(app).click();
  await expect(app.getByTestId("triangles")).toHaveText("460,800");
  release();
  await shown(app, triangles);
  await expect(app.getByTestId("reduced")).toBeHidden();

  // Here the processor draws. It turns the coarse mesh and draws all of it when the view is let go or rests.
  const view = app.getByTestId("viewport");
  await expect(view).toHaveAttribute("data-hurried", "false");
  const box = (await view.boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  const before = await view.getAttribute("data-camera");
  await app.mouse.move(x, y);
  await app.mouse.down({ button: "right" });
  await app.mouse.move(x + 40, y + 10, { steps: 4 });
  await expect(view).toHaveAttribute("data-hurried", "true");
  expect(await view.getAttribute("data-camera")).not.toBe(before);
  // The surface is where it was: the middle of the sheet still has the colour of the part.
  const turning = await middle(app, await app.screenshot());
  await app.mouse.up({ button: "right" });
  await expect(view).toHaveAttribute("data-hurried", "false");
  const still = await middle(app, await app.screenshot());
  for (const [i, v] of still.entries()) expect(Math.abs(v - turning[i]!)).toBeLessThan(25);
  await app.mouse.wheel(0, 120);
  await expect(view).toHaveAttribute("data-hurried", "true");
  await expect(view).toHaveAttribute("data-hurried", "false");
  await expect(part(app)).toHaveCount(1);
});

/** Red, green and blue in the middle of the view. */
async function middle(page: Page, png: Buffer) {
  return page.evaluate(async (base64) => {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))]));
    const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
    context.drawImage(image, 0, 0);
    const view = document.querySelector(".viewport")!.getBoundingClientRect();
    return [...context.getImageData(view.x + view.width / 2, view.y + view.height / 2, 1, 1).data];
  }, png.toString("base64"));
}

for (const colorScheme of ["light", "dark"] as const)
  test(`the scan is drawn in the ${colorScheme} theme`, async ({ app }, info) => {
    await app.emulateMedia({ colorScheme });
    await createWithScan(app, `Theme ${colorScheme}`);
    await part(app).click();
    await expect(app.getByTestId("viewport")).toHaveAttribute("data-loading", "0");
    await app.waitForTimeout(400); // the fit animation
    const file = info.outputPath(`${colorScheme}.png`);
    const png = await app.screenshot({ path: file });
    await info.attach("screenshot", { path: file });
    // The selected scan is blue in the middle of the view, whatever the theme.
    const [red, , blue] = await middle(app, png);
    expect(blue! - red!).toBeGreaterThan(40);
  });

test("hidden parts are not an empty project", async ({ app }) => {
  await app.getByLabel("Name of the new project").fill("Hidden");
  await app.keyboard.press("Enter");
  const footer = app.locator("footer");
  const showAll = footer.getByRole("button", { name: "Show all" });
  await expect(footer).toContainText("Empty project");
  await importFile(app, SCAN);
  await shown(app, 9375);
  await app.getByRole("button", { name: "Hide dome_scan" }).click();
  await expect(footer).toContainText("All parts hidden");
  await expect(footer).not.toContainText("Empty project");
  await showAll.click();
  await expect(footer).toContainText("234 × 234 × 29.57 mm");

  await importFile(app, BOX);
  await expect(part(app)).toHaveCount(2);
  const hide = app.getByRole("button", { name: /^Hide / });
  await hide.first().click();
  await expect(hide).toHaveCount(1);
  await expect(footer).toContainText("10 × 4 × 2 mm");
  await hide.click();
  await expect(footer).toContainText("All parts hidden");
  await showAll.click();
  await expect(hide).toHaveCount(2);
  await expect(showAll).toBeHidden();
});

test("the import dialog tells small files from empty ones", async ({ app }) => {
  await app.getByLabel("Name of the new project").fill("Sizes");
  await app.keyboard.press("Enter");
  const dialog = app.getByRole("dialog");
  const sizes = [[0, "0 B"], [1, "1 B"], [999, "999 B"], [1000, "1 kB"], [2515, "2.5 kB"], [99_900, "99.9 kB"],
    [100_000, "0.1 MB"], [1_000_000, "1 MB"]] as const;
  for (const [bytes, text] of sizes) {
    await app.getByTestId("file").setInputFiles({ name: "size.stl", mimeType: "model/stl", buffer: Buffer.alloc(bytes) });
    await expect(dialog.getByText(text, { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
  }
});

test("the view follows a change of the theme, also with colours the build did not translate", async ({ app }) => {
  await app.emulateMedia({ colorScheme: "light" });
  await createWithScan(app, "Theme change");
  await part(app).click();
  await app.locator(".viewport").evaluate((e: HTMLElement) => e.style.setProperty("--selected", "light-dark(#f00, #0f0)"));
  await app.emulateMedia({ colorScheme: "dark" });
  await expect(async () => {
    const [red, green] = await middle(app, await app.screenshot());
    expect(green! - red!).toBeGreaterThan(80);
  }).toPass({ timeout: 5000 });
});
