import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve as resolvePath } from "node:path";
import * as core from "@seam/core";
import { createSeam, loadNodeData, type Seam, type SeamExtension } from "@seam/core";
import { loadProjectExtensions, projectExtensionEntries } from "@seam/extension-loader/node";
import { adjustments } from "@seam/extension-adjustments";
// The render entry: Captions WITH its overlay renderer.
import { captions } from "@seam/extension-captions/render";
// The render entry: the Map extension WITH its rasterizer (this host draws).
import { map } from "@seam/extension-map/render";
// The render entry: Text WITH its rasterizer.
import { text } from "@seam/extension-text/render";

/** The extensions this installation bundles. */
const BUNDLED: SeamExtension[] = [adjustments, map, text, captions];

/** The CLI's Seam instance for a document with no extensions of its own:
 *  core plus the bundled set. */
export const seam = createSeam(BUNDLED);

/**
 * The Seam instance for one `.seam` file: the bundled set plus the PROJECT
 * EXTENSIONS the document lists (`"extensions": ["./ext/chart"]`), bundled
 * from the project's folder and loaded here. Every command validates /
 * compiles / resolves / renders a file through the instance this returns.
 *
 * Loading a project extension runs that project's code. The CLI says so on
 * stderr (once per file) and goes ahead: running a command on a project is
 * the decision to run it.
 */
export async function seamFor(seamPath: string): Promise<Seam> {
  let doc: unknown;
  let entries: string[];
  try {
    doc = JSON.parse(readFileSync(seamPath, "utf-8"));
    entries = projectExtensionEntries(doc);
  } catch (err) {
    // Unreadable / invalid JSON: let the command report it through validation.
    if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === "ENOENT") return seam;
    throw err;
  }
  if (entries.length === 0) return seam;
  console.error(`seam: loading project extensions (this runs the project's code): ${entries.join(", ")}`);
  const project = await loadProjectExtensions(seamPath, entries, {
    "@seam/core": core as unknown as Record<string, unknown>,
  });
  const instance = createSeam([...BUNDLED, ...project]);
  // Data files the document's nodes need loaded (a drawing's strokes),
  // relative to the .seam like any source.
  const base = dirname(resolvePath(seamPath));
  const { errors } = await loadNodeData(instance, doc, async (source) =>
    readFile(isAbsolute(source) ? source : resolvePath(base, source), "utf-8"),
  );
  for (const problem of errors) console.error(`seam: could not load ${problem}`);
  return instance;
}
