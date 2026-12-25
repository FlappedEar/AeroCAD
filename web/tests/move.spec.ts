// SPDX-License-Identifier: GPL-3.0-or-later
// The Move tool: handles in the view and numbers do the same, Done is one step, and nothing gets lost.
import type { Page } from "@playwright/test";
import { BOX, createWithScan, expect, importFile, part, save, saveState, shown, test } from "./server";

const panel = (page: Page) => page.getByRole("complementary", { name: "Move" });
const field = (page: Page, name: string) => panel(page).getByLabel(name, { exact: true });
const size = (page: Page) => page.getByTestId("size");
const undo = (page: Page) => page.getByRole("button", { name: "Undo" });
/** Where a handle is; `shape` is what of it to take. */
async function handle(page: Page, name: string, shape: string) {
  const box = (await page.locator(`.marks [data-handle="${name}"] ${shape}`).boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2] as const;
}

/** The bounds of the only part, as the gateway has them. */
const where = (page: Page): Promise<{ min: [number, number, number]; max: [number, number, number] }> =>
  page.evaluate(async () => {
    const id = location.hash.split("/").pop();
    return (await (await fetch(`/api/v1/projects/${id}`)).json()).parts[0].bounds;
  });

/** A box of 10 × 4 × 2 mm, seen from the front or another side, with the tool open. */
async function start(page: Page, name: string, side = "Front") {
  await page.getByLabel("Name of the new project").fill(name);
  await page.keyboard.press("Enter");
  await importFile(page, BOX);
  await shown(page, 12);
  await page.getByRole("button", { name: side, exact: true }).first().dispatchEvent("click");
  await page.waitForTimeout(500); // the camera arrives
  await part(page).click();
  await page.keyboard.press("m");
  await expect(panel(page)).toContainText("box");
}

test("an arrow, a ring and the square preview; Done is one step", async ({ app }) => {
  await start(app, "Handles");
  const revision = await undo(app).getAttribute("title");
  await expect(panel(app).getByRole("button", { name: "Done" })).toBeDisabled();

  const original = await where(app);
  const [x, y] = await handle(app, "move-x", "polygon");
  const scale = Number(await app.getByTestId("viewport").getAttribute("data-scale"));
  await app.mouse.move(x, y);
  await expect(app.locator('.marks [data-handle="move-x"]')).toHaveClass(/lit/);
  await app.mouse.down();
  await app.mouse.move(x + 50, y + 20, { steps: 5 });
  await expect(app.locator(".marks .said")).toHaveText(/^\+\d+\.\d\d mm$/);
  await app.mouse.up();
  const moved = Number(await field(app, "X (mm)").inputValue());
  expect(moved / (50 * scale), "the arrow follows the pointer").toBeCloseTo(1, 1);
  await expect(field(app, "Y (mm)")).toHaveValue("0");
  // The handles and the part have moved together, and the project knows nothing yet.
  await expect.poll(async () => (await handle(app, "move-x", "polygon"))[0]).toBeCloseTo(x + 50, -1);
  await expect(undo(app)).toHaveAttribute("title", /Undo preview/);
  expect(await where(app)).toEqual(original);

  // Seen from the front the ring about Y is a circle: from its right end to the lower end is a quarter turn to the right.
  const [cx, cy] = await handle(app, "scale", "rect");
  await app.mouse.move(cx + 79.2 * Math.cos(0.5), cy + 79.2 * Math.sin(0.5));
  await expect(app.locator('.marks [data-handle="turn-y"]')).toHaveClass(/lit/);
  await app.mouse.down();
  await app.keyboard.down("Shift");
  await app.mouse.move(cx + 79 * Math.cos(1.3), cy + 79 * Math.sin(1.3), { steps: 4 });
  await app.mouse.move(cx + 79 * Math.cos(0.5 + Math.PI / 2), cy + 79 * Math.sin(0.5 + Math.PI / 2), { steps: 4 });
  await app.mouse.up();
  await expect(field(app, "Turn Y (°)")).toHaveValue("90");
  await app.mouse.move(cx, cy);
  await app.mouse.down();
  await app.mouse.move(cx + 100, cy - 39, { steps: 4 }); // e^0.695 = 2.004, snapped
  await app.mouse.up();
  await app.keyboard.up("Shift");
  await expect(field(app, "Scale (%)")).toHaveValue("200");
  await expect(size(app)).toHaveText("10 × 4 × 2 mm"); // still

  await panel(app).getByRole("button", { name: "Done" }).click();
  await expect(size(app)).toHaveText("4 × 8 × 20 mm");
  await expect(undo(app)).toHaveAttribute("title", /Undo Move box/);
  await expect(field(app, "X (mm)")).toHaveValue("0");
  await expect(app.locator(".marks .handle")).toHaveCount(7 - 1); // the arrow that points at the eye is left out
  await undo(app).click();
  await expect(size(app)).toHaveText("10 × 4 × 2 mm");
  await expect(undo(app)).toHaveAttribute("title", revision!);
});

test("numbers, Cancel and Esc; what waits is applied before saving and with another part", async ({ app }) => {
  await start(app, "Numbers");
  await field(app, "Turn Z (°)").fill("90");
  await app.keyboard.press("Enter");
  await field(app, "Scale (%)").fill("50");
  await panel(app).getByRole("button", { name: "Cancel" }).click(); // leaving the field had set the scale
  await expect(field(app, "Turn Z (°)")).toHaveValue("0");
  await expect(field(app, "Scale (%)")).toHaveValue("100");
  await field(app, "Scale (%)").fill("-5");
  await app.keyboard.press("Enter");
  await expect(field(app, "Scale (%)")).toHaveValue("100"); // refused

  const revision = await undo(app).getAttribute("title");
  await field(app, "Y (mm)").fill("7");
  await app.keyboard.press("Enter");
  await app.keyboard.press("Escape");
  await expect(field(app, "Y (mm)")).toHaveValue("0");
  await field(app, "Y (mm)").fill("7");
  await app.keyboard.press("Enter");
  await expect(undo(app)).toHaveAttribute("title", /Undo preview/);
  await app.keyboard.press("ControlOrMeta+z"); // takes back what is not a step yet, not the import
  await expect(field(app, "Y (mm)")).toHaveValue("0");
  expect(await undo(app).getAttribute("title")).toBe(revision);
  await expect(part(app)).toHaveCount(1);

  await field(app, "Turn Z (°)").fill("90");
  await app.keyboard.press("Enter");
  await save(app);
  await expect(size(app)).toHaveText("4 × 10 × 2 mm");
  await app.reload();
  await part(app).click();
  await expect(size(app)).toHaveText("4 × 10 × 2 mm");

  await importFile(app, BOX);
  await expect(part(app)).toHaveCount(2);
  await part(app).nth(0).click();
  await app.keyboard.press("m");
  await field(app, "Turn X (°)").fill("90");
  await app.keyboard.press("Enter");
  await part(app).nth(1).click();
  await expect(undo(app)).toHaveAttribute("title", /Undo Move/);
  await expect(field(app, "Turn X (°)")).toHaveValue("0");
  await expect(size(app)).toHaveText("10 × 4 × 2 mm"); // the other one
  await field(app, "Turn X (°)").fill("90");
  await app.keyboard.press("Enter");
  await panel(app).getByRole("button", { name: "Close" }).click();
  await expect(size(app)).toHaveText("10 × 2 × 4 mm");
});

test("a part is laid on a clicked face, also after it was turned", async ({ app }) => {
  await start(app, "Faces", "Right");
  await app.getByRole("button", { name: "Orthographic" }).click(); // the same scale at every depth
  await field(app, "Z (mm)").fill("6");
  await app.keyboard.press("Enter");
  await panel(app).getByRole("button", { name: "Lay on face" }).click();
  await expect(app.locator(".marks .handle")).toHaveCount(0); // they would be in the way
  const view = (await app.getByTestId("viewport").boundingBox())!;
  const middle = [view.x + view.width / 2, view.y + view.height / 2] as const;
  await app.mouse.click(middle[0], view.y + view.height - 60);
  await expect(panel(app).getByRole("status")).toHaveText("Click on the selected part.");
  // The part is drawn 6 mm higher than the engine has it.
  const scale = Number(await app.getByTestId("viewport").getAttribute("data-scale"));
  await app.mouse.click(middle[0], middle[1] - 6 / scale);
  await expect(field(app, "Turn Y (°)")).toHaveValue("90");
  await panel(app).getByRole("button", { name: "Done" }).click();
  await expect(size(app)).toHaveText("2 × 4 × 10 mm");
  await expect(app.getByTestId("viewport")).toHaveAttribute("data-loading", "0");

  await panel(app).getByRole("button", { name: "Face front" }).click();
  await app.keyboard.press("Escape"); // ends the picking only
  await expect(panel(app).getByRole("button", { name: "Face front" })).toHaveAttribute("aria-pressed", "false");
  await expect(app.getByTestId("part")).toHaveClass(/selected/);
});

test("a part changed in another window is not moved by mistake", async ({ app }) => {
  await createWithScan(app, "Two windows");
  await part(app).click();
  await app.keyboard.press("m");
  await field(app, "X (mm)").fill("50");
  await app.keyboard.press("Enter");
  const other = await app.context().newPage();
  await other.goto(app.url());
  await part(other).click();
  await other.getByRole("button", { name: "Scan tools" }).click();
  await other.getByRole("button", { name: "Flip normals" }).click();
  await expect(panel(app).getByRole("status")).toHaveText("The part was changed meanwhile, so the move was not applied.");
  await expect(field(app, "X (mm)")).toHaveValue("0");
  await expect(undo(app)).toHaveAttribute("title", /Undo Flip/);
});

test("a typed number counts at once", async ({ app }) => {
  await start(app, "Typing");
  const before = (await undo(app).getAttribute("title"))!;
  await field(app, "Turn Y (°)").pressSequentially("5");
  await expect(field(app, "Turn Y (°)")).toHaveValue(/5/);
  await field(app, "Turn Y (°)").fill("");
  // Past 90° the same turn has other angles; what is typed next must not build on those.
  await field(app, "Turn Y (°)").pressSequentially("100");
  await field(app, "Turn Y (°)").press("Backspace");
  await field(app, "Turn Y (°)").press("Enter");
  await expect(field(app, "Turn Y (°)")).toHaveValue("10");
  await expect(field(app, "Turn X (°)")).toHaveValue("0");
  await field(app, "Turn Y (°)").fill("0");
  // Done without leaving the field first.
  await field(app, "Z (mm)").fill("6");
  await panel(app).getByRole("button", { name: "Done" }).click();
  await expect(undo(app)).not.toHaveAttribute("title", before);
  await expect(field(app, "Z (mm)")).toHaveValue("0");
});

test("clicking empty space commits the pending move about the original centre", async ({ app }) => {
  await start(app, "Deselect");
  await field(app, "Turn X (°)").fill("90");
  await app.keyboard.press("Enter");
  await app.getByTestId("viewport").click({ position: { x: 45, y: 120 } });
  await expect(undo(app)).toHaveAttribute("title", /Undo Move/);
  await part(app).click();
  await expect(size(app)).toHaveText("10 × 2 × 4 mm");
  await undo(app).click();
  await expect(size(app)).toHaveText("10 × 4 × 2 mm");
});

test("a body of the timeline is moved with the same handles, and the step can be edited", async ({ app }) => {
  await app.getByLabel("Name of the new project").fill("Body");
  await app.keyboard.press("Enter");
  await app.getByRole("button", { name: "Create", exact: true }).click();
  await app.getByRole("menuitem", { name: "Box" }).click();
  const box = app.getByRole("complementary", { name: "Box" });
  await box.getByLabel("Size X").fill("40");
  await box.getByRole("button", { name: "OK" }).click();
  await expect(size(app)).toHaveText("40 × 20 × 20 mm");
  await app.getByRole("button", { name: "Front", exact: true }).first().dispatchEvent("click");
  await app.waitForTimeout(500);
  await part(app).click({ button: "right" });
  await app.getByRole("menuitem", { name: /^Move, turn, scale/ }).click();
  await expect(panel(app)).toContainText("Body1");

  const [x, y] = await handle(app, "move-x", "polygon");
  await app.mouse.move(x, y);
  await app.mouse.down();
  await app.mouse.move(x + 40, y, { steps: 4 });
  await app.mouse.up();
  const moved = Number(await field(app, "X (mm)").inputValue());
  expect(moved).toBeGreaterThan(1);
  await field(app, "Turn Z (°)").fill("-90");
  await panel(app).getByRole("button", { name: "Done" }).click();
  await expect(size(app)).toHaveText("20 × 40 × 20 mm");
  const step = app.getByRole("button", { name: "Move1", exact: true });
  await expect(step).toBeVisible();
  await expect(part(app)).toHaveCount(1);

  // What is not applied yet goes with Esc.
  await field(app, "Turn X (°)").fill("90");
  await app.keyboard.press("Enter");
  await app.keyboard.press("Escape");
  await expect(field(app, "Turn X (°)")).toHaveValue("0");
  await app.keyboard.press("Escape");
  await expect(panel(app)).toBeHidden();

  await step.dblclick();
  const dialog = app.getByRole("complementary", { name: "Move body" });
  await expect(dialog.getByLabel("Angle (°)")).toHaveValue("-90");
  await expect(dialog.getByLabel("Turn about", { exact: true }).locator("option:checked")).toHaveText("Z");
  await dialog.getByLabel("Angle (°)").fill("0");
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(size(app)).toHaveText("40 × 20 × 20 mm");
  await undo(app).click();
  await undo(app).click();
  await expect(step).toHaveCount(0);

  // On a clicked face, then about an axis that has no name: the dialog keeps it, and the middle it turned about.
  await part(app).click();
  await app.keyboard.press("m");
  await panel(app).getByRole("button", { name: "Lay on face" }).click();
  const view = (await app.getByTestId("viewport").boundingBox())!;
  await app.mouse.click(view.x + view.width / 2, view.y + view.height / 2);
  await expect(field(app, "Turn X (°)")).toHaveValue(/^-?90$/);
  await field(app, "Turn X (°)").fill("30");
  await app.keyboard.press("Enter");
  await field(app, "Turn Y (°)").fill("0");
  await field(app, "Turn Z (°)").fill("40");
  await app.keyboard.press("Enter");
  await field(app, "Scale (%)").fill("50");
  await app.keyboard.press("Enter");
  await panel(app).getByRole("button", { name: "Done" }).click();
  await expect(step).toBeVisible();
  await expect(size(app)).not.toHaveText("40 × 20 × 20 mm");
  const [after, bounds] = [await size(app).textContent(), await where(app)];
  await app.keyboard.press("Escape");
  await step.dblclick();
  await dialog.getByLabel("Move by X").fill("3");
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await where(app)).min[0]).not.toBeCloseTo(bounds.min[0], 3);
  expect(await size(app).textContent()).toBe(after);
  const now = await where(app);
  expect(now.min[1]).toBeCloseTo(bounds.min[1], 6);
  expect(now.max[2]).toBeCloseTo(bounds.max[2], 6);
});

test("Save commits a pending body move and recovery keeps the editable step", async ({ app, server }) => {
  await app.getByLabel("Name of the new project").fill("Recover body");
  await app.keyboard.press("Enter");
  await app.getByRole("button", { name: "Create", exact: true }).click();
  await app.getByRole("menuitem", { name: "Box" }).click();
  const box = app.getByRole("complementary", { name: "Box" });
  await box.getByLabel("Size X").fill("40");
  await box.getByRole("button", { name: "OK" }).click();
  await expect(size(app)).toHaveText("40 × 20 × 20 mm");
  await save(app);
  const original = await where(app);
  await part(app).click();
  await app.keyboard.press("m");
  await field(app, "X (mm)").fill("8");
  await expect(saveState(app)).toHaveText("Unsaved changes");
  await undo(app).click();
  await expect(field(app, "X (mm)")).toHaveValue("0");
  await expect(saveState(app)).toHaveText(/^Saved /);
  expect(await where(app)).toEqual(original);

  await field(app, "X (mm)").fill("8");
  await app.getByRole("button", { name: "Save", exact: true }).click();
  const step = app.getByRole("button", { name: "Move1", exact: true });
  await expect(step).toBeVisible();
  await expect(saveState(app)).toHaveText(/^Saved /);
  const saved = await where(app);
  expect(saved.min[0]).toBeCloseTo(original.min[0] + 8, 6);
  await undo(app).click();
  await expect(step).toHaveCount(0);
  expect(await where(app)).toEqual(original);
  await app.getByRole("button", { name: "Redo" }).click();
  await expect(step).toBeVisible();
  expect(await where(app)).toEqual(saved);
  await save(app);
  await app.reload();
  await expect(step).toBeVisible();
  await step.dblclick();
  const dialog = app.getByRole("complementary", { name: "Move body" });
  await dialog.getByLabel("Move by X").fill("17");
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(dialog).toBeHidden();
  const edited = await where(app);
  expect(edited.min[0]).toBeCloseTo(original.min[0] + 17, 6);

  await server.restart();
  const offer = app.getByRole("status").filter({ hasText: "Unsaved changes were copied at" });
  await expect(offer).toBeVisible({ timeout: 20_000 });
  expect(await where(app)).toEqual(saved);
  await offer.getByRole("button", { name: "Restore" }).click();
  await expect(offer).toBeHidden();
  expect(await where(app)).toEqual(edited);
  await save(app);
  await server.restart();
  await app.reload();
  await expect(step).toBeVisible();
  await step.dblclick();
  await expect(dialog.getByLabel("Move by X")).toHaveValue("17");
  expect(await where(app)).toEqual(edited);
  await app.screenshot({ path: test.info().outputPath("move-recovered.png") });
});

test("a near-axis body rotation retains the small transverse component", async ({ app }) => {
  await app.getByLabel("Name of the new project").fill("Fine turn");
  await app.keyboard.press("Enter");
  await app.getByRole("button", { name: "Create", exact: true }).click();
  await app.getByRole("menuitem", { name: "Box" }).click();
  const box = app.getByRole("complementary", { name: "Box" });
  await box.getByLabel("Size X").fill("2000");
  await box.getByRole("button", { name: "OK" }).click();
  await part(app).click();
  await app.keyboard.press("m");
  await field(app, "Turn Y (°)").fill("0.001");
  await app.keyboard.press("Enter");
  await field(app, "Turn Z (°)").fill("90");
  await panel(app).getByRole("button", { name: "Done" }).click();
  await expect(app.getByRole("button", { name: "Move1", exact: true })).toBeVisible();
  const bounds = await where(app);
  const tilt = Math.PI / 180000;
  expect(bounds.max[2] - bounds.min[2]).toBeCloseTo(20 * Math.cos(tilt) + 2000 * Math.sin(tilt), 5);
});

test("a decimal comma is a decimal point", async ({ app }) => {
  await start(app, "Comma");
  const before = (await where(app)).min[0];
  const x = field(app, "X (mm)");
  await x.fill("");
  await x.pressSequentially("1,5");
  await expect(x).toHaveValue(/^1[.,]5$/);
  await panel(app).getByRole("button", { name: "Done" }).click();
  await expect.poll(async () => (await where(app)).min[0] - before).toBeCloseTo(1.5, 6);
});
