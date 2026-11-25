// A project extension in one file: a `pulse` node that draws expanding rings.
//
// Listed in the project as "./ext/pulse.ts". It uses the same contract as
// Seam's bundled extensions; `canvasNode` writes the rasterizer for a node
// type that just wants to draw.

import { canvasNode, type SeamExtension } from "@seam/core";

const pulse = canvasNode({
  type: "pulse",
  // Declared fields are validated, and get rows in the Properties panel.
  fields: [
    { key: "color", type: "color", default: "#ffffff", label: "Colour", group: "Pulse" },
    { key: "rings", type: "number", min: 1, max: 12, step: 1, default: 3, label: "Rings", group: "Pulse" },
  ],
  editor: {
    color: "#8a3a4a",
    border: "#c45568",
    palette: { label: "Pulse", glyph: "◎", create: () => ({ type: "pulse", duration: 2 }) },
  },
  // A pure function of time: the same `t` always draws the same frame.
  draw(ctx, { t, width, height, node }) {
    const rings = typeof node.rings === "number" ? node.rings : 3;
    const color = typeof node.color === "string" ? node.color : "#ffffff";
    const radius = Math.min(width, height) / 2;
    ctx.strokeStyle = color;
    ctx.lineWidth = radius * 0.04;
    for (let i = 0; i < rings; i++) {
      // Each ring grows from the centre once a second, offset from the others.
      const phase = (t + i / rings) % 1;
      ctx.globalAlpha = 1 - phase;
      ctx.beginPath();
      ctx.arc(width / 2, height / 2, phase * (radius - ctx.lineWidth), 0, Math.PI * 2);
      ctx.stroke();
    }
  },
});

const extension: SeamExtension = { name: "pulse", nodes: [pulse] };
export default extension;
