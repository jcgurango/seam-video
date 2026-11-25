# A project with its own extensions

`demo.seam` lists two extensions that live in this folder:

```json
"extensions": ["./ext/pulse.ts", "./ext/bars"]
```

Open it in the desktop editor, play it in the preview app, or render it:

```
npx tsx packages/cli/src/index.ts render examples/project-extension/demo.seam
```

There is no build step. Seam bundles each entry when the project opens, and
the editor and preview reload it when you save one of its files.

## What a project extension is

The same thing as one of Seam's bundled extensions (Text, Captions, Map): an
object that declares fields and node types. It just lives beside the project
instead of inside the installation. One that proves useful everywhere can
move into the bundled set unchanged.

An entry in `extensions` is a path relative to the `.seam`:

| Entry | Is |
|---|---|
| `"./ext/pulse.ts"` | One module, TypeScript or JavaScript. |
| `"./ext/bars"` | A folder that is a package of its own. Its entry point is `package.json` `exports["."]` (or `module` / `main`), else `index.ts`. Dependencies come from **its own** `node_modules` (`npm install` inside the folder). An editor part, if it has one, is `exports["./editor"]` or `editor.tsx`. |

The module's default export is the extension:

```ts
import { canvasNode, type SeamExtension } from "@seam/core";

const pulse = canvasNode({
  type: "pulse",
  fields: [{ key: "color", type: "color", default: "#fff", label: "Colour", group: "Pulse" }],
  draw(ctx, { t, width, height, node }) {
    // draw the frame at time t
  },
});

export default { name: "pulse", nodes: [pulse] } satisfies SeamExtension;
```

`@seam/core` is provided by Seam (the extension shares the host's copy; it is
never bundled). In an editor part, `react` is provided the same way.

## The one rule: draw is a function of time

The editor scrubs backwards and jumps around, and the renderer may ask for
any frame. Frame 300 must look the same whether or not frame 299 was drawn:

- no animation loop, no `requestAnimationFrame`, no timers;
- no state carried from one call to the next;
- no `Math.random()` without a seed derived from your inputs.

Everything that changes should be computed from `t` (seconds since the node
started), `duration` or `progress` (0–1).

## What `canvasNode` gives you

A node type that draws itself with a standard 2D canvas context. The node is
then an ordinary Seam node: it has `duration`, `start` / `offset`, an inner
canvas (`contentWidth` / `contentHeight`, default: the parent's size) that
your `draw` fills, and it is placed, fitted, rotated, faded and anchored like
anything else.

- Declared **fields** are validated and get rows in the Properties panel
  (number, string, enum, color, boolean, length). A `custom` field takes a
  schema for structured values (`bars` uses one for its `values`).
- A keyframeable field (`animatable: true`) arrives as authored — a value or
  keyframes. Sample it with core's samplers: `sampleNumber(node.size, t, duration)`.
- `editor.palette` adds a tile to the editor's New panel; `editor.color` /
  `border` / `blockLabel` style the timeline block.

For anything `canvasNode` does not cover, write the node type's `rasterizer`
directly — see `docs/extensions.md`, "Extension contract".

## When something goes wrong

- A build error (syntax, a missing dependency) is shown with the file and
  line. In the editor the last working version keeps running until you fix it.
- A `draw` that throws leaves that node undrawn and reports the error; the
  rest of the frame is unaffected. A render fails with the node type and time.

## Trust

A project extension is code that runs on your computer when the project
opens. The editor asks the first time a project wants to load one, and
remembers the answer for that project. The CLI and the preview app run it
without asking (running them on a project is the decision), and say so.
