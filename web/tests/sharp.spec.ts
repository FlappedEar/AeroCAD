// SPDX-License-Identifier: GPL-3.0-or-later
import { createWithScan, expect, test } from "./server";

test("the view is as sharp as the screen after the pixel ratio changes", async ({ app }) => {
  await createWithScan(app, "Sharp");
  const ratio = () => app.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>(".viewport canvas")!;
    return canvas.width / canvas.clientWidth;
  });
  expect(await ratio()).toBeCloseTo(1, 1);
  const cdp = await app.context().newCDPSession(app);
  // As after a zoom of the browser: fewer and bigger CSS pixels. The emulation tells nobody of another ratio alone.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 700, deviceScaleFactor: 2, mobile: false });
  await expect.poll(() => app.evaluate(() => devicePixelRatio)).toBe(2);
  await expect.poll(ratio).toBeCloseTo(2, 1);
});
