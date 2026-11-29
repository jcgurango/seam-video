// Node data files — content a node type needs LOADED before its (synchronous)
// hooks can do anything: a drawing's strokes, say. A type declares the file
// (`NodeTypeDef.data`); a host reads every such file a document refers to and
// hands the parsed result to the Seam instance, which attaches it to the
// resolved nodes and uses it for content-derived lengths.

import type { Seam } from "./seam.js";

/** Key of one loaded file in an instance's store. */
export const nodeDataKey = (type: string, source: string): string => `${type}\n${source}`;

/** Every (type, source) pair in `doc` whose type declares a data file. Walks
 *  the raw JSON (children, bin bodies), so it works before validation. */
export function nodeDataRefs(seam: Pick<Seam, "nodeTypes">, doc: unknown): Array<{ type: string; source: string }> {
  const out = new Map<string, { type: string; source: string }>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    if (typeof rec.type === "string") {
      const field = seam.nodeTypes.get(rec.type)?.data?.field;
      const source = field ? rec[field] : undefined;
      if (typeof source === "string" && source !== "") {
        out.set(nodeDataKey(rec.type, source), { type: rec.type, source });
      }
    }
    if (Array.isArray(rec.children)) rec.children.forEach(visit);
    if (Array.isArray(rec.bin)) rec.bin.forEach(visit);
  };
  visit(doc);
  return [...out.values()];
}

/**
 * Load every data file `doc` refers to that this instance does not hold yet.
 * `read` returns the text of a `source` as the document writes it (the host
 * resolves it against the project folder). Returns how many were loaded and
 * the problems met — a file that cannot be read or parsed is reported, not
 * thrown: its nodes simply have no content.
 */
export async function loadNodeData(
  seam: Seam,
  doc: unknown,
  read: (source: string) => Promise<string>,
  options: { reload?: boolean } = {},
): Promise<{ loaded: number; errors: string[] }> {
  let loaded = 0;
  const errors: string[] = [];
  for (const { type, source } of nodeDataRefs(seam, doc)) {
    if (!options.reload && seam.hasNodeData(type, source)) continue;
    try {
      const text = await read(source);
      seam.setNodeData(type, source, seam.nodeTypes.get(type)!.data!.parse(text));
      loaded++;
    } catch (err) {
      errors.push(`${type} ${source}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { loaded, errors };
}
