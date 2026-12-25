// SPDX-License-Identifier: GPL-3.0-or-later
// Features and the timeline: a preview leaves no trace, OK is one step, and clicks find edges and faces.
import type { Page } from "@playwright/test";
import { BOX, expect, importFile, newSession, part, save, saveState, shown, test } from "./server";

const view = (page: Page) => page.getByTestId("viewport");
const panel = (page: Page, name: string) => page.getByRole("complementary", { name, exact: true });
const undo = (page: Page) => page.getByRole("button", { name: "Undo" });
const timeline = (page: Page) => page.getByRole("region", { name: "Timeline" });
const chip = (page: Page, name: string) => timeline(page).getByRole("button", { name, exact: true });
const previewed = (page: Page) => view(page).getAttribute("data-preview");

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

/** A cube of 20 mm, seen from above. */
async function cube(page: Page) {
  await open(page, "Create", "Box");
  await panel(page, "Box").getByRole("button", { name: "OK" }).click();
  await shown(page, 12);
  await page.getByRole("button", { name: "Top", exact: true }).first().dispatchEvent("click");
  await page.waitForTimeout(500); // the camera arrives
}

/** Clicks at a place on the cube, in mm from its middle as seen from above. */
async function click(page: Page, x: number, y: number) {
  const box = (await view(page).boundingBox())!;
  const scale = Number(await view(page).getAttribute("data-scale"));
  await page.mouse.click(box.x + box.width / 2 + x / scale, box.y + box.height / 2 - y / scale);
}

test("a preview follows the numbers and Cancel leaves nothing behind", async ({ app, browser, server }) => {
  await create(app, "Preview");
  const other = await newSession(browser, server);
  await other.goto(app.url());
  await expect(timeline(other)).toBeVisible();

  await open(app, "Create", "Box");
  await expect.poll(() => previewed(app)).toBe("12");
  await shown(app, 12);
  await expect(undo(app)).toBeDisabled();
  const box = panel(app, "Box");
  await box.getByLabel("Size X").fill("2 * 15 mm");
  await box.getByLabel("Size Y").fill("0");
  await expect(box.getByRole("status")).toHaveClass(/error/);
  await expect.poll(() => previewed(app), "never a shape that cannot be made").toBe("");
  await box.getByLabel("Size Y").fill("5");
  await expect.poll(() => previewed(app)).toBe("12");
  await box.getByRole("button", { name: "Cancel" }).click();
  await shown(app, 0);
  await expect(undo(app)).toBeDisabled();
  await expect(saveState(app)).toHaveText("Not saved yet");
  await expect(part(app)).toHaveCount(0);

  // The mesh of the preview becomes the part, so nothing is loaded again.
  let meshes = 0;
  app.on("request", (r) => void (meshes += Number(r.url().includes("/mesh?"))));
  await open(app, "Create", "Box");
  await box.getByLabel("Size X").fill("2 * 15 mm");
  await box.getByLabel("Size Y").fill("5");
  await expect(box.getByRole("status")).toBeEmpty();
  await box.getByLabel("Size Y").press("Enter");
  await expect(box).toBeHidden();
  await expect(app.getByTestId("size")).toHaveText("30 × 5 × 20 mm");
  await shown(app, 12);
  expect(await previewed(app)).toBe("");
  expect(meshes).toBe(0);
  await expect(undo(app)).toHaveAttribute("title", /^Undo Box/);

  // Only now does the other tab see something.
  await shown(other, 12);
  await expect(chip(other, "Box1")).toBeVisible();
  await other.context().close();
});

test("edges and faces are clicked in the view", async ({ app }) => {
  await create(app, "Clicks");
  await cube(app);
  await open(app, "Modify", "Fillet");
  const fillet = panel(app, "Fillet");
  await expect(fillet.getByRole("status")).toHaveText("Click near the edges of a body.");
  await expect(fillet.getByRole("button", { name: "OK" })).toBeDisabled();
  await click(app, 2, 9);
  await expect(fillet.getByRole("button", { name: "1 chosen" })).toBeVisible();
  await expect.poll(async () => Number(await previewed(app))).toBeGreaterThan(12);
  await click(app, 9, 2);
  await expect(fillet.getByRole("button", { name: "2 chosen" })).toBeVisible();
  // The preview has rounded that edge; a second click still finds it, and leaves it out again.
  await click(app, -3, 9.2);
  await expect(fillet.getByRole("button", { name: "1 chosen" })).toBeVisible();
  await fillet.getByLabel("Radius", { exact: true }).fill("40");
  await expect(fillet.getByRole("status")).toContainText("does not fit");
  await fillet.getByRole("button", { name: "OK" }).click();
  await expect(fillet.getByRole("status"), "it stays open").toContainText("does not fit");
  await app.getByRole("button", { name: "Dismiss" }).click();
  await fillet.getByLabel("Radius", { exact: true }).fill("3");
  await expect(fillet.getByRole("status")).not.toHaveClass(/error/);
  await fillet.getByRole("button", { name: "OK" }).click();
  await expect(chip(app, "Fillet1")).toBeVisible();

  // An edit starts with what was chosen, and a click finds edges as they were before the feature.
  await chip(app, "Fillet1").dblclick();
  const edited = panel(app, "Fillet");
  await expect(edited).toContainText("Edit Fillet1");
  await expect(edited.getByLabel("Radius", { exact: true })).toHaveValue("3");
  await click(app, 8.8, -3);
  await expect(edited.getByRole("button", { name: "Click in the view" })).toBeVisible();
  await click(app, 8.8, -3);
  await click(app, 1, -9);
  await expect(edited.getByRole("button", { name: "2 chosen" })).toBeVisible();
  await edited.getByRole("button", { name: "OK" }).click();
  await expect(undo(app)).toHaveAttribute("title", /^Undo Edit Feature/);

  await open(app, "Modify", "Shell");
  await click(app, 0, 0);
  const shell = panel(app, "Shell");
  await expect(shell.getByRole("button", { name: "1 chosen" })).toBeVisible();
  const before = Number(await view(app).getAttribute("data-triangles"));
  await expect.poll(async () => Number(await previewed(app))).toBeGreaterThan(before);
  await app.keyboard.press("Escape");
  await expect(shell).toBeHidden();
  await expect.poll(() => previewed(app)).toBe("");
  await expect(chip(app, "Shell1")).toBeHidden();
});

test("bodies are combined, and an imported one is converted first", async ({ app }) => {
  await create(app, "Combine");
  await cube(app);
  await importFile(app, BOX); // 10 × 4 × 2 at the corner of the cube, inside it
  await expect(part(app)).toHaveCount(2);
  await app.getByTestId("part").first().getByRole("button", { name: /^Hide/ }).click();
  await shown(app, 12);
  await open(app, "Modify", "Combine");
  const combine = panel(app, "Combine");
  await combine.getByLabel("Target body").selectOption({ label: "Body1" });
  await combine.getByRole("button", { name: "Click in the view" }).click();
  const { x, y, width, height } = (await view(app).boundingBox())!;
  await app.mouse.move(x + width / 2, y + height / 2);
  await app.keyboard.press("F6");
  await app.waitForTimeout(500);
  await app.mouse.click(x + width / 2, y + height / 2);
  // A tool can be a part that is no body; a second click leaves it out again.
  await expect(combine.getByRole("button", { name: "box", exact: true })).toBeVisible();
  await expect(combine.getByRole("status")).toHaveText("Click the bodies, surfaces or scans that change the target.");
  await app.mouse.click(x + width / 2, y + height / 2);
  await expect(combine.getByRole("button", { name: "box", exact: true })).toBeHidden();
  await combine.getByRole("button", { name: "Cancel" }).click();

  // What is changed has to be one.
  await open(app, "Modify", "Fillet");
  const fillet = panel(app, "Fillet");
  await app.mouse.click(x + width / 2, y + height / 2);
  await expect(fillet.getByRole("status")).toContainText("“box” is not a body of the timeline yet.");
  await fillet.getByRole("button", { name: "Convert it to a body" }).click();
  await expect(part(app)).toHaveCount(3);
  await fillet.getByRole("button", { name: "Cancel" }).click();

  await open(app, "Modify", "Combine");
  await combine.getByLabel("Target body").selectOption({ label: "Body1" });
  await combine.getByRole("button", { name: "Click in the view" }).click();
  await app.mouse.click(x + width / 2, y + height / 2);
  await expect(combine.getByRole("button", { name: "box", exact: true })).toBeVisible();
  await combine.getByLabel("Operation").selectOption("Cut");
  await expect(combine.getByRole("status")).not.toHaveClass(/error/);
  await combine.getByRole("button", { name: "OK" }).click();
  await expect(chip(app, "Combine1")).toBeVisible();
  await expect(part(app)).toHaveText(["Body1", "box"]);
});

test("features are renamed, suppressed, moved, rolled back and deleted", async ({ app }) => {
  await create(app, "Timeline");
  await cube(app);
  await open(app, "Create", "Sphere");
  await panel(app, "Sphere").getByRole("button", { name: "OK" }).click();
  await expect(chip(app, "Sphere1")).toBeVisible();
  const names = () => timeline(app).locator("[data-chip]").allInnerTexts().then((t) => t.map((n) => n.trim()));

  await chip(app, "Sphere1").focus();
  await app.keyboard.press("F2");
  await app.keyboard.type("Ball");
  await app.keyboard.press("Enter");
  await expect(chip(app, "Ball")).toBeVisible();

  // Dragged in front of the box.
  const [ball, box] = [(await chip(app, "Ball").boundingBox())!, (await chip(app, "Box1").boundingBox())!];
  await app.mouse.move(ball.x + 20, ball.y + 10);
  await app.mouse.down();
  await app.mouse.move(box.x + 60, box.y + 10, { steps: 3 });
  await app.mouse.move(box.x + 4, box.y + 10, { steps: 3 });
  await app.mouse.up();
  await expect.poll(names).toEqual(["Ball", "Box1"]);
  expect(await panel(app, "Box").count(), "a drag is no double click").toBe(0);

  // The marker is dragged between them, and comes back with a button.
  const marker = (await app.getByTestId("marker").boundingBox())!;
  const first = (await chip(app, "Ball").boundingBox())!;
  await app.mouse.move(marker.x + 1, marker.y + 10);
  await app.mouse.down();
  await app.mouse.move(first.x + first.width - 4, first.y + 10, { steps: 5 });
  await app.mouse.up();
  await expect(timeline(app).locator('[data-status="rolled_back"]')).toHaveText("Box1");
  await expect(part(app)).toHaveCount(1);
  await save(app);
  await app.reload();
  await expect(timeline(app).locator('[data-status="rolled_back"]')).toHaveText("Box1");
  await app.getByRole("button", { name: "Go to the end" }).click();
  await expect(part(app)).toHaveCount(2);

  await chip(app, "Box1").click({ button: "right" });
  await app.getByRole("menuitem", { name: "Suppress" }).click();
  await expect(timeline(app).locator('[data-status="suppressed"]')).toHaveText("Box1");
  await expect(part(app)).toHaveCount(1);

  // Delete belongs to the feature that has the focus and not to the selected part.
  await part(app).first().click();
  await chip(app, "Box1").focus();
  await app.keyboard.press("Delete");
  await expect.poll(names).toEqual(["Ball"]);
  await expect(part(app)).toHaveCount(1);
  await app.keyboard.press("ControlOrMeta+z");
  await expect.poll(names).toEqual(["Ball", "Box1"]);
});

test("a cylinder made with a radius and no explicit centre can be edited", async ({ app }) => {
  await create(app, "Cylinder defaults");
  await open(app, "Create", "Cylinder");
  const dialog = panel(app, "Cylinder");
  await dialog.getByLabel("Diameter", { exact: true }).fill("10");
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(chip(app, "Cylinder1")).toBeVisible();

  await save(app);
  // The gateway creates cylinders by diameter. Simulate reopening the equivalent
  // timeline written by the engine's feature.cylinder command with a radius.
  let delivered = false;
  await app.route("**/projects/*", async (route) => {
    const response = await route.fetch();
    const project = await response.json();
    project.timeline.features[0].params = { radius: 5, height: 20 };
    delivered = true;
    await route.fulfill({ response, json: project });
  }, { times: 1 });
  await app.reload();
  await expect(chip(app, "Cylinder1")).toBeVisible();
  expect(delivered).toBe(true);
  await chip(app, "Cylinder1").dblclick();
  await expect(dialog.getByLabel("Diameter", { exact: true })).toHaveValue("10");
  await expect(dialog.getByLabel("Base centre X")).toHaveValue("0");
  await expect(dialog.getByLabel("Operation")).toHaveValue("new_body");
  await dialog.getByLabel("Height", { exact: true }).fill("24");
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(dialog).toBeHidden();
  await chip(app, "Cylinder1").dblclick();
  await expect(dialog.getByLabel("Height", { exact: true })).toHaveValue("24");
});

test("a slow OK does not close the panel that was opened meanwhile", async ({ app }) => {
  await create(app, "Slow OK");
  await open(app, "Create", "Box");
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await app.route("**/commands", async (route) => {
    await held;
    await route.continue();
  }, { times: 1 });
  const asked = app.waitForRequest("**/commands");
  await panel(app, "Box").getByRole("button", { name: "OK" }).click();
  await asked;
  await open(app, "Create", "Sphere");
  const sphere = panel(app, "Sphere");
  await sphere.getByLabel("Diameter", { exact: true }).fill("33");
  release();
  await expect(chip(app, "Box1")).toBeVisible();
  await app.waitForTimeout(500);
  await expect(sphere).toBeVisible();
  await expect(sphere.getByLabel("Diameter", { exact: true })).toHaveValue("33");
});

test("Delete in a feature dialog never deletes the part", async ({ app }) => {
  await create(app, "Delete in a dialog");
  await cube(app);
  await open(app, "Modify", "Fillet");
  const fillet = panel(app, "Fillet");
  await click(app, 2, 9);
  await expect(fillet.getByRole("button", { name: "1 chosen" })).toBeVisible();
  for (const key of ["Delete", "Backspace"]) {
    await app.keyboard.press(key);
    await app.waitForTimeout(500);
    await expect(part(app)).toHaveCount(1);
    await expect(chip(app, "Box1")).toBeVisible();
  }
  await expect(fillet).toBeVisible();
});

test("Escape in a part name drops the name and leaves the open dialog alone", async ({ app }) => {
  await create(app, "Escape a name");
  await cube(app);
  const name = await part(app).innerText();
  await open(app, "Modify", "Fillet");
  await part(app).dblclick();
  await app.getByLabel("Part name").pressSequentially("Wrong");
  await app.keyboard.press("Escape");
  await expect(app.getByLabel("Part name")).toBeHidden();
  await expect(panel(app, "Fillet")).toBeVisible();
  await expect(part(app)).toHaveText(name);
});

test("a press that slips off the timeline does not move a feature later", async ({ app }) => {
  await create(app, "Slipped");
  await cube(app);
  await open(app, "Create", "Sphere");
  await panel(app, "Sphere").getByRole("button", { name: "OK" }).click();
  await expect(chip(app, "Sphere1")).toBeVisible();
  const names = () => timeline(app).locator("[data-chip]").allInnerTexts().then((t) => t.map((n) => n.trim()));
  expect(await names()).toEqual(["Box1", "Sphere1"]);

  const box = (await chip(app, "Box1").boundingBox())!;
  const list = (await timeline(app).locator("ol").boundingBox())!;
  await app.mouse.move(box.x + 20, box.y + 10);
  await app.mouse.down();
  await app.mouse.move(box.x + 20, list.y - 80, { steps: 5 }); // straight up, into the view
  await app.mouse.up();

  await app.mouse.move(list.x + list.width - 20, list.y + 12, { steps: 6 }); // no button is held
  await expect(timeline(app).locator(".marker.thin")).toHaveCount(0);
  await app.mouse.click(list.x + list.width - 20, list.y + 12);
  await app.waitForTimeout(800); // a command would have been answered
  expect(await names()).toEqual(["Box1", "Sphere1"]);
});
