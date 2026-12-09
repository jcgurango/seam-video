// Mounts an extension's viewport gizmo (`EditorExtension.gizmos`) over the
// preview for the one selected node, in place of the editor's own transform
// gizmo, and hands it what the contract in `@seam/core`'s `editor-api.ts`
// promises: where the node's inner canvas is on screen, the node's time, and
// field access that applies the editor's keyframe rule (a keyframed field is
// edited one keyframe at a time, while the playhead is on it).

import React, { useEffect, useMemo, useReducer, useRef, type ComponentType } from "react";
import {
  isKeyframed,
  sampleNumber,
  sampleVector,
  type Child,
  type EditorGizmo,
  type EditorGizmoProps,
  type FieldSpec,
  type GizmoPoint,
  type Keyframed,
  type ResolvedTimeline,
  type SeamFile,
} from "@seam/core";
import { useTimeline, useTimelineMedia } from "@seam/preview";
import type { GizmoSurface } from "@seam/preview";
import type { History } from "./useHistory.js";
import { getNodeAtPath, parsePath, updateNodeAtPath } from "./nodePath.js";
import { apply, invert, locateNode, rotateVec, type LocatedNode } from "./viewportLocate.js";
import { activeKeyframeIndex, nodeClock } from "./playheadKeyframe.js";
import { patchKeyframe, type AnyKeyframe } from "./propertyCatalog.js";
import { useSeam } from "./seamContext.js";

interface ExtensionGizmoHostProps {
  gizmo: EditorGizmo;
  surface: GizmoSurface;
  /** Root canvas size (px) — the space `surface` displays. */
  canvasWidth: number;
  canvasHeight: number;
  document: SeamFile;
  selectedKey: string;
  /** The editor timeline (scripts off, root `uncropped`). */
  timeline: ResolvedTimeline;
  history: History<SeamFile>;
}

export default function ExtensionGizmoHost(props: ExtensionGizmoHostProps) {
  const { gizmo, surface, canvasWidth, canvasHeight, document, selectedKey, timeline, history } = props;
  const seam = useSeam();
  const { currentTime } = useTimeline();
  const media = useTimelineMedia();
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => media.subscribeMediaSizes(bump), [media]);

  const compiled = useMemo(() => {
    try {
      return seam.compileSeamFile(document, { runScripts: false }).doc;
    } catch {
      return null;
    }
  }, [document, seam]);

  const path = useMemo(() => parsePath(selectedKey), [selectedKey]);
  const node = getNodeAtPath(document, path) as Child | null | undefined;
  const indices = useMemo(() => {
    const out: number[] = [];
    for (const seg of path) {
      if (seg.field !== "children") return null;
      out.push(seg.index);
    }
    return out;
  }, [path]);

  const located: LocatedNode | null =
    compiled && indices && node
      ? locateNode(seam, compiled, timeline, indices, currentTime, media.getMediaSize)
      : null;
  const clock = node ? nodeClock(seam, timeline, document, path, currentTime) : null;

  // Everything the stable objects below read, as of the latest render — a
  // drag keeps the handlers it started with.
  const live = useRef({ seam, document, path, node, located, clock, surface, canvasWidth, canvasHeight, history });
  live.current = { seam, document, path, node, located, clock, surface, canvasWidth, canvasHeight, history };

  const fields = useMemo<EditorGizmoProps["fields"]>(() => {
    const record = () => (live.current.node ?? {}) as unknown as Record<string, unknown>;
    const specOf = (key: string): FieldSpec | undefined => {
      const { seam: s, node: n } = live.current;
      return (
        (n ? s.nodeTypes.get(n.type)?.fields?.find((f) => f.key === key) : undefined) ??
        s.fields.find((f) => f.key === key)
      );
    };
    const editable = (key: string): boolean => {
      const value = record()[key];
      if (!isKeyframed(value as Keyframed<unknown>)) return true;
      return activeKeyframeIndex(value as AnyKeyframe[], live.current.clock) != null;
    };
    return {
      get(key) {
        const value = record()[key];
        const { clock: c } = live.current;
        if (value == null || !isKeyframed(value as Keyframed<unknown>) || !c) return value;
        const spec = specOf(key);
        if (spec?.type === "vector") return sampleVector(value as Keyframed<readonly number[]>, c.t, c.duration);
        if (spec?.type === "number") {
          return spec.sample
            ? spec.sample(value, c.t, c.duration)
            : sampleNumber(value as Keyframed<number>, c.t, c.duration);
        }
        // Anything else: the keyframe the playhead is on, else the first.
        const list = value as AnyKeyframe[];
        return list[activeKeyframeIndex(list, c) ?? 0]?.[1];
      },
      editable,
      set(values, opts) {
        const { seam: s, document: doc, path: at, clock: c, history: h } = live.current;
        let changed = false;
        const next = updateNodeAtPath(doc, at, (current) => {
          const out = { ...(current as unknown as Record<string, unknown>) };
          for (const [key, value] of Object.entries(values)) {
            const authored = out[key];
            if (isKeyframed(authored as Keyframed<unknown>)) {
              const index = activeKeyframeIndex(authored as AnyKeyframe[], c);
              if (index == null) continue; // off its keyframes: left alone
              out[key] = patchKeyframe(authored as AnyKeyframe[], index, { value });
            } else if (value === undefined) delete out[key];
            else out[key] = value;
            changed = true;
          }
          return out as unknown as Child;
        });
        if (!changed) return;
        const checked = s.validate(next);
        if (!checked.success) return;
        if (opts?.coalesce) h.replace(checked.data);
        else h.push(checked.data);
      },
    };
  }, []);

  /** Client px → the node's inner-canvas px, through the latest geometry. */
  const toInner = useMemo(
    () =>
      (clientX: number, clientY: number): GizmoPoint => {
        const { located: geom, surface: sf, canvasWidth: cw, canvasHeight: ch } = live.current;
        if (!geom?.canvas) return { x: 0, y: 0 };
        const toParent = invert(geom.parentToCanvas);
        if (!toParent) return { x: 0, y: 0 };
        const n = sf.toNorm(clientX, clientY);
        const q = apply(toParent, { x: n.x * cw, y: n.y * ch });
        const local = rotateVec({ x: q.x - geom.pivot.x, y: q.y - geom.pivot.y }, -geom.rotation);
        const bx = geom.pivot.x + local.x - geom.box.x;
        const by = geom.pivot.y + local.y - geom.box.y;
        return {
          x: geom.box.width > 0 ? (bx / geom.box.width) * geom.canvas.width : 0,
          y: geom.box.height > 0 ? (by / geom.box.height) * geom.canvas.height : 0,
        };
      },
    [],
  );

  const Component = useMemo(() => gizmo.component as ComponentType<EditorGizmoProps>, [gizmo]);

  if (!node || !located?.canvas || !clock) return null;

  const sx = surface.rect.width / canvasWidth;
  const sy = surface.rect.height / canvasHeight;
  const { box, pivot, rotation } = located;
  const corner = (hx: number, hy: number): GizmoPoint => {
    const v = rotateVec({ x: box.x + hx * box.width - pivot.x, y: box.y + hy * box.height - pivot.y }, rotation);
    const c = apply(located.parentToCanvas, { x: pivot.x + v.x, y: pivot.y + v.y });
    return { x: c.x * sx, y: c.y * sy };
  };

  const dataField = seam.nodeTypes.get(node.type)?.data?.field;
  const source = dataField ? (node as unknown as Record<string, unknown>)[dataField] : undefined;

  return (
    <Component
      seam={seam}
      node={node}
      target={selectedKey}
      data={typeof source === "string" ? seam.getNodeData(node.type, source) : undefined}
      time={{ t: clock.t, duration: clock.duration }}
      canvas={{
        width: located.canvas.width,
        height: located.canvas.height,
        corners: [corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 1)],
        toInner,
      }}
      fields={fields}
    />
  );
}
