// The editor's local control endpoint — how a coding agent (through the CLI:
// `seam editor …`) acts on the RUNNING editor. See docs/agents.md.
//
// A tiny HTTP server on loopback, on a port the OS picks, guarded by a random
// token. Both are written to `~/.seam/editors/<pid>.json` (readable by the
// user only), which is how the CLI finds a running editor. Every request is
// one call: `POST /rpc { method, params }` → `{ result }` or `{ error }`.
// Calls are relayed to the window, which answers from the editor's own state
// (document, selection, player) — except the ones only this process can do
// (a screenshot of the window).

import { createServer, type IncomingMessage, type Server } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ipcMain, type BrowserWindow } from "electron";

const REQUEST_TIMEOUT_MS = 60_000;

export interface AgentBridge {
  /** Stop listening and remove the discovery file. */
  close(): void;
}

function readBody(req: IncomingMessage, limit = 64 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

export function startAgentBridge(getWindow: () => BrowserWindow | null): AgentBridge {
  const token = randomBytes(24).toString("hex");
  const dir = join(homedir(), ".seam", "editors");
  const file = join(dir, `${process.pid}.json`);

  // Calls waiting on the window's answer.
  let nextId = 1;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  ipcMain.on("agent-response", (_event, id: number, reply: { result?: unknown; error?: string }) => {
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    if (reply.error != null) waiter.reject(new Error(reply.error));
    else waiter.resolve(reply.result);
  });

  const relay = (method: string, params: unknown): Promise<unknown> => {
    const win = getWindow();
    if (!win) return Promise.reject(new Error("the editor has no window open"));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`the editor did not answer "${method}" in time`));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      win.webContents.send("agent-request", id, method, params);
    });
  };

  const call = async (method: string, params: unknown): Promise<unknown> => {
    if (method === "screenshot") {
      const win = getWindow();
      if (!win) throw new Error("the editor has no window open");
      // A window that is covered or in the background stops painting, and
      // the capture would be of whatever it last drew: let it paint first.
      win.webContents.setBackgroundThrottling(false);
      let image: Electron.NativeImage;
      try {
        win.webContents.invalidate();
        await new Promise((r) => setTimeout(r, 400));
        image = await win.webContents.capturePage(undefined, { stayHidden: false, stayAwake: true });
      } finally {
        win.webContents.setBackgroundThrottling(true);
      }
      return { png: image.toPNG().toString("base64"), ...image.getSize() };
    }
    return relay(method, params);
  };

  const authorized = (req: IncomingMessage): boolean => {
    const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer /, ""));
    const wanted = Buffer.from(token);
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  };

  const server: Server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    // A web page must never reach this: browsers send an Origin on such requests.
    if (req.headers.origin != null || !authorized(req)) return send(403, { error: "forbidden" });
    if (req.method !== "POST" || req.url !== "/rpc") return send(404, { error: "not found" });
    void (async () => {
      try {
        const { method, params } = JSON.parse(await readBody(req)) as { method?: string; params?: unknown };
        if (typeof method !== "string") throw new Error("missing method");
        send(200, { result: (await call(method, params)) ?? null });
      } catch (err) {
        send(200, { error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });

  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") return;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify({ pid: process.pid, port: address.port, token }), { mode: 0o600 });
    } catch (err) {
      console.error("seam: could not publish the editor's control endpoint:", err);
    }
  });
  server.on("error", (err) => console.error("seam: editor control endpoint:", err));

  return {
    close() {
      server.close();
      rmSync(file, { force: true });
    },
  };
}
