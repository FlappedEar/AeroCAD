// SPDX-License-Identifier: GPL-3.0-or-later
import type { JSHandle } from "@playwright/test";
import { readFileSync } from "node:fs";
import { physicalPart, referenceProblem } from "../src/WindSetup";
import { samples } from "../src/flow";
import type { Part, Run } from "../src/api";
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
  const contexts: JSHandle<WebGL2RenderingContext>[] = [];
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
  await app.getByText("Air, turbulence and references").click();
  await button("Preview domain").click();
  await expect(area).toBeFocused();
  await expect(app.getByRole("alert")).toContainText("10000");
  await area.scrollIntoViewIfNeeded();
  await capture("limits");
  await area.fill("10000");
  const length = app.getByLabel("Length (m)");
  await length.fill("1001");
  await button("Preview domain").click();
  await expect(length).toBeFocused();
  await length.fill("1000");
  await app.getByLabel("Lower boundary").selectOption("road");
  const floor = app.getByLabel("Floor Z (mm)");
  await floor.fill("-1000001");
  await button("Preview domain").click();
  await expect(floor).toBeFocused();
  await app.getByLabel("Rotate detected wheels").check();
  await expect(floor).toBeDisabled();
  await expect(app.getByLabel("Incidence (°)")).toBeDisabled();
  await app.getByLabel("Lower boundary").selectOption("air");
  await expect(app.getByLabel("Incidence (°)")).toBeEnabled();
  await app.getByLabel("Air speed (m/s)").fill("110");
  await expect(app.getByText(/Mach 0.3/)).toBeVisible();
  await button("Close wind tunnel").click();
  contexts.push(await app.getByTestId("viewport").locator("canvas").first()
    .evaluateHandle((c: HTMLCanvasElement) => c.getContext("webgl2")!));
  await app.getByRole("link", { name: "All projects" }).click();
  await expect(app.getByLabel("Name of the new project")).toBeVisible();
  await expect.poll(() => Promise.all(contexts.map(gl => gl.evaluate(g => g.isContextLost()))))
    .toEqual([true, true, true, true]);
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
  await button("Runs (2) ↓").click();
  await expect(rows.last()).toBeInViewport();
  await expect(rows.first()).toContainText("Wing · r2");
  await expect(rows.last()).toContainText("Stock · r1");
  await capture("records");
  await button("Compare runs").click();
  await expect(app.getByRole("combobox", { name: "Run A", exact: true })).toBeDisabled();
  await expect(app.getByRole("combobox", { name: "Run B", exact: true })).toBeDisabled();
  await capture("loading");
  release();
  const report = app.getByRole("dialog", { name: "Aerodynamic comparison" });
  await expect(report).toBeVisible();
  await expect(report).toContainText("B · Wing");
  await expect(report).toContainText("A · Stock");
  await expect(report).toContainText("Review mesh resolution");
  const body = report.locator("tbody");
  await expect(body.locator("tr").nth(1).locator("td")).toHaveText(["-1", "-2", "-1", "-100", "Insufficient evidence"]);
  await expect(body.locator("tr").nth(3).locator("td").nth(3)).toHaveText("–");
  await expect(body.locator("tr").nth(6).locator("td")).toHaveText(["–", "–", "–", "–", "Unavailable"]);
  const download = app.waitForEvent("download");
  await button("Download CSV").click();
  const csv = readFileSync(await (await download).path(), "utf8");
  expect(csv).toContain("Lift (N),-1,-2,-1,-100,run-1,run-2,yes");
  expect(csv.split("\r\n")[4]!.split(",")[4]).toBe("");
  expect(csv).not.toMatch(/NaN|Infinity|undefined/);
  await report.getByRole("button", { name: "Close", exact: true }).click();
  await expect(app.getByRole("combobox", { name: "Run B", exact: true })).toBeEnabled();
});

test("Surface keeps the Medium tunnel when previewed on a real model", async ({ app, server }) => {
  test.skip(!!server.external, "Public local catalogue only");
  await createWithScan(app, "Mesh control");
  await part(app).click();
  await app.getByRole("button", { name: "Wind tunnel", exact: true }).click();
  await app.getByText("Air, turbulence and references").click();
  await app.locator("input[name=length]").fill("1.044");
  await app.locator("input[name=speed]").fill("40");
  const mesh = app.locator("select[name=mesh]");
  for (const level of ["medium", "surface"]) {
    await mesh.selectOption(level);
    await app.getByLabel("Use all iterations").setChecked(level === "surface");
    await expect(app.locator("input[name=iterations]")).toHaveAttribute("placeholder", "500");
    if (level === "surface") await expect(app.getByText(/Surface halves/)).toBeVisible();
    await app.getByRole("button", { name: "Preview domain" }).click();
    const dialog = app.getByRole("dialog", { name: "Computational domain" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Re (Lref) 2784000");
    await expect(dialog).toContainText("Dynamic pressure 964 Pa");
    await expect(dialog).toContainText(level === "surface" ? "fixed budget of 500 iterations" : "up to 500 iterations");
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
  }
});

test("A/B reports show iteration and refinement sensitivity and exclude a changed control", async ({ app, server }) => {
  test.skip(!!server.external, "Controlled histories in the temporary catalogue");
  await createWithScan(app, "Sensitivity");
  await save(app);
  await part(app).click();
  const build = (await (await app.request.get("/api/ready")).json()).build;
  const settings = { speed: 20, flowDirection: "+Y", yaw: 0, incidence: 0, density: 1.205,
    kinematicViscosity: 0.000015, turbulenceModel: "kOmegaSST", turbulenceIntensity: 0.01,
    viscosityRatio: 10, domainScale: 1, ground: false, groundMoving: true, rotatingWheels: false, iterations: 500 };
  const runs = [2, 1, 4, 3].map(i => {
    const design = i % 2 ? "A" : "B";
    const body = { id: 1, name: "Body", geometry: design };
    const dragN = [0, 10, 10.02, 10, 9.95][i]!;
    const liftN = [0, 1, 1.1, 1, 1.015][i]!;
    return { id: "run-" + i, match: i % 2 ? undefined : "run-" + (i - 1), state: "finished",
      label: design, part: body, revision: i, variant: { id: i % 2 ? 1 : 2, name: design }, members: [body],
      settings: { ...settings, mesh: i <= 2 ? "medium" : "surface" }, build, openfoam: "v2506", processes: 4,
      final: { dragN, liftN, sideN: 0.001, cd: dragN / 10, cl: liftN / 10, cs: 0.0001 } };
  });
  let changed = false, fixed = false;
  await app.route("**/simulations", route => route.fulfill({ json: {
    solver: { available: true, openfoam: "v2506", processes: 4 }, runs,
  }}));
  for (const run of runs) await app.route("**/simulations/" + run.id, route => route.fulfill({ json: {
    run, results: {
      summary: { ...run.final, iterationIndicator: { dragN: 0.01, liftN: 0.01, sideN: 0.002, cd: 0.001, cl: 0.001, cs: 0.0002 } },
      conditions: { settings: { ...run.settings, fixedIterations: fixed && run.id === "run-2" },
        referenceArea: 1, referenceLength: 1, frame: { origin: [0, 0, 0] },
        domain: { min: [-1, -1, -1], max: [1, 1, 1] }, baseCellSize: 0.1, engine: "2506",
        contextHash: "0", geometryHash: changed && run.id === "run-3" ? "changed" : run.part.geometry, wheels: [] },
      quality: { status: "ok", meshOk: true, warnings: [] }, finalResults: { available: true, reasons: [] },
    },
  }}));
  const button = (name: string) => app.getByRole("button", { name, exact: true });
  await button("Wind tunnel").click();
  const report = app.getByRole("dialog", { name: "Aerodynamic comparison" });
  await app.getByLabel("Control pair (optional)").selectOption("run-4");
  await button("Compare runs").click();
  const rows = report.locator("tbody tr");
  await expect(rows.nth(0)).toContainText("Sign reversal");
  await expect(rows.nth(1)).toContainText("Unresolved");
  await expect(rows.nth(3).locator("td").nth(3)).toHaveText("–");
  await app.screenshot({ path: test.info().outputPath("sensitivity.png") });
  for (const action of ["Download CSV", "Save report", "Save results"]) {
    const file = app.waitForEvent("download");
    await button(action).click();
    const text = readFileSync(await (await file).path(), "utf8");
    expect(text).toContain("Sign reversal");
    expect(text).toContain("Unresolved");
    expect(text).toContain("run-4");
    if (action === "Save results") {
      const { rows } = JSON.parse(text);
      expect(rows[1].shift).toBeCloseTo(0.085, 10);
      expect(rows[1].indicator).toBeCloseTo(0.105, 10);
    }
  }
  await report.getByRole("button", { name: "Close", exact: true }).click();
  changed = true;
  await button("Compare runs").click();
  await expect(report).toContainText("Control excluded");
  await expect(report).not.toContainText("Sign reversal");
  await report.getByRole("button", { name: "Close", exact: true }).click();
  changed = false;
  fixed = true;
  await button("Compare runs").click();
  await expect(report).toContainText("Incompatible conditions · stop policy");
  await expect(button("Download CSV")).toBeDisabled();
});

test("the GMK Ahmed reductions reverse lift and leave drag unresolved in both repeats", async ({ app, server }) => {
  test.skip(!!server.external, "Replay measured summaries with temporary run identities");
  const record = JSON.parse(readFileSync("../docs/web/physics/ahmed-pair.json", "utf8"));
  await createWithScan(app, "Ahmed playback");
  await save(app);
  await part(app).click();
  const runs: object[] = [];
  for (const [index, measured] of record["GMK-AHMED"].slice(2).entries()) {
    const body = { id: 1, name: "Ahmed", geometry: measured.conditions.geometryHash };
    const id = "case-" + index;
    const run = { id, match: index % 2 ? "case-" + (index - 1) : undefined, state: "finished",
      label: measured.level, part: body, revision: 1 + index % 2, variant: { id: 1 + index % 2,
        name: "Ahmed " + measured.slant + "°" }, members: [body], settings: measured.conditions.settings,
      build: { commit: record.commit }, openfoam: "v2506", processes: 4, final: measured.summary };
    runs.push(run);
    await app.route("**/simulations/" + id, route => route.fulfill({ json: {
      run, results: { ...measured, finalResults: { available: true, reasons: [] } },
    } }));
  }
  await app.route("**/simulations", route => route.fulfill({ json: {
    solver: { available: true, openfoam: "v2506", processes: 4 }, runs,
  } }));
  await app.getByRole("button", { name: "Wind tunnel", exact: true }).click();
  const report = app.getByRole("dialog", { name: "Aerodynamic comparison" });
  for (const first of [0, 4]) {
    await app.getByRole("combobox", { name: "Run A", exact: true }).selectOption("case-" + first);
    await app.getByRole("combobox", { name: "Run B", exact: true }).selectOption("case-" + (first + 1));
    await app.getByRole("combobox", { name: "Control pair (optional)" }).selectOption("case-" + (first + 3));
    await app.getByRole("button", { name: "Compare runs" }).click();
    await expect(report).toContainText("review warnings");
    const rows = report.locator("tbody tr");
    await expect(rows.nth(4)).toContainText("Unresolved");
    await expect(rows.nth(5)).toContainText("Sign reversal");
    // Let the whole report scroll. A nested 165px viewport used to hide
    // warning details while most of this column remained empty.
    const checks = report.locator("details");
    await expect(checks).toContainText("Control B · Solver checks");
    expect(await checks.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
    await expect(report.getByText(/Solid A · dashed B/)).toHaveCount(0);
    if (first === 0) {
      await expect(rows.nth(4)).toContainText("0.0034102");
      await app.screenshot({ path: test.info().outputPath("ahmed.png") });
    }
    await report.getByRole("button", { name: "Close", exact: true }).click();
  }
});

test("matching requires an identified compatible build, design and solver", () => {
  const solver = { available: true, openfoam: "v2506", processes: 4 };
  const run = { build: { commit: "current" }, variant: { id: 1, name: "A" },
    members: [{ id: 1, name: "Body", geometry: "abc" }], processes: 4, openfoam: "v2506",
    final: { dragN: 1, liftN: 1, sideN: 0, cd: 1, cl: 1, cs: 0 } } as Run;
  expect(referenceProblem(run, "current", solver)).toBe("");
  for (const change of [{ variant: null }, { members: [] }, { build: null }, { final: null },
    { openfoam: "other" }, { processes: 2 }]) {
    expect(referenceProblem({ ...run, ...change }, "current", solver)).toBeTruthy();
  }
  expect(referenceProblem(run, "older", solver)).toContain("Different");
  expect(referenceProblem(run, "", solver)).toContain("verified");
});

test("signed Cp, gauge pressure and vector speed have separate units", () => {
  const f = { points: new Float32Array(6), indices: new Uint32Array(), lines: false,
    cp: new Float32Array([-0.5, 1]), u: new Float32Array([3, -4, 0, 0, 0, -2]) };
  expect(Array.from(samples(f, "Cp", 240)!)).toEqual([-0.5, 1]);
  expect(Array.from(samples(f, "Pa", 240)!)).toEqual([-120, 240]);
  expect(Array.from(samples(f, "speed", 240)!)).toEqual([5, 2]);
  expect(samples({ ...f, cp: undefined }, "Pa", 240)).toBeUndefined();
});


test("only meshed physical parts can contribute to forces", () => {
  for (const kind of ["plane", "axis", "sketch", "imported", "body"]) {
    expect(physicalPart({ kind, triangles: 1 } as Part)).toBe(["imported", "body"].includes(kind));
  }
  expect(physicalPart({ kind: "body", triangles: 0 } as Part)).toBe(false);
});
