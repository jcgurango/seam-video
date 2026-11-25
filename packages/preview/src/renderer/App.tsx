import React, { useState, useEffect, useRef } from "react";
import * as core from "@seam/core";
import { createSeam, type ResolvedTimeline, type Seam } from "@seam/core";
import { evaluateExtension, provideHostModules } from "@seam/extension-loader";
import Player from "./components/Player.js";
import { seam as bundledSeam } from "../seam.js";
import { setMapBasePath } from "./mapBasePath.js";

/** A project extension as the main process sends it: bundled code. */
interface ExtensionCode {
  entry: string;
  code: string;
}

interface TimelineUpdate {
  timeline: ResolvedTimeline;
  basePath: string;
  /** The project's own extensions (empty for most projects). */
  extensions: ExtensionCode[];
}

declare global {
  interface Window {
    seamApi: {
      onTimelineUpdate: (cb: (data: TimelineUpdate) => void) => void;
      onTimelineError: (cb: (errors: string[]) => void) => void;
      getInitialTimeline: () => Promise<TimelineUpdate | null>;
    };
  }
}

// Project extensions share this window's core.
provideHostModules({ "@seam/core": core as unknown as Record<string, unknown> });

export default function App() {
  const [timeline, setTimeline] = useState<ResolvedTimeline | null>(null);
  const [basePath, setBasePath] = useState<string>("");
  const [errors, setErrors] = useState<string[]>([]);
  // The instance the player draws with: the bundled set, plus the project's
  // own extensions when it lists any. `generation` rebuilds the player (its
  // shader and rasterizers belong to one instance).
  const [instance, setInstance] = useState<{ seam: Seam; generation: number }>({
    seam: bundledSeam,
    generation: 0,
  });
  const loadedCode = useRef("[]");

  useEffect(() => {
    // Apply updates in arrival order (evaluating extensions is async).
    let queue: Promise<void> = Promise.resolve();
    const apply = (data: TimelineUpdate) => {
      queue = queue.then(async () => {
        try {
          const key = JSON.stringify(data.extensions ?? []);
          if (key !== loadedCode.current) {
            const project = [];
            for (const ext of data.extensions ?? []) project.push(await evaluateExtension(ext));
            const seam =
              project.length > 0 ? createSeam([...bundledSeam.extensions, ...project]) : bundledSeam;
            loadedCode.current = key;
            setInstance((prev) => ({ seam, generation: prev.generation + 1 }));
          }
          // Update the module-level map basePath before the timeline state so the
          // boot-registered pmtiles resolver sees it on the first map render.
          setMapBasePath(data.basePath);
          setTimeline(data.timeline);
          setBasePath(data.basePath);
          setErrors([]);
        } catch (err) {
          setErrors([err instanceof Error ? err.message : String(err)]);
        }
      });
    };

    window.seamApi.getInitialTimeline().then((data) => {
      if (data) apply(data);
    });
    window.seamApi.onTimelineUpdate(apply);
    window.seamApi.onTimelineError((errs) => {
      setErrors(errs);
    });
  }, []);

  if (errors.length > 0) {
    return (
      <div style={{ padding: 20, color: "#ff6b6b", fontFamily: "monospace" }}>
        <h2>Validation Errors</h2>
        <ul>
          {errors.map((err, i) => (
            <li key={i} style={{ whiteSpace: "pre-wrap" }}>{err}</li>
          ))}
        </ul>
      </div>
    );
  }

  if (!timeline) {
    return (
      <div
        style={{
          padding: 20,
          color: "#999",
          fontFamily: "sans-serif",
          textAlign: "center",
          marginTop: 100,
        }}
      >
        Loading...
      </div>
    );
  }

  return <Player key={instance.generation} timeline={timeline} seam={instance.seam} basePath={basePath} />;
}
