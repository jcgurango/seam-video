import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { encodeFrame, renderFrames } from "@seam/renderer";
import { seamFor } from "../seam.js";

export interface FramesOptions {
  output?: string;
  times?: string;
  every?: string;
  count?: string;
  from?: string;
  to?: string;
  width?: string;
  format?: string;
  quality?: string;
}

const num = (value: string | undefined, name: string): number | undefined => {
  if (value == null) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`--${name}: "${value}" is not a number`);
  return n;
};

/** The times to render, from whichever of --times / --every / --count was
 *  given (default: 12 evenly spaced). Needs the duration for the spaced
 *  forms, so those are resolved by a first, frameless pass. */
function requestedTimes(options: FramesOptions, duration: number): number[] {
  if (options.times) {
    return options.times
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((t) => {
        const n = Number(t);
        if (!Number.isFinite(n)) throw new Error(`--times: "${t}" is not a number`);
        return n;
      });
  }
  const from = Math.max(0, num(options.from, "from") ?? 0);
  const to = Math.min(duration, num(options.to, "to") ?? duration);
  if (!(to > from)) return [from];
  const every = num(options.every, "every");
  if (every != null) {
    if (!(every > 0)) throw new Error("--every must be greater than 0");
    const out: number[] = [];
    for (let t = from; t < to - 1e-9; t += every) out.push(Math.round(t * 1000) / 1000);
    return out;
  }
  // Evenly spaced, each at the middle of its slice (so neither the very first
  // nor the very last frame of the range).
  const count = Math.max(1, Math.round(num(options.count, "count") ?? 12));
  const step = (to - from) / count;
  return Array.from({ length: count }, (_, i) => Math.round((from + (i + 0.5) * step) * 1000) / 1000);
}

export async function framesCommand(file: string, options: FramesOptions) {
  const filePath = resolve(file);
  const seam = await seamFor(filePath);
  const format = (options.format ?? "jpg").toLowerCase();
  if (format !== "jpg" && format !== "jpeg" && format !== "png") {
    throw new Error(`--format: "${options.format}" (use jpg or png)`);
  }
  const ext = format === "png" ? "png" : "jpg";
  const quality = num(options.quality, "quality") ?? 82;
  const width = num(options.width, "width");
  const outDir = resolve(options.output ?? filePath.replace(/\.seam$/, "") + "-frames");

  // The spaced forms need the timeline's length: resolve once without frames.
  let times: number[];
  if (options.times) {
    times = requestedTimes(options, 0);
  } else {
    const parsed = seam.parseSeamFile(readFileSync(filePath, "utf-8"));
    if (!parsed.success) throw new Error(`seam validation failed:\n  ${parsed.errors.join("\n  ")}`);
    const duration = seam.resolveComposition(seam.compileSeamFile(parsed.data).doc).duration;
    times = requestedTimes(options, duration);
  }

  mkdirSync(outDir, { recursive: true });
  const frames: Array<{ time: number; file: string }> = [];
  const result = await renderFrames(
    seam,
    filePath,
    times,
    async (frame) => {
      // Zero-padded seconds, so the files sort in time order.
      const name = `t${frame.time.toFixed(3).padStart(9, "0")}.${ext}`;
      const path = join(outDir, name);
      writeFileSync(path, await encodeFrame(frame, ext === "png" ? "png" : "jpeg", quality));
      frames.push({ time: frame.time, file: path });
    },
    { width },
  );

  // Machine-readable index on stdout.
  process.stdout.write(
    JSON.stringify({ duration: result.duration, width: result.width, height: result.height, frames }, null, 2) + "\n",
  );
}
