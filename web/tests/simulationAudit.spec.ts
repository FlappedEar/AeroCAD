// SPDX-License-Identifier: GPL-3.0-or-later
import { createWithScan, expect, part, save, test } from "./server";

test("wind tunnel bounds, provenance, report ownership and context lifetime", async ({ app, server }) => {
  test.skip(!!server.external, "Public local catalogue only");
  await createWithScan(app, "Design review");
  await save(app);
  const address = app.url();
  const project = await (await app.request.get("/api/v1/projects/" + address.split("/").at(-1))).json();
  const primary = project.parts[0];
  const button = (name: string) => app.getByRole("button", { name, exact: true });
  const capture = (name: string) => app.screenshot({ path: test.info().outputPath(name + ".png") });
  const stage = app.getByRole("dialog", { name: "Computational domain" });
  await part(app).click();
  await button("Wind tunnel").click();
  const contexts = [];
  for (let i = 0; i < 3; i++) {
    await button("Preview domain").click();
    const canvas = stage.locator("canvas");
    await expect(canvas).toBeVisible();
    contexts.push(await canvas.evaluateHandle((c: HTMLCanvasElement) => c.getContext("webgl2")!));
    await stage.getByRole("button", { name: "Close", exact: true }).click();
    await expect(stage).toHaveCount(0);
  }
  await app.getByText("Air, turbulence and references").click();
  const area = app.getByLabel("Area (m²)");
  await area.fill("10001");
  console.log("CAD-404 above gateway area cap is valid", await area.evaluate((el: HTMLInputElement) => el.validity.valid));
  await area.scrollIntoViewIfNeeded();
  await capture("limits");
  await button("Close wind tunnel").click();
  contexts.push(await app.getByTestId("viewport").locator("canvas").first()
    .evaluateHandle((c: HTMLCanvasElement) => c.getContext("webgl2")!));
  await app.getByRole("link", { name: "All projects" }).click();
  await expect(app.getByLabel("Name of the new project")).toBeVisible();
  console.log("CAD-405 lost after close", await Promise.all(contexts.map(gl => gl.evaluate(g => g.isContextLost()))));
  for (const gl of contexts) await gl.dispose();
  await app.goto(address);
  await part(app).click();
  const build = (await (await app.request.get("/api/ready")).json()).build;
  const settings = { speed: 20, flowDirection: "+Y", mesh: "coarse", yaw: 0, incidence: 0, density: 1.205,
    kinematicViscosity: 0.000015, turbulenceModel: "kOmegaSST", turbulenceIntensity: 0.01, viscosityRatio: 10,
    domainScale: 1, ground: false, groundMoving: true, rotatingWheels: false, iterations: 300, processes: 4 };
  const runs = [2, 1].map(id => ({
    id: "run-" + id, state: "finished", revision: id, label: "", part: primary, variant: { id, name: id === 1 ? "Stock" : "Wing" },
    settings, build, members: [primary], openfoam: "v2506", processes: 4,
    final: { dragN: id, liftN: -id, cd: id * 0.1, cl: id * -0.1 },
  }));
  await app.route("**/simulations", route => route.fulfill({ json: {
    solver: { available: true, openfoam: "v2506", processes: 4 }, runs,
  }}));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await app.route("**/simulations/run-*", async route => {
    const run = runs.find(r => route.request().url().endsWith(r.id))!;
    await gate;
    await route.fulfill({ json: { run, results: {
      conditions: { settings, referenceArea: 1, referenceLength: 1, frame: { origin: [0,0,0] },
        domain: { min: [-1,-1,-1], max: [1,1,1] }, baseCellSize: 0.1, engine: "2506",
        contextHash: "0", geometryHash: run.id, wheels: [] },
      summary: { ...run.final, sideN: run.revision === 1 ? -1e-13 : 1, cs: null },
      quality: { status: "warning", warnings: ["Review mesh resolution"], meshOk: false },
      finalResults: { available: true, reasons: [] },
    } } });
  });
  await button("Wind tunnel").click();
  const rows = app.getByTestId("run");
  await expect(rows).toHaveCount(2);
  await app.setViewportSize({ width: 1280, height: 800 });
  await rows.last().scrollIntoViewIfNeeded();
  console.log("CAD-403", await rows.locator("button.name").allTextContents());
  await capture("records");
  await button("Compare runs").click();
  await app.getByRole("combobox", { name: "Run B", exact: true }).selectOption("run-1");
  await capture("loading");
  release();
  const report = app.getByRole("dialog", { name: "Aerodynamic comparison" });
  await expect(report).toBeVisible();
  await expect(report).toContainText("B · Wing");
  await expect(app.locator(".wind-compare select").last()).toHaveValue("run-1");
  console.log("CAD-406 B selector", await app.locator(".wind-compare select").last().inputValue(),
    "report", await report.locator("strong").allTextContents());
});
