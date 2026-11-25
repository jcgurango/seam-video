import React, { useState, useRef, useCallback, useEffect, useMemo } from "react";
import type { Seam, ResolvedTimeline } from "@seam/core";
import {
  TimelineContext,
  TimelineCanvasContext,
  TimelineFrameContext,
  TimelineMediaContext,
  type TimelineMediaContextValue,
  type TimelineCanvasContextValue,
  type TimelineFrameContextValue,
  type TimelineFrameCallback,
} from "./TimelineContext.js";
import { MediaStore } from "../media/MediaStore.js";
import { AudioScheduler } from "../media/AudioScheduler.js";
import { FrameCoordinator } from "../media/FrameCoordinator.js";
import { WebGPURenderer } from "../media/gpu/WebGPURenderer.js";
import { buildRenderList } from "@seam/compositor";

interface TimelineProps {
  timeline: ResolvedTimeline;
  /** The host's Seam instance: the compositor's shader is built for its
   *  extension set, and self-drawing node types get their rasterizers from
   *  it. Read once, at mount. */
  seam: Seam;
  basePath: string;
  preserveTime?: boolean;
  initialTime?: number;
  children?: React.ReactNode;
}

interface CanvasMount {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
}

export default function Timeline({
  timeline,
  seam,
  basePath,
  preserveTime = false,
  initialTime = 0,
  children,
}: TimelineProps) {
  const [currentTime, setCurrentTime] = useState(initialTime);
  const [isPlaying, setIsPlaying] = useState(false);
  const [loop, setLoop] = useState(false);
  const rafRef = useRef<number>(0);

  // The <VideoCanvas> registered with us, if any. Stored as state so
  // the WebGPU init effect re-runs on (re)mount and as a ref so
  // gpuRender can read the latest dimensions without re-binding.
  const [canvasMount, setCanvasMount] = useState<CanvasMount | null>(null);
  const canvasMountRef = useRef<CanvasMount | null>(null);
  canvasMountRef.current = canvasMount;

  // Persistent instances
  const mediaStoreRef = useRef<MediaStore | null>(null);
  const audioSchedulerRef = useRef<AudioScheduler | null>(null);
  const coordinatorRef = useRef<FrameCoordinator | null>(null);
  const rendererRef = useRef<WebGPURenderer | null>(null);

  if (!mediaStoreRef.current) mediaStoreRef.current = new MediaStore();
  if (!audioSchedulerRef.current)
    audioSchedulerRef.current = new AudioScheduler();
  if (!coordinatorRef.current)
    coordinatorRef.current = new FrameCoordinator(seam);
  if (!rendererRef.current) rendererRef.current = new WebGPURenderer(seam);

  const mediaStore = mediaStoreRef.current;
  const audioScheduler = audioSchedulerRef.current;
  const coordinator = coordinatorRef.current;
  const renderer = rendererRef.current;

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      coordinatorRef.current?.dispose();
      audioSchedulerRef.current?.dispose();
      mediaStoreRef.current?.dispose();
      rendererRef.current?.dispose();
    };
  }, []);

  // Initialize WebGPU when the canvas element changes. We gate on
  // canvas *identity*, not on `renderer.ready`: a `register` call from
  // VideoCanvas can land while the previous init() is still awaiting
  // `requestAdapter`/`requestDevice`, so checking `ready` would
  // incorrectly fall through and start a second concurrent init that
  // races against the first and ends up rendering with bind groups
  // owned by the loser device. As long as we've kicked off init for
  // this canvas, we're done — width/height changes flow through
  // `renderer.resize` per frame and don't need a fresh device.
  const initCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const gpuRenderRef = useRef<((time: number) => void) | null>(null);
  useEffect(() => {
    if (!canvasMount) return;
    if (initCanvasRef.current === canvasMount.canvas) return;
    initCanvasRef.current = canvasMount.canvas;
    void renderer
      .init(canvasMount.canvas)
      // First paint: content that needs no async frame (shapes, text) has
      // nothing else to trigger it once the device is ready.
      .then(() => gpuRenderRef.current?.(currentTimeRef.current))
      .catch((err) => {
        console.error("WebGPU init failed:", err);
      });
  }, [renderer, canvasMount]);

  // Ref for latest currentTime — used by setTimeline to prime buffers at the
  // actual playhead on document changes, and by the frame-available callback.
  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;

  // Initialize coordinator when timeline changes
  useEffect(() => {
    const priming = preserveTime ? currentTimeRef.current : 0;
    if (!preserveTime) {
      setCurrentTime(0);
    }
    setIsPlaying(false);
    audioScheduler.pause();
    void coordinator.setTimeline(
      timeline,
      basePath,
      mediaStore,
      audioScheduler,
      priming
    );
  }, [timeline, basePath, mediaStore, audioScheduler, coordinator, preserveTime]);

  // Refs for rAF access to latest state
  const loopRef = useRef(loop);
  loopRef.current = loop;
  const durationRef = useRef(timeline.duration);
  durationRef.current = timeline.duration;
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;

  // ── Composited-frame subscription (read-side taps, e.g. Scopes) ──
  // Subscribers registered via the frame context. We only do readback work
  // when at least one is present, so the cost is opt-in.
  const frameSubsRef = useRef<Set<TimelineFrameCallback>>(new Set());
  // Lazily-created 2D scratch canvas the swapchain is downscaled onto for
  // readback. Downscaling keeps the per-frame drawImage+getImageData cheap;
  // scopes don't need full resolution.
  const readbackRef = useRef<{
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
  } | null>(null);
  const lastEmitRef = useRef(0);

  // Read the composited canvas back (downscaled) and push to subscribers.
  // No-op when nobody's listening. Throttled only during playback so paused
  // single renders (seek / panel open) always deliver.
  const emitFrame = useCallback((srcCanvas: HTMLCanvasElement) => {
    const subs = frameSubsRef.current;
    if (subs.size === 0) return;
    const sw = srcCanvas.width;
    const sh = srcCanvas.height;
    if (sw === 0 || sh === 0) return;

    if (isPlayingRef.current) {
      const now = performance.now();
      if (now - lastEmitRef.current < 33) return; // ~30fps during playback
      lastEmitRef.current = now;
    }

    // Downscale so the longest edge is <= 256px.
    const maxEdge = 256;
    const scale = Math.min(1, maxEdge / Math.max(sw, sh));
    const dw = Math.max(1, Math.round(sw * scale));
    const dh = Math.max(1, Math.round(sh * scale));

    let rb = readbackRef.current;
    if (!rb) {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      rb = { canvas, ctx };
      readbackRef.current = rb;
    }
    if (rb.canvas.width !== dw || rb.canvas.height !== dh) {
      rb.canvas.width = dw;
      rb.canvas.height = dh;
    }
    rb.ctx.drawImage(srcCanvas, 0, 0, dw, dh);
    const img = rb.ctx.getImageData(0, 0, dw, dh);
    const frame = { data: img.data, width: dw, height: dh };
    for (const cb of subs) {
      try {
        cb(frame);
      } catch (err) {
        console.error("[gpu] frame subscriber threw:", err);
      }
    }
  }, []);

  // GPU render function (called imperatively, not dependent on React)
  const gpuRender = useCallback(
    (time: number) => {
      if (!renderer.ready) return;
      const mount = canvasMountRef.current;
      if (!mount) return;
      // Sanity check: if the canvas the renderer is bound to has drifted
      // away from the one VideoCanvas is currently mounting, the render
      // will go to a stale offscreen target. This shouldn't happen with
      // the canvas-identity-gated init effect above, but log loudly if
      // it ever does.
      if (initCanvasRef.current !== mount.canvas) {
        console.warn(
          "[gpu] gpuRender: canvas mismatch — renderer initialised on a different canvas than is currently mounted"
        );
      }
      renderer.resize(mount.width, mount.height);
      const commands = buildRenderList(seam, 
        timelineRef.current,
        time,
        mount.width,
        mount.height,
        (node, at) => coordinator.getIntrinsicSize(node, at),
      );
      // Push per-frame inner-canvas sizes (animatable contentWidth) into the
      // text/map stores before compositing, so their textures rasterize at
      // the live size sampled by buildRenderList (single source of truth).
      coordinator.applyContentSizes(commands, time);
      renderer.render(commands, (clip) => coordinator.getFrame(clip, time));
      // Tap the freshly-composited canvas for read-side consumers (scopes).
      // Runs in the same task as the GPU submit, so the swapchain image is
      // still valid for drawImage.
      emitFrame(mount.canvas);
    },
    [renderer, coordinator, emitFrame, seam],
  );

  gpuRenderRef.current = gpuRender;

  // Wire up frame-available callback for re-renders on async seek / reload
  useEffect(() => {
    coordinator.onFrameAvailable = () => {
      gpuRender(currentTimeRef.current);
    };
    return () => {
      coordinator.onFrameAvailable = null;
    };
  }, [coordinator, gpuRender]);

  // A new timeline made only of synchronous content (shapes, text, maps)
  // has no frame arriving to trigger a repaint, so paint it now — otherwise
  // an edit to such a document stays invisible until the next seek. With
  // async media in play we wait for its first frame instead (painting now
  // would flash the clips out while their buffers re-prime). Declared after
  // the `setTimeline` effect, so it runs once the coordinator has the new
  // timeline.
  useEffect(() => {
    if (!coordinator.hasAsyncFrames) gpuRender(currentTimeRef.current);
  }, [timeline, coordinator, gpuRender]);

  // Re-render when the canvas (re)mounts or its dimensions change.
  useEffect(() => {
    if (canvasMount) gpuRender(currentTimeRef.current);
  }, [canvasMount, gpuRender]);

  // Playback loop — rAF only (no setInterval to avoid tick accumulation)
  useEffect(() => {
    if (!isPlaying) return;

    const tick = () => {
      const duration = durationRef.current;
      let t = audioScheduler.currentTime;

      if (t >= duration) {
        if (loopRef.current) {
          const wrapped = t % duration;
          audioScheduler.seekAll(wrapped);
          coordinator.onPlay(wrapped);
          t = wrapped;
        } else {
          setCurrentTime(duration);
          setIsPlaying(false);
          audioScheduler.pause();
          return;
        }
      }

      coordinator.tick(t, true, duration, loopRef.current);
      gpuRender(t);
      setCurrentTime(t);

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(rafRef.current);
    };
  }, [isPlaying, audioScheduler, coordinator, gpuRender]);

  const play = useCallback(() => {
    setCurrentTime((prev) => {
      const startTime = prev >= timeline.duration ? 0 : prev;
      coordinator.onPlay(startTime);
      void audioScheduler.play(startTime);
      setIsPlaying(true);
      return startTime;
    });
  }, [timeline.duration, audioScheduler, coordinator]);

  const pause = useCallback(() => {
    audioScheduler.pause();
    const t = audioScheduler.currentTime;
    setCurrentTime(t);
    setIsPlaying(false);
    gpuRender(t);
  }, [audioScheduler, gpuRender]);

  const restart = useCallback(() => {
    setCurrentTime(0);
    coordinator.onPlay(0);
    void audioScheduler.play(0);
    setIsPlaying(true);
  }, [audioScheduler, coordinator]);

  const seek = useCallback(
    (time: number) => {
      setCurrentTime(time);
      coordinator.onSeek(time, timeline.duration, loopRef.current);
      audioScheduler.seekAll(time);
      gpuRender(time);
      // Audible scrub feedback while paused. seekAll() above already cancelled
      // any previous scrub, so repeated fast seeks just keep replacing the
      // current one.
      if (!isPlayingRef.current) {
        coordinator.scrub(time);
      }
    },
    [audioScheduler, coordinator, timeline.duration, gpuRender],
  );

  const ctx = {
    currentTime,
    totalDuration: timeline.duration,
    isPlaying,
    loop,
    basePath,
    play,
    pause,
    restart,
    seek,
    setLoop,
  };

  const subscribeFrame = useCallback(
    (cb: TimelineFrameCallback) => {
      frameSubsRef.current.add(cb);
      // Prime an immediate frame so the consumer shows something while paused.
      // During playback the rAF loop delivers frames, so don't force one here.
      if (!isPlayingRef.current) gpuRender(currentTimeRef.current);
      return () => {
        frameSubsRef.current.delete(cb);
      };
    },
    [gpuRender],
  );

  const frameCtx = useMemo<TimelineFrameContextValue>(
    () => ({ subscribeFrame }),
    [subscribeFrame],
  );

  const mediaSubsRef = useRef<Set<() => void>>(new Set());
  useEffect(() => {
    coordinator.onMediaSize = () => {
      for (const cb of mediaSubsRef.current) cb();
    };
    return () => {
      coordinator.onMediaSize = null;
    };
  }, [coordinator]);
  const mediaCtx = useMemo<TimelineMediaContextValue>(
    () => ({
      getMediaSize: (node) => coordinator.getMediaSize(node),
      subscribeMediaSizes: (cb) => {
        mediaSubsRef.current.add(cb);
        return () => {
          mediaSubsRef.current.delete(cb);
        };
      },
    }),
    [coordinator],
  );

  const canvasCtx = useMemo<TimelineCanvasContextValue>(
    () => ({
      registerCanvas: (canvas, width, height) => {
        setCanvasMount({ canvas, width, height });
      },
      unregisterCanvas: (canvas) => {
        setCanvasMount((cur) => (cur?.canvas === canvas ? null : cur));
      },
    }),
    [],
  );

  return (
    <TimelineContext.Provider value={ctx}>
      <TimelineFrameContext.Provider value={frameCtx}>
        <TimelineMediaContext.Provider value={mediaCtx}>
          <TimelineCanvasContext.Provider value={canvasCtx}>
            {children}
          </TimelineCanvasContext.Provider>
        </TimelineMediaContext.Provider>
      </TimelineFrameContext.Provider>
    </TimelineContext.Provider>
  );
}
