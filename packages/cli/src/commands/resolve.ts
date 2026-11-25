import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_CANVAS_HEIGHT,
  DEFAULT_CANVAS_WIDTH,
  resolveSpatial,
} from "@seam/core";
import { createInnerMeasurer } from "@seam/renderer";
import { dirname } from "node:path";
import { seam as bundledSeam, seamFor } from "../seam.js";

// Rebound per file by the command: a document may bring project extensions.
let seam = bundledSeam;
let { parseSeamFile, compileSeamFile, resolveComposition } = seam;

export interface ResolveOptions {
  output?: string;
  width?: string;
  height?: string;
  spatial?: boolean;
  pretty?: boolean;
}

export async function resolveCommand(file: string, options: ResolveOptions) {
  const filePath = resolve(file);
  const width = options.width
    ? parseInt(options.width, 10)
    : DEFAULT_CANVAS_WIDTH;
  const height = options.height
    ? parseInt(options.height, 10)
    : DEFAULT_CANVAS_HEIGHT;
  const applySpatial = options.spatial !== false;

  seam = await seamFor(filePath);
  ({ parseSeamFile, compileSeamFile, resolveComposition } = seam);
  const json = readFileSync(filePath, "utf-8");
  const result = parseSeamFile(json);
  if (!result.success) {
    console.error("Validation errors:");
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  const { doc: compiled, errors: compileErrors } = compileSeamFile(result.data);
  if (compileErrors.length > 0) {
    console.error("Compile errors:");
    for (const err of compileErrors) {
      console.error(`  - ${err.source}: ${err.message}`);
    }
    process.exit(1);
  }
  const temporal = resolveComposition(compiled);
  // Nodes that are as big as what they draw (text with `wrap: false`) get
  // their real rect: this host can measure them.
  const measurer = createInnerMeasurer(seam, dirname(filePath));
  const timeline = applySpatial
    ? resolveSpatial(temporal, width, height, { measure: measurer.measure })
    : temporal;
  await measurer.dispose();

  const out = options.pretty !== false
    ? JSON.stringify(timeline, null, 2)
    : JSON.stringify(timeline);

  if (options.output) {
    writeFileSync(resolve(options.output), out);
  } else {
    process.stdout.write(out + "\n");
  }
}
