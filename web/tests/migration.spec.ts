// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, part, test } from "./server";

const phase = process.env.AEROCAD_MIGRATION;
test.skip(!phase, "Installed M4 to M6 lab only");

test("completed M4 run and saved variants across upgrade and rollback", async ({ app }) => {
  test.setTimeout(240_000);
  const projects = (await (await app.request.get("/api/v1/projects")).json()).projects;
  const { id } = projects.find((p: { name: string }) => p.name === "Upgrade fixture");
  await app.goto("/#/project/" + id);
  await part(app).first().click();
  const button = (name: string) => app.getByRole("button", { name, exact: true });
  await button("Wind tunnel").click();
  const run = app.getByTestId("run");
  if (phase === "seed") {
    await expect(app.getByTestId("solver")).toContainText("OpenFOAM", { timeout: 30000 });
    await app.getByLabel("Label").fill("M4 original");
    await button("Run dome_scan").click();
    await expect(run).toHaveAttribute("data-state", "finished", { timeout: 180000 });
  }
  const old = run.filter({ hasText: "M4 original" });
  await old.locator("button.name").click();
  await expect(old).toContainText("Mesh cells");
  console.log(phase, await old.innerText());
  if (phase !== "upgrade") return;
  await old.scrollIntoViewIfNeeded();
  await app.screenshot({path: test.info().outputPath("history.png")});
  await button("Close wind tunnel").click();
  await button("Duplicate variant").click();
  await expect(app.getByLabel("Active variant")).toHaveValue("2");
  await part(app).click();
  await button("Wind tunnel").click();
  const match = app.getByLabel("Match conditions to");
  await match.selectOption({index:1});
  await expect(app.getByText(/Locked to/)).toBeVisible();
  await app.screenshot({path: test.info().outputPath("legacy.png")});
  await match.selectOption("");
  let resume!: () => void;
  const gate = new Promise<void>(resolve => {resume=resolve;});
  await app.route("**/simulations/plan", async route => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({response});
  });
  const pending = app.waitForRequest("**/simulations/plan");
  await button("Preview domain").click();
  await pending;
  await app.getByLabel("Yaw (°)").fill("12");
  resume();
  const dialog = app.getByRole("dialog", {name:"Computational domain"});
  await expect(dialog).toContainText("yaw 0°");
  await expect(dialog.locator("canvas")).toBeVisible();
  await app.screenshot({path: test.info().outputPath("stale.png")});
  console.log("CAD-398 locked legacy, CAD-399 form yaw 12 with preview yaw 0");
});
