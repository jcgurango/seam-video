import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_CANVAS_HEIGHT,
  DEFAULT_CANVAS_WIDTH,
  type Child,
  type Composition,
  type ResolvedChild,
  type Seam,
} from "@seam/core";
import { seamFor } from "../seam.js";

export interface OutlineOptions {
  json?: boolean;
  depth?: string;
}

/** One node of the cut, as an outline row. */
export interface OutlineRow {
  /** Path key in the AUTHORED document (`children.12`, `children.3.children.0`). */
  path: string;
  depth: number;
  type: string;
  id?: string;
  /** Seconds in the enclosing container's time (the timeline, for depth 0). */
  start: number;
  end: number;
  duration: number;
  /** Media nodes. `in` / `out` are source seconds, in playback order. */
  source?: string;
  in?: number;
  out?: number;
  speed?: number;
  reverse?: boolean;
  /** `metadata.tags` / `metadata.description`, when authored. */
  tags?: string[];
  description?: string;
  /** What a text node or a caption says. */
  text?: string;
  /** The node's `speaker`, when it authors one (captions). */
  speaker?: string;
  /** Containers: how many children. */
  children?: number;
  /** A composition that refers to a bin entry. */
  binItem?: string;
  /** Any other authored `metadata` keys. */
  metadata?: Record<string, unknown>;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Rows for `authored` children, placed by resolving their container on its
 *  own (un-windowed, nothing cropped: resolved children stay 1:1 with the
 *  authored ones). */
function rowsOf(
  seam: Seam,
  authored: Child[],
  compiled: Child[],
  resolved: ResolvedChild[],
  prefix: string,
  depth: number,
  maxDepth: number,
  out: OutlineRow[],
): void {
  authored.forEach((node, i) => {
    const r = resolved[i];
    if (!r) return;
    const a = node as unknown as Record<string, unknown>;
    const path = `${prefix}children.${i}`;
    const meta = (a.metadata as Record<string, unknown> | undefined) ?? {};
    const { tags, description, ...restMeta } = meta as { tags?: unknown; description?: unknown };
    const row: OutlineRow = {
      path,
      depth,
      type: node.type,
      ...(typeof a.id === "string" ? { id: a.id } : {}),
      start: r3(r.timelineStart),
      end: r3(r.timelineEnd),
      duration: r3(r.timelineEnd - r.timelineStart),
    };
    if (r.type === "clip" || r.type === "audio") {
      row.source = r.source;
      row.in = r3(r.reverse ? r.sourceOut : r.sourceIn);
      row.out = r3(r.reverse ? r.sourceIn : r.sourceOut);
      if (Math.abs(r.speed - 1) > 1e-3) row.speed = r3(r.speed);
      if (r.reverse) row.reverse = true;
    } else if (typeof a.source === "string") {
      row.source = a.source;
    }
    if (Array.isArray(tags) && tags.length > 0) row.tags = tags.map(String);
    if (typeof description === "string" && description !== "") row.description = description;
    if (Object.keys(restMeta).length > 0) row.metadata = restMeta;
    // What the node says is the node type's own business (`NodeTypeDef.text`):
    // a caption joins its words its way, a text node flattens its runs.
    const text = seam.nodeTypes.get(node.type)?.text?.(a);
    if (text) row.text = text;
    if (typeof a.speaker === "string" && a.speaker !== "") row.speaker = a.speaker;
    if (typeof a.binItem === "string") row.binItem = a.binItem;
    const kids = a.children as Child[] | undefined;
    const cKids = (compiled[i] as unknown as { children?: Child[] } | undefined)?.children;
    const shown = node.type === "composition" ? cKids : kids;
    if (Array.isArray(shown)) row.children = shown.length;
    out.push(row);

    // Inside a composition (its body after bin splicing): times are the
    // composition's own inner time. A caption's words are not listed (its
    // `text` already carries them).
    if (node.type === "composition" && Array.isArray(cKids) && depth + 1 < maxDepth) {
      try {
        const inner = seam.resolveComposition({ type: "composition", children: cKids } as Composition, {
          uncropped: true,
        }).children;
        // A bin reference has no authored children of its own: list the
        // entry's body, addressed under the reference for orientation.
        const innerAuthored = Array.isArray(kids) && kids.length === cKids.length ? kids : cKids;
        rowsOf(seam, innerAuthored, cKids, inner, `${path}.`, depth + 1, maxDepth, out);
      } catch {
        // An unresolvable body: the container row stands on its own.
      }
    }
  });
}

/** The outline of a document: a header and one row per node. */
export function outlineOf(seam: Seam, json: string, maxDepth: number) {
  const parsed = seam.parseSeamFile(json);
  if (!parsed.success) throw new Error(`seam validation failed:\n  ${parsed.errors.join("\n  ")}`);
  const doc = parsed.data;
  // Scripts off: rows map onto the nodes that are actually in the file.
  const compiled = seam.compileSeamFile(doc, { runScripts: false }).doc;
  const resolved = seam.resolveComposition(compiled, { uncropped: true });
  const rows: OutlineRow[] = [];
  rowsOf(seam, doc.children ?? [], compiled.children ?? [], resolved.children, "", 0, maxDepth, rows);

  const types: Record<string, number> = {};
  const tags: Record<string, number> = {};
  for (const row of rows) {
    if (row.depth > 0) continue;
    types[row.type] = (types[row.type] ?? 0) + 1;
    for (const tag of row.tags ?? []) tags[tag] = (tags[tag] ?? 0) + 1;
  }
  return {
    duration: r3(resolved.duration),
    width: (doc.contentWidth as number | undefined) ?? DEFAULT_CANVAS_WIDTH,
    height: (doc.contentHeight as number | undefined) ?? DEFAULT_CANVAS_HEIGHT,
    extensions: doc.extensions ?? [],
    hasScript: typeof (doc as { script?: unknown }).script === "string",
    types,
    tags,
    rows,
  };
}

const clock = (s: number): string => {
  const sign = s < 0 ? "-" : "";
  const abs = Math.abs(s);
  const m = Math.floor(abs / 60);
  return `${sign}${m}:${(abs - m * 60).toFixed(2).padStart(5, "0")}`;
};

export async function outlineCommand(file: string, options: OutlineOptions) {
  const filePath = resolve(file);
  const seam = await seamFor(filePath);
  const depth = options.depth != null ? Math.max(1, Number(options.depth) || 1) : 2;
  const outline = outlineOf(seam, readFileSync(filePath, "utf-8"), depth);

  if (options.json) {
    process.stdout.write(JSON.stringify(outline, null, 2) + "\n");
    return;
  }
  printOutline(filePath, outline);
}

/** The outline as the compact table (`title`: the file it describes). */
export function printOutline(filePath: string, outline: ReturnType<typeof outlineOf>) {
  const lines: string[] = [];
  lines.push(`# ${filePath}`);
  lines.push(`duration ${clock(outline.duration)} (${outline.duration}s) · canvas ${outline.width}×${outline.height}`);
  lines.push(`nodes: ${Object.entries(outline.types).map(([t, n]) => `${n} ${t}`).join(", ") || "none"}`);
  if (Object.keys(outline.tags).length > 0) {
    lines.push(`tags: ${Object.entries(outline.tags).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`).join(", ")}`);
  }
  if (outline.extensions.length > 0) lines.push(`project extensions: ${outline.extensions.join(", ")}`);
  if (outline.hasScript) lines.push("note: the root has a script; rows show the authored nodes, the render shows the script's output");
  lines.push("");
  lines.push("path | start–end (dur) | what | notes");
  lines.push("--- | --- | --- | ---");
  for (const row of outline.rows) {
    const indent = "  ".repeat(row.depth);
    const span = `${clock(row.start)}–${clock(row.end)} (${row.duration}s)${row.depth > 0 ? " inner" : ""}`;
    let what = row.type;
    if (row.source != null) {
      const name = row.source.split("/").pop();
      what += ` ${name}`;
      if (row.in != null && row.out != null) what += ` [${clock(row.in)}→${clock(row.out)}]`;
      if (row.speed != null) what += ` ×${row.speed}`;
    }
    if (row.binItem) what += ` bin:${row.binItem}`;
    if (row.children != null) what += ` (${row.children} children)`;
    if (row.id) what += ` #${row.id}`;
    const notes = [
      row.tags?.length ? `[${row.tags.join(", ")}]` : "",
      row.text ? `${row.speaker ? `${row.speaker}: ` : ""}"${row.text}"` : "",
      row.description ?? "",
      row.metadata ? JSON.stringify(row.metadata) : "",
    ]
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .replace(/\|/g, "/");
    lines.push(`${indent}${row.path} | ${span} | ${what} | ${notes}`);
  }
  process.stdout.write(lines.join("\n") + "\n");
}
