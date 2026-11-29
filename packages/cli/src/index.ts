#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { dirname, resolve as resolvePath } from "node:path";
import { existsSync } from "node:fs";
import { Command } from "commander";
import { DEFAULT_CANVAS_HEIGHT, DEFAULT_CANVAS_WIDTH } from "@seam/core";
import { renderCommand } from "./commands/render.js";
import { resolveCommand } from "./commands/resolve.js";
import { flatCommand } from "./commands/flat.js";
import { distillCommand } from "./commands/distill.js";

// In the published CLI, @seam/renderer is bundled into this file, so its
// source-relative font lookups no longer resolve. The build vendors the
// renderer's `fonts/` next to this bundle; point the renderer at them. In dev (tsx from source) there are no sibling assets, so we leave
// the env unset and the renderer falls back to its own package-relative paths.
const selfDir = dirname(fileURLToPath(import.meta.url));
if (!process.env.SEAM_RENDERER_ASSETS && existsSync(resolvePath(selfDir, "fonts"))) {
  process.env.SEAM_RENDERER_ASSETS = selfDir;
}

import { outlineCommand } from "./commands/outline.js";
import { framesCommand } from "./commands/frames.js";
import { validateCommand } from "./commands/validate.js";
import { GUIDE } from "./guide.js";

const program = new Command();

program
  .name("seam")
  .description("Seam Video - flowing video editing tool")
  .version("0.1.0");

program
  .command("render <file>")
  .description("Render a .seam file to mp4")
  .option("-o, --output <path>", "Output file path")
  .option("--fps <number>", "Frames per second", "30")
  .option("--width <number>", "Output width in pixels")
  .option("--height <number>", "Output height in pixels")
  .option(
    "--quality <preset>",
    "Encode quality tier (video + audio): very-low | low | medium | high | very-high. Subjective tier — actual bitrate scales with resolution × fps.",
    "high",
  )
  .option(
    "--proxy <ORIGINAL:REPLACEMENT>",
    "Swap a source path before rendering: any node whose `source` exactly equals ORIGINAL renders REPLACEMENT instead. Matched verbatim (no path resolution); split on the first ':'. Repeatable.",
    (val: string, acc: string[]) => {
      acc.push(val);
      return acc;
    },
    [] as string[],
  )
  .option(
    "--agc [lufs]",
    "Automatic gain control on the final mix: ride uneven levels toward a loudness target, normalise the integrated loudness onto it exactly, and true-peak limit at -1 dBTP. Default target -14 LUFS (what Instagram Reels / YouTube Shorts / TikTok normalise to); pass a number to target something else as --agc=-16 (the '=' form, since a bare -16 reads as a flag).",
  )
  .action(renderCommand);

program
  .command("resolve <file>")
  .description("Print the resolved timeline JSON for a .seam file")
  .option("-o, --output <path>", "Write to file instead of stdout")
  .option(
    "--width <number>",
    "Canvas width in pixels",
    String(DEFAULT_CANVAS_WIDTH),
  )
  .option(
    "--height <number>",
    "Canvas height in pixels",
    String(DEFAULT_CANVAS_HEIGHT),
  )
  .option("--no-spatial", "Skip spatial resolution (temporal layout only)")
  .option("--no-pretty", "Emit minified JSON")
  .action(resolveCommand);

program
  .command("flat <file>")
  .description(
    "List every source-bearing node (clip/audio/static) as a JSON array of {type, source, in, out, start, end}, with start/end in absolute seconds from the beginning of the composition",
  )
  .option("-o, --output <path>", "Write to file instead of stdout")
  .option("--no-pretty", "Emit minified JSON")
  .action(flatCommand);

program
  .command("distill <file>")
  .description(
    "Losslessly trim every clip's source down to the keyframe-snapped window the render can actually reach — composition in/out windows included — writing the trimmed media to a folder and a rewritten .seam pointing at it (packet copy, no re-encode). Compiles first (macros/bins/scripts baked), so this is a destructive finalization step. Audio/static/map sources (and clips inside maps) stay untouched.",
  )
  .option(
    "-o, --output <path>",
    "Output .seam path (default: <input>-distilled.seam next to the input)",
  )
  .option(
    "-d, --media-dir <path>",
    "Folder for trimmed media (default: distilled-media next to the output .seam)",
  )
  .action(distillCommand);

program
  .command("outline <file>")
  .description(
    "Print the cut as a compact table: every node with its timeline start/end, source and in/out, tags, description and text. The place to start when reading a project.",
  )
  .option("--json", "Emit JSON (header + rows) instead of the table")
  .option("--depth <n>", "How many levels of nested compositions to list (default 2)")
  .action(outlineCommand);

program
  .command("frames <file>")
  .description(
    "Render still frames of the timeline — what the final video shows at those moments — as image files, and print a JSON index of them. Ask for every time you need in one call.",
  )
  .option("-o, --output <dir>", "Folder for the images (default: <file>-frames beside the .seam)")
  .option("--times <list>", 'Exact times in seconds, comma-separated: "1.5,12,40.2"')
  .option("--every <seconds>", "One frame every N seconds (within --from / --to)")
  .option("--count <n>", "N evenly spaced frames (within --from / --to). Default 12")
  .option("--from <seconds>", "Start of the range for --every / --count")
  .option("--to <seconds>", "End of the range for --every / --count")
  .option("--width <px>", "Output width; the height follows the aspect ratio (default: full size)")
  .option("--format <jpg|png>", "Image format", "jpg")
  .option("--quality <1-100>", "JPEG quality", "82")
  .action(framesCommand);

program
  .command("validate <file>")
  .description(
    "Check a .seam the way a render would, without rendering: JSON, project extensions, schema, compile and resolve. Exits 1 with the problems, or 0 with a one-line summary.",
  )
  .action(validateCommand);

program
  .command("guide")
  .description("Print a working reference for driving Seam from the command line (written for AI agents)")
  .action(() => {
    process.stdout.write(GUIDE);
  });

// parseAsync (not parse) so async command actions are awaited and their
// rejections surface here with full detail, rather than becoming an unhandled
// promise rejection that crashes with no context.
program.parseAsync(process.argv).catch((err) => {
  console.error("\nseam: command failed");
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
