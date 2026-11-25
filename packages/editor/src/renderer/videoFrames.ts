// `EditorServices.videoFrames` — decoded frames of a video source, for
// extensions that analyse footage (colour statistics, …).
//
// Frames come through the same decode path the preview draws with
// (mediabunny's CanvasSink → a canvas), so the pixels are the ones the
// compositor's colour stages will be handed, HDR conversion included.

import { CanvasSink } from "mediabunny";
import type { VideoFramePixels } from "@seam/core";
import { openInput } from "./audioExtract.js";

/**
 * Decode the frames of `sourceUrl` (a resolved URL) at `times` (source
 * seconds), each stretched to `size`. One entry per time; null where there
 * is no frame (past the end) or it cannot be decoded.
 */
export async function grabVideoFrames(
  sourceUrl: string,
  times: readonly number[],
  size: { width: number; height: number },
): Promise<Array<VideoFramePixels | null>> {
  const width = Math.max(1, Math.round(size.width));
  const height = Math.max(1, Math.round(size.height));
  const input = await openInput(sourceUrl);
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode())) return times.map(() => null);
    const duration = await track.computeDuration();
    const sink = new CanvasSink(track, { width, height, fit: "fill", poolSize: 1 });
    const out: Array<VideoFramePixels | null> = [];
    for (const time of times) {
      if (!(time >= 0) || time > duration) {
        out.push(null);
        continue;
      }
      const wrapped = await sink.getCanvas(time);
      if (!wrapped) {
        out.push(null);
        continue;
      }
      // `poolSize: 1` reuses the canvas: copy the pixels out before the next.
      const canvas = wrapped.canvas as HTMLCanvasElement | OffscreenCanvas;
      const ctx = canvas.getContext("2d") as
        | CanvasRenderingContext2D
        | OffscreenCanvasRenderingContext2D
        | null;
      if (!ctx) {
        out.push(null);
        continue;
      }
      const image = ctx.getImageData(0, 0, width, height);
      out.push({ width, height, data: image.data, time });
    }
    return out;
  } finally {
    input.dispose();
  }
}
