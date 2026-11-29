/**
 * Headless render orchestration: a .seam file → mp4, entirely in-process.
 *
 *   compile/resolve (@seam/core) → per frame: buildRenderList (@seam/compositor)
 *   → decode active frames (mediabunny) → composite (Dawn) → read back
 *   → encode (mediabunny) → mux mp4.
 *
 * Drawables: clip / static / text / extension nodes decode or rasterize in `FrameSource`;
 * `rect` / `circle` are analytic fills the compositor draws itself.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  DEFAULT_CANVAS_HEIGHT,
  DEFAULT_CANVAS_WIDTH,
  asExtensionNode,
  resolveSpatial,
} from "@seam/core";
import type {
  ResolvedChild,
  ResolvedClip,
  ResolvedStatic,
  Seam,
} from "@seam/core";
import { Compositor, buildRenderList } from "@seam/compositor";
import {
  Output,
  Mp4OutputFormat,
  FilePathTarget,
  VideoSampleSource,
  AudioBufferSource,
  VideoSample,
  QUALITY_VERY_LOW,
  QUALITY_LOW,
  QUALITY_MEDIUM,
  QUALITY_HIGH,
  QUALITY_VERY_HIGH,
  type Quality,
} from "mediabunny";
import { createGpuDevice } from "./gpu.js";
import { NodeBackend } from "./NodeBackend.js";
import { FrameSource, collectDrawables } from "./frameSource.js";
import { renderAudioMix, timelineHasAudio } from "./audio.js";
import { applyAgc, type AgcOptions, type AgcReport } from "./loudness.js";
import { AudioBuffer as NWAudioBufferCtor } from "node-web-audio-api";
import { BlockStores, CutPlanner, cutsFromTimeline } from "@seam/media-source";
import type { AudioBuffer as NWAudioBuffer } from "node-web-audio-api";

/** Encode quality presets (video + audio bitrate). Each maps to a mediabunny
 *  `Quality` — a subjective tier whose actual bitrate scales with resolution ×
 *  frame rate, not a fixed kbps. */
export type QualityPreset =
  | "very-low"
  | "low"
  | "medium"
  | "high"
  | "very-high";

export const QUALITY_PRESETS: Record<QualityPreset, Quality> = {
  "very-low": QUALITY_VERY_LOW,
  low: QUALITY_LOW,
  medium: QUALITY_MEDIUM,
  high: QUALITY_HIGH,
  "very-high": QUALITY_VERY_HIGH,
};

export const DEFAULT_QUALITY: QualityPreset = "high";

/** The audio mix walks every cut's bytes up front and the frame loop walks
 *  them again, so a batch render wants the whole project's cut spans resident
 *  (≈ 5 MiB per second of high-bitrate phone footage) — far above the
 *  browser's 192 MiB default. */
export const DEFAULT_REMOTE_CACHE_BYTES = 1024 << 20;

export interface RenderOptions {
  fps?: number;
  /** Byte budget of the remote-source block cache (default 1 GiB). Only
   *  matters for `http(s)://` sources (remote .seam). */
  remoteCacheBytes?: number;
  width?: number;
  height?: number;
  /** Encode quality tier for video + audio (default `"high"`). */
  quality?: QualityPreset;
  /** Readback ring depth — how many frames' GPU→CPU readbacks stay in flight
   *  at once (default 3 / triple-buffered). Higher keeps the GPU fed but uses
   *  more staging memory. */
  bufferCount?: number;
  /** Source proxy swaps (`--proxy ORIGINAL:REPLACEMENT`): any node whose
   *  `source` exactly equals a key renders the mapped value instead. Verbatim
   *  match, no path resolution. */
  proxies?: Map<string, string>;
  /** Automatic gain control on the final mix (`--agc`): ride the short-term
   *  loudness toward the target, trim the integrated loudness onto it exactly
   *  and true-peak limit — defaults land on −14 LUFS / −1 dBTP, what Instagram
   *  Reels, YouTube Shorts and TikTok normalise to. `true` = defaults. */
  agc?: boolean | AgcOptions;
  onProgress?: (frame: number, total: number) => void;
}

export interface RenderResult {
  output: string;
  frames: number;
  width: number;
  height: number;
  duration: number;
  /** What `agc` measured and did (only when it ran and there was audio). */
  loudness?: AgcReport;
}

/** Run `applyAgc` over a rendered mix buffer, returning a fresh buffer. */
function agcBuffer(
  buf: NWAudioBuffer,
  options: AgcOptions,
): { buffer: NWAudioBuffer; report: AgcReport } {
  const channels: Float32Array[] = [];
  for (let c = 0; c < buf.numberOfChannels; c++) channels.push(buf.getChannelData(c));
  const { channels: out, report } = applyAgc(channels, buf.sampleRate, options);
  const buffer = new NWAudioBufferCtor({
    length: buf.length,
    numberOfChannels: buf.numberOfChannels,
    sampleRate: buf.sampleRate,
  });
  out.forEach((ch, c) => buffer.copyToChannel(ch, c));
  return { buffer, report };
}

/** Swap media sources that exactly equal a proxy key — clip/static/audio
 *  `source`, plus every field an extension node type flags `source` (a map's
 *  pmtiles) — recursing compositions and extension containers. Verbatim
 *  match, mutates the (local) resolved tree in place so probe/decode/audio
 *  all see the replacement. */
function applyProxies(
  seam: Seam,
  children: ResolvedChild[],
  proxies: Map<string, string>,
): void {
  if (proxies.size === 0) return;
  for (const child of children) {
    const ext = asExtensionNode(child);
    if (ext) {
      const rec = ext as unknown as Record<string, unknown>;
      for (const f of seam.nodeTypes.get(ext.type)?.fields ?? []) {
        if (f.type !== "string" || !f.source) continue;
        const current = rec[f.key];
        const replacement = typeof current === "string" ? proxies.get(current) : undefined;
        if (replacement != null) rec[f.key] = replacement;
      }
      if (ext.children) applyProxies(seam, ext.children, proxies);
      continue;
    }
    if (child.type === "clip" || child.type === "static" || child.type === "audio") {
      const replacement = proxies.get(child.source);
      if (replacement != null) child.source = replacement;
    }
    if (child.type === "composition") {
      applyProxies(seam, child.children, proxies);
    }
  }
}

/** Collect clip + static nodes (recursing compositions and extension
 *  containers) so their
 *  dimensions can be warmed up before the frame loop's buildRenderList needs
 *  them. */
function collectMediaNodes(
  children: ResolvedChild[],
  clips: Set<ResolvedClip>,
  statics: Set<ResolvedStatic>,
): void {
  for (const child of children) {
    if (child.type === "clip") clips.add(child);
    else if (child.type === "static") statics.add(child);
    else if (child.type === "composition") collectMediaNodes(child.children, clips, statics);
    else {
      const kids = asExtensionNode(child)?.children;
      if (kids) collectMediaNodes(kids, clips, statics);
    }
  }
}

export async function renderSeamToFile(
  seam: Seam,
  seamPath: string,
  outPath: string,
  options: RenderOptions = {},
): Promise<RenderResult> {
  const fps = options.fps ?? 30;

  // ── compile + resolve (mirrors the CLI/MLT path) ──
  const json = readFileSync(seamPath, "utf-8");
  const parsed = seam.parseSeamFile(json);
  if (!parsed.success) {
    throw new Error(`seam validation failed:\n  ${parsed.errors.join("\n  ")}`);
  }
  const { doc, errors } = seam.compileSeamFile(parsed.data);
  if (errors.length > 0) {
    throw new Error(
      `seam compile failed:\n  ${errors.map((e) => `${e.source}: ${e.message}`).join("\n  ")}`,
    );
  }
  const temporal = seam.resolveComposition(doc);
  // The timeline's own canvas (what it is laid out on) and the output size
  // (what is encoded). `--width` / `--height` change only the latter: the
  // render list scales the canvas into the output. Laying out at the output
  // size instead would re-flow a project that authors no canvas.
  const canvasWidth = (temporal.contentWidth as number | undefined) ?? DEFAULT_CANVAS_WIDTH;
  const canvasHeight = (temporal.contentHeight as number | undefined) ?? DEFAULT_CANVAS_HEIGHT;
  const width = options.width ?? canvasWidth;
  const height = options.height ?? canvasHeight;
  const timeline = resolveSpatial(temporal, canvasWidth, canvasHeight);
  // Swap proxied sources before anything reads them (decode, audio, maps).
  if (options.proxies) applyProxies(seam, timeline.children, options.proxies);
  const basePath = dirname(seamPath);

  // Optional phase timing (SEAM_NEXT_TIMING=1) — startup work happens before
  // the first frame logs, so this attributes that latency.
  let lastMark = Date.now();
  const mark = (label: string): void => {
    if (!process.env.SEAM_NEXT_TIMING) return;
    const now = Date.now();
    process.stderr.write(`[timing] ${label}: ${((now - lastMark) / 1000).toFixed(1)}s\n`);
    lastMark = now;
  };
  mark("compile+resolve");

  let output: Output | null = null;
  let stores: BlockStores | null = null;
  let planner: CutPlanner | null = null;
  // Owns the clip decode cursors + the map tile pool; closed in `finally`.
  let frameSource: FrameSource | null = null;
  try {
    // Kick off the audio mix concurrently with the frame loop instead of
    // blocking on it up front. The OpenLayers map path used to install global
    // jsdom DOM shims (Event/EventTarget) that broke node-web-audio-api's
    // OfflineAudioContext, which forced audio to run as an isolated pass before
    // anything else; maps now render via @seam/map with no global shims, so the
    // offline mix can render on its own thread while the GPU frame loop runs.
    // We only need the structural presence of audio synchronously (to declare
    // the muxer's audio track before output.start()); the rendered buffer is
    // folded in after the frame loop. Settle into an object so a decode error
    // can't surface as an unhandledRejection during the loop — it's re-thrown
    // when we await below.
    const hasAudio = timelineHasAudio(timeline);
    // Remote sources: one block-cache registry for the whole render; the
    // planner warms each upcoming cut (keyframe → out point) ahead of the
    // frame loop and ranks eviction by timeline distance from the playhead.
    stores = new BlockStores({ budgetBytes: options.remoteCacheBytes ?? DEFAULT_REMOTE_CACHE_BYTES });
    planner = new CutPlanner({ stores });
    planner.setCuts(cutsFromTimeline(timeline));
    const audioMixSettled: Promise<
      { buf: NWAudioBuffer | null } | { err: unknown }
    > = hasAudio
      ? renderAudioMix(timeline, basePath, timeline.duration, stores).then(
          (buf) => ({ buf }),
          (err) => ({ err }),
        )
      : Promise.resolve({ buf: null });

    // ── GPU + frame source ──
    const bufferCount = options.bufferCount ?? 3;
    const device = await createGpuDevice();
    const backend = new NodeBackend(device, bufferCount);
    const compositor = new Compositor<ReturnType<FrameSource["get"]>>(backend, seam);
    compositor.init();
    compositor.resize(width, height);

    // Warm up media dims so getIntrinsicSize resolves during buildRenderList:
    // clips by source (video dims), statics decoded once. Maps rasterize on
    // demand in the loop (their tile pool warms as frames go).
    const clipNodes = new Set<ResolvedClip>();
    const staticNodes = new Set<ResolvedStatic>();
    collectMediaNodes(timeline.children, clipNodes, staticNodes);
    const source = (frameSource = new FrameSource(basePath, stores, seam));
    for (const clip of clipNodes) await source.openSource(clip.source);
    for (const node of staticNodes) await source.openStatic(node);
    mark("gpu+warmup");

    // ── encoder + muxer ──
    output = new Output({
      format: new Mp4OutputFormat(),
      target: new FilePathTarget(outPath),
    });
    const quality = QUALITY_PRESETS[options.quality ?? DEFAULT_QUALITY];
    const videoSource = new VideoSampleSource({ codec: "avc", bitrate: quality });
    output.addVideoTrack(videoSource, { frameRate: fps });
    const audioSource = hasAudio
      ? new AudioBufferSource({ codec: "aac", bitrate: quality })
      : null;
    if (audioSource) output.addAudioTrack(audioSource);
    await output.start();

    // ── frame loop (triple-buffered readback) ──
    // Each compositor.render() submits the frame's GPU work + starts its
    // readback without blocking; we only drain (await + encode) the oldest
    // frame once the ring is full, so the GPU stays fed instead of stalling on
    // one mapAsync per frame. Frames drain FIFO, so `encoded` is the frame index.
    const total = Math.max(1, Math.round(timeline.duration * fps));
    let encoded = 0;
    // `SEAM_FRAME_HASHES=<file>`: write one line per frame — its index and a
    // checksum of the raw composited RGBA, BEFORE encoding. Two renders can
    // then be compared exactly (`diff a.txt b.txt` names the frames that
    // differ) without the video encoder smearing a one-frame difference
    // across a whole GOP.
    const hashPath = process.env.SEAM_FRAME_HASHES;
    const frameHashes: string[] = [];
    const encodeNext = async (pixels: Uint8Array): Promise<void> => {
      if (hashPath) {
        frameHashes.push(`${encoded} ${createHash("sha1").update(pixels).digest("hex")}`);
      }
      const sample = new VideoSample(pixels, {
        format: "RGBA",
        codedWidth: width,
        codedHeight: height,
        timestamp: encoded / fps,
        duration: 1 / fps,
        // The compositor's readback is gamma-encoded full-range RGB (sRGB-ish,
        // 709 primaries). The patched @mediabunny/server encoder converts it
        // to BT.709 limited-range YUV and tags the bitstream + container to
        // match (VUI + colr) — see patches/@mediabunny__server@1.48.1.patch.
        colorSpace: {
          primaries: "bt709",
          transfer: "iec61966-2-1",
          matrix: "rgb",
          fullRange: true,
        },
      });
      await videoSource.add(sample);
      sample.close();
      encoded++;
      options.onProgress?.(encoded, total);
    };

    let tPrep = 0;
    let tRender = 0;
    let tDrain = 0;
    for (let i = 0; i < total; i++) {
      // Keep a free ring slot before submitting the next frame.
      while (backend.inFlightCount >= bufferCount) {
        const d0 = performance.now();
        await encodeNext(await backend.drainOldest());
        tDrain += performance.now() - d0;
      }
      const t = i / fps;
      planner.update(t);
      const commands = buildRenderList(seam, timeline, t, width, height, (node, at) =>
        source.intrinsicSize(node, at),
      );
      const p0 = performance.now();
      await source.prepare(collectDrawables(commands));
      const p1 = performance.now();
      await compositor.render(commands, (clip) => source.get(clip));
      tRender += performance.now() - p1;
      tPrep += p1 - p0;
    }
    if (process.env.SEAM_NEXT_TIMING) {
      process.stderr.write(
        `[timing] loop split: prepare ${(tPrep / 1000).toFixed(1)}s, render ${(tRender / 1000).toFixed(1)}s, drain+encode ${(tDrain / 1000).toFixed(1)}s\n`,
      );
      if (planner.cutCount > 0) {
        const st = stores.stats();
        process.stderr.write(
          `[timing] remote cache: ${st.requests} requests, ${(st.bytesFetched / 2 ** 20).toFixed(1)} MiB fetched, ${st.hits} hits / ${st.misses} misses, ${st.evictions} evictions\n`,
        );
      }
    }
    // Drain the tail.
    while (backend.inFlightCount > 0) {
      await encodeNext(await backend.drainOldest());
    }
    if (hashPath) writeFileSync(hashPath, frameHashes.join("\n") + "\n");
    mark("frame loop");

    // Fold in the audio mix that rendered alongside the frame loop. The await
    // here is just the residual — the mix has usually finished mid-loop.
    const audioResult = await audioMixSettled;
    if ("err" in audioResult) throw audioResult.err;
    mark("audio residual");
    let loudness: AgcReport | undefined;
    if (audioSource && audioResult.buf) {
      let mix = audioResult.buf;
      if (options.agc) {
        const agc = agcBuffer(mix, options.agc === true ? {} : options.agc);
        mix = agc.buffer;
        loudness = agc.report;
        mark("agc");
      }
      await audioSource.add(mix);
    }

    await output.finalize();
    compositor.dispose();
    backend.dispose();

    return {
      output: outPath,
      frames: total,
      width,
      height,
      duration: timeline.duration,
      loudness,
    };
  } catch (err) {
    // Close the half-written output so its FileHandle doesn't get collected
    // while still open — on Node ≥ 24 that's a fatal ERR_INVALID_STATE that
    // masks the real failure (and leaves a stray 0-byte mp4 fd behind).
    if (output && output.state !== "finalized") {
      await output.cancel().catch(() => {});
    }
    throw err;
  } finally {
    await frameSource?.dispose();
    planner?.dispose();
    stores?.dispose();
  }
}
