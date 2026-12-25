// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests",
  testMatch: ["ratio.spec.ts", "orbit-cost.spec.ts"], // this branch only measures
  outputDir: "../build/playwright",
  timeout: 60_000,
  // Every test process has a server of its own; an installed one (AEROCAD_URL) is shared.
  workers: process.env.AEROCAD_URL ? 1 : 3,
  fullyParallel: !process.env.AEROCAD_URL,
  reporter: "list",
  use: {
    channel: process.env.CI ? undefined : "chrome",
    viewport: { width: 1280, height: 800 },
    trace: "retain-on-failure",
  },
});
