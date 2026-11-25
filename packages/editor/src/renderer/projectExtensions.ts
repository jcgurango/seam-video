// Project extensions in the editor: the per-document Seam instance.
//
// Every installation bundles a set of extensions (the instance the shell
// creates at boot). A project may list more, living in its own folder
// (`"extensions": ["./ext/chart"]`). Opening such a project builds a NEW
// instance — the bundled set plus the project's — and the whole editor runs
// on that one until another project opens or an extension's files change.
//
// Bundling needs the disk, so the platform does it (Electron's main process,
// esbuild); the code comes back as text and is evaluated here, sharing this
// window's `@seam/core` and React.

import * as core from "@seam/core";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { createSeam, type EditorExtension, type Seam, type SeamExtension } from "@seam/core";
import {
  evaluateEditorExtension,
  evaluateExtension,
  projectExtensionEntries,
  provideHostModules,
  type BundledExtension,
  type HostModules,
} from "@seam/extension-loader";
import type { Platform } from "./platform/index.js";

/** What this window lends a project extension: its main part gets core; its
 *  editor part React as well (one instance each, shared with the editor). */
const RENDER_MODULES: HostModules = { "@seam/core": core as unknown as Record<string, unknown> };
const EDITOR_MODULES: HostModules = {
  ...RENDER_MODULES,
  react: React as unknown as Record<string, unknown>,
  "react/jsx-runtime": jsxRuntime as unknown as Record<string, unknown>,
};
provideHostModules(EDITOR_MODULES);

const namesOf = (modules: HostModules): Record<string, string[]> =>
  Object.fromEntries(Object.entries(modules).map(([spec, ns]) => [spec, Object.keys(ns)]));

/** The instance a project runs on. */
export interface ProjectInstance {
  seam: Seam;
  editorExtensions: readonly EditorExtension[];
  /** The project's own extension entries, as listed (empty = bundled set only). */
  entries: readonly string[];
}

/** The entries `json` lists, or [] when it lists none / is not readable JSON
 *  (validation reports that separately). A malformed list throws. */
export function entriesOf(json: string): string[] {
  let doc: unknown;
  try {
    doc = JSON.parse(json);
  } catch {
    return [];
  }
  return projectExtensionEntries(doc);
}

/**
 * Build the instance for a project: `base` (the installation's bundled set)
 * plus the extensions at `entries`, bundled by the platform from the project
 * at `filePath`. Throws with a message fit to show the user.
 */
export async function loadProjectInstance(
  platform: Platform,
  base: ProjectInstance,
  filePath: string | null,
  entries: readonly string[],
): Promise<ProjectInstance> {
  if (entries.length === 0) return base;
  if (!platform.projectExtensions) {
    throw new Error("This project uses project extensions, which only the desktop editor can load.");
  }
  if (filePath == null) {
    throw new Error("Save the project first: project extensions are found relative to the .seam file.");
  }
  const bundles: BundledExtension[] = await platform.projectExtensions.bundle(
    filePath,
    [...entries],
    namesOf(RENDER_MODULES),
    namesOf(EDITOR_MODULES),
  );
  const project: SeamExtension[] = [];
  const editors: EditorExtension[] = [];
  for (const bundle of bundles) {
    project.push(await evaluateExtension(bundle));
    const editor = await evaluateEditorExtension(bundle);
    if (editor) editors.push(editor);
  }
  return {
    // `createSeam` rejects name / field / type collisions with a clear message.
    seam: createSeam([...base.seam.extensions, ...project]),
    editorExtensions: [...base.editorExtensions, ...editors],
    entries: [...entries],
  };
}

// ── Trust ───────────────────────────────────────────────────────────
// Loading a project extension runs that project's code in this window. The
// first time a project asks, the user decides; the answer is remembered per
// project file and per set of entries (a project that later lists MORE code
// asks again).

const TRUST_KEY = "seam.trustedProjectExtensions";

function readTrusted(): Record<string, string[]> {
  try {
    const parsed = JSON.parse(localStorage.getItem(TRUST_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string[]>) : {};
  } catch {
    return {};
  }
}

/** Has the user already allowed every one of `entries` for this project? */
export function isTrusted(filePath: string, entries: readonly string[]): boolean {
  const allowed = readTrusted()[filePath] ?? [];
  return entries.every((e) => allowed.includes(e));
}

export function rememberTrust(filePath: string, entries: readonly string[]): void {
  try {
    const all = readTrusted();
    all[filePath] = [...new Set([...(all[filePath] ?? []), ...entries])];
    localStorage.setItem(TRUST_KEY, JSON.stringify(all));
  } catch {
    // Storage unavailable: the question is simply asked again next time.
  }
}
