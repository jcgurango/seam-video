// `canvasNode` — the shortest way to a node type that draws itself.
//
// A self-drawing node type needs a rasterizer: a canvas per node, created
// through the host, resized when the inner canvas changes, redrawn per frame.
// That bookkeeping is the same for every "just let me draw" node, so this
// writes it once. Give it a `draw(ctx, frame)` and you have a `NodeTypeDef`.
//
// `draw` must be a PURE FUNCTION OF TIME: the editor scrubs backwards and
// jumps around, and the renderer may draw frames in any order, so frame N
// has to come out the same whether or not frame N-1 was drawn. No animation
// loop, no accumulated state, no unseeded randomness.

import type {
  CanvasLike,
  ExtensionNodeView,
  NodeRasterizer,
  NodeTypeDef,
  RasterHost,
} from "./registry.js";
import { extensionContentSpan } from "./resolved-types.js";

/** What `draw` is handed for one frame. */
export interface CanvasFrame {
  /** Seconds since the node's own start (runs on its full span even when a
   *  composition window cut into the node). */
  readonly t: number;
  /** The node's full length in seconds. */
  readonly duration: number;
  /** `t / duration`, 0..1. */
  readonly progress: number;
  /** The node's inner canvas this frame, in px. */
  readonly width: number;
  readonly height: number;
  /** The resolved node: its own fields sit flat on it, authored values
   *  verbatim (sample keyframed ones with core's samplers). */
  readonly node: ExtensionNodeView;
}

export interface CanvasNodeOptions
  extends Omit<NodeTypeDef, "draws" | "rasterizer" | "visual" | "createAnchors" | "span"> {
  // `children` may be given: the node then holds child nodes (placed in its
  // own time, like any container's) that `draw` can read off `frame.node`
  // — resolved, so each carries `timelineStart` / `timelineEnd`.
  /** Draw the frame. The context is a standard 2D canvas context, cleared
   *  (transparent) before every call and saved / restored around it. */
  draw(ctx: CanvasRenderingContext2D, frame: CanvasFrame): void;
}

/** A node type that draws itself with a 2D canvas, from one function. */
export function canvasNode(options: CanvasNodeOptions): NodeTypeDef {
  const { draw, ...def } = options;
  const rasterizer = (host: RasterHost): NodeRasterizer => {
    let canvases = new WeakMap<ExtensionNodeView, CanvasLike>();
    return {
      draw(node, drawTime, width, height): CanvasLike | null {
        const W = Math.max(1, Math.round(width));
        const H = Math.max(1, Math.round(height));
        let canvas = canvases.get(node);
        if (!canvas) {
          canvas = host.createCanvas(W, H);
          canvases.set(node, canvas);
        } else if (canvas.width !== W || canvas.height !== H) {
          canvas.width = W;
          canvas.height = H;
        }
        const ctx = canvas.getContext("2d") as CanvasRenderingContext2D | null;
        if (!ctx) return null;
        const duration = extensionContentSpan(node).duration;
        const t = Math.max(0, drawTime);
        ctx.save();
        ctx.clearRect(0, 0, W, H);
        try {
          draw(ctx, {
            t,
            duration,
            progress: duration > 0 ? Math.min(1, t / duration) : 0,
            width: W,
            height: H,
            node,
          });
        } finally {
          ctx.restore();
        }
        return canvas;
      },
      clear(): void {
        canvases = new WeakMap();
      },
      dispose(): void {
        canvases = new WeakMap();
      },
    };
  };
  return { ...def, draws: true, rasterizer };
}
