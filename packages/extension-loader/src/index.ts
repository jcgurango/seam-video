// Project extensions — the host-neutral half.
//
// A `.seam` may list extensions that live in its own folder:
//
//   { "type": "composition", "extensions": ["./ext/chart", "./ext/title.ts"], … }
//
// Each is an ordinary Seam extension (the same contract as the bundled
// ones). A host that can read the disk bundles each entry into ONE
// self-contained ES module (`./node`, esbuild); any host — Node or a browser
// — then evaluates that module here and gets the extension object back.
//
// The bundle does not contain the modules the host itself provides
// (`@seam/core`, and `react` for an editor entry): those imports are
// rewritten to read from a table the host fills in (`HostModules`), so the
// extension shares the host's instances.

import type { EditorExtension, SeamExtension } from "@seam/core";

/** Where the bundles look for host-provided modules. */
const HOST_KEY = "__seamHostModules";

/** Modules a host hands to project extensions, by import specifier. */
export type HostModules = Record<string, Record<string, unknown>>;

/** One project extension, bundled: code for hosts that draw, and (when the
 *  extension has an editor part) code for the editor. */
export interface BundledExtension {
  /** The entry as written in the document (`"./ext/chart"`). */
  entry: string;
  /** Self-contained ES module: default export = the `SeamExtension`. */
  code: string;
  /** Self-contained ES module: default export = the `EditorExtension`. */
  editorCode?: string;
  /** Every file that went into the bundles (absolute paths) — what a host
   *  watches to reload on change. */
  inputs: string[];
}

/** The `extensions` a document lists (its root field), as written. Anything
 *  that is not a list of non-empty strings throws: a malformed list must not
 *  silently load nothing. `doc` is the parsed JSON, before validation — the
 *  extensions have to load before the document can be validated. */
export function projectExtensionEntries(doc: unknown): string[] {
  if (!doc || typeof doc !== "object") return [];
  const list = (doc as { extensions?: unknown }).extensions;
  if (list == null) return [];
  if (!Array.isArray(list) || list.some((e) => typeof e !== "string" || e.trim() === "")) {
    throw new Error(`"extensions" must be a list of paths, e.g. ["./ext/chart"]`);
  }
  return list as string[];
}

/** Make `modules` available to bundles evaluated from now on (merged over
 *  whatever was provided before). */
export function provideHostModules(modules: HostModules): void {
  const g = globalThis as Record<string, unknown>;
  g[HOST_KEY] = { ...(g[HOST_KEY] as HostModules | undefined), ...modules };
}

/** The statement a bundle uses to reach a host module (see `./node`). */
export function hostModuleAccess(specifier: string): string {
  return `globalThis[${JSON.stringify(HOST_KEY)}][${JSON.stringify(specifier)}]`;
}

/** Evaluate a bundled ES module and return its namespace. Works in Node (a
 *  `data:` module) and in a browser (a Blob URL). */
export async function evaluateModule(code: string): Promise<Record<string, unknown>> {
  const g = globalThis as {
    Buffer?: { from(s: string, e: string): { toString(e: string): string } };
    document?: unknown;
  };
  // A browser (the editor): a Blob URL — no size limit, no base64 blow-up.
  if (g.document != null && typeof Blob !== "undefined" && typeof URL.createObjectURL === "function") {
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    try {
      // `@vite-ignore`: the specifier is data, not a path a dev server should rewrite.
      return (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  // Node: a `data:` module.
  const base64 = g.Buffer!.from(code, "utf-8").toString("base64");
  return (await import(/* @vite-ignore */ `data:text/javascript;base64,${base64}`)) as Record<string, unknown>;
}

/** The object a module exports as its extension: the default export, else an
 *  export named `extension`. */
function exported(ns: Record<string, unknown>): unknown {
  return ns.default ?? ns.extension;
}

/** Evaluate an extension bundle and check it is one. */
export async function evaluateExtension(bundle: Pick<BundledExtension, "entry" | "code">): Promise<SeamExtension> {
  let ns: Record<string, unknown>;
  try {
    ns = await evaluateModule(bundle.code);
  } catch (err) {
    throw new Error(`Project extension ${bundle.entry} failed to load: ${message(err)}`);
  }
  const ext = exported(ns) as SeamExtension | undefined;
  if (!ext || typeof ext !== "object" || typeof ext.name !== "string" || ext.name === "") {
    throw new Error(
      `Project extension ${bundle.entry} must export a Seam extension (\`export default { name: "…", … }\`)`,
    );
  }
  return ext;
}

/** Evaluate an extension's editor bundle, or null when it has none. */
export async function evaluateEditorExtension(
  bundle: Pick<BundledExtension, "entry" | "editorCode">,
): Promise<EditorExtension | null> {
  if (bundle.editorCode == null) return null;
  let ns: Record<string, unknown>;
  try {
    ns = await evaluateModule(bundle.editorCode);
  } catch (err) {
    throw new Error(`Project extension ${bundle.entry} (editor part) failed to load: ${message(err)}`);
  }
  const ext = exported(ns) as EditorExtension | undefined;
  if (!ext || typeof ext !== "object" || typeof ext.name !== "string") {
    throw new Error(`Project extension ${bundle.entry}: its editor entry must export an editor extension`);
  }
  return ext;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
