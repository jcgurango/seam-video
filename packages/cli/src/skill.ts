// The Claude Code skill for Seam: a short pointer that makes an agent reach
// for the `seam` CLI (and its `seam guide`) whenever a session touches a
// Seam project. The working reference itself stays in `seam guide`, which is
// versioned with the CLI; the skill only has to get the agent there.

import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const SKILL = `---
name: seam
description: Work on Seam Video projects (.seam files) with the seam CLI - read a cut, look at frames, write or change edits, and act on the running Seam editor. Use whenever the user mentions Seam, a .seam file, their video edit / cut / timeline / selects / captions in Seam, or asks to change something in the Seam editor.
---

# Seam

Seam is a video editor whose projects are JSON files (\`.seam\`). You work on
them with the \`seam\` command. Seam gives you primitives; the workflow
(selects passes, storyboards, contact sheets, review pages) is yours to build
around them.

## Start here

Run \`seam guide\` once at the start of the task and follow it. It is the
reference for the file format, the timing model and every command, and it
matches the installed version. Do not guess the format from memory.

## The loop

1. **Read.** \`seam outline <file>\` gives the cut as a table: each node's
   path, time span, source, tags and text.
2. **Look.** \`seam frames <file> -o <dir> --times …\` renders stills of the
   timeline as it will come out. Ask for every time you need in one call,
   then read the images.
3. **Change.** Pick the door by where the project is open:
   - **Open in the Seam editor** (check with \`seam editor status\`): act on
     the editor with \`seam editor get / set / select / seek\`. The user
     watches each change land and can undo it. Do not write to the file.
   - **Not open:** write a NEW \`.seam\` beside the original, then
     \`seam validate\` it.
4. **Check.** Validate, look at frames again (or
   \`seam editor screenshot\`), and tell the user what changed and where
   (node paths and times).

## Rules

- Paths (\`children.12\`) are positions. Re-read the outline after any insert,
  remove or reorder.
- Never overwrite the user's original \`.seam\` and never \`seam editor save\`
  unless they ask.
- A project may load its own extensions (code in the project folder). The
  commands say when they do. Read an extension's source before changing a
  field it owns.
- Show, don't only tell: \`seam editor seek\` and \`seam editor select\` put the
  user's eyes on what you are talking about.
`;

export function skillCommand(options: { install?: boolean; project?: boolean }) {
  if (!options.install) {
    process.stdout.write(SKILL);
    return;
  }
  const dir = options.project ? resolve(".claude", "skills", "seam") : join(homedir(), ".claude", "skills", "seam");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(file, SKILL);
  console.log(`Installed the Seam skill: ${file}`);
}
