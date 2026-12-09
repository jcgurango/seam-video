import { defaultResolveSource } from "@seam/preview";
import type { Seam, SeamFile } from "@seam/core";
import type {
  ActionName,
  ExportProgress,
  OpenResult,
  Platform,
} from "./types.js";
import { buildExportPlan } from "../exportHelpers.js";
import type { BundledExtension } from "@seam/extension-loader";
import { isAbsolute } from "../pathUtils.js";

interface ElectronSeamApi {
  onMenuNew: (cb: () => void) => void;
  onMenuOpen: (cb: () => void) => void;
  onMenuSave: (cb: () => void) => void;
  onMenuSaveAs: (cb: () => void) => void;
  onMenuExport: (cb: () => void) => void;
  onMenuSettings: (cb: () => void) => void;
  getInitialFile: () => Promise<{ filePath: string; json: string } | null>;
  writeFile: (
    filePath: string,
    json: string
  ) => Promise<{ success: boolean } | { error: string }>;
  showOpenDialog: () => Promise<OpenResult | null>;
  showSaveDialog: () => Promise<string | null>;
  setTitle: (title: string) => void;
  getPathForFile: (file: File) => string;
  exportProject: (payload: {
    seamFileName: string;
    docJson: string;
    clips: Array<{ sourcePath: string; exportName: string }>;
    defaultName: string;
  }) => Promise<{ success: true } | { canceled: true } | { error: string }>;
  onExportProgress: (
    cb: (p: ExportProgress) => void
  ) => () => void;
  bundleProjectExtensions: (
    seamPath: string,
    entries: string[],
    names: Record<string, readonly string[]>,
    editorNames: Record<string, readonly string[]>,
  ) => Promise<{ bundles: BundledExtension[] } | { error: string }>;
  unwatchProjectExtensions: () => Promise<void>;
  trustProjectExtensions: () => Promise<boolean>;
  onProjectExtensionsChanged: (cb: () => void) => () => void;
  onAgentRequest: (cb: (id: number, method: string, params: unknown) => void) => () => void;
  agentRespond: (id: number, reply: { result?: unknown; error?: string }) => void;
}

declare global {
  interface Window {
    seamApi: ElectronSeamApi;
  }
}

export class ElectronPlatform implements Platform {
  readonly kind = "electron" as const;

  // Holds the latest "export" callback registered via onAction. The
  // native menu's "Export…" item is wired separately via onMenuExport,
  // so we keep a single slot here and let the menu fire whatever the
  // app last registered.
  private exportHandler: (() => void) | null = null;

  /** `seam`: the host's Seam instance — export walks a document's media
   *  sources, which extension node types contribute to. */
  constructor(private seam: Seam) {
    window.seamApi.onMenuExport(() => this.exportHandler?.());
  }

  setSeam(seam: Seam) {
    this.seam = seam;
  }

  /** The main process bundles (esbuild) and watches; this window evaluates. */
  readonly projectExtensions: NonNullable<Platform["projectExtensions"]> = {
    async bundle(seamPath, entries, names, editorNames) {
      const res = await window.seamApi.bundleProjectExtensions(seamPath, entries, names, editorNames);
      if ("error" in res) throw new Error(res.error);
      return res.bundles;
    },
    onChanged: (cb) => window.seamApi.onProjectExtensionsChanged(cb),
    stopWatching: () => void window.seamApi.unwatchProjectExtensions(),
    trustAll: () => window.seamApi.trustProjectExtensions(),
  };

  readonly agent: NonNullable<Platform["agent"]> = {
    onRequest: (handler) =>
      window.seamApi.onAgentRequest((id, method, params) => {
        Promise.resolve()
          .then(() => handler(method, params))
          .then(
            (result) => window.seamApi.agentRespond(id, { result }),
            (err) => window.seamApi.agentRespond(id, { error: err instanceof Error ? err.message : String(err) }),
          );
      }),
    readProject: async (filePath) => {
      const res = await window.seamApi.readFile(filePath);
      if ("error" in res) throw new Error(res.error);
      return res.json;
    },
  };

  getInitial() {
    return window.seamApi.getInitialFile();
  }

  setTitle(title: string) {
    window.seamApi.setTitle(title);
  }

  async writeFile(filePath: string, json: string) {
    const res = await window.seamApi.writeFile(filePath, json);
    if ("error" in res) throw new Error(res.error);
  }

  async openProject(): Promise<OpenResult | null> {
    return window.seamApi.showOpenDialog();
  }

  async pickSavePath(): Promise<string | null> {
    return window.seamApi.showSaveDialog();
  }

  async importClip(file: File): Promise<string> {
    return window.seamApi.getPathForFile(file);
  }

  resolveSource(source: string, basePath: string): string {
    return defaultResolveSource(source, basePath);
  }

  async openByteSource(
    source: string,
    basePath: string,
  ): Promise<unknown | null> {
    // Electron renderer can fetch its own filesystem paths via file://.
    // pmtiles' FetchSource will do byte-range Range requests, which the
    // Electron protocol honors. Not byte-range optimal vs a native fs
    // handle, but good enough until we route through the main process.
    const url = defaultResolveSource(source, basePath);
    if (!url.startsWith("file://") && !url.startsWith("http")) {
      return null;
    }
    const { FetchSource } = await import("pmtiles");
    return new FetchSource(url);
  }

  onAction(action: ActionName, cb: () => void) {
    switch (action) {
      case "new":
        window.seamApi.onMenuNew(cb);
        break;
      case "open":
        window.seamApi.onMenuOpen(cb);
        break;
      case "save":
        window.seamApi.onMenuSave(cb);
        break;
      case "save-as":
        window.seamApi.onMenuSaveAs(cb);
        break;
      case "export":
        // The native menu's "Export…" item dispatches via
        // `onMenuExport` in the constructor; we just hold the latest
        // callback here so it can fire it.
        this.exportHandler = cb;
        break;
      case "settings":
        window.seamApi.onMenuSettings(cb);
        break;
    }
  }

  async exportProject(
    doc: SeamFile,
    basePath: string,
    defaultName: string,
    onProgress?: (p: ExportProgress) => void
  ): Promise<boolean> {
    const plan = buildExportPlan(this.seam, doc);
    const clips = plan.entries.map((entry) => {
      const p = entry.originalSource;
      const sourcePath = isAbsolute(p) ? p : `${basePath}/${p}`;
      return { sourcePath, exportName: entry.exportName };
    });

    const unsubscribe = onProgress
      ? window.seamApi.onExportProgress(onProgress)
      : null;

    try {
      const res = await window.seamApi.exportProject({
        seamFileName: `${defaultName}.seam`,
        docJson: JSON.stringify(plan.document, null, 2),
        clips,
        defaultName,
      });

      if ("error" in res) throw new Error(res.error);
      if ("canceled" in res) return false;
      return true;
    } finally {
      unsubscribe?.();
    }
  }
}
