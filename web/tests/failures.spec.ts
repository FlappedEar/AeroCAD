// SPDX-License-Identifier: GPL-3.0-or-later
// Whatever goes wrong, the last good save opens and the user is told what happened.
import { createWithScan, expect, importFile, part, rename, save, saveState, SCAN, shown, test } from "./server";

test("a second tab follows changes, and a conflicting edit is refused", async ({ app }) => {
  await createWithScan(app, "Two tabs");
  const live = await app.context().newPage();
  await live.goto(app.url());
  await expect(part(live)).toHaveText("dome_scan");
  // This tab gets no events, like one on a stalled connection, and edits an old state.
  const stale = await app.context().newPage();
  await stale.routeWebSocket(/events/, () => {});
  await stale.goto(app.url());
  await expect(part(stale)).toHaveText("dome_scan");

  await rename(app, "From the first tab");
  await expect(part(live)).toHaveText("From the first tab");
  await expect(part(stale)).toHaveText("dome_scan");
  await rename(stale, "From the stale tab");
  await expect(stale.getByRole("alert")).toContainText("changed in another window");
  await expect(part(stale)).toHaveText("From the first tab");
  await expect(part(app)).toHaveText("From the first tab");
  await stale.getByRole("button", { name: "Dismiss" }).click();
  await expect(stale.getByRole("alert")).toBeHidden();
  await expect(part(app)).toHaveText("From the first tab");
});

test("a rename typed while another tab renames the part waits for a decision", async ({ app }) => {
  await createWithScan(app, "Two names");
  const other = await app.context().newPage();
  await other.goto(app.url());
  await expect(part(other)).toHaveText("dome_scan");

  const typed = app.getByLabel("Part name");
  await part(app).dblclick();
  await typed.pressSequentially("Mine");
  await rename(other, "Theirs");
  await expect(part(other)).toHaveText("Theirs");
  // The other change has reached this tab: what the row offers follows the new name.
  await expect(app.getByRole("button", { name: "Hide Theirs" })).toBeVisible();
  await expect(typed).toHaveValue("Mine");
  await app.keyboard.press("Enter");
  await expect(app.getByRole("alert")).toContainText("changed in another window and is now called “Theirs”");
  await expect(part(app)).toHaveText("Theirs");
  await expect(part(other)).toHaveText("Theirs");

  await app.getByRole("button", { name: "Rename to “Mine”" }).click();
  await expect(part(app)).toHaveText("Mine");
  await expect(part(other)).toHaveText("Mine");
  await expect(app.getByRole("alert")).toBeHidden();

  // A change of something else does not get in the way.
  await part(app).dblclick();
  await typed.pressSequentially("Final");
  await other.getByRole("button", { name: "Hide Mine" }).click();
  await expect(app.getByRole("button", { name: "Show Mine" })).toBeVisible();
  await app.keyboard.press("Enter");
  await expect(part(other)).toHaveText("Final");
  await expect(app.getByRole("alert")).toBeHidden();
});

test("saving while a name is typed saves that name", async ({ app }) => {
  await createWithScan(app, "Save while typing");
  const other = await app.context().newPage();
  await other.goto(app.url());
  const typed = app.getByLabel("Part name");
  await part(app).click();
  await app.keyboard.press("F2");
  await typed.pressSequentially("Typed");
  await save(app);
  await expect(part(app)).toHaveText("Typed");
  await expect(part(other)).toHaveText("Typed");
  await app.reload();
  await expect(part(app)).toHaveText("Typed");
  await expect(saveState(app)).toHaveText(/^Saved /);

  // The same with the button, although nothing but the draft is unsaved.
  await part(app).dblclick();
  await typed.pressSequentially("Clicked");
  await app.getByRole("button", { name: "Save", exact: true }).click();
  await expect(part(app)).toHaveText("Clicked");
  await expect(part(other)).toHaveText("Clicked");
  await expect(saveState(app)).toHaveText(/^Saved /);
  await app.reload();
  await expect(part(app)).toHaveText("Clicked");

  // Escape drops the draft, and the save after it does not bring it back.
  await part(app).dblclick();
  await typed.pressSequentially("Dropped");
  await app.keyboard.press("Escape");
  await app.keyboard.press("ControlOrMeta+s");
  await expect(saveState(app)).toHaveText(/^Saved /);
  await app.reload();
  await expect(part(app)).toHaveText("Clicked");

  // Leaving with a draft asks first, although the project itself is saved.
  await part(app).dblclick();
  await typed.pressSequentially("Draft");
  const question = app.waitForEvent("dialog");
  await app.evaluate(() => void setTimeout(() => location.reload()));
  const asked = await question;
  expect(asked.type()).toBe("beforeunload");
  await asked.dismiss();
  await app.keyboard.press("Enter");
  await expect(part(app)).toHaveText("Draft");
});

test("a save waits for a decision when another tab gave the part a name meanwhile", async ({ app }) => {
  await createWithScan(app, "Undecided");
  await save(app);
  const other = await app.context().newPage();
  await other.goto(app.url());
  const alert = app.getByRole("alert");
  const type = async (name: string) => {
    await part(app).dblclick();
    await app.getByLabel("Part name").pressSequentially(name);
  };

  await type("Mine");
  await rename(other, "Theirs");
  await expect(app.getByRole("button", { name: "Hide Theirs" })).toBeVisible();
  await app.keyboard.press("ControlOrMeta+s");
  await expect(alert).toContainText("Not saved yet");
  await expect(alert).toContainText("now called “Theirs”");
  await expect(saveState(app)).toHaveText("Unsaved changes");
  // Something else in between does not lose the question.
  await app.getByRole("button", { name: "Hide Theirs" }).click();
  await expect(app.getByRole("button", { name: "Show Theirs" })).toBeVisible();
  await app.getByRole("button", { name: "Save", exact: true }).click();
  await expect(alert).toContainText("Not saved yet");
  await app.getByRole("button", { name: "Rename to “Mine”" }).click();
  await expect(part(other)).toHaveText("Mine");
  await save(app);
  await expect(saveState(other)).toHaveText(/^Saved /);

  await type("Mine again");
  await rename(other, "Theirs again");
  await expect(app.getByRole("button", { name: "Show Theirs again" })).toBeVisible();
  await app.keyboard.press("ControlOrMeta+s");
  await expect(alert).toContainText("Not saved yet");
  await app.getByRole("button", { name: "Dismiss" }).click();
  await save(app);
  await app.reload();
  await expect(part(app)).toHaveText("Theirs again");
});

test("a name the server did not take is offered again before saving", async ({ app }) => {
  await createWithScan(app, "Refused name");
  await save(app);
  const json = { error: { code: "command_failed", message: "No such luck" } };
  await app.route("**/commands", (route) => route.fulfill({ status: 422, json }), { times: 1 });
  await part(app).dblclick();
  await app.getByLabel("Part name").pressSequentially("Kept");
  await app.keyboard.press("ControlOrMeta+s");
  await expect(app.getByRole("alert")).toContainText("Not saved yet");
  await app.getByRole("button", { name: "Rename to “Kept”" }).click();
  await expect(part(app)).toHaveText("Kept");
  await save(app);
});

test("going back to the project list keeps a typed name", async ({ app }) => {
  await createWithScan(app, "Way back");
  const address = app.url();
  const typed = app.getByLabel("Part name");
  await part(app).dblclick();
  await typed.pressSequentially("Kept");
  await app.goBack();
  // Not by its name: an installed server may have more of that name.
  const link = app.locator(`a[href="${new URL(address).hash}"]`);
  await link.click();
  await expect(part(app)).toHaveText("Kept");

  // A name that needs a decision keeps the project open, with the button and with the link.
  const other = await app.context().newPage();
  await other.goto(address);
  await expect(part(other)).toHaveText("Kept");
  const alert = app.getByRole("alert");
  for (const go of [() => app.goBack(), () => app.getByRole("link", { name: "All projects" }).click()]) {
    const theirs = `Theirs ${Math.random()}`;
    await part(app).dblclick();
    await typed.pressSequentially("Mine");
    await rename(other, theirs);
    await expect(app.getByRole("button", { name: `Hide ${theirs}` })).toBeVisible();
    await go();
    await expect(alert).toContainText("Not left yet");
    await expect(alert).toContainText(theirs);
    expect(app.url()).toBe(address);
    await app.getByRole("button", { name: "Dismiss" }).click();
    await expect(part(app)).toHaveText(theirs);
  }
  await app.goBack();
  await expect(link).toBeVisible();
});

test("a damaged mesh is reported and not drawn", async ({ app }) => {
  await app.route(/\/mesh\?/, async (route) => {
    const answer = await route.fetch();
    const body = await answer.body();
    await route.fulfill({ response: answer, body: body.subarray(0, body.length - 100) });
  });
  await app.getByLabel("Name of the new project").fill("Damaged mesh");
  await app.keyboard.press("Enter");
  await importFile(app, SCAN);
  await expect(app.getByRole("alert")).toContainText("dome_scan cannot be shown: The answer of the server is damaged");
  await expect(part(app)).toBeVisible();
});

test("a save in one tab shows as saved in the other", async ({ app }) => {
  await createWithScan(app, "Saved elsewhere");
  const other = await app.context().newPage();
  await other.goto(app.url());
  const button = other.getByRole("button", { name: "Save", exact: true });
  await expect(saveState(other)).toHaveText("Unsaved changes");
  await expect(button).toBeEnabled();
  await save(app);
  const first = await saveState(app).innerText();
  await expect(saveState(other)).toHaveText(first);
  await expect(button).toBeDisabled();

  await rename(other, "Again");
  await expect(saveState(app)).toHaveText("Unsaved changes");
  await app.waitForTimeout(1100); // the time shown has whole seconds
  await save(other);
  const second = await saveState(other).innerText();
  expect(second).not.toBe(first);
  await expect(saveState(app)).toHaveText(second);
});

test("a corrupt file is refused and nothing changes", async ({ app }) => {
  await createWithScan(app, "Corrupt");
  await save(app);
  await importFile(app, { name: "broken.stl", mimeType: "model/stl", buffer: Buffer.from("not a mesh at all") });
  await expect(app.getByRole("alert")).toBeVisible();
  await expect(part(app)).toHaveText("dome_scan");
  await expect(saveState(app)).toHaveText(/^Saved /);
});

test("unsaved changes come back after a restart of the server", async ({ app, server }) => {
  await createWithScan(app, "Recovery");
  await save(app);
  await rename(app, "Not saved");
  await server.restart();
  const offer = app.getByRole("status").filter({ hasText: "Unsaved changes were copied at" });
  await expect(offer).toBeVisible({ timeout: 20_000 });
  await expect(part(app)).toHaveText("dome_scan");
  const other = await app.context().newPage();
  await other.goto(app.url());
  await offer.getByRole("button", { name: "Restore" }).click();
  await expect(part(app)).toHaveText("Not saved");
  await expect(part(other)).toHaveText("Not saved");
  await expect(offer).toBeHidden();
  await expect(saveState(app)).toHaveText("Unsaved changes");
  await save(app);
  await app.reload();
  await expect(part(app)).toHaveText("Not saved");

  // Work of the new session comes first: the copy waits.
  await rename(app, "Thrown away");
  await server.restart();
  await expect(offer).toBeVisible({ timeout: 20_000 });
  await rename(app, "Newer");
  await expect(offer.getByRole("button", { name: "Restore" })).toBeDisabled();
  await offer.getByRole("button", { name: "Discard" }).click();
  await expect(offer).toBeHidden();
  await expect(part(app)).toHaveText("Newer");
});

test("a crash of the modelling process brings back the last save and says so", async ({ app, server }) => {
  await createWithScan(app, "Crash");
  await rename(app, "Saved name");
  await save(app);
  await rename(app, "Never saved");
  await expect(part(app)).toHaveText("Never saved");
  server.crashWorkers();
  await expect(app.getByRole("status")).toContainText("Changes since the last save are lost");
  await expect(part(app)).toHaveText("Saved name");
  await shown(app, 9375);
  await rename(app, "Work goes on");
  await expect(part(app)).toHaveText("Work goes on");
  await save(app);
});

test("a server that dies during a save keeps the previous save", async ({ app, server }) => {
  await createWithScan(app, "Interrupted");
  await save(app);
  await rename(app, "Second");
  await expect(part(app)).toHaveText("Second");
  await app.keyboard.press("ControlOrMeta+s");
  await server.kill();
  await app.reload();
  // Either the save finished before the end or it never happened; nothing in between.
  await expect(part(app)).toHaveText(/^(Second|dome_scan)$/);
  await shown(app, 9375);
  await rename(app, "After the restart");
  await expect(part(app)).toHaveText("After the restart");
  await save(app);
});

test("a new project waits for the login check before accepting a name", async ({ page, server }) => {
  // A fresh browser with no session. Hold the real response until the page has rendered.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const request = page.waitForRequest("**/api/v1/projects");
  await page.route("**/api/v1/projects", async (route) => {
    await held;
    await route.continue();
  }, { times: 1 });
  await page.goto(server.url);
  await request;
  const name = page.getByLabel("Name of the new project");
  try {
    await expect(name).toHaveCount(0);
    await expect(page.getByRole("status")).toHaveText("Loading projects…");
    await page.screenshot({ path: test.info().outputPath("project-loading.png") });
  } finally {
    release();
  }
  const password = page.getByLabel("Password");
  await expect(password.or(name)).toBeVisible();
  if (await password.isVisible()) {
    await password.fill(server.password);
    await password.press("Enter");
  }
  await name.fill("Modify");
  await name.press("Enter");
  await expect(page.getByRole("region", { name: "Timeline" })).toBeVisible();
});

test("a failed project list can be retried before creating a project", async ({ app }) => {
  await app.route("**/api/v1/projects", (route) => route.abort(), { times: 1 });
  await app.reload();
  await expect(app.getByRole("alert")).toContainText("The server does not answer");
  await expect(app.getByLabel("Name of the new project")).toHaveCount(0);
  await app.getByRole("button", { name: "Retry" }).click();
  await expect(app.getByLabel("Name of the new project")).toBeVisible();
  await expect(app.getByRole("alert")).toHaveCount(0);
});

test("a page that is newer than the server says that it has to be loaded again", async ({ app }) => {
  await createWithScan(app, "Rolled back");
  // What the version before the variants answers after a rollback.
  await app.route(/\/api\/v1\/projects\/[a-z0-9]{20}(\/commands)?$/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    delete body.variants;
    if (body.project) delete body.project.variants;
    await route.fulfill({ response, json: body });
  });
  await rename(app, "After the rollback");
  await expect(app.getByRole("alert")).toContainText(/reload the page/i);
  await expect(app.getByRole("alert")).not.toContainText("undefined");
});

test("a double click creates one project", async ({ app }) => {
  let made = 0;
  app.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/api/v1/projects")) made++;
  });
  await app.getByLabel("Name of the new project").fill(`Once ${Math.random()}`);
  await app.getByRole("button", { name: "Create project" }).dblclick();
  await expect(app.getByText("Empty project", { exact: true })).toBeVisible();
  expect(made).toBe(1);
});


test("an error can be read in a small window with a panel open", async ({ app }) => {
  await app.setViewportSize({ width: 853, height: 533 }); // 1280 x 800 at 150 %
  await createWithScan(app, "Small window");
  await app.keyboard.press("i");
  await expect(app.getByRole("complementary", { name: "Measure" })).toBeVisible();
  await importFile(app, { name: "broken.stl", mimeType: "model/stl", buffer: Buffer.from("not a mesh at all") });
  const alert = app.getByRole("alert");
  await expect(alert).toBeVisible();
  const box = (await alert.boundingBox())!;
  expect(box.width).toBeGreaterThan(240);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(853);
});

test("a delayed save reply cannot restore the old session after a server restart", async ({ app, server }) => {
  test.skip(!!server.external, "Restart the disposable gateway only");
  await createWithScan(app, "Delayed reply");
  const undo = app.getByRole("button", { name: "Undo" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let saved!: () => void;
  const committed = new Promise<void>(resolve => { saved = resolve; });
  await app.route("**/save", async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    saved();
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  await app.keyboard.press("ControlOrMeta+s");
  await committed;
  await expect(undo).toBeEnabled();
  await server.restart();
  await expect(undo).toBeDisabled({ timeout: 20_000 });
  const delayed = app.waitForResponse("**/save");
  release();
  await (await delayed).finished();
  await app.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(undo, "the previous process cannot supply undo history").toBeDisabled();
  await expect(saveState(app)).toHaveText(/^Saved /);
});

test("an open tab of a saved project follows a restart of the server", async ({ app, server }) => {
  await createWithScan(app, "Restarted");
  await save(app);
  const undo = app.getByRole("button", { name: "Undo" });
  await expect(undo).toBeEnabled();
  await server.restart();
  await expect(app.getByText("Connection lost. Reconnecting…")).toBeHidden({ timeout: 20_000 });
  await expect(undo, "the new process has no history").toBeDisabled({ timeout: 10_000 });
  await expect(saveState(app)).toHaveText(/^Saved /);
  await rename(app, "Work goes on");
  await expect(part(app)).toHaveText("Work goes on");
});
