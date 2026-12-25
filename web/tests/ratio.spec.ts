// SPDX-License-Identifier: GPL-3.0-or-later
import { createWithScan, test } from "./server";
test("what a page hears of another pixel ratio", async ({ app }) => {
  await createWithScan(app, "Ratio");
  await app.evaluate(() => {
    const heard: string[] = [];
    Object.assign(window, { heard });
    const canvas = document.querySelector(".viewport canvas")!;
    const list = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
    Object.assign(window, { list });
    list.addEventListener("change", (e) => heard.push(`resolution ${e.matches}`));
    matchMedia("(min-resolution: 1.5dppx)").addEventListener("change", (e) => heard.push(`min ${e.matches}`));
    addEventListener("resize", () => heard.push(`resize ${devicePixelRatio}`));
    new ResizeObserver(() => heard.push(`device box ${devicePixelRatio}`)).observe(canvas, { box: "device-pixel-content-box" });
  });
  const look = async (name: string) => {
    const seen = await app.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>(".viewport canvas")!;
      const w = window as unknown as { heard: string[]; list: MediaQueryList };
      return { heard: w.heard, media: w.list.media, matches: w.list.matches, ratio: devicePixelRatio, canvas: canvas.width, css: canvas.clientWidth };
    });
    console.log(JSON.stringify({ name, ...seen }));
  };
  await look("ratio before");
  const cdp = await app.context().newCDPSession(app);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
  await app.waitForTimeout(1500);
  await look("ratio after");
  await app.screenshot();
  await app.waitForTimeout(500);
  await look("ratio after a screenshot");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 780, deviceScaleFactor: 2, mobile: false });
  await app.waitForTimeout(1500);
  await look("ratio and size after");
});
