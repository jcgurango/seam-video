// A project extension as a folder: listed in the project as "./ext/bars".
// Its entry point comes from package.json (`exports["."]`).

import { canvasNode, type SeamExtension } from "@seam/core";
import { easeOutCubic } from "./ease.js";

const bars = canvasNode({
  type: "bars",
  fields: [
    {
      // A structured value: validated with a schema built from core's Zod.
      key: "values", type: "custom", required: true,
      schema: (z) => z.array(z.number().nonnegative()).min(1),
    },
    { key: "color", type: "color", default: "#4a9eff", label: "Colour", group: "Bars" },
    {
      key: "grow", type: "number", min: 0.1, max: 10, default: 1, unit: "s",
      label: "Grow time", group: "Bars", hint: "Seconds each bar takes to rise.",
    },
  ],
  editor: { color: "#2f5f8a", border: "#4a9eff", blockLabel: () => "bars" },
  draw(ctx, { t, width, height, node }) {
    const values = (node.values as number[] | undefined) ?? [];
    const color = typeof node.color === "string" ? node.color : "#4a9eff";
    const grow = typeof node.grow === "number" ? node.grow : 1;
    const max = Math.max(...values, 1);
    const slot = width / values.length;
    ctx.fillStyle = color;
    values.forEach((value, i) => {
      // Bars rise one after another.
      const local = Math.min(1, Math.max(0, (t - i * 0.15) / grow));
      const h = (value / max) * height * easeOutCubic(local);
      ctx.fillRect(i * slot + slot * 0.15, height - h, slot * 0.7, h);
    });
  },
});

const extension: SeamExtension = { name: "bars", nodes: [bars] };
export default extension;
