// SPDX-License-Identifier: GPL-3.0-or-later
// Importing several files: one after another, with progress and cancel.
import { readFileSync } from "node:fs";
import { createWithScan, expect, importFile, part, running, saveState, SCAN, shown, test, waves } from "./server";

const file = (name: string, buffer = readFileSync(SCAN)) => ({ name, mimeType: "model/stl", buffer });

test("files are imported one after another, and a damaged one does not stop the others", async ({ app }) => {
  await app.getByLabel("Name of the new project").fill("Queue");
  await app.keyboard.press("Enter");
  const chooser = app.waitForEvent("filechooser");
  await app.getByRole("button", { name: "Import" }).click();
  await (await chooser).setFiles([file("left.stl"), file("broken.stl", Buffer.from("solid nothing")), file("notes.stl", Buffer.alloc(0)), file("right.stl")]);
  const dialog = app.getByRole("dialog");
  await expect(dialog).toContainText("Import 4 files");
  await expect(dialog.getByRole("listitem")).toHaveCount(4);
  await dialog.getByRole("combobox").selectOption("cm");
  await dialog.getByRole("button", { name: "Import" }).click();

  await expect(part(app)).toHaveText(["left", "right"]);
  await expect(app.getByRole("alert")).toContainText("Not imported. broken.stl: Not a valid STL file"); // named once
  await expect(app.getByRole("alert")).toContainText("notes.stl: The file is empty");
  await expect(running(app)).toHaveCount(0);
  await part(app).nth(1).click();
  await expect(app.getByTestId("size")).toContainText("2,340 × 2,340 × "); // the scan has 234 mm
  await app.keyboard.press("ControlOrMeta+z"); // every file is a step of its own
  await expect(part(app)).toHaveText(["left"]);
});

test("cancel ends an upload and the reading of a file, and drops the rest", async ({ app }) => {
  await createWithScan(app, "Cancel");
  await app.route("**/assets?**", () => {}); // the upload does not get on
  await importFile(app, [file("one.stl"), file("two.stl")]);
  await expect(running(app)).toContainText("Uploading one.stl (1 of 2)");
  await expect(app.getByRole("button", { name: "Import" })).toBeDisabled();
  await running(app).getByRole("button", { name: "Cancel" }).click();
  await expect(running(app)).toHaveCount(0);
  await expect(app.getByRole("button", { name: "Import" })).toBeEnabled();
  await app.unroute("**/assets?**");

  // Reading: seen from the browser it is too short to click, so the answers of the server are held up.
  let cancelled = 0;
  await app.route("**/tasks", async (route) => {
    const answer = await route.fetch();
    await app.request.post(route.request().url() + "/cancel", { headers: { Origin: new URL(app.url()).origin } });
    cancelled += 1;
    await route.fulfill({ response: answer });
  });
  await importFile(app, [waves(700), file("two.stl")]);
  await expect(running(app)).toHaveCount(0, { timeout: 20_000 });
  await expect(app.getByRole("button", { name: "Import" })).toBeEnabled();
  expect(cancelled).toBe(1); // the second file was not sent
  await expect(part(app)).toHaveText(["dome_scan"]);
  await expect(app.getByRole("alert")).toHaveCount(0);
  await expect(saveState(app)).toHaveText("Unsaved changes"); // of the first import; it still works
  await shown(app, 9375);
});

test("the upload is no longer shown, with a Cancel that does nothing, while the server reads the file", async ({ app }) => {
  await createWithScan(app, "One bar");
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await app.route("**/tasks", async (route) => {
    await held;
    await route.continue();
  });
  const asked = app.waitForRequest("**/tasks");
  await importFile(app, file("again.stl"));
  await asked; // the upload is done
  await expect(running(app)).toHaveCount(0);
  await expect(app.getByRole("button", { name: "Import" })).toBeDisabled(); // the import is not
  release();
  await expect(part(app)).toHaveText(["dome_scan", "again"]);
  await expect(app.getByRole("button", { name: "Import" })).toBeEnabled();
});

test("the importing tab recognizes its cancellation before the start response", async ({ app }) => {
  // Deliver both events before the POST returns. A different tab still reports the outcome.
  let send!: (event: object) => void;
  await app.routeWebSocket(/events/, (socket) => {
    send = (event) => socket.send(JSON.stringify({ type: "project", ...event }));
  });
  const created = app.waitForResponse((r) => r.url().endsWith("/projects") && r.request().method() === "POST");
  await app.getByLabel("Name of the new project").fill("Fast cancellation");
  await app.keyboard.press("Enter");
  const { session } = await (await created).json();
  await expect(app.getByText("Empty project", { exact: true })).toBeVisible();
  await expect.poll(() => typeof send).toBe("function");

  const task = { kind: "import", file: "early.stl", state: "running", done: 0, total: 100 };
  let revision = 0;
  await app.route("**/tasks", async (route) => {
    const { requestId, expectedRevision } = route.request().postDataJSON();
    revision = expectedRevision;
    const started = { ...task, id: requestId };
    send({ revision, session, task: started });
    await expect(running(app)).toContainText("Reading early.stl");
    send({ revision, session, task: { ...started, state: "cancelled" } });
    await expect(running(app)).toHaveCount(0);
    await route.fulfill({ json: started });
  });

  await importFile(app, file(task.file));
  await expect(app.getByRole("button", { name: "Import" })).toBeEnabled();
  await expect(app.getByRole("alert")).toHaveCount(0);

  const other = { ...task, id: "another-tab", file: "other.stl" };
  send({ revision, session, task: other });
  await expect(running(app)).toContainText("Reading other.stl");
  send({ revision, session, task: { ...other, state: "cancelled" } });
  await expect(app.getByRole("alert")).toContainText("The import of other.stl was cancelled.");
});

test("a project is not left silently while files are still being uploaded", async ({ app }) => {
  await createWithScan(app, "Leaving");
  const address = app.url();
  await app.route("**/assets?**", () => {}); // the upload does not get on
  await importFile(app, [file("one.stl"), file("two.stl")]);
  await expect(running(app)).toContainText("Uploading one.stl (1 of 2)");
  await app.getByTitle("All projects").click();
  await expect(app.getByRole("alert")).toContainText("Not left yet");
  await expect.poll(() => app.url()).toBe(address);
  await expect(running(app)).toContainText("Uploading one.stl (1 of 2)");
  await running(app).getByRole("button", { name: "Cancel" }).click();
  await expect(running(app)).toHaveCount(0);
  await app.getByTitle("All projects").click();
  await expect(app.getByLabel("Name of the new project")).toBeVisible();
});
