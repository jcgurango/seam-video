import { app, BrowserWindow, ipcMain, protocol } from "electron";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, dirname, isAbsolute } from "node:path";
import { watch } from "chokidar";
import * as core from "@seam/core";
import {
  createSeam,
  loadNodeData,
  DEFAULT_CANVAS_HEIGHT,
  DEFAULT_CANVAS_WIDTH,
  resolveSpatial,
  type ResolvedTimeline,
  type Seam,
} from "@seam/core";
import {
  bundleProjectExtensions,
  evaluateExtension,
  hostModuleNames,
  projectExtensionEntries,
  provideHostModules,
  type BundledExtension,
} from "@seam/extension-loader/node";
import { seam as bundledSeam } from "../seam.js";

// ── Project extensions ──────────────────────────────────────────────
// A project may list extensions of its own (`"extensions": ["./ext/chart"]`).
// This process bundles them (esbuild), evaluates them here to validate and
// resolve the document, and sends the same code to the window, which
// evaluates it again to draw. Their files are watched like the `.seam`.
// (Launching the preview on a project is the decision to run its code.)

const HOST_MODULES = { "@seam/core": core as unknown as Record<string, unknown> };
provideHostModules(HOST_MODULES);

interface Loaded {
  seam: Seam;
  /** The project extensions' code, for the window. */
  extensions: Array<Pick<BundledExtension, "entry" | "code">>;
  /** Files to watch. */
  inputs: string[];
}

/** The instance for the file as it is on disk right now. */
async function loadInstance(filePath: string, json: string): Promise<Loaded> {
  let entries: string[] = [];
  try {
    entries = projectExtensionEntries(JSON.parse(json));
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err; // invalid JSON: validation reports it
  }
  if (entries.length === 0) return { seam: bundledSeam, extensions: [], inputs: [] };
  const bundles = await bundleProjectExtensions(filePath, entries, hostModuleNames(HOST_MODULES));
  const project = [];
  for (const bundle of bundles) project.push(await evaluateExtension(bundle));
  const instance = createSeam([...bundledSeam.extensions, ...project]);
  // Data files the document's nodes need loaded (a drawing's strokes). The
  // parsed data rides to the window on the resolved nodes; the files are
  // watched like the extension's own.
  const base = dirname(filePath);
  const dataFiles: string[] = [];
  const { errors } = await loadNodeData(instance, JSON.parse(json), async (source) => {
    const path = isAbsolute(source) ? source : resolve(base, source);
    dataFiles.push(path);
    return readFileSync(path, "utf-8");
  });
  for (const problem of errors) console.error(`seam: could not load ${problem}`);
  return {
    seam: instance,
    extensions: bundles.map(({ entry, code }) => ({ entry, code })),
    inputs: [...bundles.flatMap((b) => b.inputs), ...dataFiles],
  };
}

type Update =
  | { timeline: ResolvedTimeline; basePath: string; extensions: Loaded["extensions"] }
  | { errors: string[] };

/** Read, load extensions, validate, compile and resolve the file. `onInputs`
 *  hears which extension files to watch. */
async function readTimeline(filePath: string, onInputs?: (files: string[]) => void): Promise<Update> {
  try {
    const json = readFileSync(filePath, "utf-8");
    const loaded = await loadInstance(filePath, json);
    onInputs?.(loaded.inputs);
    const result = loaded.seam.parseSeamFile(json);
    if (!result.success) return { errors: result.errors };
    const { doc: compiled } = loaded.seam.compileSeamFile(result.data);
    const temporal = loaded.seam.resolveComposition(compiled);
    return {
      timeline: resolveSpatial(
        temporal,
        (compiled.contentWidth as number | undefined) ?? DEFAULT_CANVAS_WIDTH,
        (compiled.contentHeight as number | undefined) ?? DEFAULT_CANVAS_HEIGHT,
      ),
      basePath: dirname(filePath),
      extensions: loaded.extensions,
    };
  } catch (err) {
    return { errors: [err instanceof Error ? err.message : String(err)] };
  }
}

let mainWindow: BrowserWindow | null = null;
let seamFilePath: string | null = null;

/** Called with the extension files to watch after every load. */
let watchInputs: (files: string[]) => void = () => {};

async function loadAndSend() {
  if (!seamFilePath || !mainWindow) return;
  const update = await readTimeline(seamFilePath, (files) => watchInputs(files));
  if (!mainWindow) return;
  if ("errors" in update) mainWindow.webContents.send("timeline-error", update.errors);
  else mainWindow.webContents.send("timeline-update", update);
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

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

// Validate the seam file upfront before launching the window
async function validateSeamFile(filePath: string): Promise<void> {
  if (!existsSync(filePath)) {
    console.error(`Error: file not found: ${filePath}`);
    process.exit(1);
  }
  const update = await readTimeline(filePath);
  if ("errors" in update) {
    console.error(`Error: invalid .seam file: ${filePath}`);
    for (const err of update.errors) console.error(`  ${err}`);
    process.exit(1);
  }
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

// The custom file handler below replaces Electron's built-in file:// handling,
// which means it must supply Content-Type itself. Chromium enforces strict MIME
// checking for module scripts, so the renderer's `<script type="module">` fails
// to load (empty MIME) unless we set the type by extension here.
const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".map": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
};

function mimeForPath(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  const ext = dot >= 0 ? filePath.slice(dot).toLowerCase() : "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

app.whenReady().then(async () => {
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
          "Content-Type": mimeForPath(filePath),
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
        "Content-Type": mimeForPath(filePath),
        "Content-Length": String(size),
        "Accept-Ranges": "bytes",
      },
    });
  });
  // Get seam file path from args or SEAM_FILE env var
  const args = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  const fileArg = args[0] || process.env.SEAM_FILE;
  seamFilePath = fileArg ? resolve(fileArg) : null;

  if (!seamFilePath) {
    console.error("Usage: SEAM_FILE=<path> electron-vite dev");
    process.exit(1);
  }

  await validateSeamFile(seamFilePath);

  createWindow();

  // Watch the file — and the files of its project extensions, whichever
  // those currently are — for changes (errors are sent to the window).
  const watcher = watch(seamFilePath, { persistent: true });
  let watched: string[] = [];
  watchInputs = (files) => {
    const next = [...new Set(files)];
    watcher.unwatch(watched.filter((f) => !next.includes(f)));
    watcher.add(next.filter((f) => !watched.includes(f)));
    watched = next;
  };
  watcher.on("change", () => {
    void loadAndSend();
  });

  void loadAndSend();

  ipcMain.handle("get-initial-timeline", async () => {
    if (!seamFilePath) return null;
    const update = await readTimeline(seamFilePath, (files) => watchInputs(files));
    return "errors" in update ? null : update;
  });
});

app.on("window-all-closed", () => {
  app.quit();
});
