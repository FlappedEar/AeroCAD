// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { Project, Run } from "../src/api";
import { expect, newSession, part, save, test } from "./server";

const phase = process.env.AEROCAD_MIGRATION;
test.skip(!phase, "Installed M4 to M6 lab only");

const snapshot = (name: string, value: unknown) =>
  writeFileSync("/bridge/" + name + ".json", JSON.stringify(value));
const previous = (name: string) => JSON.parse(readFileSync("/bridge/" + name + ".json", "utf8"));

function design({ id, name, parts, bounds, timeline }: Project) {
  // M4 omits the support of a sketch. A box has no support on either version.
  const features = timeline.features.map(f => ({ ...f, over: f.over ?? null }));
  return { id, name, parts, bounds, timeline: { ...timeline, features } };
}

async function addDeflector(page: Page, project: Project) {
  const box = project.parts[0]!.bounds!;
  const corner = [(box.min[0] + box.max[0]) / 2 - 70, box.min[1] - 45, box.min[2]];
  const response = await page.evaluate(async ({ id, revision, corner }) => {
    const reply = await fetch("/api/v1/projects/" + id + "/commands", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: revision, requestId: crypto.randomUUID(),
        command: { action: "add_feature", feature: { type: "box", params: { corner, size: [140, 30, 18] } } } }),
    });
    return reply.status;
  }, { id: project.id, revision: project.revision, corner });
  expect(response).toBe(200);
  await expect(part(page)).toHaveCount(2);
}

test("completed M4 run and saved variants across upgrade and rollback", async ({ app, browser, server }) => {
  test.setTimeout(420_000);
  const projects = (await (await app.request.get("/api/v1/projects")).json()).projects;
  const fixtures = projects.filter((p: { name: string }) => p.name === "Upgrade fixture");
  expect(fixtures).toHaveLength(1);
  const { id } = fixtures[0];
  if (phase !== "seed") expect(id).toBe(previous("A").id);
  const path = "/api/v1/projects/" + id;
  const url = "/#/project/" + id;
  let page = app;
  const get = async (suffix = "") => {
    const response = await page.request.get(path + suffix);
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const capture = (name: string) => page.screenshot({ path: test.info().outputPath(name + ".png") });
  const open = async () => {
    await part(page).first().click();
    await button("Wind tunnel").click();
    await expect(page.getByTestId("solver")).toContainText("OpenFOAM", { timeout: 30000 });
  };
  const run = (label: string) => page.getByTestId("run").filter({ hasText: label });
  const solve = async (label: string) => {
    await page.getByLabel("Label", { exact: true }).fill(label);
    await button("Run dome_scan").click();
    await expect(run(label)).toHaveAttribute("data-state", "finished", { timeout: 180000 });
  };
  const inventory = async () => {
    const { runs } = await get("/simulations") as { runs: Run[] };
    return runs.map(({ id, state, revision, label, part, processes, openfoam, final }) =>
      ({ id, state, revision, label, part, processes, openfoam, final }));
  };
  const fieldDigest = async (run: string) => {
    const data = await page.request.get(path + "/simulations/" + run + "/fields/surface");
    expect(data.ok()).toBe(true);
    const bytes = await data.body();
    expect(bytes.toString("ascii", 0, 4)).toBe("ACF1");
    return createHash("sha256").update(bytes).digest("hex");
  };
  const checkBoth = async () => {
    const saved = await get();
    expect(saved.dirty).toBe(false);
    expect(saved.recovery).toBeFalsy();
    expect(saved.revision).toBe(previous("B").revision);
    expect(design(saved)).toEqual(design(previous("B")));
    expect(await inventory()).toEqual(previous("runs"));
    if (phase === "rollback") return; // M4 has no variant selector. Never save over the M6 file.
    expect(saved.timeline).toEqual(previous("B").timeline);
    expect(saved.variants).toEqual(previous("B").variants);
    for (const [label, expected] of [["M4 original", previous("legacy")], ["M6 assembly", previous("assembly")]]) {
      const actual = await get("/simulations/" + expected.run.id);
      expect(actual.run.label).toBe(label);
      expect(actual.run).toEqual(expected.run);
      expect(actual.results).toEqual(expected.results);
      if (expected.results.fields?.surface)
        expect(await fieldDigest(actual.run.id)).toBe(previous(actual.run.id));
    }
    await expect(page.getByLabel("Active variant")).toHaveValue("2");
    await button("Toggle A/B").click();
    await expect(part(page)).toHaveCount(1);
    expect(design(await get())).toEqual(design(previous("A")));
    await button("Toggle A/B").click();
    await expect(part(page)).toHaveCount(2);
    expect(design(await get())).toEqual(design(previous("B")));
    // Switching the active variant edits the project. Leave the verified B saved for backup.
    if (phase === "upgrade") {
      await save(page);
      snapshot("B", await get());
    }
  };

  await page.goto(url);
  await expect(part(page).first()).toHaveText("dome_scan");
  if (phase === "rollback" || phase === "return") {
    await checkBoth();
    await open();
    await expect(page.getByTestId("run")).toHaveCount(2);
    if (phase === "return") {
      await run("M6 assembly").locator("button.name").click();
      await expect(run("M6 assembly")).toContainText("Mesh cells");
      await capture("restored");
    }
    console.log("Verified", phase, await inventory());
    return;
  }
  await open();
  if (phase === "seed") {
    await solve("M4 original");
    snapshot("A", await get());
    snapshot("original", await inventory());
    console.log("Saved M4", await inventory());
    return;
  }
  expect(phase).toBe("upgrade");
  expect(design(await get())).toEqual(design(previous("A")));
  expect(await inventory()).toEqual(previous("original"));
  const old = run("M4 original");
  await old.locator("button.name").click();
  await expect(old).toContainText("Mesh cells");
  const legacy = await get("/simulations/" + previous("original")[0].id);
  expect(legacy.run.geometry).toBe(previous("A").parts[0].geometry);
  expect(legacy.run.variant).toBeNull();
  expect(legacy.run.members).toEqual([]);
  expect(legacy.results.summary.dragN).toBeCloseTo(legacy.run.final.dragN, 5);
  snapshot("legacy", legacy);
  await old.scrollIntoViewIfNeeded();
  await capture("history");
  await button("Close wind tunnel").click();
  await button("Duplicate variant").click();
  await expect(page.getByLabel("Active variant")).toHaveValue("2");
  await button("Rename variant").click();
  await page.getByLabel("Variant name").fill("B deflector");
  await button("Apply name").click();
  await expect(page.getByLabel("Active variant").locator("option:checked")).toHaveText("B deflector");
  await addDeflector(page, await get());
  await save(page);
  const saved = await get();
  expect(saved.dirty).toBe(false);
  expect(saved.revision).toBe(saved.savedRevision);
  expect(saved.parts[1].bounds.size).toEqual([140, 30, 18]);
  snapshot("B", saved);
  console.log("Saved B", saved.variants, saved.revision, saved.parts.map((p: { geometry: string }) => p.geometry));
  await open();
  await expect(page.getByText(/Run a fresh A/)).toBeVisible();
  await expect(page.getByLabel("Match conditions to").locator("option").last()).toBeDisabled();
  await capture("legacy");
  await page.getByText("Include other bodies in forces").click();
  await page.locator('input[name="include"]').check();
  // Hold a real response for the old yaw while editing this saved assembly.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/simulations/plan", async route => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  const pending = page.waitForRequest("**/simulations/plan");
  await button("Preview domain").click();
  expect((await pending).postDataJSON().settings.yaw).toBe(0);
  await page.getByLabel("Yaw (°)").fill("12");
  await expect(button("Preview domain")).toBeEnabled();
  release();
  await page.unrouteAll({ behavior: "wait" });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const planned = page.waitForResponse("**/simulations/plan");
  await button("Preview domain").click();
  const preview = await planned;
  const plan = await preview.json();
  expect(plan.flowModel[0]).toBeCloseTo(-Math.sin(12 * Math.PI / 180), 5);
  expect(plan.flowModel[1]).toBeCloseTo(Math.cos(12 * Math.PI / 180), 5);
  expect(plan.flowModel[2]).toBeCloseTo(0, 5);
  expect(plan.members).toHaveLength(2);
  const dialog = page.getByRole("dialog", { name: "Computational domain" });
  await expect(dialog).toContainText("yaw 12°");
  await expect(dialog.locator("canvas")).toBeVisible();
  await capture("assembly");
  await dialog.getByRole("button", { name: "Close" }).click();
  const queued = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/simulations"));
  await solve("M6 assembly");
  const input = preview.request().postDataJSON();
  expect((await queued).postDataJSON()).toMatchObject({ ...input, settings: { ...input.settings, label: "M6 assembly" } });
  const runs = await inventory();
  snapshot("runs", runs);
  const assembly = await get("/simulations/" + runs[0]!.id);
  expect(assembly.run.variant).toEqual({ id: 2, name: "B deflector" });
  expect(assembly.run.members).toHaveLength(2);
  expect(assembly.results.conditions.settings.yaw).toBe(12);
  snapshot("assembly", assembly);
  for (const study of [legacy, assembly]) if (study.results.fields?.surface) {
    const digest = await fieldDigest(study.run.id);
    console.log("Surface SHA-256", study.run.id, digest);
    snapshot(study.run.id, digest);
  }
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 960, height: 640 });
  await run("M6 assembly").locator("button.name").click();
  await button("Inspect flow").click();
  const view = page.getByRole("dialog", { name: "Flow inspection" });
  await expect(view.locator("canvas")).toBeVisible();
  await view.getByLabel("Min", { exact: true }).fill("0");
  await view.getByLabel("Max", { exact: true }).fill("0");
  await expect(view.locator("canvas")).toBeVisible();
  await expect(view.getByRole("alert")).toBeInViewport();
  await expect(view).toContainText("Flow +Y · yaw 12°");
  await capture("scale");
  await button("Auto range").click();
  await expect(view.getByRole("alert")).toHaveCount(0);
  await view.getByRole("button", { name: "Close", exact: true }).click();
  await button("Compare runs").click();
  await expect(page.getByText(/Incompatible conditions/)).toBeVisible();
  await expect(button("Download CSV")).toBeDisabled();
  await capture("narrow");
  await expect(button("Download CSV")).toBeInViewport();
  await page.setViewportSize({ width: 1440, height: 900 });
  await capture("refusal");
  await page.context().close();
  await server.restart();
  page = await newSession(browser, server);
  await page.goto(url);
  await checkBoth();
  console.log("Verified restart", runs);
  await page.context().close();
});
