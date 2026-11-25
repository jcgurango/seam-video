import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@seam/core";
import { createSeam } from "@seam/core";
import {
  bundleProjectExtensions,
  evaluateEditorExtension,
  hostModuleNames,
  loadProjectExtensions,
  projectExtensionEntries,
  provideHostModules,
  resolveExtensionEntry,
} from "../node.js";

const HOST = { "@seam/core": core as unknown as Record<string, unknown> };
let dir: string;
const file = (rel: string, text: string) => {
  const path = join(dir, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "seam-ext-"));
  file("project.seam", "{}");
  // A single TypeScript module using the host's core.
  file(
    "ext/dot.ts",
    `import { canvasNode, type SeamExtension } from "@seam/core";
     const dot = canvasNode({ type: "dot", fields: [{ key: "color", type: "color" }], draw(ctx, f) { ctx.fillRect(0, 0, f.width, f.height); } });
     const ext: SeamExtension = { name: "dot", nodes: [dot] };
     export default ext;`,
  );
  // A package folder: entry from package.json, a second file, an editor part.
  file("ext/pkg/package.json", JSON.stringify({ name: "pkg", exports: { ".": "./src/main.ts" } }));
  file("ext/pkg/src/util.ts", `export const NAME = "pkg-ext";`);
  file(
    "ext/pkg/src/main.ts",
    `import { NAME } from "./util.js";
     export default { name: NAME, fields: [{ key: "glow", nodes: "visual", type: "number", default: 0 }] };`,
  );
  file("ext/pkg/editor.ts", `import { useState } from "react"; export default { name: "pkg-ext", commands: [], hook: typeof useState };`);
  // Broken ones.
  file("ext/bad-syntax.ts", `export default {{{`);
  file("ext/missing-dep.ts", `import x from "not-installed-anywhere"; export default { name: "m", x };`);
  file("ext/not-an-extension.ts", `export const nothing = 1;`);
  mkdirSync(join(dir, "ext/empty"), { recursive: true });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const seamPath = () => join(dir, "project.seam");

describe("projectExtensionEntries", () => {
  it("reads the root list, and nothing when there is none", () => {
    expect(projectExtensionEntries({ extensions: ["./ext/a", "./b.ts"] })).toEqual(["./ext/a", "./b.ts"]);
    expect(projectExtensionEntries({ children: [] })).toEqual([]);
    expect(projectExtensionEntries(null)).toEqual([]);
  });
  it("refuses a malformed list instead of loading nothing", () => {
    expect(() => projectExtensionEntries({ extensions: "./ext/a" })).toThrow(/list of paths/);
    expect(() => projectExtensionEntries({ extensions: ["./a", 3] })).toThrow(/list of paths/);
  });
});

describe("resolveExtensionEntry", () => {
  it("takes a file as it is, and a folder through its package.json", () => {
    expect(resolveExtensionEntry(dir, "./ext/dot.ts")).toEqual({ entry: "./ext/dot.ts", main: join(dir, "ext/dot.ts") });
    expect(resolveExtensionEntry(dir, "./ext/pkg")).toEqual({
      entry: "./ext/pkg",
      main: join(dir, "ext/pkg/src/main.ts"),
      editor: join(dir, "ext/pkg/editor.ts"),
    });
  });
  it("says what is wrong", () => {
    expect(() => resolveExtensionEntry(dir, "./ext/nope")).toThrow(/not found/);
    expect(() => resolveExtensionEntry(dir, "./ext/empty")).toThrow(/no entry point/);
  });
});

describe("loadProjectExtensions (bundle + evaluate)", () => {
  it("loads extensions that work in a Seam instance, sharing the host's core", async () => {
    const [dot, pkg] = await loadProjectExtensions(seamPath(), ["./ext/dot.ts", "./ext/pkg"], HOST);
    expect(dot.name).toBe("dot");
    expect(pkg.name).toBe("pkg-ext"); // bundled across files
    const seam = createSeam([dot, pkg]);
    const doc = { type: "composition", children: [{ type: "dot", duration: 1, color: "red", glow: 2 }] };
    expect(seam.validate(doc).success).toBe(true);
    expect(createSeam().validate(doc).success).toBe(false);
    // `canvasNode` came from the host's core: the node type can draw.
    expect(typeof seam.nodeTypes.get("dot")!.rasterizer).toBe("function");
  });

  it("reports build errors, missing dependencies and non-extensions by entry", async () => {
    await expect(loadProjectExtensions(seamPath(), ["./ext/bad-syntax.ts"], HOST)).rejects.toThrow(
      /\.\/ext\/bad-syntax\.ts did not build/,
    );
    await expect(loadProjectExtensions(seamPath(), ["./ext/missing-dep.ts"], HOST)).rejects.toThrow(
      /not-installed-anywhere[\s\S]*npm install/,
    );
    await expect(loadProjectExtensions(seamPath(), ["./ext/not-an-extension.ts"], HOST)).rejects.toThrow(
      /must export a Seam extension/,
    );
  });
});

describe("bundleProjectExtensions (for a host that evaluates elsewhere)", () => {
  it("returns self-contained code, the editor part, and the files to watch", async () => {
    const editorHost = { ...HOST, react: { useState: () => 0 } };
    const [bundle] = await bundleProjectExtensions(
      seamPath(),
      ["./ext/pkg"],
      hostModuleNames(HOST),
      hostModuleNames(editorHost),
    );
    expect(bundle.code).not.toMatch(/from\s+["']/); // no imports left
    expect(bundle.inputs).toEqual(
      expect.arrayContaining([join(dir, "ext/pkg/src/main.ts"), join(dir, "ext/pkg/src/util.ts"), join(dir, "ext/pkg/editor.ts")]),
    );
    provideHostModules(editorHost);
    const editor = (await evaluateEditorExtension(bundle)) as unknown as { name: string; hook: string };
    expect(editor).toMatchObject({ name: "pkg-ext", hook: "function" }); // the host's react
  });

  it("skips editor parts for a host without an editor", async () => {
    const [bundle] = await bundleProjectExtensions(seamPath(), ["./ext/pkg"], hostModuleNames(HOST));
    expect(bundle.editorCode).toBeUndefined();
  });
});
