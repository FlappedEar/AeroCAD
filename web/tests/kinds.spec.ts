// SPDX-License-Identifier: GPL-3.0-or-later
// The features beyond the first ones, construction geometry and user parameters.
import type { Page } from "@playwright/test";
import { expect, part, save, test } from "./server";

const view = (page: Page) => page.getByTestId("viewport");
const panel = (page: Page, name: string) => page.getByRole("complementary", { name, exact: true });
const timeline = (page: Page) => page.getByRole("region", { name: "Timeline" });
const chip = (page: Page, name: string) => timeline(page).getByRole("button", { name, exact: true });
const previewed = (page: Page) => view(page).getAttribute("data-preview");
const ok = (page: Page, name: string) => panel(page, name).getByRole("button", { name: "OK" }).click();

async function create(page: Page, name: string) {
  await page.getByLabel("Name of the new project").fill(name);
  await page.keyboard.press("Enter");
  await expect(timeline(page)).toBeVisible();
}

type State = { revision: number; parts: { name: string; kind: string; geometry: string }[]; timeline: { features: { id: number; name: string; params: Record<string, unknown> }[] } };

/** Commands of the page's own session, for what is not under test. */
async function run(page: Page, ...commands: object[]): Promise<State> {
  const state = await page.evaluate(async (commands) => {
    const at = `/api/v1/projects/${location.hash.split("/").at(-1)}`;
    let project = await (await fetch(at)).json();
    for (const command of commands) {
      const answer = await fetch(`${at}/commands`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: project.revision, requestId: crypto.randomUUID().replaceAll("-", ""), command }),
      });
      const body = await answer.json();
      if (!answer.ok) throw new Error(JSON.stringify([command, body]));
      project = body.project;
    }
    return JSON.stringify(project); // -0 becomes 0
  }, commands);
  return JSON.parse(state) as State;
}
const add = (type: string, params: object) => ({ action: "add_feature", feature: { type, params } });
const last = (state: State) => state.timeline.features.at(-1)!;

async function open(page: Page, menu: "Create" | "Modify" | "Construct", kind: string) {
  await page.getByRole("button", { name: menu, exact: true }).click();
  await page.getByRole("menuitem", { name: kind, exact: true }).click();
  await expect(panel(page, kind)).toBeVisible();
}

async function lookFromTop(page: Page) {
  await page.keyboard.press("F6");
  await page.getByRole("button", { name: "Top", exact: true }).first().dispatchEvent("click");
  await page.waitForTimeout(500); // the camera arrives
}

/** Clicks at a place in mm from the middle of the model, as seen from above. */
async function click(page: Page, x: number, y: number) {
  const box = (await view(page).boundingBox())!;
  const scale = Number(await view(page).getAttribute("data-scale"));
  await page.mouse.click(box.x + box.width / 2 + x / scale, box.y + box.height / 2 - y / scale);
}

test("a hole is drilled where a face is clicked, and an axis through it carries a pattern", async ({ app }) => {
  await create(app, "Hole");
  await run(app, add("box", { size: [40, 40, 10] }));
  await expect(part(app)).toHaveCount(1);
  await lookFromTop(app);

  await open(app, "Create", "Hole");
  const hole = panel(app, "Hole");
  await expect(hole.getByRole("status")).toHaveText("Click a flat face.");
  await click(app, 10, 10);
  await expect(hole.getByRole("button", { name: "Chosen" })).toBeVisible();
  await hole.getByLabel("Hole type").selectOption("Counterbore");
  await hole.getByLabel("Counterbore diameter").fill("4");
  await expect(hole.getByRole("status")).toContainText("must be larger");
  await hole.getByLabel("Counterbore diameter").fill("8");
  await expect(hole.getByRole("status")).not.toHaveClass(/error/);
  await hole.getByLabel("Diameter", { exact: true }).fill("6");
  await ok(app, "Hole");
  await expect(chip(app, "Hole1")).toBeVisible();

  // Through the edge of the hole. The axis is kept with that edge, so it follows the hole.
  await open(app, "Construct", "Axis");
  const axis = panel(app, "Axis");
  await axis.getByRole("button", { name: "Click a line" }).click();
  await click(app, 0, 0);
  await expect(axis.getByRole("status")).toHaveText("Click an edge, a round face or a construction axis");
  await click(app, 14.3, 10);
  await expect(axis.getByLabel("Axis", { exact: true })).toHaveValue("free");
  await expect(axis.getByLabel("Axis", { exact: true }).locator("option:checked")).toHaveText("Edge of Body1");
  await ok(app, "Axis");
  await expect(chip(app, "Axis1")).toBeVisible();

  await run(app, add("box", { corner: [35, 5, 10], size: [3, 3, 3] }));
  await expect(part(app)).toHaveCount(3);
  await open(app, "Create", "Circular pattern");
  const pattern = panel(app, "Circular pattern");
  await pattern.getByLabel(/^Body/).selectOption("Body2");
  await pattern.getByLabel("Axis", { exact: true }).selectOption("Axis1");
  await pattern.getByLabel("Quantity").fill("4");
  await pattern.getByLabel("Operation").selectOption("New body");
  await expect.poll(() => previewed(app)).toBe("36");
  await ok(app, "Circular pattern");
  await expect(chip(app, "Circular_pattern1")).toBeVisible();
  const state = await run(app);
  expect(last(state).params.axis).toEqual({ feature: state.timeline.features.find((f) => f.name === "Axis1")!.id });
});

test("planes are clicked, and a face replaces a construction plane when a split is edited", async ({ app }) => {
  await create(app, "Planes");
  await run(app, add("box", { size: [40, 40, 10] }));
  await expect(part(app)).toHaveCount(1);
  await lookFromTop(app);

  await open(app, "Construct", "Midplane");
  const midplane = panel(app, "Midplane");
  await click(app, 5, 5); // the upper face; then the other plane is asked for
  await expect(midplane.getByLabel("First plane or face", { exact: true }).locator("option:checked")).toHaveText("Face of Body1");
  await expect(midplane.getByRole("button", { name: "Click the second plane or face" })).toHaveAttribute("aria-pressed", "true");
  await midplane.getByLabel("Second plane or face", { exact: true }).selectOption("XY");
  await ok(app, "Midplane");
  await expect(chip(app, "Plane1")).toBeVisible();
  await chip(app, "Plane1").dblclick();
  await expect(midplane).toContainText("Edit Plane1");
  await midplane.getByRole("button", { name: "Cancel" }).click();

  await open(app, "Modify", "Split body");
  const split = panel(app, "Split body");
  await split.getByLabel(/^Body/).selectOption("Body1");
  await split.getByLabel("Splitting plane", { exact: true }).selectOption("Plane1");
  await ok(app, "Split body");
  await expect(chip(app, "Split1")).toBeVisible();
  await expect(part(app)).toHaveCount(3);

  await chip(app, "Split1").dblclick();
  await split.getByLabel("Splitting plane", { exact: true }).selectOption("YZ");
  await split.getByLabel("Offset (empty: 0)").fill("15");
  await ok(app, "Split body");
  await expect(split).toBeHidden();
  expect(last(await run(app)).params).toMatchObject({ plane: "YZ", offset: 15 });
});

test("the arrow at an edge and at a face changes the size", async ({ app }) => {
  await create(app, "Arrows");
  const box = last(await run(app, add("box", { size: [40, 40, 10] }))).id;
  await expect(part(app)).toHaveCount(1);
  await lookFromTop(app);
  const scale = async () => Number(await view(app).getAttribute("data-scale"));
  /** Drags the end of the arrow by some mm in the picture. */
  const pull = async (dx: number, dy: number) => {
    const tip = (await view(app).locator(".marks .size polygon").boundingBox())!;
    const [x, y, mm] = [tip.x + tip.width / 2, tip.y + tip.height / 2, await scale()];
    await app.mouse.move(x, y);
    await app.mouse.down();
    await app.mouse.move(x + dx / mm, y - dy / mm, { steps: 5 });
    await app.mouse.up();
  };

  await open(app, "Modify", "Fillet");
  await click(app, 0, -19.7); // the arrow points down into the box, 45° to this view
  const radius = panel(app, "Fillet").getByLabel("Radius", { exact: true });
  await expect(view(app).locator(".marks .size polygon")).toBeVisible();
  await pull(0, 2);
  await expect.poll(async () => Number(await radius.inputValue())).toBeGreaterThan(2.5);
  expect(Number(await radius.inputValue())).toBeLessThan(5);
  await ok(app, "Fillet");
  await expect(chip(app, "Fillet1")).toBeVisible();

  // A face is pulled out, and pushed in past zero.
  await run(app, add("press_pull", { body: box, faces: [{ point: [40, 20, 3] }], distance: 5 }));
  await chip(app, "PressPull1").dblclick();
  const distance = panel(app, "Press pull").getByLabel("Distance (negative: inwards)");
  await expect(distance).toHaveValue("5");
  await expect(view(app).locator(".marks .size polygon")).toBeVisible();
  await pull(-9, 0);
  await expect.poll(async () => Number(await distance.inputValue())).toBeLessThan(-2);
  expect(Number(await distance.inputValue())).toBeGreaterThan(-6);
  await ok(app, "Press pull");
  await expect(panel(app, "Press pull")).toBeHidden();
});

test("sketches become a pipe, a loft and a sweep", async ({ app }) => {
  await create(app, "Paths");
  const { features } = (await run(app,
    { action: "create_sketch", on: "XZ" },
    { action: "add_curves", sketch: 1, curves: [{ type: "line", start: [0, 0], end: [0, 50] }] },
    { action: "create_sketch", on: "XY" },
    { action: "add_curves", sketch: 2, curves: [{ type: "circle", center: [0, 0], diameter: 10 }] },
    { action: "create_sketch", on: "XY", offset: 30 },
    { action: "add_curves", sketch: 3, curves: [{ type: "circle", center: [0, 0], diameter: 20 }] },
  )).timeline;
  expect(features.map((f) => f.id)).toEqual([1, 2, 3]);
  await expect(chip(app, "Sketch3")).toBeVisible();

  await open(app, "Create", "Pipe");
  const pipe = panel(app, "Pipe");
  await pipe.getByLabel("Path sketch").selectOption("Sketch1");
  await pipe.getByLabel("Outer diameter").fill("4");
  await expect.poll(async () => Number(await previewed(app))).toBeGreaterThan(12);
  await pipe.getByRole("button", { name: "Cancel" }).click();

  await open(app, "Create", "Loft");
  const loft = panel(app, "Loft");
  await loft.getByLabel("Sketch2").check();
  await expect(loft.getByRole("button", { name: "OK" })).toBeDisabled();
  await loft.getByLabel("Sketch3").check();
  await expect(loft.getByText("Sketch3 (2)")).toBeVisible();
  await ok(app, "Loft");
  await expect(chip(app, "Loft1")).toBeVisible();
  expect(last(await run(app)).params.sections).toEqual([2, 3]);

  await open(app, "Create", "Sweep");
  const sweep = panel(app, "Sweep");
  await sweep.getByLabel("Profile sketch").selectOption("Sketch2");
  await expect(sweep.getByRole("button", { name: "1 of 1 chosen" })).toBeVisible();
  await sweep.getByLabel("Path sketch").selectOption("Sketch1");
  await ok(app, "Sweep");
  await expect(chip(app, "Sweep1")).toBeVisible();
});

test("a feature that is opened and left with OK stays as it was", async ({ app }) => {
  await create(app, "Unchanged");
  const line = (start: number[], end: number[]) => ({ type: "line", start, end });
  const setUp = await run(app,
    { action: "create_sketch", on: "XY" },
    { action: "add_curves", sketch: 1, curves: [{ type: "point", at: [5, 5] }, { type: "point", at: [35, 5] }] },
    { action: "create_sketch", on: "XZ" },
    { action: "add_curves", sketch: 2, curves: [line([0, 100], [30, 100])] },
    add("box", { size: [40, 20, 10] }),
    add("cylinder", { center: [100, 0, 0], diameter: 10, height: 30 }),
    add("axis", { edge: { body: 4, point: [105, 0, 30] } }),
    add("plane", { base: "XY", offset: 20 }),
  );
  expect(setUp.timeline.features.map((f) => f.id)).toEqual([1, 2, 3, 4, 5, 6]);
  const round = { body: 4, point: [105, 0, 15] };
  // Without what the engine takes for granted, where the dialog would start with something else.
  const kinds: [string, Record<string, unknown>][] = [
    ["plane", { base: "XZ" }],
    ["plane", { base: { plane: 6 }, angle: 30, axis: "y" }],
    ["plane", { base: "XZ", angle: 30, about: { feature: 5 } }],
    ["plane", { base: { body: 3, point: [40, 10, 5] }, base2: "YZ" }],
    ["plane", { tangent: round, offset: 1 }],
    ["plane", { path: { sketch: 2 } }],
    ["plane", { points: [[0, 0, 0], [10, 0, 1], [0, 10, 0]] }],
    ["axis", { from: [0, 0, 0], to: [1, 1, 1] }],
    ["axis", { face: round }],
    ["axis", { plane: "XY", plane2: "XZ" }],
    ["coil", { axis: { feature: 5 }, diameter: 30, section_size: 2, revolutions: 2, height: 12 }],
    ["coil", { diameter: 30, section_size: 2, pitch: 5, height: 12 }],
    ["pipe", { path: { sketch: 2 }, diameter: 6 }],
    ["rib", { path: { sketch: 2 }, thickness: 2, depth: 5 }],
    ["hole", { body: 3, sketch: 1, sketch_points: [1], diameter: 2 }],
    ["hole", { body: 3, point: [20, 10, 10], diameter: 2, depth: 4 }],
    ["thread", { body: 4, faces: [{ point: [105, 0, 15] }], pitch: 2, length: 10 }],
    ["replace_face", { body: 3, faces: [{ point: [5, 5, 10] }], to: { plane: { plane: 6 } } }],
    ["mirror", { body: 3, operation: "new_body" }],
    ["rectangular_pattern", { body: 4, count: 2, spacing: 30, direction: [1, 1, 0], operation: "new_body" }],
    ["move", { body: 3, translate: [0, 0, 5] }],
    ["align", { body: 4, face: { point: [100, 0, 0] }, to: { body: 3, point: [20, 10, 10] } }],
    ["scale", { body: 4, factor_x: 2 }],
    ["combine", { target: 3, tools: [4], keepTools: true }],
  ];
  for (const [type, params] of kinds) {
    const made = await run(app, add(type, params));
    const feature = last(made);
    await chip(app, feature.name).dblclick();
    const dialog = app.getByRole("complementary").filter({ hasText: `Edit ${feature.name}` });
    await dialog.getByRole("button", { name: "OK" }).click();
    await expect(dialog, type).toBeHidden();
    const after = await run(app);
    expect(last(after).params, type).toMatchObject(feature.params);
    // Geometry that is made again is the same.
    expect(after.parts.map((p) => p.geometry), `${type} ${JSON.stringify(params)}`).toEqual(made.parts.map((p) => p.geometry));
    await run(app, { action: "delete_feature", id: feature.id });
    await expect(chip(app, feature.name)).toBeHidden();
  }
});

test("user parameters drive the features that use them", async ({ app }) => {
  await create(app, "Parameters");
  await app.getByRole("button", { name: "Modify", exact: true }).click();
  await app.getByRole("menuitem", { name: "Parameters" }).click();
  const list = panel(app, "Parameters");
  await list.getByLabel("Name").fill("width");
  await list.getByLabel("Expression", { exact: true }).fill("3 cm");
  await list.getByLabel("Comment").fill("of the box");
  await app.keyboard.press("Enter");
  await expect(list.getByRole("listitem")).toContainText("= 30 · of the box");
  await list.getByLabel("Name").fill("half");
  await list.getByLabel("Expression", { exact: true }).fill("width / 2");
  await list.getByRole("button", { name: "Add" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(2);

  await open(app, "Create", "Box");
  await panel(app, "Box").getByLabel("Size X").fill("width");
  await panel(app, "Box").getByLabel("Size Y").fill("half + 1");
  await ok(app, "Box");
  await expect(app.getByTestId("size")).toHaveText("30 × 16 × 20 mm");

  await app.getByRole("button", { name: "Modify", exact: true }).click();
  await app.getByRole("menuitem", { name: "Parameters" }).click();
  const width = list.getByLabel("Expression of width");
  await width.fill("50");
  await width.press("Enter");
  await expect(app.getByTestId("size")).toHaveText("50 × 26 × 20 mm");
  // A circle is refused, and what was typed stays to be corrected.
  await width.fill("half");
  await width.press("Enter");
  await expect(app.getByRole("alert")).toContainText("refers to itself");
  await expect(width).toHaveValue("half");
  await width.fill("60");
  await width.press("Enter");
  await expect(app.getByTestId("size")).toHaveText("60 × 31 × 20 mm");

  await save(app);
  await app.reload();
  await app.getByRole("button", { name: "Modify", exact: true }).click();
  await app.getByRole("menuitem", { name: "Parameters" }).click();
  await list.getByRole("button", { name: "Remove width" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list.getByRole("listitem")).toContainText("width");
  await expect(timeline(app).locator('[data-status="error"]')).toHaveText("Box1");
  await app.keyboard.press("ControlOrMeta+z");
  await expect(timeline(app).locator('[data-status="ok"]')).toHaveText("Box1");
});

test("Save waits for a focused parameter and refuses a circular definition", async ({ app, server }) => {
  await create(app, "Parameter save");
  await run(app, { action: "set_parameter", name: "width", expression: "12" }, add("box", { size: ["width", 20, 10] }));
  await expect(chip(app, "Box1")).toBeVisible();
  await save(app);
  await open(app, "Modify", "Parameters");
  const width = app.getByLabel("Expression of width");
  await width.fill("width + 1");
  await width.press("ControlOrMeta+s");
  await expect(app.getByRole("alert")).toContainText("refers to itself");
  await expect(width).toHaveValue("width + 1");
  await expect(app.getByTestId("save-state")).toHaveText("Unsaved changes");
  await width.fill("37");
  await save(app);
  await server.restart();
  await app.reload();
  await part(app).click();
  await expect(app.getByTestId("size")).toHaveText("37 × 20 × 10 mm");
  await open(app, "Modify", "Parameters");
  await expect(width).toHaveValue("37");
});

test("a renamed sketch is still selected by its part, even with a newer sketch", async ({ app }) => {
  await create(app, "Names");
  // Fix both profiles independently of camera fit and snapping.
  await run(app,
    { action: "create_sketch", on: "XY" },
    { action: "add_curves", sketch: 1, curves: [{ type: "circle", center: [0, 0], diameter: 30 }] },
    { action: "create_sketch", on: "XZ" },
    { action: "add_curves", sketch: 2, curves: [{ type: "circle", center: [0, 0], diameter: 10 }] },
  );
  await expect(chip(app, "Sketch2")).toBeVisible();
  await chip(app, "Sketch1").focus();
  await app.keyboard.press("F2");
  await app.keyboard.type("Rib outline");
  await app.keyboard.press("Enter");
  await expect(chip(app, "Rib outline")).toBeVisible();
  await part(app).filter({ hasText: "Sketch1" }).click();
  await open(app, "Create", "Extrude");
  await expect(panel(app, "Extrude").getByLabel("Sketch", { exact: true })).toHaveValue("1");
  await expect.poll(async () => Number(await previewed(app))).toBeGreaterThan(0);
});
