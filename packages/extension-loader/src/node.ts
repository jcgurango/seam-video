// Project extensions — the half that reads the disk (Node: the CLI, the
// renderer, an Electron main process).
//
// An entry in a document's `extensions` list is a path relative to the
// `.seam`:
//
//   "./ext/title.ts"   a single module (TypeScript or JavaScript)
//   "./ext/chart"      a folder — a package of its own. Its entry point is
//                      `package.json` `exports["."]` / `module` / `main`,
//                      else `index.{ts,tsx,js,mjs}`; its editor part is
//                      `exports["./editor"]`, else `editor.{tsx,ts,jsx,js}`.
//                      Its dependencies come from ITS `node_modules`.
//
// Each entry is bundled into one self-contained ES module. Imports of
// host-provided modules (`@seam/core`; `react` in an editor part) are not
// bundled: they read the host's own instances at load time.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import * as esbuild from "esbuild";
import type { SeamExtension } from "@seam/core";
import {
  evaluateExtension,
  hostModuleAccess,
  provideHostModules,
  type BundledExtension,
  type HostModules,
} from "./index.js";

export * from "./index.js";

/** Export names per host module — what a bundle may import from each. */
export type HostModuleNames = Record<string, readonly string[]>;

/** The names a host's module table exposes (for {@link bundleProjectExtensions}). */
export function hostModuleNames(modules: HostModules): HostModuleNames {
  return Object.fromEntries(Object.entries(modules).map(([spec, ns]) => [spec, Object.keys(ns)]));
}

interface ResolvedEntry {
  entry: string;
  main: string;
  editor?: string;
}

const MAIN_FILES = ["index.ts", "index.tsx", "index.js", "index.mjs"];
const EDITOR_FILES = ["editor.tsx", "editor.ts", "editor.jsx", "editor.js"];

function firstExisting(dir: string, names: readonly string[]): string | undefined {
  return names.map((n) => join(dir, n)).find((p) => existsSync(p));
}

/** A `package.json` export target as a path (`"./x.js"` or `{ import, default }`). */
function exportTarget(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    return exportTarget(v.import ?? v.default ?? v.module);
  }
  return undefined;
}

/** Locate one entry's files. Throws with a message naming the entry. */
export function resolveExtensionEntry(seamDir: string, entry: string): ResolvedEntry {
  const path = isAbsolute(entry) ? entry : resolve(seamDir, entry);
  if (!existsSync(path)) {
    throw new Error(`Project extension ${entry} not found (looked at ${path})`);
  }
  if (!statSync(path).isDirectory()) return { entry, main: path };

  let pkg: { exports?: unknown; module?: unknown; main?: unknown } = {};
  const pkgPath = join(path, "package.json");
  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
    } catch (err) {
      throw new Error(`Project extension ${entry}: package.json is not valid JSON (${String(err)})`);
    }
  }
  const exportsMap =
    pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports)
      ? (pkg.exports as Record<string, unknown>)
      : undefined;
  const declaredMain =
    (typeof pkg.exports === "string" ? pkg.exports : exportTarget(exportsMap?.["."])) ??
    (typeof pkg.module === "string" ? pkg.module : undefined) ??
    (typeof pkg.main === "string" ? pkg.main : undefined);
  const main = declaredMain ? join(path, declaredMain) : firstExisting(path, MAIN_FILES);
  if (!main || !existsSync(main)) {
    throw new Error(
      `Project extension ${entry}: no entry point (expected ${declaredMain ?? MAIN_FILES.join(" / ")} in ${path})`,
    );
  }
  const declaredEditor = exportTarget(exportsMap?.["./editor"]);
  const editor = declaredEditor ? join(path, declaredEditor) : firstExisting(path, EDITOR_FILES);
  return { entry, main, ...(editor && existsSync(editor) ? { editor } : {}) };
}

/** esbuild plugin: an import of a host-provided module becomes a read of
 *  the host's module table. */
function hostModulesPlugin(names: HostModuleNames): esbuild.Plugin {
  const NS = "seam-host";
  return {
    name: "seam-host-modules",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) =>
        Object.prototype.hasOwnProperty.call(names, args.path) ? { path: args.path, namespace: NS } : null,
      );
      build.onLoad({ filter: /.*/, namespace: NS }, (args) => {
        const exportsOf = names[args.path].filter((n) => n !== "default" && /^[A-Za-z_$][\w$]*$/.test(n));
        return {
          loader: "js",
          contents: [
            `const m = ${hostModuleAccess(args.path)};`,
            `if (!m) throw new Error(${JSON.stringify(`This host does not provide "${args.path}" to project extensions`)});`,
            `export default (m.default ?? m);`,
            exportsOf.length > 0 ? `export const { ${exportsOf.join(", ")} } = m;` : "",
          ].join("\n"),
        };
      });
    },
  };
}

async function bundleFile(
  file: string,
  entry: string,
  names: HostModuleNames,
): Promise<{ code: string; inputs: string[] }> {
  let result: esbuild.BuildResult<{ write: false; metafile: true }>;
  try {
    result = await esbuild.build({
      entryPoints: [file],
      bundle: true,
      write: false,
      metafile: true,
      format: "esm",
      // Runs in Node (the renderer) and in a browser (the editor) alike.
      platform: "neutral",
      mainFields: ["module", "main"],
      conditions: ["import", "module", "default"],
      target: "es2022",
      jsx: "automatic",
      absWorkingDir: dirname(file),
      plugins: [hostModulesPlugin(names)],
      logLevel: "silent",
    });
  } catch (err) {
    const errors = (err as { errors?: esbuild.Message[] }).errors;
    const detail = errors?.length
      ? errors
          .map((e) => (e.location ? `${e.location.file}:${e.location.line}: ${e.text}` : e.text))
          .join("\n  ")
      : String(err);
    const hint = /Could not resolve "/.test(detail)
      ? `\n  (if that is a dependency, run \`npm install\` in the extension's folder)`
      : "";
    throw new Error(`Project extension ${entry} did not build:\n  ${detail}${hint}`);
  }
  const base = dirname(file);
  const inputs = Object.keys(result.metafile.inputs)
    .filter((p) => !p.startsWith("seam-host:"))
    .map((p) => resolve(base, p));
  return { code: result.outputFiles[0].text, inputs };
}

/**
 * Bundle every extension a document lists. `seamPath` is the `.seam` file
 * (entries are relative to its folder). `names` are the host modules bundles
 * may import; `editorNames` the (larger) set for editor parts — omit it to
 * skip editor parts (a host with no editor).
 */
export async function bundleProjectExtensions(
  seamPath: string,
  entries: readonly string[],
  names: HostModuleNames,
  editorNames?: HostModuleNames,
): Promise<BundledExtension[]> {
  const seamDir = dirname(resolve(seamPath));
  const out: BundledExtension[] = [];
  for (const entry of entries) {
    const located = resolveExtensionEntry(seamDir, entry);
    const main = await bundleFile(located.main, entry, names);
    const editor =
      located.editor && editorNames ? await bundleFile(located.editor, entry, editorNames) : undefined;
    out.push({
      entry,
      code: main.code,
      ...(editor ? { editorCode: editor.code } : {}),
      inputs: [...new Set([...main.inputs, ...(editor?.inputs ?? [])])],
    });
  }
  return out;
}

/**
 * Bundle AND evaluate, for a Node host: the extensions a document lists, as
 * extension objects ready for `createSeam([...bundled, ...these])`.
 * `modules` are the host's own module instances (at least `@seam/core`).
 */
export async function loadProjectExtensions(
  seamPath: string,
  entries: readonly string[],
  modules: HostModules,
): Promise<SeamExtension[]> {
  if (entries.length === 0) return [];
  provideHostModules(modules);
  const bundles = await bundleProjectExtensions(seamPath, entries, hostModuleNames(modules));
  const out: SeamExtension[] = [];
  for (const bundle of bundles) out.push(await evaluateExtension(bundle));
  return out;
}
