// SPDX-License-Identifier: GPL-3.0-or-later
// Fitting a surface: computed beside the other work, shown while it runs, one step when it is done.
import type { Page } from "@playwright/test";
import { createWithScan, expect, importFile, newSession, part, running, save, shown, test, waves } from "./server";

const viewport = (page: Page) => page.getByTestId("viewport");
const panel = (page: Page) => page.getByRole("complementary", { name: "Select area" });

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
  // The surface, the hidden scan and the cleared selection are one step.
  await app.keyboard.press("ControlOrMeta+z");
  await expect(part(app)).toHaveCount(1);
  await shown(app, 9375);
  await expect(viewport(app)).not.toHaveAttribute("data-area", "0");
});

test("a surface is offset and becomes a solid, one step each", async ({ app }) => {
  await createWithScan(app, "Solid");
  await app.getByRole("button", { name: "Top", exact: true }).first().click();
  await app.waitForTimeout(500);
  await app.getByRole("button", { name: "Select area" }).click();
  const surface = panel(app).getByRole("region", { name: "Surface" });
  await expect(surface).toHaveCount(0); // a scan has none
  await app.keyboard.press("3");
  await panel(app).getByLabel("Radius (mm)").fill("20");
  const box = (await viewport(app).boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(viewport(app)).not.toHaveAttribute("data-area", "0");
  await panel(app).getByLabel("Tolerance (mm)").fill("0.5");
  await panel(app).getByLabel("Method").selectOption("plane");
  await panel(app).getByRole("button", { name: "Smooth surface" }).click();
  await expect(part(app)).toHaveCount(2);
  await panel(app).getByRole("button", { name: "Close" }).click();

  await part(app).nth(1).click({ button: "right" });
  await app.getByRole("menuitem", { name: "Offset or thicken" }).click();
  await surface.getByLabel("Clearance (mm)").fill("5");
  await surface.getByRole("button", { name: "Offset" }).click();
  await expect(part(app)).toHaveText(["dome_scan", "dome_scan surface", "dome_scan surface offset"]);
  await expect(app.getByTestId("part").nth(2)).toHaveClass(/selected/);
  await app.keyboard.press("ControlOrMeta+z");
  await expect(part(app)).toHaveCount(2);

  await part(app).nth(1).click();
  await surface.getByLabel("Thickness (mm)").fill("4");
  await surface.getByLabel("Direction").selectOption("inside");
  await surface.getByRole("button", { name: "Thicken" }).click();
  await expect(part(app)).toHaveCount(3);
  // The surface is hidden inside the solid; one undo brings it back.
  await expect(app.getByRole("button", { name: "Show dome_scan surface", exact: true })).toBeVisible();
  await expect(app.getByTestId("part").nth(2)).toHaveClass(/selected/);
  await app.getByRole("button", { name: "Undo" }).click();
  await expect(part(app)).toHaveCount(2);
  await expect(app.getByRole("button", { name: "Hide dome_scan surface", exact: true })).toBeVisible();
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

test("fitting within tolerance still reports omitted geometry", async ({ app }) => {
  let send!: (event: object) => void;
  await app.routeWebSocket(/events/, (socket) => {
    send = (event) => socket.send(JSON.stringify({ type: "project", ...event }));
  });
  const created = app.waitForResponse((r) => r.url().endsWith("/projects") && r.request().method() === "POST");
  await app.getByLabel("Name of the new project").fill("Fit warnings");
  await app.keyboard.press("Enter");
  const { revision, session } = await (await created).json();
  await expect(app.getByText("Empty project", { exact: true })).toBeVisible();
  await expect.poll(() => typeof send).toBe("function");
  const task = { id: "another-fit", kind: "smooth", triangles: 500, done: 0, total: 1 };
  send({ revision, session, task: { ...task, state: "running" } });
  await expect(running(app)).toContainText("Fitting");
  const warning = "Disconnected triangles were omitted.";
  const result = { name: "Roof", maxDeviation: 0.1, tolerance: 0.5, withinTolerance: true, warnings: [warning] };
  send({ revision, session, task: { ...task, state: "finished", result } });
  const alert = app.getByRole("alert");
  await expect(alert).toContainText("within the tolerance");
  await expect(alert).toContainText(warning);
  await expect(alert).toHaveClass(/warning/);
});

for (const secure of [true, false]) {
  test(`${secure ? "with" : "without"} HTTPS the export ${secure ? "says nothing of" : "tells about"} a browser that holds files back`, async ({ app }) => {
    // The tests use a local address, which browsers trust also without HTTPS.
    if (!secure) await app.addInitScript(() => Object.defineProperty(window, "isSecureContext", { value: false }));
    await app.reload();
    await createWithScan(app, "Insecure");
    await app.getByRole("button", { name: "Export", exact: true }).click();
    const dialog = app.getByRole("complementary", { name: "Export", exact: true });
    await dialog.getByRole("button", { name: "Check export" }).click();
    await expect(dialog.getByRole("button", { name: "Download STL" })).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByText(/Chrome can hold the file back/)).toHaveCount(secure ? 0 : 1);
  });
}

test("an export check says what it does, leaves the project usable and can be cancelled", async ({ app, browser, server }) => {
  await app.getByLabel("Name of the new project").fill("Long check");
  await app.keyboard.press("Enter");
  await importFile(app, waves(600));
  await expect(part(app)).toHaveCount(1, { timeout: 30_000 });
  await app.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = app.getByRole("complementary", { name: "Export", exact: true });
  const progress = dialog.getByRole("status", { name: "Preparing export" });
  const check = dialog.getByRole("button", { name: "Check export" });
  await check.click();
  await expect(progress).toContainText(/Checking/);
  await expect(running(app)).toHaveCount(0); // told once, in the panel
  // Another window sees it, and the project answers there.
  const other = await newSession(browser, server);
  await other.goto(app.url());
  await expect(part(other)).toHaveCount(1);
  await progress.getByRole("button", { name: "Cancel" }).click();
  await expect(progress).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: /Download/ })).toHaveCount(0);
  await expect(check).toBeEnabled();

  // Closing the panel ends a check that nobody waits for any more.
  await check.click();
  await expect(progress.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Close export" }).click();
  await expect.poll(async () => (await (await app.request.get(`/api/v1/projects/${app.url().split("/").pop()}`)).json()).task?.state)
    .toBe("cancelled");
  await other.context().close();
});
