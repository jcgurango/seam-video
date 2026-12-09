// The window's side of the editor's local control endpoint (docs/agents.md):
// answers the calls a coding agent makes through `seam editor …`. The main
// process relays each call here (`platform.agent`); this component, mounted
// INSIDE `<Timeline>` so it can reach the transport, answers from the
// editor's own state.
//
// Every call that changes the document goes through the same door as a
// human edit: validated against the project's Seam instance, one undo step.

import { useEffect, useRef } from "react";
import { useTimeline } from "@seam/preview";
import type { Seam, SeamFile } from "@seam/core";
import type { Platform } from "./platform/types.js";
import { getNodeAtPath, parsePath, updateNodeAtPath } from "./nodePath.js";

export interface AgentBridgeProps {
  platform: Platform;
  seam: Seam;
  document: SeamFile;
  filePath: string | null;
  selection: string[];
  /** Problems the editor currently shows for the document (compile / resolve). */
  errors: string[];
  /** Commit a document as one undo step. */
  edit(doc: SeamFile): void;
  select(keys: string[]): void;
  save(): Promise<void>;
  open(json: string, filePath: string): Promise<void>;
  undo(): boolean;
  redo(): boolean;
}

type Params = Record<string, unknown>;

const text = (v: unknown, name: string): string => {
  if (typeof v !== "string") throw new Error(`"${name}" must be a string`);
  return v;
};

export default function AgentBridge(props: AgentBridgeProps) {
  const timeline = useTimeline();
  // Latest values, read when a call arrives: the handler registers once.
  const live = useRef({ ...props, timeline });
  live.current = { ...props, timeline };

  const { platform } = props;
  useEffect(() => {
    if (!platform.agent) return;

    /** Validate `doc` and commit it; throws with the problems otherwise. */
    const commit = (doc: unknown): void => {
      const { seam, edit } = live.current;
      const checked = seam.validate(doc);
      if (!checked.success) throw new Error(`the document does not validate:\n${checked.errors.join("\n")}`);
      // It must also lay out: a cycle of anchors validates but cannot be shown.
      try {
        const { doc: compiled } = seam.compileSeamFile(checked.data, { runScripts: false });
        seam.resolveComposition(compiled);
      } catch (err) {
        throw new Error(`the document does not resolve: ${err instanceof Error ? err.message : String(err)}`);
      }
      edit(checked.data);
    };

    const status = () => {
      const { filePath, selection, errors, timeline: t, document } = live.current;
      return {
        file: filePath,
        time: t.currentTime,
        duration: t.totalDuration,
        playing: t.isPlaying,
        selection,
        topLevelNodes: document.children?.length ?? 0,
        errors,
      };
    };

    const methods: Record<string, (params: Params) => unknown | Promise<unknown>> = {
      status,
      get: ({ path }) => {
        const { document } = live.current;
        if (path == null || path === "") return document;
        const node = getNodeAtPath(document, parsePath(text(path, "path")));
        if (node == null) throw new Error(`no node at ${String(path)}`);
        return node;
      },
      set: ({ path, value, select }) => {
        const { document } = live.current;
        if (value == null || typeof value !== "object") throw new Error(`"value" must be a JSON object`);
        if (path == null || path === "") commit(value);
        else {
          const at = parsePath(text(path, "path"));
          if (getNodeAtPath(document, at) == null) throw new Error(`no node at ${String(path)}`);
          commit(updateNodeAtPath(document, at, () => value as never));
        }
        if (Array.isArray(select)) live.current.select(select.map(String));
        return { ok: true, path: path ?? "" };
      },
      select: ({ keys }) => {
        if (!Array.isArray(keys)) throw new Error(`"keys" must be a list of node paths`);
        const { document } = live.current;
        for (const key of keys) {
          if (getNodeAtPath(document, parsePath(text(key, "key"))) == null) throw new Error(`no node at ${key}`);
        }
        live.current.select(keys as string[]);
        return { selection: keys };
      },
      seek: ({ time }) => {
        if (typeof time !== "number" || !Number.isFinite(time)) throw new Error(`"time" must be a number of seconds`);
        live.current.timeline.seek(Math.max(0, time));
        return { time: Math.max(0, time) };
      },
      play: () => (live.current.timeline.play(), { playing: true }),
      pause: () => (live.current.timeline.pause(), { playing: false }),
      undo: () => ({ undone: live.current.undo() }),
      redo: () => ({ redone: live.current.redo() }),
      save: async () => {
        if (!live.current.filePath) throw new Error("the document has never been saved: the user has to pick where (File → Save As)");
        await live.current.save();
        return { file: live.current.filePath };
      },
      open: async ({ file }) => {
        const filePath = text(file, "file");
        await live.current.open(await platform.agent!.readProject(filePath), filePath);
        return { file: filePath };
      },
    };

    return platform.agent.onRequest((method, params) => {
      const run = methods[method];
      if (!run) throw new Error(`unknown method "${method}"`);
      return run((params ?? {}) as Params);
    });
  }, [platform]);

  return null;
}
