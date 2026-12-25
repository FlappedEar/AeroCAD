// SPDX-License-Identifier: GPL-3.0-or-later
// Measures CAD-386: what each choice of the application costs. Compare only rows of one run on one machine.
// Run: npx playwright test orbit-cost --workers=1
import { createWithScan, expect, importFile, test, waves } from "./server";

type Cost = { clears: number; draws: number; vertices: number };
const VARIANTS: Record<string, { context?: object; css?: string; grid?: false; side?: number }> = {
  baseline: {},
  "baseline again": {},
  "320 000 triangles": { side: 400 },
  "320 000 triangles, no antialias": { side: 400, context: { antialias: false } },
  "320 000 triangles, half size canvas": { side: 400, css: ".viewport { width: 50% !important; height: 50% !important }" },
  "no antialias": { context: { antialias: false } },
  "opaque canvas": { context: { alpha: false } },
  "no ViewCube": { css: ".viewcube { display: none !important }" },
  "no gradient": { css: ".viewport { background: #888 !important }" },
  "no grid": { grid: false },
  "half size canvas": { css: ".viewport { width: 50% !important; height: 50% !important }" },
};

for (const [name, variant] of Object.entries(VARIANTS))
  test(`orbit cost: ${name}`, async ({ app }) => {
    await app.addInitScript((context) => {
      const real = HTMLCanvasElement.prototype.getContext as (kind: string, options?: object) => unknown;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, options?: object) {
        return real.call(this, kind, kind === "webgl2" ? { ...options, ...context } : options);
      } as typeof HTMLCanvasElement.prototype.getContext;
      const cost = { clears: 0, draws: 0, vertices: 0 };
      (window as unknown as { cost: typeof cost }).cost = cost;
      const gl = WebGL2RenderingContext.prototype;
      const { clear, drawElements, drawArrays } = gl;
      gl.clear = function (mask) { ++cost.clears; return clear.call(this, mask); };
      gl.drawElements = function (mode, count, type, offset) {
        ++cost.draws; cost.vertices += count; return drawElements.call(this, mode, count, type, offset);
      };
      gl.drawArrays = function (mode, first, count) {
        ++cost.draws; cost.vertices += count; return drawArrays.call(this, mode, first, count);
      };
    }, variant.context ?? {});
    await app.reload();
    if (variant.side) {
      await app.getByLabel("Name of the new project").fill(`Cost ${name}`);
      await app.keyboard.press("Enter");
      await importFile(app, { name: "sheet.stl", mimeType: "model/stl", buffer: waves(variant.side) });
      await expect(app.getByTestId("part")).toHaveCount(1, { timeout: 30_000 });
    } else await createWithScan(app, `Cost ${name}`);
    await expect(app.getByTestId("viewport")).toHaveAttribute("data-loading", "0");
    if (variant.css) await app.addStyleTag({ content: variant.css });
    if (variant.grid === false) await app.getByRole("button", { name: "Grid" }).click();
    await app.waitForTimeout(600);
    const box = (await app.getByTestId("viewport").boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await app.mouse.move(x, y);
    await app.mouse.down({ button: "right" });
    await app.mouse.move(x + 12, y, { steps: 3 }); // the pivot is picked now
    await app.waitForTimeout(300);
    const orbit = await app.evaluate(async ([x, y]) => {
      const canvas = document.querySelector(".viewport canvas")!;
      const { cost } = window as unknown as { cost: Cost };
      const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
      Object.assign(cost, { clears: 0, draws: 0, vertices: 0 });
      const times: number[] = [];
      let last = await frame();
      for (let i = 0; i < 90; ++i) {
        canvas.dispatchEvent(new PointerEvent("pointermove", {
          clientX: x! + 12 + 60 * Math.sin(i / 10), clientY: y!, buttons: 2, pointerType: "mouse", bubbles: true,
        }));
        const now = await frame();
        times.push(now - last);
        last = now;
      }
      times.sort((a, b) => a - b);
      return { ...cost, median: times[45]!, p95: times[85]! };
    }, [x, y]);
    await app.mouse.up({ button: "right" });

    // Hovering over a resting model.
    await app.waitForTimeout(300);
    await app.evaluate(() => void Object.assign((window as unknown as { cost: Cost }).cost, { clears: 0, draws: 0, vertices: 0 }));
    for (let i = 0; i < 30; ++i) await app.mouse.move(x + i, y);
    await app.waitForTimeout(200);
    const hover = await app.evaluate(() => ({ ...(window as unknown as { cost: Cost }).cost }));
    const renderer = await app.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl2")!;
      return gl.getParameter(gl.getExtension("WEBGL_debug_renderer_info")!.UNMASKED_RENDERER_WEBGL) as string;
    });
    console.log(JSON.stringify({ name, renderer, orbit, hover }));
    // The application itself never draws twice for one frame, and the scan is one draw call.
    expect(orbit.clears).toBeLessThanOrEqual(93);
    expect(orbit.draws / orbit.clears).toBeLessThanOrEqual(4);
  });