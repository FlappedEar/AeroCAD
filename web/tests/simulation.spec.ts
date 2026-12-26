// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { animatedFrames, orbitPair, reopenFields } from "./windEvidence";
import { decodeField } from "../src/flow";
import { BOX, importFile, createWithScan, expect, newSession, part, save, test } from "./server";

const open = (page: Parameters<typeof part>[0]) => page.getByRole("button", { name: "Wind tunnel", exact: true }).click();

test("a run is started, followed and cancelled; the files say what the solver does", async ({ app, server }) => {
  test.skip(!!server.external, "This test plays the solver");
  const heartbeat = path.join(server.jobs, "solver.json");
  await createWithScan(app, "Tunnel");
  await open(app);
  await expect(app.getByTestId("solver")).toContainText("The solver is not running");
  await expect(app.getByRole("button", { name: "Select a part to run" })).toBeDisabled();

  writeFileSync(heartbeat, '{"openfoam":"v2506","run":""}');
  await app.getByRole("button", { name: "Close wind tunnel" }).click();
  await open(app);
  await expect(app.getByTestId("solver")).toContainText("OpenFOAM v2506");
  await part(app).click();
  const mesh = app.getByRole("combobox", { name: "Mesh" });
  for (const width of [960, 1280]) {
    await app.setViewportSize({ width, height: 800 });
    await mesh.selectOption("medium");
    await mesh.selectOption("coarse");
    expect(await mesh.evaluate((el: HTMLSelectElement) => {
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.font = getComputedStyle(el).font;
      return el.clientWidth >= ctx.measureText(el.selectedOptions[0]!.text).width + 40;
    })).toBe(true);
  }
  await app.getByLabel("Air speed (m/s)").fill("30");
  await app.getByLabel("Label").fill("A");
  await app.getByRole("button", { name: "Run dome_scan" }).click();
  const run = app.getByTestId("run");
  await expect(run).toContainText("Waiting");
  await expect(run).toContainText("A 30 m/s, coarse");
  await expect(app.getByRole("status").filter({ hasText: "open edges" })).toBeVisible();

  const [entry] = readdirSync(path.join(server.jobs, "queue"));
  const [, project, id] = entry!.split(".");
  const folder = path.join(server.jobs, project!, id!);
  const report = (state: object) => writeFileSync(path.join(folder, "solver.json"), JSON.stringify(state));
  report({ state: "running", openfoam: "v2506", processes: 4, started: 1 });
  writeFileSync(path.join(folder, "aerocad.stage"), "mesh\n");
  await expect(run).toContainText("Running");
  await expect(run).toContainText("mesh");
  await run.getByRole("button", { name: "Cancel run" }).click();
  await expect(run).toContainText("Stopping");
  expect(existsSync(path.join(folder, "aerocad.cancelled"))).toBe(true);
  report({ state: "cancelled", reason: "", openfoam: "v2506", processes: 4, started: 1, ended: 5, diskBytes: 1e6 });
  await expect(run).toContainText("Cancelled");
  await expect(run.getByRole("button", { name: "Cancel run" })).toBeHidden();
  // Whoever looks later sees when the solver was there last.
  utimesSync(heartbeat, 1, 1);
});

test("a real run goes on without the browser and through a restart of the server", async ({ app, browser, server }) => {
  test.skip(!process.env.AEROCAD_SOLVER, "Needs an installed server with its solver (AEROCAD_URL, AEROCAD_SOLVER=1)");
  test.setTimeout(900_000);
  await createWithScan(app, "Real run");
  await save(app);
  const address = app.url();
  await part(app).click();
  await open(app);
  await app.getByRole("spinbutton", { name: "Iterations", exact: true }).fill("2000"); // long enough for the restart in between
  await app.getByRole("button", { name: "Preview domain" }).click();
  const preview = app.getByRole("dialog", { name: "Computational domain" });
  await expect(preview.locator("canvas")).toBeVisible();
  await preview.getByRole("button", { name: "Fit view" }).click();
  await app.screenshot({ path: test.info().outputPath("tunnel.png") });
  await preview.getByRole("button", { name: "Close", exact: true }).click();
  await app.getByRole("button", { name: "Run dome_scan" }).click();
  await expect(app.getByTestId("run")).toContainText("Running", { timeout: 30_000 });
  await app.context().close();
  await server.restart();

  const later = await newSession(browser, server);
  await later.goto(address);
  await open(later);
  const run = later.getByTestId("run");
  await expect(run).toHaveCount(1);
  await expect(run, "it was not finished before the restart").toHaveAttribute("data-state", "running");
  await expect(run).toHaveAttribute("data-state", "finished", { timeout: 800_000 });
  await expect(run).toHaveCount(1);
  await run.getByRole("button", { name: "dome_scan" }).click();
  await expect(run).toContainText("Mesh cells");
  await expect(run).toContainText(/Drag\d+\.\d+ ± \d+\.\d+ N/);
  const plot = run.getByRole("region", { name: "Iteration history" });
  await expect(plot.getByRole("img", { name: "Drag (N) by iteration" })).toBeVisible();
  await plot.getByRole("combobox").selectOption("cd");
  await expect(plot.getByRole("img", { name: "Cd by iteration" })).toBeVisible();
  await plot.getByRole("slider").press("Home");
  await expect(plot.getByRole("slider")).toHaveValue("0");
  await plot.getByRole("button", { name: "Latest" }).click();
  await expect(plot.getByRole("slider")).not.toHaveValue("0");
  await plot.scrollIntoViewIfNeeded();
  await later.screenshot({ path: test.info().outputPath("result.png") });
  await expect(run.getByRole("region", { name: "Convergence" })).toContainText("Last sample");
  const checks = run.getByRole("region", { name: "Numerical checks" });
  await expect(checks).toContainText("N·m");
  await expect(checks.getByText("241 Pa", { exact: true })).toBeVisible();
  await expect(checks).toContainText("Cl peak / shift");
  await checks.getByText("Inputs and solver evidence").click();
  await expect(checks.getByText(/part y\+ · min/)).toBeVisible();
  await checks.getByText("Inputs and solver evidence").click();
  const convergence = run.getByRole("region", { name: "Convergence" });
  await convergence.getByRole("combobox").selectOption("Ux");
  await convergence.scrollIntoViewIfNeeded();
  await later.screenshot({ path: test.info().outputPath("residuals.png") });
  await run.getByRole("button", { name: "Inspect flow" }).click();
  const view = later.getByRole("dialog", { name: "Flow inspection" });
  await expect(view.locator("canvas")).toBeVisible();
  const maximum = view.getByLabel("Max", { exact: true });
  const cpLimit = Number(await maximum.inputValue());
  expect(cpLimit).toBeGreaterThan(0);
  await view.getByLabel("Quantity").selectOption("Pa");
  expect(Number(await maximum.inputValue()) / cpLimit).toBeCloseTo(0.5 * 1.205 * 20 ** 2, 1);
  await expect(view).toContainText("p − p∞");
  await view.getByRole("button", { name: "Fit view" }).click();
  await later.screenshot({ path: test.info().outputPath("pressure.png") });
  for (const axis of ["x", "z", "y"]) {
    await view.getByLabel("Layer").selectOption(axis);
    await expect(view.locator("canvas")).toBeVisible();
    await expect(view).toContainText("Speed · m/s");
  }
  await view.getByLabel("Velocity vectors").check();
  const plane = view.getByLabel("Plane ·");
  await plane.press("Home");
  await plane.press("End");
  await plane.press("ArrowLeft");
  await expect(view.locator("canvas")).toBeVisible();
  await view.getByLabel("Body opacity").press("Home");
  await expect(view).toContainText("Speed · m/s");
  await later.screenshot({ path: test.info().outputPath("velocity.png") });
  await view.getByLabel("Layer").selectOption("streamlines");
  await expect(view.locator("canvas")).toBeVisible();
  await view.getByLabel("Body opacity").press("End");
  await view.getByText("Animate particles").click();
  await expect(view.getByText("Pause particles")).toBeVisible();
  await animatedFrames(view.locator("canvas"));
  await later.screenshot({ path: test.info().outputPath("tracks.png") });
  await view.getByText("Pause particles").click();
  await view.getByRole("button", { name: "Close", exact: true }).click();
  await reopenFields(later, run.getByRole("button", { name: "Inspect flow" }), view);
  // Duplicate the M5 design, include a second physical body and freeze the reference tunnel.
  await later.getByRole("button", { name: "Close wind tunnel" }).click();
  await later.getByRole("button", { name: "Duplicate variant" }).click();
  await expect(later.getByLabel("Active variant")).toHaveValue("2");
  await later.evaluate(async () => {
    const path = "/api/v1/projects/" + location.hash.split("/").at(-1);
    const project = await (await fetch(path)).json();
    const box = project.parts[0].bounds;
    const corner = [(box.min[0] + box.max[0]) / 2 - 70, box.min[1] - 45, box.min[2]];
    const response = await fetch(path + "/commands", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: project.revision, requestId: crypto.randomUUID(),
        command: { action: "add_feature", feature: { type: "box", params: { corner, size: [140, 30, 18] } } } }),
    });
    if (!response.ok) throw new Error(await response.text());
  });
  await expect(part(later)).toHaveCount(2);
  await save(later);
  await part(later).first().click();
  await open(later);
  await later.getByText("Include other bodies in forces").click();
  await later.locator('input[name="include"]').check();
  const match = later.getByLabel("Match conditions to");
  await expect(match.locator("option").nth(1)).toBeEnabled();
  await match.selectOption({ index: 1 });
  await expect(later.getByText(/Locked to A/)).toBeVisible();
  await later.getByRole("button", { name: "Preview domain" }).click();
  const locked = later.getByRole("dialog", { name: "Computational domain" });
  await expect(locked.locator("canvas")).toBeVisible();
  await expect(locked).toContainText("2000 iterations");
  await locked.getByRole("button", { name: "Close" }).click();
  await later.getByLabel("Label", { exact: true }).fill("Deflector");
  await later.getByRole("button", { name: "Run dome_scan" }).click();
  await expect(run).toHaveCount(2);
  await expect(run.first()).toHaveAttribute("data-state", "finished", { timeout: 180_000 });
  await later.getByRole("button", { name: "Compare runs" }).click();
  const report = later.getByRole("dialog", { name: "Aerodynamic comparison" });
  await expect(report).toContainText("Matched conditions");
  await expect(report).toContainText("B · Deflector");
  await expect(report.locator("svg path")).toHaveCount(2);
  await later.screenshot({ path: test.info().outputPath("loads.png") });
  const screen = await report.locator("tbody tr").evaluateAll(rows =>
    rows.map(row => Array.from(row.querySelectorAll("th, td"), cell => cell.textContent)));
  let csv: string[][] = [], md = "", peak = 0;
  for (const name of ["Download CSV", "Save report", "Save results"]) {
    const file = later.waitForEvent("download");
    await report.getByRole("button", { name }).click();
    const download = await file;
    expect(await download.failure()).toBeNull();
    const text = readFileSync(await download.path(), "utf8");
    if (name === "Download CSV") csv = text.split("\r\n").slice(1).map(line => line.split(","));
    if (name === "Save report") md = text;
    if (name === "Save results") {
      const pair = JSON.parse(text);
      expect(pair.rows).toHaveLength(screen.length);
      expect(csv).toHaveLength(screen.length);
      expect(pair.notes[0]).toContain("review warnings");
      expect(md).toContain(pair.notes[0]);
      for (const [i, row] of pair.rows.entries()) {
        expect(md).toContain(screen[i]!.join(" | "));
        const numbers = [row.from, row.to, row.delta, row.percent];
        expect(csv[i]).toEqual([row.name, ...numbers.map(v => v == null ? "" : String(v)),
          pair.a.run.id, pair.b.run.id, "yes", String(row.iteration), "", "", String(row.indicator), row.assessment, "", ""]);
        expect(screen[i]![5]).toContain(row.assessment);
        expect(screen[i]![0]).toEqual(row.name);
        for (const [j, value] of numbers.entries()) {
          const shown = screen[i]![j+1];
          if (value == null) expect(shown).toBe("–");
          else expect(Number(shown)).toEqual(Number(value.toPrecision(5)));
        }
        if (row.from != null && row.to != null) {
          expect(row.delta).toBeCloseTo(row.to - row.from, 10);
          const u = pair.a.results.summary.iterationIndicator;
          const floor = [u.dragN, u.liftN, u.liftN, u.sideN, u.cd, u.cl, u.cs,
            u.pressureDragN, u.viscousDragN, ...u.momentsNm][i];
          if (Math.abs(row.from) > Math.max(1e-12, floor)) expect(row.percent).toBeCloseTo(100 * (row.to - row.from) / Math.abs(row.from), 8);
          else expect(row.percent).toBeNull();
        }
      }
      for (const study of [pair.a, pair.b]) {
        const response = await later.request.get("/api/v1/projects/" + address.split("/").at(-1)
          + "/simulations/" + study.run.id + "/fields/surface");
        const bytes = await response.body();
        const field = decodeField(Uint8Array.from(bytes).buffer);
        for (const cp of field.cp!) peak = Math.max(peak, Math.abs(cp));
      }
      expect(pair.a.run.members).toHaveLength(1);
      expect(pair.b.run.members).toHaveLength(2);
      expect(pair.b.run.match).toBe(pair.a.run.id);
      expect(pair.b.results.conditions.domain).toEqual(pair.a.results.conditions.domain);
      expect(pair.b.results.conditions.geometryHash).not.toEqual(pair.a.results.conditions.geometryHash);
      expect(pair.rows[0].delta).toBeCloseTo(pair.b.results.summary.dragN - pair.a.results.summary.dragN, 8);
      console.log("Matched public assembly", JSON.stringify(pair.rows));
    }
  }
  await report.getByRole("button", { name: "Compare pressure" }).click();
  const maps = later.getByRole("dialog", { name: "A/B · surface pressure" });
  await expect(maps.locator("canvas")).toBeVisible();
  await expect(maps.getByLabel("Max", { exact: true })).toHaveValue(String(+peak.toPrecision(5)));
  await expect(maps.getByLabel("Min", { exact: true })).toHaveValue(String(-peak.toPrecision(5)));
  await orbitPair(later, maps.locator("canvas"));
  await maps.getByRole("button", { name: "Fit view" }).click();
  await later.screenshot({ path: test.info().outputPath("comparison.png") });
  await maps.getByRole("button", { name: "Close", exact: true }).click();
  await report.getByRole("button", { name: "Close", exact: true }).click();
  // Exercise the refusal path using a copy of the metadata. Leave both stored cases untouched.
  await later.route("**/simulations/*", async route => {
    const response = await route.fetch();
    const json = await response.json();
    if (json.run.label === "Deflector") {
      json.results.conditions.settings.speed += 1;
      json.results.conditions.frame.origin[0] += 1;
      delete json.run.build;
      json.run.members = [];
    }
    await route.fulfill({ response, json });
  });
  await later.getByRole("button", { name: "Compare runs" }).click();
  await expect(report).toContainText("Incompatible conditions · speed, frame, build, missing variant provenance");
  await expect(report.getByRole("button", { name: "Download CSV" })).toBeDisabled();
  await expect(report.getByRole("button", { name: "Compare pressure" })).toBeDisabled();
  await expect(report.locator("tbody tr")).toHaveCount(screen.length);
  for (const row of await report.locator("tbody tr").all()) {
    await expect(row.locator("td:nth-child(n+4)")).toHaveText(["–", "–", "Unavailable"]);
  }
  await later.context().close();
});

// The RC1 rehearsal supplies its own disposable installation and a single
// four-process solver. Run after the restart test in this same serial file.
if (process.env.AEROCAD_CFD_CONTROLS === "1") test("a real run pair and its refinement detect a small change", async ({ app }) => {
  test.setTimeout(900_000);
  const post = async (url: string, data: object) => {
    const reply = await app.request.post(url, { data, headers: { Origin: new URL(app.url()).origin } });
    if (!reply.ok()) throw Error(await reply.text());
    return reply.json();
  };
  const path = "/api/v1/projects/" + (await post("/api/v1/projects", { name: "Sensitivity control" })).id;
  let revision = 0, body = 0;
  const command = async (command: object) => {
    const project = (await post(path + "/commands", {
      expectedRevision: revision, requestId: crypto.randomUUID(), command,
    })).project;
    revision = project.revision;
    body = project.parts[0].id;
    return project;
  };
  const simulate = async (settings: object) => {
    const url = path + "/simulations";
    await expect.poll(async () => (await (await app.request.get(url)).json()).solver.available,
      { timeout: 30000 }).toBe(true);
    const { id } = await post(url, { expectedRevision: revision, requestId: crypto.randomUUID(), part: body, settings });
    await expect.poll(async () => {
      const inventory = (await (await app.request.get(url)).json()).runs;
      return inventory.find((r: { id: string }) => r.id === id)?.state;
    }, { timeout: 210000, intervals: [1000, 2000] }).not.toMatch(/^(queued|running)$/);
    const { run, results } = await (await app.request.get(url + "/" + id)).json();
    expect(run.state, run.message).toBe("finished");
    expect(results.finalResults.available, JSON.stringify(results.finalResults)).toBe(true);
    expect(results.summary.iterations).toBe(300);
    expect(results.quality.checks.iterationBudget).toBe("passed");
    expect(results.quality.prismLayers.part.requested).toBe(2);
    return id as string;
  };
  const feature = (h: number) => ({ type: "box", params: { size: [480, 200, h] } });
  const a = await command({ action: "add_feature", feature: feature(125) });
  await post(path + "/save", { expectedRevision: revision });
  const inputs = { speed: 20, flowDirection: "+X", referenceArea: 0.025, referenceLength: 0.48,
    fixedIterations: true, iterations: 300 };
  const mediumA = await simulate({ ...inputs, mesh: "medium", label: "Medium A" });
  const surfaceA = await simulate({ ...inputs, mesh: "surface", label: "Surface A" });
  await command({ action: "duplicate_variant", name: "Taller" });
  const b = await command({ action: "edit_feature", id: a.timeline.features[0].id, feature: feature(125.1) });
  await post(path + "/save", { expectedRevision: revision });
  const mediumB = await simulate({ match: mediumA, label: "Medium B" });
  const surfaceB = await simulate({ match: surfaceA, label: "Surface B" });
  await app.goto("/#/project/" + b.id);
  await part(app).first().click();
  await open(app);
  const choose = (name: string, value: string) => app.getByRole("combobox", { name, exact: true }).selectOption(value);
  await choose("Run A", mediumA);
  await choose("Run B", mediumB);
  await choose("Control pair (optional)", surfaceB);
  await app.getByRole("button", { name: "Compare runs" }).click();
  const report = app.getByRole("dialog", { name: "Aerodynamic comparison" });
  await expect(report).toContainText("Matched conditions");
  await expect(report).toContainText("Mesh sensitivity");
  const file = app.waitForEvent("download");
  await report.getByRole("button", { name: "Save results" }).click();
  const pair = JSON.parse(readFileSync(await (await file).path(), "utf8"));
  const [x, y] = pair.control;
  expect([pair.a.run.id, pair.b.run.id, x.run.id, y.run.id]).toEqual([mediumA, mediumB, surfaceA, surfaceB]);
  expect(pair.a.run.variant.id).not.toEqual(pair.b.run.variant.id);
  expect(pair.a.results.conditions.geometryHash).not.toEqual(pair.b.results.conditions.geometryHash);
  for (const [left, right] of [[pair.a, x], [pair.b, y]]) {
    expect(left.results.conditions.geometryHash).toBe(right.results.conditions.geometryHash);
    expect(left.run.variant.id).toBe(right.run.variant.id);
    expect(left.results.conditions.domain).toEqual(right.results.conditions.domain);
  }
  for (const [offset, field] of ["cd", "cl", "cs"].entries()) {
    const row = pair.rows[4 + offset];
    const [a1, b1, a2, b2] = [pair.a, pair.b, x, y].map(s => s.results.summary);
    const d = b1[field] - a1[field], e = b2[field] - a2[field];
    const u = Math.max(a1.iterationIndicator[field] + b1.iterationIndicator[field],
      a2.iterationIndicator[field] + b2.iterationIndicator[field]) + Math.abs(d - e);
    expect(row.delta).toBeCloseTo(d, 12);
    expect(row.other).toBeCloseTo(e, 12);
    expect(row.indicator).toBeCloseTo(u, 12);
    expect(row.assessment).toBe(d * e < 0 ? "Sign reversal" : Math.abs(d) <= u ? "Unresolved" : "Above observed variation");
    await expect(report.locator("tbody tr").nth(4 + offset)).toContainText(row.assessment);
  }
  console.log("GMK-PAIR", JSON.stringify({ rows: pair.rows, notes: pair.notes, cases: [pair.a, pair.b, x, y].map(
    ({ results: r, run }) => ({ label: run.label, conditions: r.conditions, summary: r.summary, quality: r.quality })) }));
  await app.screenshot({ path: test.info().outputPath("refinement.png") });
});

test("the history follows the solver's separate sample grids and handles missing values", async ({ app }) => {
  await createWithScan(app, "History");
  const run = {
    id: "history-fixture", state: "finished", revision: 1, sourceInDocument: true, label: "Trial",
    settings: { speed: 20, mesh: "coarse" }, part: { name: "dome_scan" },
  };
  await app.route("**/simulations", (route) => route.fulfill({ json: {
    solver: { available: true, openfoam: "v2506", processes: 4 }, runs: [run],
  } }));
  await app.route("**/simulations/history-fixture", (route) => route.fulfill({ json: { run, results: {
    history: { forceIteration: [2, 4, 6], dragN: [1, null, 2], liftN: [-1, -1, -1],
      iteration: [7, 9], cd: [0.2, 0.3], cl: [], cs: null },
    quality: { status: "ok", warnings: [] }, summary: null,
  } } }));
  await open(app);
  await app.getByRole("button", { name: /Trial/ }).click();
  const plot = app.getByRole("region", { name: "Iteration history" });
  const control = plot.getByRole("slider");
  const metric = plot.getByRole("combobox");
  await expect(plot).toContainText("Iteration 6 · 2 N");
  await expect(plot.locator("path")).toHaveAttribute("d", /^M[^L]+M[^L]+$/);
  await control.press("Home");
  await expect(control).toHaveAttribute("aria-valuetext", "Iteration 2 · 1 N");
  await metric.selectOption("liftN");
  await expect(plot).toContainText("Iteration 6 · -1 N");
  await expect(plot.locator("path")).not.toHaveAttribute("d", /NaN|Infinity/);
  await metric.selectOption("cd");
  await expect(plot).toContainText("Iteration 9 · 0.3");
  await control.press("Home");
  await expect(plot).toContainText("Iteration 7 · 0.2");
  await expect(metric.locator("option")).toHaveCount(3);
  await app.screenshot({ path: test.info().outputPath("mesh-and-history.png") });
});

test("finished jobs with rejected loads retain provisional plots in details and A/B", async ({ app, server }) => {
  test.skip(!!server.external, "Uses a temporary catalogue and controlled solver responses");
  await createWithScan(app, "Load completeness");
  const build = (await (await app.request.get("/api/ready")).json()).build;
  const settings = { speed: 20, flowDirection: "+Y", mesh: "coarse", yaw: 0, incidence: 0,
    density: 1.205, kinematicViscosity: 0.000015, turbulenceModel: "kOmegaSST", turbulenceIntensity: 0.01,
    viscosityRatio: 10, domainScale: 1, ground: false, groundMoving: true, rotatingWheels: false, iterations: 300 };
  const body = { id: 1, name: "dome_scan", geometry: "public-scan" };
  const common = { state: "finished", revision: 1, sourceInDocument: true, settings, build,
    part: body, members: [body], variant: { id: 1, name: "A" }, openfoam: "v2506", processes: 4 };
  const loads = { dragN: 2, liftN: 1, sideN: 0, cd: 0.2, cl: 0.1, cs: 0 };
  const runs = [
    { ...common, id: "cut", label: "Truncated", final: null },
    { ...common, id: "full", label: "Complete", final: loads },
  ];
  const reason = "Load histories must cover every step through the last solver step 300.";
  await app.route("**/simulations", route => route.fulfill({ json: {
    solver: { available: true, openfoam: "v2506", processes: 4 }, runs,
  } }));
  for (const run of runs) {
    await app.route("**/simulations/" + run.id, route => route.fulfill({ json: { run, results: {
      summary: run.final, fields: { surface: true, sections: [], streamlines: false },
      conditions: { settings, referenceArea: 1, referenceLength: 1, frame: { origin: [0, 0, 0] },
        domain: { min: [-1, -1, -1], max: [1, 1, 1] }, baseCellSize: 0.1, engine: "2506",
        contextHash: "0", geometryHash: body.geometry, wheels: [] },
      quality: { status: "warning", warnings: ["Check mesh"], alerts: ["Missing final y+ for part."] },
      finalResults: { available: !!run.final, reasons: run.final ? [] : [reason] },
      history: { forceIteration: [1, 2], dragN: [1, 2] },
    } } }));
  }
  await open(app);
  const cut = app.getByTestId("run").filter({ hasText: "Truncated" });
  const full = app.getByTestId("run").filter({ hasText: "Complete" });
  await expect(cut).toContainText("Finished without final loads");
  await full.locator("button.name").click();
  await expect(full.getByRole("region", { name: "Iteration history" })).toContainText("Iteration history");
  await expect(full).toContainText("Missing final y+");
  await cut.locator("button.name").click();
  await expect(cut).toContainText("Provisional history");
  await expect(cut).toContainText(reason);
  await expect(cut.getByRole("button", { name: "Inspect flow" })).toHaveCount(0);
  await app.getByRole("button", { name: "Compare runs" }).click();
  const report = app.getByRole("dialog", { name: "Aerodynamic comparison" });
  await expect(report).toContainText("Provisional history");
  await expect(report).toContainText(reason);
  await expect(report.getByRole("button", { name: "Download CSV" })).toBeDisabled();
  await expect(report.getByRole("button", { name: "Compare pressure" })).toBeDisabled();
  await expect(report.locator("tbody tr").first().locator("td").nth(2)).toHaveText("–");
});

test("the Web setup previews the worker tunnel and writes the chosen physics", async ({ app, server }) => {
  test.skip(!!server.external, "Uses a temporary solver heartbeat");
  await createWithScan(app, "Configure the tunnel");
  writeFileSync(path.join(server.jobs, "solver.json"), '{"openfoam":"v2506","run":""}');
  await part(app).click();
  await open(app);
  await app.getByLabel("Yaw (°)").fill("8");
  await app.getByLabel("Incidence (°)").fill("5");
  await app.getByLabel("Domain scale").fill("1.2");
  await app.getByText("Air, turbulence and references").click();
  await app.getByLabel("RANS model").selectOption("kOmega");
  await app.getByLabel("Area (m²)").fill("0.045");
  await app.getByRole("button", { name: "Preview domain" }).click();
  const view = app.getByRole("dialog", { name: "Computational domain" });
  await expect(view).toContainText("Aref 0.045 m²");
  await expect(view.locator("canvas")).toBeVisible();
  await expect(view).toContainText("yaw 8° · incidence 5°");
  await view.getByRole("button", { name: "Fit view" }).click();
  await app.screenshot({ path: test.info().outputPath("controls.png") });
  await view.getByRole("button", { name: "Close" }).click();
  await app.getByLabel("Lower boundary").selectOption("road");
  await expect(app.getByLabel("Incidence (°)")).toBeDisabled();
  await app.getByRole("button", { name: "Run dome_scan" }).click();
  await expect(app.getByTestId("run")).toContainText("Waiting");
  utimesSync(path.join(server.jobs, "solver.json"), 1, 1);
});

test("a late plan belongs only to its selection, revision, panel and form", async ({ app, server, browser }) => {
  test.skip(!!server.external, "Uses a temporary solver heartbeat");
  await createWithScan(app, "Plan ownership");
  await importFile(app, BOX);
  await expect(part(app)).toHaveCount(2);
  await part(app).first().click();
  await open(app);
  const preview = app.getByRole("button", { name: "Preview domain" });
  const run = app.getByRole("button", { name: "Run dome_scan" });
  const dialog = app.getByRole("dialog", { name: "Computational domain" });
  const yaw = app.getByLabel("Yaw (°)");
  const close = app.getByRole("button", { name: "Close wind tunnel" });
  const delayed = async (change: () => Promise<unknown>) => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let planned!: () => void;
    const ready = new Promise<void>(resolve => { planned = resolve; });
    await app.route("**/simulations/plan", async route => {
      const response = await route.fetch();
      planned();
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
    await preview.click();
    await ready;
    await expect(preview).toBeDisabled();
    await change();
    await expect(preview).toBeEnabled();
    release();
    await app.unrouteAll({ behavior: "wait" });
    await expect(dialog).toHaveCount(0);
  };
  await delayed(() => yaw.fill("12"));
  await app.getByText("Include other bodies in forces").click();
  await delayed(() => app.locator('[name=include]').check());
  await delayed(() => part(app).last().click());
  await part(app).first().click();
  await delayed(async () => { await close.click(); await open(app); });
  const other = await newSession(browser, server);
  await other.goto(app.url());
  await delayed(async () => {
    await other.getByRole("button", { name: "Duplicate variant" }).click();
    await expect(app.getByLabel("Active variant")).toHaveValue("2");
    await expect(close).toBeHidden();
    await part(app).first().click();
    await open(app);
  });
  await other.context().close();
  await close.click();
  writeFileSync(path.join(server.jobs, "solver.json"), '{"openfoam":"v2506","run":""}');
  await open(app);
  await yaw.fill("12");
  await app.getByText("Include other bodies in forces").click();
  await app.locator('[name=include]').check();
  const request = app.waitForRequest("**/simulations/plan");
  await preview.click();
  await expect(dialog).toContainText("yaw 12°");
  await dialog.getByRole("button", { name: "Close" }).click();
  const sent: Record<string, unknown>[] = [];
  await app.route("**/simulations", async route => {
    if (route.request().method() === "POST") sent.push(route.request().postDataJSON());
    await route.continue();
  });
  await run.dblclick();
  await expect(app.getByTestId("run")).toHaveCount(1);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject((await request).postDataJSON());
});

test("a run submitted across a conflicting edit never queues the wrong revision", async ({ app, server }) => {
  test.skip(!!server.external, "Uses a temporary solver heartbeat");
  await createWithScan(app, "Concurrent run");
  await save(app);
  const other = await app.context().newPage();
  await other.goto(app.url());
  await expect(part(other)).toHaveText("dome_scan");
  writeFileSync(path.join(server.jobs, "solver.json"), '{"openfoam":"v2506","run":""}');
  await part(app).click();
  await open(app);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await app.route("**/simulations", async route => {
    if (route.request().method() === "POST") await gate;
    await route.continue();
  });
  const queued = app.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/simulations"));
  const rejected = app.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/simulations"));
  await app.getByRole("button", { name: "Run dome_scan" }).click();
  await queued;
  await expect(app.locator("form[inert]")).toHaveCount(1);
  await other.getByRole("button", { name: "Hide dome_scan" }).click();
  await expect(app.getByRole("button", { name: "Show dome_scan" })).toBeVisible();
  release();
  expect((await rejected).status()).toBe(409);
  await expect(app.getByRole("alert")).toContainText("changed in another window");
  await expect(app.locator("form[inert]")).toHaveCount(0);
  expect(readdirSync(path.join(server.jobs, "queue"))).toEqual([]);
  await other.close();
});
