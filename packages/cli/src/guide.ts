// `seam guide` — a working reference for an agent (or a person) driving Seam
// from the command line. Kept short on purpose: it is read at the start of a
// session. The full format reference is FILE-FORMAT.md in the Seam repo.

export const GUIDE = `# Seam for agents

Seam is a video editor whose projects are plain JSON files (\`.seam\`). You
work with a project by reading and writing that file and by running the
\`seam\` commands below. Seam is the tool; the workflow (selects, storyboards,
contact sheets, review pages) is yours to build around it.

## Commands

    seam outline <file> [--json] [--depth N]   the cut as a table: every node with its timeline
                                               times, source, in/out, tags, description, text
    seam frames <file> -o <dir> [times]        still frames of the timeline, as it will render
        --times "1.5,12,40.2"                    exactly these seconds
        --every 2 [--from 10 --to 60]            one every N seconds
        --count 12 [--from --to]                 N evenly spaced (the default)
        --width 480  --format jpg|png  --quality 82
                                               prints a JSON index: { duration, width, height, frames: [{ time, file }] }
    seam validate <file>                       check a file you wrote: JSON, schema, compile, resolve
    seam render <file> [-o out.mp4]            the final video
    seam resolve <file>                        the fully resolved timeline as JSON (large)
    seam flat <file>                           every media leaf with absolute start/end
    seam editor <verb>                         act on the RUNNING editor (see "The running editor")
    seam guide                                 this text

Start with \`seam outline\`. Use its times to decide which frames are worth
looking at, then ask for all of them in ONE \`seam frames\` call (starting the
renderer is the slow part; extra frames are cheap). Frames show what the video
shows: orientation, colour corrections, captions and extension nodes included.
Keep \`--width\` small (320–640) when you only need to recognise a shot.

Always run \`seam validate\` on a file you wrote before telling anyone it is
ready.

## The format in one page

A project is one composition:

    { "type": "composition", "contentWidth": 1080, "contentHeight": 1920, "children": [ ... ] }

**Time comes from order, not timecodes.** \`children\` is ONE array. A node with
no \`start\` plays right after the node before it (it continues the "run").
A node with a \`start\` begins a new run:

    "start": 12.5        absolute seconds in this composition
    "start": "a"         when sibling with "id": "a" starts
    "start": "a@50%"     halfway through sibling a
    "start": "a@10"      at SOURCE second 10 of clip a (follows the footage if a is retimed)

\`offset\` shifts a node: on a run member it is the gap after the previous node
(negative = overlap with a crossfade); on a run head it is a plain shift.
Array order is also stacking order: later = on top. So an overlay (a title, a
caption) needs a \`start\` — without one it would play AFTER the previous node.
A composition is as long as its last-ending child.

Deleting or reordering nodes just moves everything after them; there is
nothing to re-time by hand.

**Node types**

    clip         video: { "type": "clip", "source": "IMG_1.MOV", "in": 3.2, "out": 7.5 }
                 in/out are SOURCE seconds. Also: speed, duration, volume, orientation (0/90/180/270).
                 out < in plays backwards.
    audio        like clip, no picture
    static       an image (or a frozen video frame): source, duration
    text         { "type": "text", "text": "Hello", "duration": 3, "fontSize": 64, "color": "white" }
    rect/circle  shapes: duration, fill, size
    composition  a nested timeline with its own children; has in/out (a window on its inner time),
                 speed, volume. Use it to group, crop in time, or apply something to several nodes.
    caption      what is said and when; its children are "word" nodes. Shown automatically.
    data         carries JSON, draws nothing
    map          a map with a camera (pmtiles source)

Every visual node also takes placement (\`origin\`, \`translation\`, \`size\`,
\`rotation\`, \`opacity\`, \`fitSelf\`) and colour adjustments (\`brightness\`,
\`contrast\`, \`saturation\`, \`gamma\`, \`temperature\`, \`tint\`). Most numeric
fields accept keyframes: \`[[0, 1], ["100%", 0, "ease-out"]]\`.

**Notes that travel with a node** go in \`metadata\`, a free-form object the
renderer ignores. The convention for footage:

    "metadata": { "tags": ["SUBJECT", "BUDDY"], "description": "Slow push-in, steady. Green cast." }

\`seam outline\` shows \`tags\` and \`description\` and counts the tags.

**Sources** are paths relative to the \`.seam\` file (or absolute, or http).

**Unknown fields are errors.** The schema is strict: a misspelt key or a field
from a missing extension fails validation with the node's path.

## Addressing nodes

\`seam outline\` gives each node a path: \`children.12\`, or
\`children.3.children.0\` for a node inside a composition. Paths are positions,
so they change when nodes are inserted or removed — re-read the outline after
editing. For a lasting reference give the node an \`"id"\` (unique in the file;
no "@", not a number).

## Writing a file

- Build a new cut as a NEW \`.seam\` beside the original (for example
  \`Trip.selects.seam\`) rather than overwriting someone's edit.
- Copy nodes whole when reusing them, including \`metadata\`.
- If the editor has the file open, it does not notice outside changes. Do
  not write to that file: work through the running editor instead (below).
- Then \`seam validate\`, and \`seam frames\` to look at the result.

## The running editor

When the user has the project open in the Seam editor, act on the editor, not
on the file: the user sees each change happen and can undo it.

    seam editor status                    # open file, playhead, selection, problems
    seam editor outline                   # the outline of the LIVE document (unsaved edits included)
    seam editor get [path]                # the live document, or one node: seam editor get children.3
    seam editor set <path> <json>         # replace that node; one undo step
    seam editor set . @new.json           # replace the whole document (JSON: literal, @file, or - for stdin)
    seam editor select <path...>          # select nodes (shows the user what you mean)
    seam editor seek <seconds>            # move the playhead (shows the user where)
    seam editor screenshot -o shot.png    # the editor window as it is now
    seam editor undo | redo | save | play | pause
    seam editor open <file.seam>          # open another project (unsaved edits in the open one are lost)

- A \`set\` that does not validate or resolve is refused and changes nothing;
  the message says why.
- Structural changes (insert, remove, reorder) are a whole-document or
  whole-container \`set\`: \`get\` it, change it, \`set\` it back. Re-read the
  outline afterwards: paths shift.
- The user may be editing at the same time. Read just before you write, and
  keep each \`set\` as small as the change.
- Do not \`save\` unless asked: saving is the user's decision. \`seam frames\`
  and \`seam render\` read the FILE, so they show the last saved state.
- Several editors open: add \`--file <path.seam>\` to any verb.

## Project extensions

A project may list its own extensions: \`"extensions": ["./ext/chart"]\` at the
root. They are code in the project folder that adds node types and fields
(an animated chart, a colour-correction matrix). The commands load them
automatically and say so. A field you do not recognise in a project usually
comes from one — read its source before changing the field.
`;
