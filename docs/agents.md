# Seam and AI agents

How a coding agent (Claude Code) works with Seam. Direction agreed with JC,
2026-11-29.

## Principle

**Seam is a tool an agent works with. Workflows are not built into Seam.**
Seam exposes primitives — read the cut, look at it, check a file, render —
and the agent builds whatever the task needs around them: selects passes,
contact sheets, storyboards, review pages. A storyboard is something the
agent lays out itself (an HTML / SVG artifact in Claude's UI) from frames
Seam renders; Seam has no storyboard format and no contact-sheet command.

## Step 1 (built): the read side, as CLI commands

| Command | Gives the agent |
|---|---|
| `seam guide` | A short working reference (the timing model, node types, the commands, conventions). Versioned with the CLI, so a session in any project folder can learn Seam by running it. Source: `packages/cli/src/guide.ts` |
| `seam outline <file> [--json] [--depth N]` | The cut as a table or JSON: every node with its path, timeline start / end, source and in / out, `metadata.tags` / `description`, text, plus a header (duration, canvas, counts by type and tag, project extensions). Scripts off, so rows are the nodes actually in the file |
| `seam frames <file> -o <dir> [--times … \| --every N \| --count N] [--from --to] [--width W] [--format] [--quality]` | Still frames of the timeline AS RENDERED (orientation, HDR conversion, colour stages, extension nodes, captions). One call for many times — starting the renderer is the cost. Prints a JSON index. Built on `renderFrames` in `@seam/renderer` (`frames.ts`) |
| `seam validate <file>` | JSON → project extensions → schema → compile → resolve, with readable errors and an exit code |

Conventions the guide teaches: footage notes live in `metadata`
(`tags: string[]`, `description: string`); a new cut is written as a NEW
`.seam` beside the original; validate before handing a file over.

Not needed from Seam for "put all my selects on the timeline with the tags
intact": that is a script the agent writes (the format is plain JSON).

## Later steps (not built)

1. **Acting on a running editor.** JC wants onward passes to happen in the
   live editor. Agreed shape: the editor exposes a LOCAL control endpoint
   (Electron main listens on loopback, a random port, with a token in a
   user-only file; requests are relayed to the window, which already has most
   of the API in the extension command context: document, selection, edit as
   one undo step, the player). The client is the CLI (`seam editor …`), taught
   by the guide / a skill. An MCP server can wrap the same endpoint later if a
   client without a shell needs it — it is packaging, not a different design.
2. **Tags visible in the editor** (on blocks, or a filter) — shelved by JC.
3. **Stable ids** on nodes, once an agent edits a cut in place over several
   passes (paths are positions and shift).
4. **A captions / transcript export command** (`toSrt` / `toVtt` exist as
   functions) and transcription from the CLI, for dialogue-driven cuts.
