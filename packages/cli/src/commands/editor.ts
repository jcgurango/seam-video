// `seam editor …` — act on a RUNNING Seam editor (docs/agents.md).
//
// The editor publishes a local control endpoint: a loopback port and a token,
// in `~/.seam/editors/<pid>.json`. Each verb here is one call to it. Every
// verb prints JSON (or the thing asked for) on stdout, problems on stderr,
// and exits 1 on failure — written to be driven by a coding agent.

import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { seam as bundledSeam, seamFor } from "../seam.js";
import { outlineOf, printOutline } from "./outline.js";

interface Endpoint {
  pid: number;
  port: number;
  token: string;
}

export interface EditorOptions {
  /** Pick the editor that has this file open (when several run). */
  file?: string;
}

const DIR = join(homedir(), ".seam", "editors");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Running editors' endpoints; files left by dead ones are cleaned up. */
function endpoints(): Endpoint[] {
  let names: string[];
  try {
    names = readdirSync(DIR).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: Endpoint[] = [];
  for (const name of names) {
    const path = join(DIR, name);
    try {
      const endpoint = JSON.parse(readFileSync(path, "utf-8")) as Endpoint;
      if (alive(endpoint.pid)) out.push(endpoint);
      else rmSync(path, { force: true });
    } catch {
      /* half-written or unreadable: skip */
    }
  }
  return out;
}

async function rpc<T = unknown>(endpoint: Endpoint, method: string, params: unknown = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${endpoint.port}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${endpoint.token}` },
      body: JSON.stringify({ method, params }),
    });
  } catch {
    throw new Error("could not reach the editor (is it still running?)");
  }
  const body = (await res.json()) as { result?: T; error?: string };
  if (body.error != null) throw new Error(body.error);
  return body.result as T;
}

interface Status {
  file: string | null;
  time: number;
  duration: number;
  playing: boolean;
  selection: string[];
  topLevelNodes: number;
  errors: string[];
}

/** The editor to talk to: the only one running, or the one with `--file` open. */
async function connect(options: EditorOptions): Promise<Endpoint> {
  const running = endpoints();
  if (running.length === 0) {
    throw new Error("no Seam editor is running. Ask the user to open the project in the Seam editor.");
  }
  if (options.file == null && running.length === 1) return running[0];
  const states = await Promise.all(
    running.map(async (endpoint) => ({ endpoint, file: (await rpc<Status>(endpoint, "status").catch(() => null))?.file })),
  );
  if (options.file != null) {
    const wanted = resolve(options.file);
    const match = states.find((s) => s.file != null && resolve(s.file) === wanted);
    if (!match) throw new Error(`no running editor has ${wanted} open`);
    return match.endpoint;
  }
  throw new Error(
    `several editors are running; pick one with --file:\n${states.map((s) => `  ${s.file ?? "(untitled)"}`).join("\n")}`,
  );
}

const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

/** JSON from an argument: literal JSON, `@path` for a file, or `-` for stdin. */
function readJson(arg: string | undefined): unknown {
  if (arg == null) throw new Error("missing JSON: pass it literally, as @file, or - for stdin");
  const text = arg === "-" ? readFileSync(0, "utf-8") : arg.startsWith("@") ? readFileSync(arg.slice(1), "utf-8") : arg;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`not valid JSON: ${(err as Error).message}`);
  }
}

/** `children.3` / the whole document for "." or nothing. */
const pathArg = (path: string | undefined): string => (path == null || path === "." ? "" : path);

export async function editorStatus(options: EditorOptions) {
  print(await rpc(await connect(options), "status"));
}

export async function editorGet(path: string | undefined, options: EditorOptions & { output?: string }) {
  const value = await rpc(await connect(options), "get", { path: pathArg(path) });
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (options.output) writeFileSync(options.output, text);
  else process.stdout.write(text);
}

export async function editorSet(
  path: string,
  json: string | undefined,
  options: EditorOptions & { select?: boolean },
) {
  const target = pathArg(path);
  const value = readJson(json);
  print(await rpc(await connect(options), "set", { path: target, value, ...(options.select && target ? { select: [target] } : {}) }));
}

export async function editorOutline(options: EditorOptions & { json?: boolean; depth?: string }) {
  const endpoint = await connect(options);
  const [{ file }, doc] = await Promise.all([rpc<Status>(endpoint, "status"), rpc(endpoint, "get", { path: "" })]);
  // The project's extensions come from its file on disk; the document is the
  // editor's live one (it may hold edits that are not saved yet).
  const instance = file ? await seamFor(file) : bundledSeam;
  const depth = options.depth != null ? Number(options.depth) : 2;
  const outline = outlineOf(instance, JSON.stringify(doc), depth);
  if (options.json) print({ file, ...outline });
  else printOutline(file ?? "(untitled)", outline);
}

export async function editorSelect(keys: string[], options: EditorOptions) {
  print(await rpc(await connect(options), "select", { keys }));
}

export async function editorSeek(time: string, options: EditorOptions) {
  print(await rpc(await connect(options), "seek", { time: Number(time) }));
}

export const editorCall = (method: string) => async (options: EditorOptions) => {
  print(await rpc(await connect(options), method));
};

export async function editorOpen(file: string, options: EditorOptions) {
  print(await rpc(await connect(options), "open", { file: resolve(file) }));
}

export async function editorScreenshot(options: EditorOptions & { output?: string }) {
  const shot = await rpc<{ png: string; width: number; height: number }>(await connect(options), "screenshot");
  const out = resolve(options.output ?? "seam-editor.png");
  writeFileSync(out, Buffer.from(shot.png, "base64"));
  print({ file: out, width: shot.width, height: shot.height });
}
