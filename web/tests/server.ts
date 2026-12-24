// SPDX-License-Identifier: GPL-3.0-or-later
// The server under test: a process started here, or an installed one described by
//   AEROCAD_URL, AEROCAD_PASSWORD   where it is
//   AEROCAD_RESTART, AEROCAD_KILL   shell commands that restart it and that end it abruptly
//   AEROCAD_CRASH_WORKER            shell command that kills the modelling processes
import { test as base, expect, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { execFileSync, execSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const REPO = path.resolve(import.meta.dirname, "../..");
const BIN = process.env.AEROCAD_BIN ?? path.join(REPO, "build/headless/bin");
const PYTHON = process.env.AEROCAD_PYTHON ?? path.join(REPO, "build/venv/bin/python");
export const SCAN = path.join(REPO, "tests/data/models/dome_scan.stl");
/** An exact box, 10 × 4 × 2 in whatever unit the user says. */
export const BOX = path.join(import.meta.dirname, "box.brep");

export class Server {
  readonly external = process.env.AEROCAD_URL;
  readonly url: string;
  readonly password = process.env.AEROCAD_PASSWORD ?? "correct horse battery";
  private readonly folder = mkdtempSync(path.join(tmpdir(), "aerocad-web-"));
  /** What the server shares with the solver service. */
  readonly jobs = path.join(this.folder, "jobs");
  private process?: ChildProcess;

  constructor(private readonly port: number) {
    this.url = this.external ?? `http://127.0.0.1:${port}`;
    if (!this.external)
      execFileSync(PYTHON, ["-m", "aerocad_server.auth", path.join(this.folder, "password")], {
        cwd: path.join(REPO, "server"),
        input: `${this.password}\n`,
      });
  }

  async start() {
    if (!this.external)
      this.process = spawn(PYTHON, ["-m", "aerocad_server"], {
        cwd: path.join(REPO, "server"),
        stdio: ["ignore", "ignore", process.env.AEROCAD_LOG ? "inherit" : "ignore"],
        env: {
          PATH: process.env.PATH,
          AEROCAD_DATA: path.join(this.folder, "data"),
          AEROCAD_WORKER: path.join(BIN, "aerocad-worker"),
          AEROCAD_WEB: path.join(REPO, "web/dist"),
          AEROCAD_PASSWORD_FILE: path.join(this.folder, "password"),
          AEROCAD_ORIGINS: this.url,
          AEROCAD_PORT: String(this.port),
          AEROCAD_JOBS: this.jobs,
          AEROCAD_REQUIRE_MARKER: "0",
          AEROCAD_MIN_FREE: "0",
          AEROCAD_MAX_WORKERS: "32", // the tests leave unsaved projects behind
        },
      });
    await expect(async () => expect((await fetch(`${this.url}/api/ready`)).status).toBe(200)).toPass({ timeout: 40_000 });
  }

  private async end(signal: NodeJS.Signals) {
    const ended = new Promise((r) => this.process!.once("exit", r));
    this.process!.kill(signal);
    await ended;
  }

  async restart() {
    if (this.external) execSync(process.env.AEROCAD_RESTART!, { stdio: "inherit" });
    else await this.end("SIGTERM");
    await this.start();
  }

  /** As after a power cut: nothing gets the chance to finish. */
  async kill() {
    if (this.external) execSync(process.env.AEROCAD_KILL!, { stdio: "inherit" });
    else await this.end("SIGKILL");
    await this.start();
  }

  crashWorkers() {
    if (this.external) execSync(process.env.AEROCAD_CRASH_WORKER!, { stdio: "inherit" });
    else execFileSync("pkill", ["-9", "-P", String(this.process!.pid)]);
  }

  /** What the engine itself says about the newest saved file, without the server. */
  native(project: string) {
    const folder = path.join(this.folder, "data/projects", project);
    const file = path.join(folder, readdirSync(folder).sort().at(-1)!);
    const commands = [
      { name: "project.open", params: { path: file } },
      { name: "document.parts", params: {} },
      { name: "document.bounds", params: {} },
    ];
    const out = execFileSync(path.join(BIN, "aerocad-cmd"), ["-"], { input: JSON.stringify(commands), encoding: "utf8" });
    return out.trim().split("\n").map((line) => JSON.parse(line));
  }

  async stop() {
    if (this.process) await this.end("SIGTERM");
    rmSync(this.folder, { recursive: true });
  }
}

export const test = base.extend<{ app: Page }, { server: Server }>({
  server: [
    async ({}, use, info) => {
      const server = new Server(8900 + info.parallelIndex);
      await server.start();
      await use(server);
      await server.stop();
    },
    { scope: "worker" },
  ],
  app: async ({ browser, server }, use) => {
    // Unsaved projects of other tests count towards the limit of open projects.
    if (server.external) await server.restart();
    const page = await newSession(browser, server);
    const errors: Error[] = [];
    page.on("pageerror", (e) => errors.push(e));
    await use(page);
    await page.context().close();
    expect(errors, "errors nobody caught in the page").toEqual([]);
  },
});

/** A fresh browser: no cookies, no cache. */
export async function newSession(browser: Browser, server: Server, options: BrowserContextOptions = {}) {
  const page = await (await browser.newContext({ baseURL: server.url, ...options })).newPage();
  await page.goto("/");
  const password = page.getByLabel("Password");
  // An installed server may work without a login.
  await expect(password.or(page.getByLabel("Name of the new project"))).toBeVisible();
  if (await password.isVisible()) {
    await password.fill(server.password);
    await page.keyboard.press("Enter");
  }
  await expect(page.getByLabel("Name of the new project")).toBeVisible();
  return page;
}

export async function createWithScan(page: Page, name: string) {
  await page.getByLabel("Name of the new project").fill(name);
  await page.keyboard.press("Enter");
  await importFile(page, SCAN);
  await expect(part(page)).toHaveText("dome_scan");
  await shown(page, 9375);
}

export async function importFile(page: Page, file: string | { name: string; mimeType: string; buffer: Buffer }) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Import" }).click();
  await (await chooser).setFiles(file);
  await page.getByRole("dialog").getByRole("button", { name: "Import" }).click();
}

export const part = (page: Page) => page.getByTestId("part").locator(".name");
export const saveState = (page: Page) => page.getByTestId("save-state");
export const shown = (page: Page, triangles: number) =>
  expect(page.getByTestId("viewport")).toHaveAttribute("data-triangles", String(triangles));

export async function rename(page: Page, name: string) {
  await part(page).click();
  await page.keyboard.press("F2");
  await page.getByLabel("Part name").pressSequentially(name);
  await page.keyboard.press("Enter");
}

export async function save(page: Page) {
  await page.keyboard.press("ControlOrMeta+s");
  await expect(saveState(page)).toHaveText(/^Saved /);
}

export { expect };
