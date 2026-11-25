import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import {
  ALL_FORMATS,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  FilePathSource,
  FilePathTarget,
  Input,
  MkvOutputFormat,
  MovOutputFormat,
  Mp4OutputFormat,
  Output,
  WebMOutputFormat,
} from "mediabunny";
import {
  clipSourceTime,
  formatStart,
  parseStart,
} from "@seam/core";
import type { Composition, ResolvedChild } from "@seam/core";
import { seam, seamFor } from "../seam.js";

// Rebound per file by the command: a document may bring project extensions.
let { parseSeamFile, compileSeamFile, resolveComposition } = seam;

export interface DistillOptions {
  output?: string;
  mediaDir?: string;
}

interface ClipNode {
  type: "clip";
  source: string;
  in: number;
  out: number;
  id?: unknown;
  [key: string]: unknown;
}

/** One authored clip occurrence plus the source range the render can
 *  actually reach through every enclosing composition window. An empty
 *  range (visEnd <= visStart) means the clip is fully occluded — it still
 *  occupies timeline space, so it gets a one-GOP stub instead of removal. */
interface ClipUse {
  clip: ClipNode;
  visStart: number;
  visEnd: number;
}

/**
 * Walk the compiled document computing each clip's visible source window.
 *
 * A composition's `in`/`out` crop what its children can ever show, and
 * those crops compound through nesting. The full resolver *drops* fully
 * occluded children (`cropChildrenToWindow`), which would break the 1:1
 * mapping back to the document — so instead each composition is resolved
 * **un-windowed in its own scope** (its own `in`/`out` stripped; children
 * keep theirs), giving every child's inner-timeline placement and net rate
 * 1:1 with `children` (`uncropped`, so nodes before time 0 stay in the
 * list). The visible window is intersected per child and mapped
 * into clip source time / nested comp inner time via the resolved `speed`.
 *
 * Also deletes now-dead `bin` maps as it walks (post-compile, nothing
 * references them — leaving them would keep culled footage referenced).
 */
function collectVisibleClips(
  comp: Record<string, unknown>,
  visIn: number,
  visOut: number,
  out: ClipUse[],
) {
  delete comp.bin;
  const stripped = { ...comp, in: undefined, out: undefined };
  const resolved = resolveComposition(stripped as unknown as Composition, { uncropped: true });
  const children = (comp.children ?? []) as Record<string, unknown>[];

  resolved.children.forEach((rchild: ResolvedChild, i: number) => {
    const authored = children[i];
    if (!authored) return;
    // Time before 0 is never shown, whatever the enclosing window says.
    const s = Math.max(visIn, rchild.timelineStart, 0);
    const e = Math.min(visOut, rchild.timelineEnd);

    if (rchild.type === "clip" && authored.type === "clip") {
      const clip = authored as unknown as ClipNode;
      if (e <= s) {
        const stub = clip.in ?? 0;
        out.push({ clip, visStart: stub, visEnd: stub });
      } else {
        out.push({
          clip,
          visStart: Math.min(
            clipSourceTime(rchild, s - rchild.timelineStart),
            clipSourceTime(rchild, e - rchild.timelineStart),
          ),
          visEnd: Math.max(
            clipSourceTime(rchild, s - rchild.timelineStart),
            clipSourceTime(rchild, e - rchild.timelineStart),
          ),
        });
      }
    } else if (rchild.type === "composition" && authored.type === "composition") {
      const innerIn = (authored.in as number | undefined) ?? 0;
      if (e <= s) {
        collectVisibleClips(authored, innerIn, innerIn, out);
      } else {
        collectVisibleClips(
          authored,
          innerIn + (s - rchild.timelineStart) * rchild.speed,
          innerIn + (e - rchild.timelineStart) * rchild.speed,
          out,
        );
      }
    }
  });
}

/** A node can anchor to a clip in its *source* timebase (`start: "id@10"`,
 *  source seconds). Trimming shifts a clip's source timebase back by its
 *  keyframe lead-in, so any source anchor targeting a rewritten clip's id
 *  must shift by the same amount. */
function shiftSourceAnchors(node: unknown, idShifts: Map<string, number>) {
  if (node == null || typeof node !== "object") return;
  const n = node as Record<string, unknown>;
  if (typeof n.start === "string") {
    const parsed = parseStart(n.start);
    if (
      parsed.kind === "node" &&
      parsed.point?.kind === "source" &&
      idShifts.has(parsed.id)
    ) {
      n.start = formatStart({
        ...parsed,
        point: { kind: "source", value: parsed.point.value - idShifts.get(parsed.id)! },
      });
    }
  }
  const arr = n.children;
  if (Array.isArray(arr)) for (const child of arr) shiftSourceAnchors(child, idShifts);
}

function outputFormatFor(ext: string) {
  switch (ext.toLowerCase()) {
    case ".mp4":
    case ".m4v":
      return new Mp4OutputFormat();
    case ".mov":
    case ".qt":
      return new MovOutputFormat();
    case ".mkv":
      return new MkvOutputFormat();
    case ".webm":
      return new WebMOutputFormat();
    default:
      return null;
  }
}

/** `[source-with-unsupported-characters-removed]-[in-frame]-[out-frame]`,
 *  frame numbers taken from the *visible* window at the source's fps. */
function distilledName(source: string, inFrame: number, outFrame: number, ext: string) {
  const base = source.slice(0, source.length - extname(source).length);
  const clean = base.replace(/[^A-Za-z0-9_-]+/g, "");
  return `${clean}-${inFrame}-${outFrame}${ext}`;
}

const PCM_BYTES: Record<string, number> = {
  "pcm-s16": 2, "pcm-s16be": 2, "pcm-s24": 3, "pcm-s24be": 3,
  "pcm-s32": 4, "pcm-s32be": 4, "pcm-f32": 4, "pcm-f32be": 4,
  "pcm-f64": 8, "pcm-f64be": 8, "pcm-u8": 1, "pcm-s8": 1,
};

const EPS = 1e-6;

interface TrimResult {
  keyTime: number;
  videoPackets: number;
  leadingDropped: number;
}

/** Lossless keyframe-snapped trim: copies encoded packets of the primary
 *  video + audio track covering [startTime, endTime] into targetPath.
 *  Video is GOP-complete: starts at the keyframe at/before startTime and
 *  runs through the first keyframe at/after endTime (plus that keyframe's
 *  open-GOP leading B-frames), so every frame in the window decodes.
 *  startTime === endTime trims a single-GOP stub. */
async function trimFile(
  input: Input,
  targetPath: string,
  startTime: number,
  endTime: number,
  copyPackets: boolean,
): Promise<TrimResult> {
  const videoTrack = (await input.getPrimaryVideoTrack())!;
  const vSink = new EncodedPacketSink(videoTrack);
  let keyPacket = await vSink.getKeyPacket(startTime, { verifyKeyPackets: true });
  let keyTime: number;
  if (keyPacket) {
    keyTime = keyPacket.timestamp;
  } else {
    // No keyframe at/before startTime — e.g. the file opens with leading
    // B-frames whose pts precede the first keyframe's. Copy from the
    // decode-order start with no offset: the whole reference chain is
    // present, so nothing needs dropping and timing is preserved verbatim.
    keyPacket = await vSink.getFirstPacket({ verifyKeyPackets: true });
    if (!keyPacket) throw new Error("no video packets");
    keyTime = 0;
  }

  if (!copyPackets) return { keyTime, videoPackets: 0, leadingDropped: 0 };

  const format = outputFormatFor(extname(targetPath));
  if (!format) throw new Error(`unsupported container: ${extname(targetPath)}`);
  const output = new Output({ format, target: new FilePathTarget(targetPath) });

  const vSource = new EncodedVideoPacketSource(videoTrack.codec!);
  output.addVideoTrack(vSource, { rotation: await videoTrack.getRotation() });

  const audioTrack = await input.getPrimaryAudioTrack();
  const aSource = audioTrack?.codec
    ? new EncodedAudioPacketSource(audioTrack.codec)
    : null;
  if (audioTrack && aSource) output.addAudioTrack(aSource);

  await output.start();

  const vMeta = { decoderConfig: (await videoTrack.getDecoderConfig()) ?? undefined };
  let videoPackets = 0;
  let leadingDropped = 0;
  // The keyframe that closes the window: first key packet with pts >= endTime.
  // We copy through it plus its own leading B-frames (decode-order followers
  // with pts before it) so no kept frame lacks a reference.
  let closingKeyTime: number | null = null;
  for await (const packet of vSink.packets(keyPacket, undefined, { verifyKeyPackets: true })) {
    if (closingKeyTime !== null && packet.timestamp >= closingKeyTime) break;
    if (closingKeyTime === null && packet.type === "key" && packet.timestamp >= endTime - EPS && packet.timestamp > keyTime) {
      closingKeyTime = packet.timestamp;
    }
    const t = packet.timestamp - keyTime;
    if (t < 0) {
      leadingDropped++; // open-GOP leading B of the starting keyframe
      continue;
    }
    await vSource.add(packet.clone({ timestamp: t }), vMeta);
    videoPackets++;
  }
  vSource.close();

  if (audioTrack && aSource) {
    const aSink = new EncodedPacketSink(audioTrack);
    const aMeta = { decoderConfig: (await audioTrack.getDecoderConfig()) ?? undefined };
    const pcmBytes = PCM_BYTES[audioTrack.codec ?? ""];
    const sampleRate = await audioTrack.getSampleRate();
    const channels = await audioTrack.getNumberOfChannels();
    const startPacket =
      (await aSink.getPacket(keyTime)) ?? (await aSink.getFirstPacket());
    for await (const packet of aSink.packets(startPacket ?? undefined)) {
      if (packet.timestamp >= endTime - EPS) break;
      const t = packet.timestamp - keyTime;
      if (t < 0) {
        const overlap = packet.timestamp + packet.duration - keyTime;
        if (overlap <= 0) continue; // wholly before the window
        if (pcmBytes) {
          // PCM: byte-slice the straddling packet so audio starts exactly at
          // the keyframe instead of one packet-duration late.
          const frameBytes = pcmBytes * channels;
          const skipFrames = Math.round((keyTime - packet.timestamp) * sampleRate);
          const sliced = packet.data.subarray(skipFrames * frameBytes);
          await aSource.add(new EncodedPacket(sliced, "key", 0, overlap), aMeta);
          continue;
        }
        continue; // compressed straddler can't be sliced; ≤1 packet gap
      }
      await aSource.add(packet.clone({ timestamp: t }), aMeta);
    }
    aSource.close();
  }

  await output.finalize();
  return { keyTime, videoPackets, leadingDropped };
}

export async function distillCommand(file: string, options: DistillOptions) {
  const seamPath = resolve(file);
  const seamDir = dirname(seamPath);
  const outSeamPath = options.output
    ? resolve(options.output)
    : join(seamDir, `${basename(seamPath, extname(seamPath))}-distilled.seam`);
  const mediaDir = options.mediaDir
    ? resolve(options.mediaDir)
    : join(dirname(outSeamPath), "distilled-media");

  ({ parseSeamFile, compileSeamFile, resolveComposition } = await seamFor(seamPath));
  const raw = readFileSync(seamPath, "utf-8");
  const parsed = parseSeamFile(raw);
  if (!parsed.success) {
    console.error("Validation errors:");
    for (const err of parsed.errors) console.error(`  - ${err}`);
    process.exit(1);
  }

  // Distill is a destructive finalization step: compile first so macros,
  // binItem references, and scripts are baked into the output — each clip
  // occurrence then gets exactly the media its render position needs.
  const { doc: compiled, errors: compileErrors } = compileSeamFile(parsed.data);
  if (compileErrors.length > 0) {
    console.error("Compile errors:");
    for (const err of compileErrors) {
      console.error(`  - ${err.source}: ${err.message}`);
    }
    process.exit(1);
  }
  // Deep-clone: bin splices reuse the entry's node objects across
  // references, and each occurrence must be rewritable independently.
  const doc = JSON.parse(JSON.stringify(compiled)) as Record<string, unknown>;

  const uses: ClipUse[] = [];
  collectVisibleClips(
    doc,
    (doc.in as number | undefined) ?? 0,
    (doc.out as number | undefined) ?? Infinity,
    uses,
  );

  mkdirSync(mediaDir, { recursive: true });

  const inputs = new Map<string, Input>();
  const openInput = (path: string) => {
    let input = inputs.get(path);
    if (!input) {
      input = new Input({ source: new FilePathSource(path), formats: ALL_FORMATS });
      inputs.set(path, input);
    }
    return input;
  };

  let trimmed = 0;
  let reused = 0;
  let untouched = 0;
  let stubs = 0;
  const failures: string[] = [];
  const idShifts = new Map<string, number>();

  for (const use of uses) {
    const clip = use.clip;
    const ext = extname(clip.source);
    if (!outputFormatFor(ext)) {
      console.warn(`skip (unsupported container): ${clip.source}`);
      untouched++;
      continue;
    }
    const absSource = isAbsolute(clip.source)
      ? clip.source
      : resolve(seamDir, clip.source);
    if (!existsSync(absSource)) {
      console.warn(`skip (missing file): ${clip.source}`);
      untouched++;
      continue;
    }

    try {
      const input = openInput(absSource);
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) {
        console.warn(`skip (no video track): ${clip.source}`);
        untouched++;
        continue;
      }
      const stats = await videoTrack.computePacketStats(100);
      const fps = stats.averagePacketRate;
      const isStub = use.visEnd <= use.visStart;
      if (isStub) stubs++;

      const name = distilledName(
        clip.source,
        Math.round(use.visStart * fps),
        Math.round(use.visEnd * fps),
        ext,
      );
      const targetPath = join(mediaDir, name);
      const exists = existsSync(targetPath);
      const result = await trimFile(input, targetPath, use.visStart, use.visEnd, !exists);
      if (exists) reused++;
      else trimmed++;

      const origIn = clip.in ?? 0;
      clip.source = relative(dirname(outSeamPath), targetPath).replace(/\\/g, "/");
      // Duration-preserving shift: the whole [in, out] span slides back by
      // the trimmed file's start (keyTime). `in` may go negative and `out`
      // past the new file's end — content there was invisible anyway, and
      // out − in (the clip's timeline footprint) is unchanged.
      clip.in = origIn - result.keyTime;
      if (clip.out != null) clip.out = clip.out - result.keyTime;
      if (typeof clip.id === "string" && result.keyTime !== 0) {
        idShifts.set(clip.id, result.keyTime);
      }

      const action = exists ? "reused" : isStub ? "stubbed" : "trimmed";
      console.log(
        `${action}: ${name}  visible [${use.visStart.toFixed(3)}..${use.visEnd.toFixed(3)}]` +
          ` key@${result.keyTime.toFixed(3)}`,
      );
    } catch (err) {
      failures.push(clip.source);
      console.error(`FAILED ${clip.source}: ${err instanceof Error ? err.message : err}`);
      untouched++;
    }
  }

  if (idShifts.size > 0) shiftSourceAnchors(doc, idShifts);

  writeFileSync(outSeamPath, JSON.stringify(doc, null, 2) + "\n");

  console.log("---");
  console.log(`wrote ${outSeamPath}`);
  console.log(
    `${trimmed} trimmed (${stubs} occluded stubs), ${reused} reused (already distilled), ${untouched} untouched` +
      (failures.length ? `, ${failures.length} FAILED` : ""),
  );
  if (failures.length) process.exit(1);
}
