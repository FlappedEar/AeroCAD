// SPDX-License-Identifier: GPL-3.0-or-later
// Whatever goes wrong, the last good save opens and the user is told what happened.
import { createWithScan, expect, importFile, part, rename, save, saveState, shown, test } from "./server";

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
});

test("a corrupt file is refused and nothing changes", async ({ app }) => {
  await createWithScan(app, "Corrupt");
  await save(app);
  await importFile(app, { name: "broken.stl", mimeType: "model/stl", buffer: Buffer.from("not a mesh at all") });
  await expect(app.getByRole("alert")).toBeVisible();
  await expect(part(app)).toHaveText("dome_scan");
  await expect(saveState(app)).toHaveText(/^Saved /);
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
