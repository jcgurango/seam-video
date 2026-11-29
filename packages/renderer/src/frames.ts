// `renderFrames` — still frames of a timeline at chosen times.
//
// The same pipeline as a full render (compile → resolve → render list →
// decode / rasterize → composite on Dawn), minus the encoder and the audio
// mix: for each requested time it composites one frame and hands the pixels
// back. What comes out is what the final video shows at that moment —
// orientation, colour stages, extension nodes, captions and all.
//
// Built for tools that need to LOOK at a cut (an agent making a storyboard,
// a thumbnail strip): starting the GPU and opening the sources is the
// expensive part, so ask for every time you need in one call.

import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createCanvas, ImageData } from "@napi-rs/canvas";
import {
  asExtensionNode,
  DEFAULT_CANVAS_HEIGHT,
  DEFAULT_CANVAS_WIDTH,
  resolveSpatial,
  type ResolvedChild,
  type ResolvedClip,
  type ResolvedStatic,
  type Seam,
} from "@seam/core";
import { Compositor, buildRenderList } from "@seam/compositor";
import { BlockStores } from "@seam/media-source";
import { createGpuDevice } from "./gpu.js";
import { NodeBackend } from "./NodeBackend.js";
import { FrameSource, collectDrawables } from "./frameSource.js";

export interface RenderFramesOptions {
  /** Output width in px; the height follows the timeline's aspect ratio.
   *  Default: the timeline's own size. */
  width?: number;
}

export interface RenderedFrame {
  /** The timeline time this frame shows, seconds. */
  time: number;
  width: number;
  height: number;
  /** RGBA bytes, row-major. Only valid until the next frame is produced —
   *  encode or copy it inside the callback. */
  pixels: Uint8Array;
}

export interface RenderFramesResult {
  /** The timeline's length in seconds. */
  duration: number;
  width: number;
  height: number;
  /** How many frames were produced. */
  frames: number;
}

/** Clips and statics on screen at any of `times` (their sources must be
 *  opened before the render list can lay them out). Root children are
 *  tested against the times; everything inside one that is on screen is
 *  taken (conservative, and cheap: opening a source is not decoding it). */
function activeMedia(
  children: ResolvedChild[],
  times: readonly number[] | null,
  clips: Set<ResolvedClip>,
  statics: Set<ResolvedStatic>,
): void {
  for (const child of children) {
    if (times && !times.some((t) => t >= child.timelineStart && t < child.timelineEnd)) continue;
    if (child.type === "clip") clips.add(child);
    else if (child.type === "static") statics.add(child);
    else if (child.type === "composition") activeMedia(child.children, null, clips, statics);
    else {
      const kids = asExtensionNode(child)?.children;
      if (kids) activeMedia(kids, null, clips, statics);
    }
  }
}

/**
 * Composite the frames of the `.seam` at `seamPath` at `times` (seconds;
 * clamped to the timeline) and call `onFrame` for each, in ascending time
 * order. Throws on a document that does not validate or compile.
 */
export async function renderFrames(
  seam: Seam,
  seamPath: string,
  times: readonly number[],
  onFrame: (frame: RenderedFrame) => void | Promise<void>,
  options: RenderFramesOptions = {},
): Promise<RenderFramesResult> {
  const parsed = seam.parseSeamFile(readFileSync(seamPath, "utf-8"));
  if (!parsed.success) {
    throw new Error(`seam validation failed:\n  ${parsed.errors.join("\n  ")}`);
  }
  const { doc, errors } = seam.compileSeamFile(parsed.data);
  if (errors.length > 0) {
    throw new Error(
      `seam compile failed:\n  ${errors.map((e) => `${e.source}: ${e.message}`).join("\n  ")}`,
    );
  }
  const temporal = seam.resolveComposition(doc);
  const fullW = (temporal.contentWidth as number | undefined) ?? DEFAULT_CANVAS_WIDTH;
  const fullH = (temporal.contentHeight as number | undefined) ?? DEFAULT_CANVAS_HEIGHT;
  // Even dimensions, like an encoder would want; keeps the aspect ratio.
  const width = options.width ? Math.max(2, Math.round(options.width / 2) * 2) : fullW;
  const height = options.width ? Math.max(2, Math.round((width * fullH) / fullW / 2) * 2) : fullH;
  // Lay out on the timeline's OWN canvas, whatever size is being output: the
  // render list scales that canvas into the output. (Laying out at the
  // output size would re-flow a project with no authored canvas — a caption's
  // 200 px padding on a 360 px-wide frame leaves room for one letter a line.)
  const timeline = resolveSpatial(temporal, fullW, fullH);
  const duration = timeline.duration;

  // Ascending: the clip decoders are forward cursors. The last instant of the
  // timeline shows nothing (a node is on screen for [start, end)), so clamp
  // just inside it.
  const last = Math.max(0, duration - 1 / 120);
  const sorted = [...new Set(times.map((t) => Math.min(Math.max(0, t), last)))].sort((a, b) => a - b);

  const stores = new BlockStores({ budgetBytes: 256 * 2 ** 20 });
  let source: FrameSource | null = null;
  try {
    const device = await createGpuDevice();
    const backend = new NodeBackend(device, 1);
    const compositor = new Compositor<ReturnType<FrameSource["get"]>>(backend, seam);
    compositor.init();
    compositor.resize(width, height);

    source = new FrameSource(dirname(seamPath), stores, seam);
    const clips = new Set<ResolvedClip>();
    const statics = new Set<ResolvedStatic>();
    activeMedia(timeline.children, sorted, clips, statics);
    for (const clip of clips) await source.openSource(clip.source);
    for (const node of statics) await source.openStatic(node);

    const frameSource = source;
    for (const time of sorted) {
      const commands = buildRenderList(seam, timeline, time, width, height, (node, at) =>
        frameSource.intrinsicSize(node, at),
      );
      await frameSource.prepare(collectDrawables(commands));
      await compositor.render(commands, (clip) => frameSource.get(clip));
      await onFrame({ time, width, height, pixels: await backend.drainOldest() });
    }
    compositor.dispose();
    backend.dispose();
    return { duration, width, height, frames: sorted.length };
  } finally {
    await source?.dispose();
    stores.dispose();
  }
}

/** Encode a frame's pixels as a JPEG (`quality` 1–100) or PNG file body. */
export async function encodeFrame(
  frame: Pick<RenderedFrame, "width" | "height" | "pixels">,
  format: "jpeg" | "png",
  quality = 82,
): Promise<Buffer> {
  const canvas = createCanvas(frame.width, frame.height);
  const ctx = canvas.getContext("2d");
  ctx.putImageData(
    new ImageData(new Uint8ClampedArray(frame.pixels.buffer, frame.pixels.byteOffset, frame.pixels.byteLength), frame.width, frame.height),
    0,
    0,
  );
  return format === "png" ? canvas.encode("png") : canvas.encode("jpeg", quality);
}
