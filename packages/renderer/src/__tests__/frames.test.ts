import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSeam } from "@seam/core";
import { loadImage, createCanvas } from "@napi-rs/canvas";
import { encodeFrame, renderFrames } from "../frames.js";

// Still frames of a timeline: the full pipeline minus encoder and audio.

const seam = createSeam();
let dir: string;
let file: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "seam-frames-"));
  file = join(dir, "t.seam");
  // 0–1 s red, 1–2 s green, 2–3 s blue, on a 200×100 canvas.
  writeFileSync(
    file,
    JSON.stringify({
      type: "composition",
      contentWidth: 200,
      contentHeight: 100,
      children: [
        { type: "rect", duration: 1, fill: "#ff0000" },
        { type: "rect", duration: 1, fill: "#00ff00" },
        { type: "rect", duration: 1, fill: "#0000ff" },
      ],
    }),
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const centre = (f: { width: number; height: number; pixels: Uint8Array }) => {
  const i = (Math.floor(f.height / 2) * f.width + Math.floor(f.width / 2)) * 4;
  return [f.pixels[i], f.pixels[i + 1], f.pixels[i + 2]];
};

describe("renderFrames", () => {
  it("composites each requested time, in ascending order, at the timeline's size", async () => {
    const seen: Array<{ time: number; rgb: number[]; size: number[] }> = [];
    const result = await renderFrames(seam, file, [2.5, 0.5, 1.5, 0.5], (f) => {
      seen.push({ time: f.time, rgb: centre(f), size: [f.width, f.height] });
    });
    expect(result).toEqual({ duration: 3, width: 200, height: 100, frames: 3 });
    expect(seen).toEqual([
      { time: 0.5, rgb: [255, 0, 0], size: [200, 100] },
      { time: 1.5, rgb: [0, 255, 0], size: [200, 100] },
      { time: 2.5, rgb: [0, 0, 255], size: [200, 100] },
    ]);
  });

  it("scales to a requested width and clamps times to the timeline", async () => {
    const seen: Array<{ time: number; rgb: number[]; size: number[] }> = [];
    await renderFrames(
      seam,
      file,
      [-5, 99],
      (f) => {
        seen.push({ time: f.time, rgb: centre(f), size: [f.width, f.height] });
      },
      { width: 50 },
    );
    expect(seen.map((s) => s.size)).toEqual([[50, 26], [50, 26]]);
    expect(seen[0]).toMatchObject({ time: 0, rgb: [255, 0, 0] });
    // The last instant still shows the last node.
    expect(seen[1].rgb).toEqual([0, 0, 255]);
    expect(seen[1].time).toBeLessThan(3);
  });

  it("a smaller output scales the picture; it does not re-lay it out (no authored canvas)", async () => {
    // No contentWidth / contentHeight: the canvas is the 1080 × 1920 default.
    // A 540 px-wide bar is half the width at ANY output size.
    const plain = join(dir, "plain.seam");
    writeFileSync(
      plain,
      JSON.stringify({
        type: "composition",
        children: [
          { type: "rect", duration: 1, fill: "#000000" },
          { type: "rect", start: 0, duration: 1, fill: "#ff0000", size: { x: 540, y: 1920 } },
        ],
      }),
    );
    const widthOfRed = async (width?: number) => {
      let red = 0;
      let total = 0;
      await renderFrames(seam, plain, [0.5], (f) => {
        const row = Math.floor(f.height / 2) * f.width * 4;
        total = f.width;
        for (let x = 0; x < f.width; x++) if (f.pixels[row + x * 4] > 128) red++;
      }, width ? { width } : {});
      return red / total;
    };
    expect(await widthOfRed()).toBeCloseTo(0.5, 2);
    expect(await widthOfRed(108)).toBeCloseTo(0.5, 1);
  });

  it("reports a document that does not validate", async () => {
    const bad = join(dir, "bad.seam");
    writeFileSync(bad, JSON.stringify({ type: "composition", children: [{ type: "rect" }] }));
    await expect(renderFrames(seam, bad, [0], () => {})).rejects.toThrow(/validation failed/);
  });

  it("encodes a frame as JPEG or PNG", async () => {
    let png: Buffer | null = null;
    let jpg: Buffer | null = null;
    await renderFrames(seam, file, [1.5], async (f) => {
      png = await encodeFrame(f, "png");
      jpg = await encodeFrame(f, "jpeg", 80);
    });
    expect(jpg!.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    const img = await loadImage(png!);
    expect([img.width, img.height]).toEqual([200, 100]);
    const ctx = createCanvas(200, 100).getContext("2d");
    ctx.drawImage(img, 0, 0);
    expect([...ctx.getImageData(100, 50, 1, 1).data.slice(0, 3)]).toEqual([0, 255, 0]);
  });
});
