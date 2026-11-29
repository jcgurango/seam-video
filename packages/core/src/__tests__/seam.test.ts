import { describe, it, expect } from "vitest";
import { createSeam } from "../seam.js";
import { canvasNode } from "../canvas-node.js";
import { loadNodeData, nodeDataRefs } from "../node-data.js";
import { sampleVector } from "../animation/keyframes.js";
import type { ColorStage, SeamExtension } from "../registry.js";
import type { Composition } from "../types.js";
import { resolveSpatial } from "../layout/resolve-spatial.js";
import { flattenResolved, walkResolved } from "../flatten.js";
import {
  asExtensionNode,
  extensionContentSpan,
  type ResolvedExtensionNode,
} from "../resolved-types.js";
import { stage as stageExt } from "./stageExtension.js";

describe("createSeam", () => {
  it("creates an instance with no extensions by default", () => {
    const seam = createSeam();
    expect(seam.extensions).toEqual([]);
    const r = seam.validate({ type: "composition", children: [] });
    expect(r.success).toBe(true);
  });

  it("keeps the extensions in registration order", () => {
    const seam = createSeam([{ name: "a" }, { name: "b" }]);
    expect(seam.extensions.map((e) => e.name)).toEqual(["a", "b"]);
  });

  it("rejects a duplicate extension name", () => {
    expect(() => createSeam([{ name: "a" }, { name: "a" }])).toThrow(/registered twice/);
  });

  it("rejects an extension whose required extension is not installed", () => {
    expect(() => createSeam([{ name: "a", requires: ["b"] }])).toThrow(/requires the "b" extension/);
    // Present in any order is fine.
    expect(createSeam([{ name: "a", requires: ["b"] }, { name: "b" }]).extensions).toHaveLength(2);
  });

  it("rejects an extension without a name", () => {
    expect(() => createSeam([{ name: "" }])).toThrow(/non-empty 'name'/);
  });

  it("validates, compiles and resolves through one instance", () => {
    const seam = createSeam();
    const parsed = seam.parseSeamFile(
      JSON.stringify({
        type: "composition",
        children: [{ type: "rect", duration: 2 }],
      }),
    );
    if (!parsed.success) throw new Error(parsed.errors.join(", "));
    const { doc, errors } = seam.compileSeamFile(parsed.data);
    expect(errors).toEqual([]);
    expect(seam.resolveComposition(doc).duration).toBe(2);
  });
});

// A stand-in extension: two fields on visual nodes and a one-slot stage.
const stage: ColorStage = {
  slots: 1,
  wgsl: "fn t_stage(rgb: vec3f, p: vec4f) -> vec3f { return rgb * p.x; }",
  entry: "t_stage",
  prepare(values, out) {
    out[0] = values.gain ?? 1;
  },
};
const gainExt: SeamExtension = {
  name: "gain",
  fields: [
    { key: "gain", nodes: "visual", type: "number", min: 0, max: 2, default: 1, animatable: true },
    { key: "bias", nodes: "visual", type: "number", default: 0 },
  ],
  colorStage: stage,
};

describe("extension fields", () => {
  const seam = createSeam([gainExt, stageExt]);
  const doc = (child: Record<string, unknown>) => ({ type: "composition", children: [child] });

  it("exposes the registered fields and stages", () => {
    expect(seam.fields.map((f) => [f.key, f.extension])).toEqual([
      ["gain", "gain"],
      ["bias", "gain"],
      ["mood", "stage"],
    ]);
    expect(seam.colorSlots).toBe(1);
    expect(seam.colorStages.map((s) => [s.entry, s.offset])).toEqual([["t_stage", 0]]);
    expect([...seam.nodeTypes.keys()]).toEqual(["cue", "tick", "stage"]);
  });

  it("accepts a contributed field on every visual node type", () => {
    const nodes: Record<string, unknown>[] = [
      { type: "clip", source: "a.mp4", in: 0, out: 1 },
      { type: "static", source: "a.png", duration: 1 },
      { type: "rect", duration: 1 },
      { type: "circle", duration: 1 },
      { type: "stage", source: "a.bin", duration: 1 },
      { type: "composition", children: [{ type: "rect", duration: 1 }] },
    ];
    for (const node of nodes) {
      const r = seam.validate(doc({ ...node, gain: 0.5 }));
      expect(r.success, String(node.type)).toBe(true);
    }
  });

  it("rejects it on non-visual nodes", () => {
    expect(seam.validate(doc({ type: "audio", source: "a.wav", in: 0, out: 1, gain: 1 })).success).toBe(false);
    expect(seam.validate(doc({ type: "data", data: 1, gain: 1 })).success).toBe(false);
  });

  it("enforces the range, and keyframes only where animatable", () => {
    expect(seam.validate(doc({ type: "rect", duration: 1, gain: 3 })).success).toBe(false);
    expect(seam.validate(doc({ type: "rect", duration: 1, gain: [[0, 0], [1, 2]] })).success).toBe(true);
    expect(seam.validate(doc({ type: "rect", duration: 1, gain: [[0, 0], [1, 3]] })).success).toBe(false);
    expect(seam.validate(doc({ type: "rect", duration: 1, bias: [[0, 0], [1, 1]] })).success).toBe(false);
    expect(seam.validate(doc({ type: "rect", duration: 1, bias: 0.25 })).success).toBe(true);
  });

  it("is a validation error on an instance without the extension", () => {
    const r = createSeam().validate(doc({ type: "rect", duration: 1, gain: 0.5 }));
    expect(r.success).toBe(false);
    if (!r.success) expect(r.errors.join(" ")).toMatch(/gain/);
  });

  it("rides through resolution as `ext`, authored values verbatim", () => {
    const kf = [[0, 0], [1, 2]];
    const t = seam.resolveComposition({
      type: "composition",
      children: [
        { type: "rect", duration: 1, gain: kf, bias: 0.25 },
        { type: "rect", duration: 1 },
        { type: "composition", gain: 0.5, children: [{ type: "rect", duration: 1 }] },
      ],
    } as unknown as Composition);
    expect((t.children[0] as { ext?: unknown }).ext).toEqual({ gain: kf, bias: 0.25 });
    expect((t.children[1] as { ext?: unknown }).ext).toBeUndefined();
    expect((t.children[2] as { ext?: unknown }).ext).toEqual({ gain: 0.5 });
  });

  it("rejects two extensions contributing the same field", () => {
    expect(() =>
      createSeam([gainExt, { name: "other", fields: [{ key: "gain", nodes: "visual", type: "number", default: 0 }] }]),
    ).toThrow(/already contributed by "gain"/);
  });

  it("rejects a field that collides with a core key", () => {
    expect(() =>
      createSeam([{ name: "bad", fields: [{ key: "opacity", nodes: "visual", type: "number", default: 1 }] }]),
    ).toThrow(/collides with a core field/);
  });

  it("rejects two stages sharing a WGSL entry name", () => {
    expect(() => createSeam([gainExt, { name: "other", colorStage: stage }])).toThrow(/already used by "gain"/);
  });

  it("gives each stage its own run of uniform slots", () => {
    const two = createSeam([
      gainExt,
      { name: "other", colorStage: { ...stage, entry: "o_stage", slots: 3 } },
    ]);
    expect(two.colorStages.map((s) => s.offset)).toEqual([0, 1]);
    expect(two.colorSlots).toBe(4);
  });
});

describe("extension node types", () => {
  const seam = createSeam([stageExt]);
  const doc = (child: Record<string, unknown>) => ({ type: "composition", children: [child] });
  const node = { type: "stage", source: "a.bin", duration: 4 };

  it("validates the node's own fields from their declarations", () => {
    expect(seam.validate(doc(node)).success).toBe(true);
    expect(seam.validate(doc({ ...node, level: [[0, 0], [4, 10]], mode: "b", tint: "red", gap: "50% + 4" })).success).toBe(true);
    // required, range, enum, strictness
    expect(seam.validate(doc({ type: "stage", duration: 4 })).success).toBe(false);
    expect(seam.validate(doc({ ...node, level: 11 })).success).toBe(false);
    expect(seam.validate(doc({ ...node, mode: "c" })).success).toBe(false);
    expect(seam.validate(doc({ ...node, mode: [[0, "a"]] })).success).toBe(false);
    expect(seam.validate(doc({ ...node, nope: 1 })).success).toBe(false);
    // structured field via the schema escape hatch
    expect(seam.validate(doc({ ...node, points: [[0, 0], [1, 1]] })).success).toBe(true);
    expect(seam.validate(doc({ ...node, points: [[0, 0]] })).success).toBe(false);
  });

  it("gets duration, the inner canvas, spatial / placement fields and children from core", () => {
    const full = {
      ...node,
      id: "s",
      start: 1,
      offset: 0.5,
      opacity: 0.5,
      rotation: 10,
      cornerRadius: "50%",
      contentWidth: 400,
      contentHeight: "50%",
      metadata: { a: 1 },
      children: [{ type: "rect", duration: 1 }],
    };
    const r = seam.validate(doc(full));
    expect(r.success, r.success ? "" : r.errors.join("\n")).toBe(true);
    expect(seam.validate(doc({ type: "stage", source: "a.bin" })).success).toBe(false);
  });

  it("is unknown without the extension", () => {
    const r = createSeam().validate(doc(node));
    expect(r.success).toBe(false);
  });

  it("resolves as a leaf for timing, with its fields verbatim and children in node-local time", () => {
    const level = [[0, 0], [4, 10]];
    const t = resolveSpatial(
      seam.resolveComposition({
        type: "composition",
        contentWidth: 1000,
        contentHeight: 500,
        children: [
          { type: "rect", duration: 2 },
          {
            ...node,
            level,
            contentWidth: 400,
            children: [
              { type: "rect", duration: 1, size: 10 },
              { type: "rect", duration: 9 },
            ],
          },
        ],
      } as unknown as Composition),
      1000,
      500,
    );
    const s = t.children[1] as unknown as ResolvedExtensionNode & { source: string; level: unknown };
    expect(asExtensionNode(t.children[0])).toBeNull();
    expect(asExtensionNode(t.children[1])).toBe(s);
    expect(s).toMatchObject({ type: "stage", extension: true, source: "a.bin", timelineStart: 2, timelineEnd: 6 });
    expect(s.level).toBe(level);
    // Children: node-local time, never extending the node.
    expect(s.children!.map((c) => [c.timelineStart, c.timelineEnd])).toEqual([[0, 1], [1, 10]]);
    expect(t.duration).toBe(6);
    // Inner canvas: authored width, default (100% of parent) height; children
    // lay out against it.
    expect(s.intrinsicWidth).toBe(400);
    expect(s.intrinsicHeight).toBe(500);
    expect((s.children![0] as { spatial?: unknown }).spatial).toEqual({ x: 195, y: 245, width: 10, height: 10 });
  });

  it("flattens to the node itself plus its children offset by its start", () => {
    const t = seam.resolveComposition({
      type: "composition",
      children: [
        { type: "rect", duration: 2 },
        { ...node, children: [{ type: "clip", source: "v.mp4", in: 0, out: 1, start: 1 }] },
      ],
    } as unknown as Composition);
    const flat = flattenResolved(t.children);
    expect(flat.map((l) => [l.type, l.timelineStart, l.timelineEnd])).toEqual([
      ["rect", 0, 2],
      ["stage", 2, 6],
      ["clip", 3, 4],
    ]);
  });

  it("rejects a core type name, a duplicate type and a field core already gives every node", () => {
    expect(() => createSeam([{ name: "x", nodes: [{ type: "clip" }] }])).toThrow(/is a core type/);
    expect(() => createSeam([stageExt, { name: "y", nodes: [{ type: "stage" }] }])).toThrow(/already contributed by "stage"/);
    expect(() =>
      createSeam([{ name: "z", nodes: [{ type: "thing", fields: [{ key: "opacity", type: "number" }] }] }]),
    ).toThrow(/collides with a field every node already has/);
    expect(() =>
      createSeam([{ name: "w", nodes: [{ type: "thing", createAnchors: () => null }] }]),
    ).toThrow(/createAnchors but no children/);
  });

  it("a visual field flagged `anchor` marks the node for per-frame layout", () => {
    const withPin = createSeam([
      stageExt,
      {
        name: "pinny",
        fields: [
          { key: "spot", nodes: "visual", type: "custom", anchor: true, schema: (z) => z.number() },
        ],
      },
    ]);
    const t = resolveSpatial(
      withPin.resolveComposition({
        type: "composition",
        children: [
          { ...node, children: [{ type: "rect", duration: 1, size: 10, spot: 3 }, { type: "rect", duration: 1, size: 10 }] },
        ],
      } as unknown as Composition),
      100,
      100,
    );
    const kids = (t.children[0] as unknown as ResolvedExtensionNode).children!;
    expect(kids[0]).toMatchObject({ anchored: true, ext: { spot: 3 } });
    // The authored spatial input survives on the anchored node (and is baked
    // away on the plain one), so the anchor can replace `translation` per frame.
    expect((kids[0] as { spatialInput?: unknown }).spatialInput).toBeDefined();
    expect((kids[1] as { spatialInput?: unknown }).spatialInput).toBeUndefined();
    expect((kids[1] as { anchored?: unknown }).anchored).toBeUndefined();
  });
});

describe("non-visual node types, span from children, composition-only fields", () => {
  const seam = createSeam([stageExt]);
  const doc = (child: Record<string, unknown>, root: Record<string, unknown> = {}) => ({
    type: "composition",
    ...root,
    children: [child],
  });
  const tick = (label: string, duration: number, extra: object = {}) => ({ type: "tick", label, duration, ...extra });

  it("a non-visual node takes placement and its own fields, but no spatial or visual-extension fields", () => {
    expect(seam.validate(doc(tick("a", 1, { id: "t", start: 2, offset: 0.5, metadata: {} }))).success).toBe(true);
    for (const bad of [{ opacity: 0.5 }, { size: 10 }, { contentWidth: 100 }, { rotation: 1 }]) {
      expect(seam.validate(doc(tick("a", 1, bad))).success, JSON.stringify(bad)).toBe(false);
    }
    // …including fields other extensions add to every VISUAL node.
    const withGain = createSeam([gainExt, stageExt]);
    expect(withGain.validate(doc({ type: "rect", duration: 1, gain: 1 })).success).toBe(true);
    expect(withGain.validate(doc(tick("a", 1, { gain: 1 }))).success).toBe(false);
  });

  it("a container may restrict the types of its children", () => {
    expect(seam.validate(doc({ type: "cue", children: [tick("a", 1), tick("b", 2)] })).success).toBe(true);
    expect(seam.validate(doc({ type: "cue", children: [{ type: "rect", duration: 1 }] })).success).toBe(false);
    expect(() =>
      createSeam([{ name: "x", nodes: [{ type: "box", children: ["nope"] }] }]),
    ).toThrow(/unknown type "nope"/);
  });

  it("span from children: duration is optional, defaults to the children's extent, and wins when authored", () => {
    expect(seam.validate(doc({ type: "cue" })).success).toBe(false);
    expect(seam.validate(doc({ type: "cue", duration: 3 })).success).toBe(true);
    const t = seam.resolveComposition({
      type: "composition",
      children: [
        { type: "rect", duration: 1 },
        { type: "cue", who: "jc", children: [tick("a", 1), tick("b", 2, { offset: 0.5 })] },
        { type: "cue", duration: 2, children: [tick("c", 5)] },
        { type: "rect", duration: 1 },
      ],
    } as unknown as Composition);
    const [, first, second, after] = t.children as unknown as ResolvedExtensionNode[];
    expect(first).toMatchObject({ type: "cue", extension: true, nonVisual: true, who: "jc", timelineStart: 1, timelineEnd: 4.5 });
    expect(first.children!.map((c) => [c.timelineStart, c.timelineEnd])).toEqual([[0, 1], [1.5, 3.5]]);
    // Authored duration is authoritative; children keep their own times.
    expect(second).toMatchObject({ timelineStart: 4.5, timelineEnd: 6.5 });
    expect(second.children![0]).toMatchObject({ timelineStart: 0, timelineEnd: 5 });
    expect(after).toMatchObject({ timelineStart: 6.5 });
    expect(() => createSeam([{ name: "x", nodes: [{ type: "box", span: "children" }] }])).toThrow(/has none/);
  });

  it("resolves with no spatial data, and the spatial pass leaves it alone", () => {
    const t = resolveSpatial(
      seam.resolveComposition(doc({ type: "cue", children: [tick("a", 1)] }) as unknown as Composition),
      100,
      100,
    );
    const cue = t.children[0] as unknown as ResolvedExtensionNode;
    for (const key of ["spatial", "spatialInput", "intrinsicWidth", "naturalWidth", "objectFit", "ext"]) {
      expect(key in cue, key).toBe(false);
      expect(key in cue.children![0], key).toBe(false);
    }
  });

  it("a non-visual type cannot draw, rasterize or anchor children", () => {
    expect(() => createSeam([{ name: "x", nodes: [{ type: "box", visual: false, draws: true }] }])).toThrow(/not visual/);
  });

  it("a composition-only field validates on compositions and the root, nowhere else", () => {
    expect(seam.validate(doc({ type: "composition", mood: "calm", children: [] }, { mood: "loud" })).success).toBe(true);
    expect(seam.validate(doc({ type: "rect", duration: 1, mood: "calm" })).success).toBe(false);
    expect(seam.validate(doc({ type: "stage", source: "a.bin", duration: 1, mood: "calm" })).success).toBe(false);
    expect(seam.validate(doc({ type: "composition", mood: "angry", children: [] })).success).toBe(false);
  });

  it("composition-only fields ride in `ext` on the resolved composition and on the root", () => {
    const t = seam.resolveComposition(
      doc({ type: "composition", mood: "calm", children: [{ type: "rect", duration: 1 }] }, { mood: "loud" }) as unknown as Composition,
    );
    expect(t.ext).toEqual({ mood: "loud" });
    expect((t.children[0] as { ext?: unknown }).ext).toEqual({ mood: "calm" });
  });

  it("a composition-only field may not collide with a composition key or a visual field", () => {
    expect(() =>
      createSeam([{ name: "x", fields: [{ key: "volume", nodes: "composition", type: "number" }] }]),
    ).toThrow(/collides with a field of "composition"/);
  });
});

describe("an extension node cut by a composition window", () => {
  const seam = createSeam([stageExt]);
  const inWindow = (window: object, node: object) =>
    seam.resolveComposition({
      type: "composition",
      children: [{ type: "composition", ...window, children: [node] }],
    } as unknown as Composition).children[0] as unknown as { children: ResolvedExtensionNode[] };

  const stageNode = {
    type: "stage",
    source: "a.bin",
    duration: 10,
    children: [
      { type: "rect", duration: 2 }, // 0–2
      { type: "rect", duration: 4 }, // 2–6
      { type: "rect", duration: 4 }, // 6–10
    ],
  };

  it("uncut: no window, content span is its own span", () => {
    const s = inWindow({}, stageNode).children[0];
    expect(s.window).toBeUndefined();
    expect(extensionContentSpan(s)).toEqual({ offset: 0, duration: 10 });
  });

  it("cut at the head: remembers where it starts on its own span, and crops + rebases its children", () => {
    const s = inWindow({ in: 3 }, stageNode).children[0];
    expect(s).toMatchObject({ timelineStart: 0, timelineEnd: 7 });
    // Content keeps running on the ORIGINAL 10 s span, 3 s in.
    expect(extensionContentSpan(s)).toEqual({ offset: 3, duration: 10 });
    // Children: the first is gone, the second is trimmed, all rebased.
    expect(s.children!.map((c) => [c.timelineStart, c.timelineEnd])).toEqual([[0, 3], [3, 7]]);
  });

  it("cut at the tail: full duration kept for percent keyframes, children cropped", () => {
    const s = inWindow({ out: 4 }, stageNode).children[0];
    expect(s).toMatchObject({ timelineStart: 0, timelineEnd: 4 });
    expect(extensionContentSpan(s)).toEqual({ offset: 0, duration: 10 });
    expect(s.children!.map((c) => [c.timelineStart, c.timelineEnd])).toEqual([[0, 2], [2, 4]]);
  });

  it("nested windows accumulate the offset", () => {
    const t = seam.resolveComposition({
      type: "composition",
      children: [
        { type: "composition", in: 1, children: [{ type: "composition", in: 2, children: [stageNode] }] },
      ],
    } as unknown as Composition);
    const inner = (t.children[0] as unknown as { children: { children: ResolvedExtensionNode[] }[] }).children[0];
    expect(extensionContentSpan(inner.children[0])).toEqual({ offset: 3, duration: 10 });
  });

  it("the crop at time 0 counts too", () => {
    const t = seam.resolveComposition({
      type: "composition",
      children: [{ ...stageNode, start: -4 }],
    } as unknown as Composition);
    const s = t.children[0] as unknown as ResolvedExtensionNode;
    expect(s).toMatchObject({ timelineStart: 0, timelineEnd: 6 });
    expect(extensionContentSpan(s)).toEqual({ offset: 4, duration: 10 });
  });
});

describe("walkResolved", () => {
  const seam = createSeam([stageExt]);

  it("visits every node with its span in the root's time, through speed, windows and extension containers", () => {
    const t = seam.resolveComposition({
      type: "composition",
      children: [
        { type: "rect", duration: 1 },
        {
          type: "composition",
          speed: 2,
          in: 2,
          children: [
            { type: "rect", duration: 4 }, // inner 0–4 → window 2.. → inner 0–2
            { type: "stage", source: "a.bin", duration: 4, children: [{ type: "rect", duration: 1, start: 1 }] },
          ],
        },
      ],
    } as unknown as Composition);
    const seen: [string, number, number][] = [];
    walkResolved(t.children, (node, at) => {
      seen.push([node.type, at.start, at.end]);
    });
    expect(seen).toEqual([
      ["rect", 0, 1],
      ["composition", 1, 4], // 6 inner seconds at 2×
      ["rect", 1, 2], // inner 0–2 at 2×
      ["stage", 2, 4], // inner 2–6 at 2×
      ["rect", 2.5, 3], // stage-local 1–2, at the composition's 2×
    ]);
  });

  it("returning false skips a subtree", () => {
    const t = seam.resolveComposition({
      type: "composition",
      children: [{ type: "composition", children: [{ type: "rect", duration: 1 }] }, { type: "rect", duration: 1 }],
    } as unknown as Composition);
    const seen: string[] = [];
    walkResolved(t.children, (node) => {
      seen.push(node.type);
      return node.type !== "composition";
    });
    expect(seen).toEqual(["composition", "rect"]);
  });

  it("unrolls a looping composition into the cycles it plays", () => {
    const t = seam.resolveComposition({
      type: "composition",
      children: [{ type: "composition", duration: 3, underflow: "loop", children: [{ type: "rect", duration: 1 }] }],
    } as unknown as Composition);
    const rects: [number, number][] = [];
    walkResolved(t.children, (node, at) => {
      if (node.type === "rect") rects.push([at.start, at.end]);
    });
    expect(rects).toEqual([[0, 1], [1, 2], [2, 3]]);
  });
});

describe("overlays", () => {
  it("registers in order and rejects a duplicate key", () => {
    const a = { name: "a", overlays: [{ key: "subs", active: () => true }] };
    const b = { name: "b", overlays: [{ key: "marks", active: () => false }] };
    expect(createSeam([a, b]).overlays.map((o) => [o.key, o.extension])).toEqual([
      ["subs", "a"],
      ["marks", "b"],
    ]);
    expect(() => createSeam([a, { name: "c", overlays: [{ key: "subs", active: () => true }] }])).toThrow(
      /already contributed by "a"/,
    );
  });
});

describe("canvasNode", () => {
  const doc = (child: Record<string, unknown>) => ({ type: "composition", children: [child] });
  const calls: Array<{ t: number; duration: number; progress: number; width: number; height: number }> = [];
  const dot = canvasNode({
    type: "dot",
    fields: [{ key: "color", type: "color" }],
    draw(_ctx, frame) {
      calls.push({ t: frame.t, duration: frame.duration, progress: frame.progress, width: frame.width, height: frame.height });
    },
  });
  const fakeCanvas = (width: number, height: number) => ({
    width,
    height,
    getContext: () => ({ save() {}, restore() {}, clearRect() {} }),
  });

  it("is a self-drawing leaf node type that validates like any other", () => {
    expect(dot.draws).toBe(true);
    expect(dot.children).toBeUndefined();
    const seam = createSeam([{ name: "dots", nodes: [dot] }]);
    expect(seam.validate(doc({ type: "dot", duration: 2, color: "red", size: "50%" })).success).toBe(true);
    expect(seam.validate(doc({ type: "dot", duration: 2, colour: "red" })).success).toBe(false);
  });

  it("keeps one canvas per node, resizes it, and hands draw the frame", () => {
    let created = 0;
    const raster = dot.rasterizer!({
      createCanvas: (w, h) => (created++, fakeCanvas(w, h)),
      openSource: async () => null,
      requestRepaint: () => {},
    });
    const node = { type: "dot", timelineStart: 3, timelineEnd: 7 };
    const a = raster.draw(node, 1, 200, 100)!;
    const b = raster.draw(node, 2, 400, 100)!;
    expect(a).toBe(b);
    expect(created).toBe(1);
    expect([b.width, b.height]).toEqual([400, 100]);
    expect(calls).toEqual([
      { t: 1, duration: 4, progress: 0.25, width: 200, height: 100 },
      { t: 2, duration: 4, progress: 0.5, width: 400, height: 100 },
    ]);
    // A node cut by a window still reports its full length.
    raster.draw({ type: "dot", timelineStart: 0, timelineEnd: 1, window: { offset: 2, duration: 8 } }, 2.5, 10, 10);
    expect(calls.at(-1)).toMatchObject({ duration: 8 });
  });
});

describe("project extensions — the root's list", () => {
  it("is a list of paths on a composition", () => {
    const seam = createSeam();
    expect(seam.validate({ type: "composition", extensions: ["./ext/chart", "./a.ts"], children: [] }).success).toBe(true);
    expect(seam.validate({ type: "composition", extensions: "./ext/chart", children: [] }).success).toBe(false);
    expect(seam.validate({ type: "composition", extensions: [""], children: [] }).success).toBe(false);
  });
});

describe("vector fields", () => {
  const IDENTITY = [1, 0, 0, 0, 1, 0];
  const ext: SeamExtension = {
    name: "matrix",
    fields: [{ key: "mix", nodes: "visual", type: "vector", length: 6, default: IDENTITY, animatable: true }],
  };
  const seam = createSeam([ext]);
  const doc = (mix: unknown) => ({ type: "composition", children: [{ type: "rect", duration: 2, mix }] });

  it("validates a list of exactly `length` numbers, plain or keyframed", () => {
    expect(seam.validate(doc(IDENTITY)).success).toBe(true);
    expect(seam.validate(doc([[0, IDENTITY], [2, [2, 0, 0, 0, 2, 0], "ease-in"]])).success).toBe(true);
    expect(seam.validate(doc([1, 0, 0])).success).toBe(false);
    expect(seam.validate(doc([1, 0, 0, 0, 1, "x"])).success).toBe(false);
    expect(seam.validate(doc([[0, [1, 2, 3]]])).success).toBe(false);
  });

  it("rides in `ext` and samples component by component", () => {
    const keyframes = [[0, IDENTITY], [2, [3, 0, 0, 0, 1, 4]]];
    const node = seam.resolveComposition(doc(keyframes) as unknown as Composition).children[0] as { ext?: { mix?: unknown } };
    expect(node.ext?.mix).toEqual(keyframes);
    expect(sampleVector(keyframes as never, 1, 2)).toEqual([2, 0, 0, 0, 1, 2]);
    expect(sampleVector(IDENTITY, 1, 2)).toBe(IDENTITY);
  });
});

describe("node data files and content-derived lengths", () => {
  // A stand-in: a `tape` node whose file says how long it is.
  const tape: SeamExtension = {
    name: "tape",
    nodes: [
      {
        type: "tape",
        draws: true,
        data: { field: "source", parse: (text) => JSON.parse(text) },
        fields: [
          { key: "source", type: "string", source: true, required: true },
          { key: "skip", type: "number", min: 0 },
        ],
        naturalDuration: (node, data) =>
          data ? (data as { seconds: number }).seconds - ((node.skip as number | undefined) ?? 0) : undefined,
      },
    ],
  };
  const doc = (node: object) => ({ type: "composition", children: [{ type: "tape", source: "a.json", ...node }, { type: "rect", duration: 1 }] });
  const span = (seam: ReturnType<typeof createSeam>, node: object) => {
    const [a, b] = seam.resolveComposition(doc(node) as unknown as Composition).children;
    return { end: a.timelineEnd, next: b.timelineStart, data: (a as { data?: unknown }).data };
  };

  it("makes `duration` optional, and takes the length from the loaded file", async () => {
    const seam = createSeam([tape]);
    expect(seam.validate(doc({})).success).toBe(true);
    // Not loaded yet: no length, no data.
    expect(span(seam, {})).toEqual({ end: 0, next: 0, data: undefined });

    const read: string[] = [];
    const result = await loadNodeData(seam, doc({}), async (source) => {
      read.push(source);
      return JSON.stringify({ seconds: 5 });
    });
    expect(result).toEqual({ loaded: 1, errors: [] });
    expect(span(seam, {})).toEqual({ end: 5, next: 5, data: { seconds: 5 } });
    expect(span(seam, { skip: 2 }).end).toBe(3);
    // An authored duration wins; the data still rides along.
    expect(span(seam, { duration: 8 })).toEqual({ end: 8, next: 8, data: { seconds: 5 } });
    // Already held: not read again, unless asked.
    await loadNodeData(seam, doc({}), async () => "{}");
    expect(read).toEqual(["a.json"]);
  });

  it("reports a file that cannot be read or parsed without throwing", async () => {
    const seam = createSeam([tape]);
    const result = await loadNodeData(seam, doc({}), async () => "not json");
    expect(result.loaded).toBe(0);
    expect(result.errors[0]).toMatch(/^tape a\.json: /);
    expect(nodeDataRefs(seam, { type: "composition", bin: [{ id: "b", children: [{ type: "tape", source: "x.json" }] }] })).toEqual([
      { type: "tape", source: "x.json" },
    ]);
  });
});
