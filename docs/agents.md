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

## Step 2 (built 2026-11-29): acting on a running editor

**The endpoint.** The Electron editor's main process
(`packages/editor/src/main/agentBridge.ts`) listens on loopback, on a port
the OS picks, guarded by a random token; both go in
`~/.seam/editors/<pid>.json` (user-only), removed on quit. One call per
request: `POST /rpc { method, params }` → `{ result }` or `{ error }`.
Requests carrying an `Origin` (a web page) or a wrong token get 403. Calls are
relayed over IPC (`agent-request` / `agent-response`) to the window, where
`AgentBridge.tsx` (mounted inside `<Timeline>`; `Platform.agent`, desktop
only) answers from the editor's own state. `screenshot` is answered by the
main process (`capturePage`, with background throttling lifted for the
capture — a covered window otherwise returns a stale picture).

**The client** is the CLI (`packages/cli/src/commands/editor.ts`): it finds
running editors from those files (dead ones are cleaned up), and picks the
only one, or the one with `--file <path.seam>` open.

| Verb | Does |
|---|---|
| `seam editor status` | Open file, playhead, duration, playing, selection, problems shown |
| `seam editor outline [--json] [--depth N]` | `seam outline` of the LIVE document (unsaved edits included) |
| `seam editor get [path] [-o file]` | The live document, or the node at a path |
| `seam editor set <path> <json \| @file \| ->` | Replace that node (`.` = the whole document). Validated AND resolved first — refused with the reasons, nothing changed, otherwise ONE undo step. `--select` selects it |
| `seam editor select [paths…]` / `seek <s>` / `play` / `pause` | Selection and transport |
| `seam editor undo` / `redo` / `save` | `save` refuses on a never-saved document |
| `seam editor open <file>` | Open another `.seam` (no unsaved-changes guard) |
| `seam editor screenshot [-o file.png]` | The editor window as it is now |

Deliberately small: structural edits (insert / remove / reorder) are a
`get` → change → `set` of the container or the document. No MCP server; it
would only wrap this endpoint.

**The skill.** `seam skill` prints a Claude Code skill (`packages/cli/src/skill.ts`),
`seam skill --install` writes it to `~/.claude/skills/seam/SKILL.md`
(`--project` → `./.claude/skills/…`). It is a pointer, not a reference: it
makes an agent reach for `seam guide` (which gained a "The running editor"
section) and states the loop and the rules (act on the editor when the
project is open there; never save or overwrite unasked).

## Later steps (not built)

1. **An editor that notices outside file changes** (today: agents must go
   through the endpoint when the project is open).
2. **Tags visible in the editor** (on blocks, or a filter) — shelved by JC.
3. **Stable ids** on nodes, once an agent edits a cut in place over several
   passes (paths are positions and shift).
4. **A captions / transcript export command** (`toSrt` / `toVtt` exist as
   functions) and transcription from the CLI, for dialogue-driven cuts.
