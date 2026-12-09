import type { Seam, SeamFile } from "@seam/core";
import type { BundledExtension } from "@seam/extension-loader";

export type PlatformKind = "electron" | "web";
export type ActionName =
  | "new"
  | "open"
  | "save"
  | "save-as"
  | "export"
  | "settings";

export type OpenResult =
  | { filePath: string; json: string }
  | { error: string };

export interface ExportProgress {
  /** "read" = pulling clip bytes. "zip" = generating the archive. */
  phase: "read" | "zip" | "write";
  /** 0..1 within the current phase. */
  progress: number;
  /** Optional human-readable detail (e.g. current clip name). */
  detail?: string;
}

/**
 * Platform abstraction for the editor. Each host environment (Electron, Web,
 * Capacitor) provides an implementation. The React app code is platform-agnostic
 * and calls these methods instead of touching window.seamApi directly.
 */
export interface Platform {
  kind: PlatformKind;

  /** The Seam instance the open project runs on changed (a project with its
   *  own extensions opened, or one of them was edited): use it from now on
   *  (source walking for export, byte-range file detection). */
  setSeam(seam: Seam): void;

  /**
   * The local control endpoint a coding agent reaches through the CLI
   * (`seam editor …`, see docs/agents.md) — desktop only. `onRequest`
   * registers the one handler that answers its calls (a throw becomes the
   * call's error); returns the unsubscribe. `readProject` reads a `.seam`
   * by path, for the "open this file" call.
   */
  agent?: {
    onRequest(handler: (method: string, params: unknown) => unknown | Promise<unknown>): () => void;
    readProject(filePath: string): Promise<string>;
  };

  /**
   * Project extensions — desktop only (it needs the disk and a bundler).
   * Absent on a platform that cannot load them.
   */
  projectExtensions?: {
    /** Bundle the extensions at `entries` (relative to the `.seam` at
     *  `seamPath`) and start watching their files. `names` / `editorNames`:
     *  the modules this window provides, by export name. Rejects with a
     *  readable message when one does not build. */
    bundle(
      seamPath: string,
      entries: string[],
      names: Record<string, string[]>,
      editorNames: Record<string, string[]>,
    ): Promise<BundledExtension[]>;
    /** A watched extension file changed. Returns the unsubscribe. */
    onChanged(cb: () => void): () => void;
    /** Stop watching (the project closed). */
    stopWatching(): void;
    /** True when this run was told not to ask before loading a project's
     *  code (`SEAM_TRUST_PROJECT_EXTENSIONS=1` — debugging / automation). */
    trustAll(): Promise<boolean>;
  };

  // ── Lifecycle ────────────────────────────────────────────────────

  /** Loaded on app start: returns the initial project (from CLI arg, last
   *  opened, etc.) or null if the app should start empty. */
  getInitial(): Promise<{ filePath: string; json: string } | null>;

  /** Update the window title (if supported). */
  setTitle(title: string): void;

  // ── File I/O ─────────────────────────────────────────────────────

  writeFile(filePath: string, json: string): Promise<void>;

  /**
   * "Open" flow: should surface the platform's native picker (Electron),
   * the project list modal (web), or similar. Returns the selected project
   * or null if the user cancelled.
   */
  openProject(): Promise<OpenResult | null>;

  /** "Save as" flow: ask the user where/what to save as; returns the
   *  chosen file path, or null if cancelled. */
  pickSavePath(): Promise<string | null>;

  // ── Import ────────────────────────────────────────────────────────

  /**
   * Copy/register a user-provided clip file so it can be referenced by the
   * document. Returns the source reference to store in the .seam file —
   * an absolute path on Electron, a relative filename (inside clips/) on
   * Web/Capacitor.
   */
  importClip(file: File): Promise<string>;

  // ── Media loading ────────────────────────────────────────────────

  /**
   * Convert a clip's `source` field (as stored in the .seam file) into a
   * URL mediabunny can load.
   */
  resolveSource(source: string, basePath: string): string;

  /**
   * Open a `.pmtiles` source as a byte-range capable pmtiles `Source`.
   * Multi-GB files must not be fully materialised (no blob: URL); web
   * returns a `FileSource(File)` backed by OPFS, Electron a future
   * fs-backed source. Returns null when the file can't be located.
   *
   * The return type is `unknown` here so this types module doesn't have
   * to depend on `pmtiles`; consumers cast to `Source` at the call site.
   */
  openByteSource(source: string, basePath: string): Promise<unknown | null>;

  // ── Menu / keyboard actions ──────────────────────────────────────

  /** Register a callback to run when the platform fires an action (from
   *  menu clicks, keyboard shortcuts, or UI buttons). */
  onAction(action: ActionName, cb: () => void): void;

  // ── Export / Import ──────────────────────────────────────────────

  /**
   * Export the current document and its clips as a flat zip. On Desktop this
   * prompts for a save location; on Web this triggers a browser download.
   * `basePath` is the current project's directory (empty string on web).
   * `defaultName` is the suggested filename (without extension).
   *
   * `onProgress` is called as the export progresses. Returns true when the
   * user completed the export (wrote a file / downloaded), false if they
   * cancelled.
   */
  exportProject(
    doc: SeamFile,
    basePath: string,
    defaultName: string,
    onProgress?: (p: ExportProgress) => void
  ): Promise<boolean>;
}
