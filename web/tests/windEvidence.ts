// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, type Locator, type Page } from "@playwright/test";

// Read the uniforms used by the two actual WebGL draws, without exposing application internals.
export async function orbitPair(page: Page, canvas: Locator) {
  const box = (await canvas.boundingBox())!;
  const probe = await canvas.evaluateHandle((element: HTMLCanvasElement) => {
    const gl = element.getContext("webgl2")!;
    const original = gl.drawElements;
    const halves: Record<string, number[]> = {};
    gl.drawElements = function(mode, count, type, offset) {
      const program = gl.getParameter(gl.CURRENT_PROGRAM);
      const left = gl.getParameter(gl.VIEWPORT)[0] === 0;
      const matrix = (name: string) => gl.getUniform(program, gl.getUniformLocation(program, name)!);
      halves[left ? "a" : "b"] = [...matrix("projectionMatrix"), ...matrix("modelViewMatrix")];
      original.call(gl, mode, count, type, offset);
    };
    return { halves, restore: () => { gl.drawElements = original; } };
  });
  const drag = async (side: number) => {
    const x = box.x + box.width * side, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 75, y + 32, { steps: 6 });
    await page.mouse.up();
    return probe.evaluate(async state => {
      await new Promise(requestAnimationFrame);
      return state.halves;
    });
  };
  const left = await drag(0.25);
  expect(left.a).toHaveLength(32);
  expect(left.a).toEqual(left.b);
  const right = await drag(0.75);
  expect(right.a).not.toEqual(left.a);
  expect(right.a).toEqual(right.b);
  await probe.evaluate(state => state.restore());
  await probe.dispose();
}

export async function animatedFrames(canvas: Locator) {
  const result = await canvas.evaluate(async (element: HTMLCanvasElement) => {
    const gl = element.getContext("webgl2")!;
    const renderer = gl.getExtension("WEBGL_debug_renderer_info");
    const original = gl.drawArrays;
    let draws = 0;
    gl.drawArrays = function(mode, first, count) {
      if (mode === gl.POINTS && count > 0) draws++;
      original.call(gl, mode, first, count);
    };
    const times: number[] = [];
    for (let i = 0; i <= 45; i++) times.push(await new Promise<number>(resolve => requestAnimationFrame(resolve)));
    gl.drawArrays = original;
    const intervals = times.slice(1).map((t, i) => t - times[i]!).sort((a, b) => a - b);
    return { renderer: renderer && gl.getParameter(renderer.UNMASKED_RENDERER_WEBGL),
      size: [element.width, element.height], draws, median: intervals[22], p95: intervals[42] };
  });
  console.log("GMK particle frames (ms)", JSON.stringify(result));
  expect(result.draws).toBeGreaterThan(1);
}

export async function reopenFields(page: Page, open: Locator, view: Locator) {
  const cdp = await page.context().newCDPSession(page);
  const sample = async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    const { usedSize, backingStorageSize } = await cdp.send("Runtime.getHeapUsage");
    return { usedSize, backingStorageSize };
  };
  const samples = [await sample()];
  for (let i = 0; i < 4; i++) {
    await open.click();
    const canvas = view.locator("canvas");
    await expect(canvas).toBeVisible();
    const gl = await canvas.evaluateHandle((el: HTMLCanvasElement) => el.getContext("webgl2")!);
    await view.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => gl.evaluate(ctx => ctx.isContextLost())).toBe(true);
    await gl.dispose();
    samples.push(await sample());
  }
  console.log("GMK after field closes (bytes)", JSON.stringify(samples));
  await cdp.detach();
}
