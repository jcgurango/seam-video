import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_CANVAS_HEIGHT, DEFAULT_CANVAS_WIDTH, resolveSpatial } from "@seam/core";
import { seamFor } from "../seam.js";

/**
 * Check a `.seam` the way a render would, without rendering: it must be
 * JSON, load its project extensions, validate against the schema, compile
 * (bins, macros, scripts) and resolve (anchors, runs, layout). Prints what is
 * wrong and exits 1, or a one-line summary and exits 0.
 */
export async function validateCommand(file: string) {
  const filePath = resolve(file);
  const fail = (title: string, problems: string[]): never => {
    console.error(`${filePath}: ${title}`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  };

  let json = "";
  try {
    json = readFileSync(filePath, "utf-8");
  } catch (err) {
    fail("cannot be read", [err instanceof Error ? err.message : String(err)]);
  }
  try {
    JSON.parse(json);
  } catch (err) {
    fail("is not valid JSON", [err instanceof Error ? err.message : String(err)]);
  }

  let seam: Awaited<ReturnType<typeof seamFor>>;
  try {
    seam = await seamFor(filePath);
  } catch (err) {
    return fail("its project extensions did not load", [err instanceof Error ? err.message : String(err)]);
  }

  const parsed = seam.parseSeamFile(json);
  if (!parsed.success) return fail("does not validate", parsed.errors);

  const compiled = seam.compileSeamFile(parsed.data);
  if (compiled.errors.length > 0) {
    return fail("does not compile", compiled.errors.map((e) => `${e.source}: ${e.message}`));
  }

  try {
    const temporal = seam.resolveComposition(compiled.doc);
    const timeline = resolveSpatial(
      temporal,
      (temporal.contentWidth as number | undefined) ?? DEFAULT_CANVAS_WIDTH,
      (temporal.contentHeight as number | undefined) ?? DEFAULT_CANVAS_HEIGHT,
    );
    console.log(
      `${filePath}: ok — ${timeline.children.length} top-level nodes, ${timeline.duration.toFixed(2)}s, ${timeline.width}×${timeline.height}`,
    );
  } catch (err) {
    fail("does not resolve", [err instanceof Error ? err.message : String(err)]);
  }
}
