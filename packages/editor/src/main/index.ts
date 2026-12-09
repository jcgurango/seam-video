import { app, BrowserWindow, dialog, ipcMain, Menu, protocol } from "electron";
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { copyFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { watch, type FSWatcher } from "node:fs";
import {
  bundleProjectExtensions,
  type BundledExtension,
  type HostModuleNames,
} from "@seam/extension-loader/node";

import { startAgentBridge, type AgentBridge } from "./agentBridge.js";

let mainWindow: BrowserWindow | null = null;
let agentBridge: AgentBridge | null = null;

function buildMenu() {
  const isMac = process.platform === "darwin";
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [{ role: "appMenu" as const }]
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "New",
          accelerator: "CmdOrCtrl+N",
          click: () => mainWindow?.webContents.send("menu-new"),
        },
        {
          label: "Open…",
          accelerator: "CmdOrCtrl+O",
          click: () => mainWindow?.webContents.send("menu-open"),
        },
        {
          label: "Save",
          accelerator: "CmdOrCtrl+S",
          click: () => mainWindow?.webContents.send("menu-save"),
        },
        {
          label: "Save As…",
          accelerator: "CmdOrCtrl+Shift+S",
          click: () => mainWindow?.webContents.send("menu-save-as"),
        },
        { type: "separator" },
        {
          label: "Export Project…",
          accelerator: "CmdOrCtrl+E",
          click: () => mainWindow?.webContents.send("menu-export"),
        },
        { type: "separator" },
        {
          label: "Settings…",
          accelerator: "CmdOrCtrl+,",
          click: () => mainWindow?.webContents.send("menu-settings"),
        },
        { type: "separator" },
        isMac ? { role: "close" } : { role: "quit" },
      ],
    },
    { role: "editMenu" },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 720,
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
    },
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }

  mainWindow.webContents.openDevTools();

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

// Intercept file:// to add Content-Length (required by mediabunny's UrlSource).
// `corsEnabled` keeps file:// fetchable from the http://localhost dev-server
// origin: since Chromium 156 (Electron ≥ 45) the CORS-enabled-schemes list is
// enforced even with `webSecurity: false`, and `supportFetchAPI` alone no
// longer puts `file` on it ("Cross origin requests are only supported for
// protocol schemes: chrome, …, http, https").
protocol.registerSchemesAsPrivileged([
  { scheme: "file", privileges: { supportFetchAPI: true, corsEnabled: true } },
]);

app.whenReady().then(() => {
  protocol.handle("file", (request) => {
    const url = new URL(request.url);
    const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Z]:)/i, "$1");

    let size: number;
    try {
      size = statSync(filePath).size;
    } catch {
      return new Response("Not found", { status: 404 });
    }

    const rangeHeader = request.headers.get("Range");
    if (rangeHeader) {
      const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
      const start = match ? parseInt(match[1], 10) : 0;
      const end = match && match[2] ? parseInt(match[2], 10) : size - 1;
      const chunkSize = end - start + 1;

      const stream = createReadStream(filePath, { start, end });
      const body = new ReadableStream({
        start(controller) {
          stream.on("data", (chunk: Buffer) => controller.enqueue(chunk));
          stream.on("end", () => controller.close());
          stream.on("error", (err) => controller.error(err));
        },
        cancel() {
          stream.destroy();
        },
      });

      return new Response(body, {
        status: 206,
        statusText: "Partial Content",
        headers: {
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Content-Length": String(chunkSize),
          "Accept-Ranges": "bytes",
        },
      });
    }

    const stream = createReadStream(filePath);
    const body = new ReadableStream({
      start(controller) {
        stream.on("data", (chunk: Buffer) => controller.enqueue(chunk));
        stream.on("end", () => controller.close());
        stream.on("error", (err) => controller.error(err));
      },
      cancel() {
        stream.destroy();
      },
    });

    return new Response(body, {
      status: 200,
      headers: {
        "Content-Length": String(size),
        "Accept-Ranges": "bytes",
      },
    });
  });

  buildMenu();
  createWindow();
  // The local control endpoint agents reach through `seam editor …`.
  agentBridge = startAgentBridge(() => mainWindow);

  // ── IPC: file I/O ────────────────────────────────────────────────

  // ── IPC: project extensions ──────────────────────────────────────
  // The renderer asks for the extensions a project lists; this process has
  // the disk and esbuild, so it bundles them and sends the code back. It then
  // watches every file that went into the bundles and tells the renderer when
  // one changes, so an edit to an extension shows up live.
  let extensionWatchers: FSWatcher[] = [];
  let extensionChangeTimer: ReturnType<typeof setTimeout> | null = null;
  const watchExtensionFiles = (files: string[]) => {
    for (const w of extensionWatchers) w.close();
    extensionWatchers = [];
    for (const file of new Set(files)) {
      try {
        extensionWatchers.push(
          watch(file, () => {
            // Editors write in bursts (and some replace the file).
            if (extensionChangeTimer) clearTimeout(extensionChangeTimer);
            extensionChangeTimer = setTimeout(
              () => mainWindow?.webContents.send("project-extensions-changed"),
              150,
            );
          }),
        );
      } catch {
        // A file that vanished between bundling and watching: nothing to watch.
      }
    }
  };

  ipcMain.handle(
    "bundle-project-extensions",
    async (
      _event,
      seamPath: string,
      entries: string[],
      names: HostModuleNames,
      editorNames: HostModuleNames,
    ): Promise<{ bundles: BundledExtension[] } | { error: string }> => {
      try {
        const bundles = await bundleProjectExtensions(seamPath, entries, names, editorNames);
        watchExtensionFiles(bundles.flatMap((b) => b.inputs));
        return { bundles };
      } catch (err) {
        // Keep watching what was there, so fixing the error reloads.
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle("unwatch-project-extensions", () => watchExtensionFiles([]));

  // Debugging / automation: `SEAM_TRUST_PROJECT_EXTENSIONS=1` skips the
  // "this project runs its own code — load it?" question for this run.
  ipcMain.handle(
    "trust-project-extensions",
    () => process.env.SEAM_TRUST_PROJECT_EXTENSIONS === "1",
  );

  ipcMain.handle("set-title", (_event, title: string) => {
    mainWindow?.setTitle(title);
  });

  ipcMain.handle("read-file", (_event, filePath: string) => {
    if (!existsSync(filePath)) return { error: `File not found: ${filePath}` };
    try {
      return { json: readFileSync(filePath, "utf-8") };
    } catch (err) {
      return { error: String(err) };
    }
  });

  ipcMain.handle("write-file", (_event, filePath: string, json: string) => {
    try {
      writeFileSync(filePath, json, "utf-8");
      return { success: true };
    } catch (err) {
      return { error: String(err) };
    }
  });

  ipcMain.handle("show-open-dialog", async () => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      filters: [{ name: "Seam Files", extensions: ["seam"] }],
      properties: ["openFile"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const filePath = result.filePaths[0];
    try {
      return { filePath, json: readFileSync(filePath, "utf-8") };
    } catch (err) {
      return { error: String(err) };
    }
  });

  ipcMain.handle("show-save-dialog", async () => {
    if (!mainWindow) return null;
    const result = await dialog.showSaveDialog(mainWindow, {
      filters: [{ name: "Seam Files", extensions: ["seam"] }],
    });
    if (result.canceled || !result.filePath) return null;
    return result.filePath;
  });

  ipcMain.handle(
    "export-project",
    async (
      _event,
      payload: {
        seamFileName: string;
        docJson: string;
        clips: Array<{ sourcePath: string; exportName: string }>;
        defaultName: string;
      }
    ): Promise<{ success: true } | { canceled: true } | { error: string }> => {
      if (!mainWindow) return { error: "No active window." };
      // Copy the bundle into a picked folder — the flat `.seam`-next-to-media
      // layout is the native project format, so there's nothing to archive.
      const result = await dialog.showOpenDialog(mainWindow, {
        title: "Export Project",
        buttonLabel: "Export Here",
        properties: ["openDirectory", "createDirectory"],
      });
      if (result.canceled || !result.filePaths[0]) return { canceled: true };
      const dir = result.filePaths[0];

      const send = (
        phase: "read" | "zip" | "write",
        progress: number,
        detail?: string
      ) => {
        mainWindow?.webContents.send("export-progress", {
          phase,
          progress,
          detail,
        });
      };

      try {
        await writeFile(join(dir, payload.seamFileName), payload.docJson);

        const total = payload.clips.length;
        for (let i = 0; i < payload.clips.length; i++) {
          const clip = payload.clips[i];
          send("zip", total === 0 ? 1 : i / total, clip.exportName);
          try {
            await copyFile(clip.sourcePath, join(dir, clip.exportName));
          } catch (err) {
            console.warn(
              `export-project: skipping missing clip "${clip.sourcePath}":`,
              err
            );
          }
        }
        send("write", 1);

        return { success: true };
      } catch (err) {
        return { error: String(err) };
      }
    }
  );

  // Initial file from CLI arg or env var
  ipcMain.handle("get-initial-file", () => {
    // The first argument that is not a switch (Electron / dev tooling pass
    // their own, e.g. `--remote-debugging-port`).
    const args = process.argv.slice(2).filter((a) => !a.startsWith("-"));
    const fileArg = args[0] || process.env.SEAM_FILE;
    if (!fileArg) return null;
    const filePath = resolve(fileArg);
    if (!existsSync(filePath)) return null;
    try {
      return { filePath, json: readFileSync(filePath, "utf-8") };
    } catch {
      return null;
    }
  });
});

app.on("will-quit", () => agentBridge?.close());

app.on("window-all-closed", () => {
  app.quit();
});
