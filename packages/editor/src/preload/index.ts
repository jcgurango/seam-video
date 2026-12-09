import { contextBridge, ipcRenderer, webUtils } from "electron";

contextBridge.exposeInMainWorld("seamApi", {
  // Menu events from main
  onMenuNew: (cb: () => void) => {
    ipcRenderer.on("menu-new", () => cb());
  },
  onMenuOpen: (cb: () => void) => {
    ipcRenderer.on("menu-open", () => cb());
  },
  onMenuSave: (cb: () => void) => {
    ipcRenderer.on("menu-save", () => cb());
  },
  onMenuSaveAs: (cb: () => void) => {
    ipcRenderer.on("menu-save-as", () => cb());
  },
  onMenuExport: (cb: () => void) => {
    ipcRenderer.on("menu-export", () => cb());
  },
  onMenuSettings: (cb: () => void) => {
    ipcRenderer.on("menu-settings", () => cb());
  },

  // File I/O
  getInitialFile: () =>
    ipcRenderer.invoke("get-initial-file") as Promise<{ filePath: string; json: string } | null>,
  readFile: (filePath: string) =>
    ipcRenderer.invoke("read-file", filePath) as Promise<{ json: string } | { error: string }>,
  writeFile: (filePath: string, json: string) =>
    ipcRenderer.invoke("write-file", filePath, json) as Promise<{ success: boolean } | { error: string }>,
  showOpenDialog: () =>
    ipcRenderer.invoke("show-open-dialog") as Promise<{ filePath: string; json: string } | { error: string } | null>,
  showSaveDialog: () =>
    ipcRenderer.invoke("show-save-dialog") as Promise<string | null>,
  setTitle: (title: string) => ipcRenderer.invoke("set-title", title),

  // Project extensions (bundled by the main process)
  bundleProjectExtensions: (
    seamPath: string,
    entries: string[],
    names: Record<string, readonly string[]>,
    editorNames: Record<string, readonly string[]>,
  ) => ipcRenderer.invoke("bundle-project-extensions", seamPath, entries, names, editorNames),
  unwatchProjectExtensions: () => ipcRenderer.invoke("unwatch-project-extensions"),
  trustProjectExtensions: () => ipcRenderer.invoke("trust-project-extensions") as Promise<boolean>,
  onProjectExtensionsChanged: (cb: () => void) => {
    const handler = () => cb();
    ipcRenderer.on("project-extensions-changed", handler);
    return () => ipcRenderer.removeListener("project-extensions-changed", handler);
  },

  // Agent control endpoint (relayed from the main process)
  onAgentRequest: (cb: (id: number, method: string, params: unknown) => void) => {
    const handler = (_evt: unknown, id: number, method: string, params: unknown) => cb(id, method, params);
    ipcRenderer.on("agent-request", handler);
    return () => ipcRenderer.removeListener("agent-request", handler);
  },
  agentRespond: (id: number, reply: { result?: unknown; error?: string }) =>
    ipcRenderer.send("agent-response", id, reply),

  // Utilities
  getPathForFile: (file: File) => webUtils.getPathForFile(file),

  // Export
  exportProject: (payload: {
    seamFileName: string;
    docJson: string;
    clips: Array<{ sourcePath: string; exportName: string }>;
    defaultName: string;
  }) =>
    ipcRenderer.invoke("export-project", payload) as Promise<
      { success: true } | { canceled: true } | { error: string }
    >,
  onExportProgress: (
    cb: (p: { phase: "read" | "zip" | "write"; progress: number; detail?: string }) => void
  ) => {
    const handler = (
      _evt: unknown,
      p: { phase: "read" | "zip" | "write"; progress: number; detail?: string }
    ) => cb(p);
    ipcRenderer.on("export-progress", handler);
    return () => ipcRenderer.removeListener("export-progress", handler);
  },
});
