import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Timeline, VideoCanvas, clearRasterErrors, subscribeRasterErrors, useTimeline } from "@seam/preview";
import {
  DEFAULT_CANVAS_HEIGHT,
  DEFAULT_CANVAS_WIDTH,
  loadNodeData,
  resolveSpatial,
} from "@seam/core";
import type {
  EditorCommandContext,
  EditorExtension,
  EditorView,
  Seam,
  ResolvedTimeline,
  SeamFile,
  Transcript,
} from "@seam/core";
import { createEditorTools, resolveStandalone } from "./extensionHost.js";
import { getNodeAtPath, parsePath as parseNodePath } from "./nodePath.js";
import { SeamContext } from "./seamContext.js";
import ControlsBar from "./ControlsBar.js";
import TimelinePanel from "./TimelinePanel.js";
import InspectorAccordion from "./InspectorAccordion.js";
import PreviewStage from "./PreviewStage.js";
import ProjectPicker from "./ProjectPicker.js";
import ProjectBrowser from "./ProjectBrowser.js";
import WebTopBar from "./WebTopBar.js";
import CloudStatus from "./cloud/CloudStatus.js";
import CloudMenu from "./cloud/CloudMenu.js";
import MediaSyncOverlay, {
  type MediaSyncProgressState,
} from "./MediaSyncOverlay.js";
import { useCloud } from "./cloud/useCloud.js";
import SettingsDialog from "./SettingsDialog.js";
import { useSettings, DEFAULT_GENERATOR_SERVER_URL } from "./useSettings.js";
import { ROOT_INDEX, useTranscribe, type CompositionAudioMode } from "./useTranscribe.js";
import { useNormalize } from "./useNormalize.js";
import CompositionAudioDialog from "./CompositionAudioDialog.js";
import Toast from "./Toast.js";
import TranscribeProgressOverlay from "./TranscribeProgressOverlay.js";
import ExportProgressOverlay from "./ExportProgressOverlay.js";
import { compileDocument } from "./compile.js";
import ExtensionViewHost from "./ExtensionViewHost.js";
import AgentBridge from "./AgentBridge.js";
import { grabVideoFrames } from "./videoFrames.js";
import {
  entriesOf,
  isTrusted,
  loadProjectInstance,
  rememberTrust,
  type ProjectInstance,
} from "./projectExtensions.js";
import { EditorExtensionsContext, type EditorExtensionsValue } from "./extensionContext.js";
import { isTypingInEditableSurface } from "./keyboardGuards.js";
import type { Composition } from "@seam/core";
import type { ExportProgress } from "./platform/types.js";
import { basename, basenameWithoutExt, dirname } from "./pathUtils.js";
import {
  parsePath,
  routePath,
  tabRoute,
  type Route,
} from "./webRouting.js";
import {
  collectClipSources,
  remapSourcesToRelative,
} from "./exportHelpers.js";
import { useHistory } from "./useHistory.js";
import { useEvent } from "./useEvent.js";
import { rootIndicesFromKeys, rootKeyFromIndex } from "./nodePath.js";
import type { Platform } from "./platform/index.js";
import { setMapBasePath } from "./mapBasePath.js";
import { WebPlatform } from "./platform/index.js";

interface AppProps {
  platform: Platform;
  /** The host's Seam instance: core plus the extensions it installs. */
  seam: Seam;
  /** What those extensions add to the editor itself (toolbar commands, …) —
   *  each extension's `./editor` entry. */
  editorExtensions?: readonly EditorExtension[];
}

const EMPTY_DOCUMENT: SeamFile = { type: "composition", children: [] };



/** `uncropped` keeps root children 1:1 with the authored array (nodes that
 *  start before 0 stay in the list) — what the editing panels need. */
function resolveDoc(seam: Seam, doc: SeamFile, uncropped = false): ResolvedTimeline {
  const temporal = seam.resolveComposition(doc, { uncropped });
  return resolveSpatial(
    temporal,
    doc.contentWidth ?? DEFAULT_CANVAS_WIDTH,
    doc.contentHeight ?? DEFAULT_CANVAS_HEIGHT,
  );
}

function SelectionBar({
  count,
  onDeselect,
}: {
  count: number;
  onDeselect: () => void;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "8px 16px",
        background: "#2a2a2a",
        borderTop: "1px solid #333",
        color: "#ddd",
        fontSize: 13,
      }}
    >
      <span>
        {count} {count === 1 ? "item" : "items"} selected
      </span>
      <button
        onClick={onDeselect}
        style={{
          background: "none",
          border: "1px solid #555",
          color: "#fff",
          borderRadius: 4,
          padding: "6px 12px",
          cursor: "pointer",
          fontSize: 12,
        }}
      >
        Deselect all
      </button>
    </div>
  );
}

/** Root component. Provides the host's Seam instance to every component and
 *  hook below (`useSeam`), whichever screen `AppBody` is showing. */
export default function App(props: AppProps) {
  const { platform } = props;
  // The installation's own instance: core + the bundled extensions.
  const base = useMemo<ProjectInstance>(
    () => ({ seam: props.seam, editorExtensions: props.editorExtensions ?? [], entries: [] }),
    [props.seam, props.editorExtensions],
  );
  // The instance the open project runs on: `base`, or `base` plus the
  // project's own extensions. Everything below reads this one.
  const [project, setProject] = useState<ProjectInstance>(base);
  const [generation, setGeneration] = useState(0);
  const [notice, setNotice] = useState<string[]>([]);
  // What the current instance was built for.
  const loaded = useRef<{ filePath: string | null; entries: string }>({ filePath: null, entries: "[]" });

  const adopt = useEvent((next: ProjectInstance, filePath: string | null) => {
    loaded.current = { filePath, entries: JSON.stringify(next.entries) };
    if (next.seam === project.seam) return;
    platform.setSeam(next.seam);
    clearRasterErrors(); // new code: report again if it still fails
    setProject(next);
    setGeneration((g) => g + 1);
  });

  /** Build (or reuse) the instance for a project. Asks before running a
   *  project's code the first time; a refusal opens it on the bundled set. */
  const prepareProject = useEvent(
    async (filePath: string | null, entries: readonly string[]): Promise<ProjectInstance> => {
      if (entries.length === 0) {
        platform.projectExtensions?.stopWatching();
        adopt(base, filePath);
        return base;
      }
      const skipQuestion = (await platform.projectExtensions?.trustAll()) === true;
      if (filePath != null && !skipQuestion && !isTrusted(filePath, entries)) {
        const ok = window.confirm(
          `This project loads its own extensions:\n\n${entries.map((e) => `  ${e}`).join("\n")}\n\n` +
            "That runs code from the project's folder on this computer. Only allow it for projects you trust.\n\nLoad them?",
        );
        if (!ok) {
          adopt(base, filePath);
          throw new Error(
            "The project's extensions were not loaded, so the parts of it that need them cannot be shown. Reopen the project to be asked again.",
          );
        }
        rememberTrust(filePath, entries);
      }
      const next = await loadProjectInstance(platform, base, filePath, entries);
      adopt(next, filePath);
      return next;
    },
  );

  /** The open document's own list changed (or its path did): follow it. */
  const syncProject = useEvent((filePath: string | null, entries: readonly string[]) => {
    const key = JSON.stringify(entries);
    if (loaded.current.filePath === filePath && loaded.current.entries === key) return;
    prepareProject(filePath, entries).catch((err) => setNotice([String(err instanceof Error ? err.message : err)]));
  });

  // An extension's file changed on disk: rebuild and swap. A build that
  // fails keeps the instance that works and says why.
  useEffect(() => {
    return platform.projectExtensions?.onChanged(() => {
      const { filePath, entries } = loaded.current;
      const list = JSON.parse(entries) as string[];
      if (list.length === 0) return;
      loadProjectInstance(platform, base, filePath, list)
        .then((next) => {
          adopt(next, filePath);
          setNotice([]);
        })
        .catch((err) => setNotice([String(err instanceof Error ? err.message : err)]));
    });
  }, [platform, base, adopt]);

  // An extension that throws while drawing (a project's own code, say): the
  // preview skips that node and says so here.
  useEffect(() => subscribeRasterErrors((message) => setNotice((n) => (n.includes(message) ? n : [...n, message]))), []);

  return (
    <SeamContext.Provider value={project.seam}>
      <AppBody
        platform={platform}
        seam={project.seam}
        editorExtensions={project.editorExtensions}
        seamGeneration={generation}
        prepareProject={prepareProject}
        syncProject={syncProject}
      />
      <Toast messages={notice} kind="error" onDismiss={() => setNotice([])} />
    </SeamContext.Provider>
  );
}

/** Remembers the playhead outside the player, so a rebuilt player (see the
 *  `key` on `<Timeline>`) starts where the previous one was. */
function PlayheadMemo({ store }: { store: React.MutableRefObject<number> }) {
  const { currentTime } = useTimeline();
  store.current = currentTime;
  return null;
}

interface AppBodyProps extends AppProps {
  /** Bumped whenever `seam` is replaced: the player is rebuilt for it. */
  seamGeneration: number;
  prepareProject: (filePath: string | null, entries: readonly string[]) => Promise<ProjectInstance>;
  syncProject: (filePath: string | null, entries: readonly string[]) => void;
}

function AppBody({
  platform,
  seam,
  editorExtensions = [],
  seamGeneration,
  prepareProject,
  syncProject,
}: AppBodyProps) {
  // Drop pushes that don't change the document JSON. Mutations
  // (timeline drags, script re-runs, JSON saves that round-trip to the
  // same shape) otherwise hand back a fresh reference, which would
  // re-memoize playerTimeline, fire <Timeline>'s setTimeline effect,
  // re-prime media, and steal Monaco's cursor focus.
  const playheadMemo = useRef(0);
  const history = useHistory<SeamFile>(EMPTY_DOCUMENT, {
    isEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  });
  const document = history.current;

  const [filePath, setFilePath] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  // Canonical selection: path keys (`children.0`,
  // `children.3.children.1`). Root-only tools derive flat indices from
  // these via `rootIndicesFromKeys` at their boundary (see nodePath.ts).
  const [selection, setSelection] = useState<string[]>([]);
  // An extension's view (`EditorExtension.views`), while one is open: which
  // one, the node it was opened on, the document it was opened against (a
  // change underneath closes it) and the preview document it asked the
  // player + timeline to show instead of the real one.
  const [extView, setExtView] = useState<{
    view: EditorView;
    target: string;
    openedOn: SeamFile;
    preview: SeamFile | null;
  } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saveAsPromptOpen, setSaveAsPromptOpen] = useState(false);
  // On web we start on the project browser; a project must be picked/created
  // before the editor is shown. On Electron we always show the editor.
  const [showBrowser, setShowBrowser] = useState(platform.kind === "web");
  // Which landing tab is active (mirrors the URL on web).
  const [browserTab, setBrowserTab] = useState<"projects" | "media">("projects");
  const [exportProgress, setExportProgress] =
    useState<ExportProgress | null>(null);
  // Bulk cloud media transfer triggered from the export path (the Cloud menu
  // owns its own instance of this overlay).
  const [mediaSyncProgress, setMediaSyncProgress] =
    useState<MediaSyncProgressState | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [compAudioPromptOpen, setCompAudioPromptOpen] = useState(false);
  // Transient transcription feedback (empty selection, server/decoding
  // failures). Kept separate from `errors` so it shows as a dismissible toast
  // rather than blanking the editor with the validation-error view.
  const [transcribeNotice, setTranscribeNotice] = useState<string[]>([]);
  const { settings, updateSettings, resetSettings } = useSettings();

  // Web platform UI bridges (project picker / save-as prompt)
  const openPickerRef = useRef<
    ((result: { filePath: string; json: string } | null) => void) | null
  >(null);
  const savePromptRef = useRef<((path: string | null) => void) | null>(null);

  // Register UI bridges with the web platform
  useEffect(() => {
    if (platform.kind === "web") {
      const webPlatform = platform as WebPlatform;
      webPlatform.setOpenProjectHandler(
        () =>
          new Promise((resolve) => {
            openPickerRef.current = resolve;
            setPickerOpen(true);
          })
      );
      webPlatform.setPickSavePathHandler(
        () =>
          new Promise((resolve) => {
            savePromptRef.current = resolve;
            setSaveAsPromptOpen(true);
          })
      );
    }
  }, [platform]);

  // Track the most recent compile/script error so the Script tab can
  // surface it. Compile errors are collected (not thrown) so partial
  // failures still produce a usable preview.
  const [scriptError, setScriptError] = useState<string | null>(null);

  // The document currently being shown. Normal editing operates on the
  // root document directly; an extension view may show a preview in its
  // place (the Captions CC cut previews the result of the picked ranges).
  const activeDoc = useMemo<SeamFile>(() => {
    // An extension view's live preview (only while it still belongs to this
    // document).
    if (extView?.preview && extView.openedOn === document) return extView.preview;
    return document;
  }, [document, extView]);

  // Two resolved timelines:
  //   - playerTimeline: bins spliced + scripts run; what the canvas plays.
  //   - editorTimeline: bins spliced, scripts NOT run; what the
  //     timeline panel renders. Skipping scripts means the panel shows
  //     the user's authored body, so drag/trim/delete writes back to
  //     positions that match what the user sees. Running scripts would
  //     replace those authored children with the script's output and
  //     edits would map onto compiled nodes that don't exist in the
  //     authored doc.
  // Bumped when local media availability changes underneath the open document
  // (a queued cloud download landed, or a local copy was deleted). Forcing the
  // resolved timeline to re-memoize makes the player re-run resolveSource, so
  // it switches between the cloud stream and the local blob URL without a
  // refresh. Bursts (Download All Media) coalesce into one rebuild.
  const [mediaEpoch, setMediaEpoch] = useState(0);
  useEffect(() => {
    if (platform.kind !== "web") return;
    const wp = platform as WebPlatform;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = wp.onLocalMediaChanged(() => {
      if (timer != null) clearTimeout(timer);
      timer = setTimeout(() => setMediaEpoch((e) => e + 1), 300);
    });
    return () => {
      unsub();
      if (timer != null) clearTimeout(timer);
    };
  }, [platform]);

  // `rootTimeline` is the resolved root document; it drives the canvas in
  // normal editing and is where compile/resolve errors are published.
  // Data files the document's nodes need loaded before they can be laid out
  // or drawn (`NodeTypeDef.data` — a drawing's strokes). Loaded through the
  // platform like any source; each arrival re-resolves the timelines.
  const [dataEpoch, setDataEpoch] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const base = filePath ? dirname(filePath) : "";
    void loadNodeData(seam, document, async (source) => {
      const res = await fetch(platform.resolveSource(source, base));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    }).then(({ loaded, errors: problems }) => {
      if (cancelled) return;
      if (loaded > 0) setDataEpoch((e) => e + 1);
      if (problems.length > 0) setTranscribeNotice(problems.map((p) => `Could not load ${p}`));
    });
    return () => {
      cancelled = true;
    };
  }, [seam, document, filePath, platform]);

  const rootTimeline = useMemo<ResolvedTimeline | null>(() => {
    void mediaEpoch; // re-resolve when local media availability changes
    void dataEpoch; // …and when a node data file has loaded
    try {
      const { doc: compiled, errors: compileErrors } = compileDocument(seam, document);
      setScriptError(
        compileErrors.length > 0
          ? compileErrors.map((e) => `${e.source}: ${e.message}`).join("\n")
          : null,
      );
      const resolved = resolveDoc(seam, compiled);
      setErrors([]);
      return resolved;
    } catch (err) {
      console.error("[App] rootTimeline resolve failed:", err, { document });
      setErrors([String(err)]);
      return null;
    }
  }, [document, mediaEpoch, dataEpoch, seam]);

  const playerTimeline = useMemo<ResolvedTimeline | null>(() => {
    if (activeDoc === document) return rootTimeline;
    try {
      const { doc: compiled } = compileDocument(seam, activeDoc);
      return resolveDoc(seam, compiled);
    } catch (err) {
      console.error("[App] playerTimeline resolve failed:", err, { activeDoc });
      return null;
    }
  }, [activeDoc, document, rootTimeline, seam, dataEpoch]);

  const editorTimeline = useMemo<ResolvedTimeline | null>(() => {
    try {
      const { doc: panelCompiled } = compileDocument(seam, activeDoc, {
        runScripts: false,
      });
      return resolveDoc(seam, panelCompiled, true);
    } catch (err) {
      console.error("[App] editorTimeline resolve failed:", err, { activeDoc });
      return null;
    }
  }, [activeDoc, seam, dataEpoch]);

  const updateTitle = useCallback(
    (fp: string | null) => {
      platform.setTitle(
        fp ? `Seam Editor — ${fp}` : "Seam Editor — Untitled"
      );
    },
    [platform]
  );

  // `useEvent`: stable identity, latest closure. Lets the menu/action
  // wiring `useEffect` register once at mount without needing a ref
  // mirror for every callback it touches.
  const loadDocument = useEvent(async (doc: SeamFile, fp: string | null) => {
    // On web, warm up the blob URL cache for every referenced clip *before*
    // we commit the document to state. Otherwise <Timeline>'s setTimeline
    // runs synchronously and resolveSource returns raw filenames → mediabunny
    // fetches the SPA fallback HTML and fails.
    if (platform.kind === "web") {
      const wp = platform as WebPlatform;
      wp.clearBlobUrlCache();
      await wp.preloadBlobUrls(collectClipSources(seam, doc));
    }
    // The authored doc is the source of truth — bin references and
    // script outputs are resolved at compile time by the preview /
    // render pipeline, not stored back into the doc.
    playheadMemo.current = 0; // a newly opened document starts at the top
    history.reset(doc);
    setFilePath(fp);
    setErrors([]);
    setSelection([]);
    updateTitle(fp);
  });

  const openFromJson = useEvent(async (json: string, fp: string) => {
    // The project's own extensions load first: the document can only be
    // validated by an instance that knows what they add.
    let instance: ProjectInstance;
    try {
      instance = await prepareProject(fp, entriesOf(json));
    } catch (err) {
      setErrors([err instanceof Error ? err.message : String(err)]);
      return;
    }
    const result = instance.seam.parseSeamFile(json);
    if (!result.success) {
      setErrors(result.errors);
      return;
    }
    await loadDocument(result.data, fp);
  });

  // The open document lists its extensions itself: when that list (or the
  // file's path) changes — a JSON edit, Save As — load what it now says.
  const extensionList = JSON.stringify(document.extensions ?? []);
  useEffect(() => {
    syncProject(filePath, JSON.parse(extensionList) as string[]);
  }, [filePath, extensionList, syncProject]);

  // ── Web URL routing ──────────────────────────────────────────────
  // Push the URL for a navigation the user initiated (so Back/Forward and
  // new-tab work). Replace when we're just normalizing the current entry.
  const pushRoute = useEvent((route: Route, replace = false) => {
    if (platform.kind !== "web") return;
    const path = routePath(route);
    if (path === window.location.pathname) return;
    if (replace) window.history.replaceState(null, "", path);
    else window.history.pushState(null, "", path);
  });

  /** Open a stored project by filename (no URL push). Returns false if it
   *  can't be read (e.g. a stale/hand-typed URL). */
  const openProjectByName = useEvent(async (name: string): Promise<boolean> => {
    if (platform.kind !== "web") return false;
    try {
      const json = await (platform as WebPlatform).readProject(name);
      await openFromJson(json, `projects/${name}`);
      setShowBrowser(false);
      return true;
    } catch (err) {
      console.warn(`openProjectByName: cannot open "${name}"`, err);
      return false;
    }
  });

  /** Re-read the currently open project from disk and load it (after a cloud
   *  pull overwrote the local .seam). No-op if nothing is open. */
  const reloadCurrentProject = useEvent(async () => {
    if (platform.kind !== "web" || !filePath) return;
    await openProjectByName(basename(filePath));
  });

  /** Bring app state in line with a route, WITHOUT touching history (used for
   *  the initial load and Back/Forward). */
  const applyRoute = useEvent(async (route: Route) => {
    if (route.kind === "project") {
      const ok = await openProjectByName(route.name);
      if (ok) return;
      // Missing project → fall back to the projects landing + fix the URL.
      window.history.replaceState(null, "", routePath({ kind: "projects" }));
      setBrowserTab("projects");
      setShowBrowser(true);
      return;
    }
    setBrowserTab(route.kind === "media" ? "media" : "projects");
    setShowBrowser(true);
  });

  const handleTabChange = useEvent((tab: "projects" | "media") => {
    setBrowserTab(tab);
    pushRoute(tabRoute(tab));
  });

  // Commit an edited document to history. On web, warm the blob URL cache for
  // any newly-referenced clip sources *before* the doc reaches state — the
  // timeline reads resolveSource() synchronously on mount, so a source that
  // isn't cached yet (one introduced by pasting JSON, editing a node's
  // `source`, etc.) would resolve to a bare filename and fail to decode.
  // Mirrors loadDocument's preload, minus the cache reset (this is
  // incremental — preloadBlobUrls skips sources already cached). Selection /
  // mode state stays in the synchronous callers so it isn't reordered behind
  // this await.
  const commitDocument = useEvent(async (newDoc: SeamFile) => {
    if (platform.kind === "web") {
      const wp = platform as WebPlatform;
      await wp.preloadBlobUrls(collectClipSources(seam, newDoc));
    }
    history.push(newDoc);
  });

  const updateDocument = useCallback(
    (newDoc: SeamFile) => {
      // No more script-original / rendered-body bookkeeping — the
      // authored doc is the canonical state and the compile pass runs
      // lazily in rootTimeline. Any compile errors get reported there.
      void commitDocument(newDoc);
      setSelection([]);
    },
    [commitDocument]
  );

  // Property edits keep the selection: the Properties panel rewrites fields
  // in place, so the selected paths stay valid and the user keeps editing.
  // `coalesce` (the later ticks of a slider drag) overwrites the current
  // history entry so the whole drag is one undo step.
  const editDocument = useCallback(
    (newDoc: SeamFile, opts?: { coalesce?: boolean }) => {
      if (opts?.coalesce) history.replace(newDoc);
      else void commitDocument(newDoc);
    },
    [commitDocument, history]
  );

  // The JSON tab edits the authored root document directly. Bin
  // references appear as compositions with a `binItem` field; scripts
  // appear as a `script` string.
  const jsonNode = document;

  // A keyframe diamond click reveals a deeper path than the selection
  // (`children.3.opacity.2`) in the JSON editor — when that section is open;
  // it does NOT open it. Transient state, reset whenever the selection
  // changes so node selection still drives the jump otherwise.
  const [jsonReveal, setJsonReveal] = useState<{ path: string; token: number } | null>(
    null,
  );
  useEffect(() => {
    setJsonReveal(null);
  }, [selection]);
  const handleJumpToJson = useCallback((path: string) => {
    setJsonReveal((prev) => ({ path, token: (prev?.token ?? 0) + 1 }));
  }, []);

  // The current selection's path key already *is* a dotted JSON path
  // (`children.0`, `children.3.children.1`) — jump straight to it. A
  // diamond click overrides with the exact keyframe path.
  const jsonJumpPath = useMemo<string | null>(() => {
    if (jsonReveal) return jsonReveal.path;
    if (selection.length !== 1) return null;
    return selection[0];
  }, [selection, jsonReveal]);

  // The Script tab targets the root composition.
  const scriptComposition = document as Composition;

  const handleScriptApply = useCallback(
    (next: Composition): string[] | null => {
      // The Script tab targets the root composition, so its output is the
      // new root document. The compile pass runs lazily on render — we
      // just validate up-front that it compiles + resolves cleanly.
      const newDoc = next as SeamFile;
      let compileErrors: string[] = [];
      try {
        const result = compileDocument(seam, newDoc);
        compileErrors = result.errors.map((e) => `${e.source}: ${e.message}`);
        resolveDoc(seam, result.doc);
      } catch (err) {
        return [...compileErrors, String(err)];
      }
      setScriptError(compileErrors.length > 0 ? compileErrors.join("\n") : null);
      void commitDocument(newDoc);
      setSelection([]);
      return null;
    },
    [commitDocument, seam]
  );

  const handleJsonNodeSave = useCallback(
    (next: unknown): string[] | null => {
      // The JSON tab edits the whole root document. The edited form may
      // have stripped children on any script/bin composition —
      // `compileDocument` below regenerates them, so validation runs
      // against the authored shape and the compile pass runs after.
      const proposed = next;

      // Validate the authored shape directly — bin/binItem/script are
      // first-party schema fields now, so a bin reference with no
      // children is structurally valid. The compile pass runs lazily
      // for preview/render and surfaces any unresolved references
      // through scriptError.
      const validated = seam.validate(proposed);
      if (!validated.success) {
        console.warn("[App] handleJsonNodeSave validate failed:", validated.errors, {
          proposed,
        });
        return validated.errors;
      }

      let compileErrors: string[] = [];
      try {
        const result = compileDocument(seam, validated.data);
        compileErrors = result.errors.map((e) => `${e.source}: ${e.message}`);
        resolveDoc(seam, result.doc);
      } catch (err) {
        return [...compileErrors, String(err)];
      }

      setScriptError(compileErrors.length > 0 ? compileErrors.join("\n") : null);
      void commitDocument(validated.data);
      setSelection([]);
      return null;
    },
    [commitDocument, seam]
  );

  const onSelectionChange = useCallback((next: string[]) => {
    setSelection(next);
  }, []);

  // Flat root indices for the root-only edit tools (ControlsBar): the
  // path-key selection projected down to root child indices, nested keys
  // dropped.
  const rootSelectedIndices = useMemo(() => rootIndicesFromKeys(selection), [selection]);
  const onRootSelectionChange = useCallback(
    (idxs: number[]) => {
      setSelection(idxs.map(rootKeyFromIndex));
    },
    [],
  );

  // ── Undo / Redo ────────────────────────────────────────────────

  const handleUndo = useCallback(() => {
    const prev = history.undo();
    if (prev != null) {
      setSelection([]);
    }
  }, [history]);

  const handleRedo = useCallback(() => {
    const next = history.redo();
    if (next != null) {
      setSelection([]);
    }
  }, [history]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Let the browser / Monaco handle undo / redo when an editable
      // element owns focus — otherwise typing into a rename input or
      // the JSON / Script editor and hitting Ctrl+Z would silently
      // roll back the *document* instead of the input.
      if (isTypingInEditableSurface(e)) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key === "z" && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if (mod && e.key === "z" && e.shiftKey) {
        e.preventDefault();
        handleRedo();
      } else if (mod && e.key === "y") {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [handleUndo, handleRedo]);

  // ── Save helpers ────────────────────────────────────────────────

  const saveToFile = useCallback(
    async (fp: string) => {
      let doc = history.current;
      // Electron: rewrite absolute paths to relative to the .seam file's dir
      if (platform.kind === "electron") {
        doc = remapSourcesToRelative(seam, doc, dirname(fp));
        history.replace(doc);
      }
      const json = JSON.stringify(doc, null, 2);
      await platform.writeFile(fp, json);
      setFilePath(fp);
      updateTitle(fp);
      // Reflect the (possibly new) project name in the URL — replace, so saving
      // doesn't litter the Back history.
      pushRoute({ kind: "project", name: basename(fp) }, /* replace */ true);
    },
    [history, updateTitle, platform, pushRoute, seam]
  );

  const handleSave = useEvent(async () => {
    if (filePath) {
      await saveToFile(filePath);
    } else {
      const fp = await platform.pickSavePath();
      if (fp) await saveToFile(fp);
    }
  });

  const handleSaveAs = useEvent(async () => {
    const fp = await platform.pickSavePath();
    if (fp) await saveToFile(fp);
  });

  const handleExport = useEvent(async () => {
    const defaultName = filePath ? basenameWithoutExt(filePath) : "untitled";
    const basePath = filePath ? dirname(filePath) : "";

    // Web + cloud: some media may live only on the cloud, so it wouldn't be
    // bundled into the zip. Offer to pull it down first.
    if (platform.kind === "web") {
      const wp = platform as WebPlatform;
      if (wp.cloud) {
        let cloudOnly: string[] = [];
        try {
          cloudOnly = await wp.cloudOnlyMediaSources(history.current);
        } catch (err) {
          console.warn("handleExport: cloud-only check failed", err);
        }
        if (cloudOnly.length > 0) {
          const ok = window.confirm(
            "Some of this project's media is located remotely and will not be " +
              "exported. Do you want to download them now?"
          );
          if (ok) {
            setMediaSyncProgress({
              title: "Downloading media",
              done: 0,
              total: 0,
              detail: "",
            });
            try {
              await wp.downloadProjectMedia(history.current, (done, total, name) =>
                setMediaSyncProgress({
                  title: "Downloading media",
                  done,
                  total,
                  detail: name,
                })
              );
            } catch (err) {
              setErrors([String(err)]);
            } finally {
              setMediaSyncProgress(null);
            }
          }
        }
      }
    }

    setExportProgress({ phase: "read", progress: 0 });
    try {
      await platform.exportProject(
        history.current,
        basePath,
        defaultName,
        (p) => setExportProgress(p)
      );
    } catch (err) {
      setErrors([String(err)]);
    } finally {
      setExportProgress(null);
    }
  });

  // Web-only: bare .seam JSON import (no clip bundle). Confirms with
  // the user before overwriting an existing project of the same name.
  const handleImportSeam = useEvent(async (file: File) => {
    if (platform.kind !== "web") return;
    const wp = platform as WebPlatform;
    const targetName = file.name.endsWith(".seam")
      ? file.name
      : `${file.name}.seam`;
    try {
      if (await wp.projectExists(targetName)) {
        const ok = window.confirm(
          `"${targetName}" already exists in projects/. ` +
            `Importing will overwrite it. Continue?`,
        );
        if (!ok) return;
      }
      const result = await wp.importSeamFile(file);
      await openFromJson(result.json, result.filePath);
      setShowBrowser(false);
    } catch (err) {
      setErrors([String(err)]);
    }
  });

  // Web-only: a project the Cloud menu's Import Remote .seam just wrote into
  // projects/ — open it like any other import.
  const handleProjectImported = useEvent(
    async (result: { filePath: string; json: string }) => {
      await openFromJson(result.json, result.filePath);
      setShowBrowser(false);
    }
  );

  // Web-only: download just the .seam JSON, no clips bundled.
  const handleExportSeam = useEvent(async () => {
    if (platform.kind !== "web") return;
    const wp = platform as WebPlatform;
    const defaultName = filePath ? basenameWithoutExt(filePath) : "untitled";
    try {
      await wp.exportSeamFile(history.current, defaultName);
    } catch (err) {
      setErrors([String(err)]);
    }
  });

  // ── Init + menu / action wiring ────────────────────────────────

  useEffect(() => {
    platform.getInitial().then((data) => {
      if (data) {
        void openFromJson(data.json, data.filePath);
      } else if (platform.kind === "web") {
        // The URL drives the initial view (projects / media / a project).
        void applyRoute(parsePath(window.location.pathname));
      } else {
        void loadDocument(EMPTY_DOCUMENT, null);
      }
    });

    platform.onAction("new", () => {
      void loadDocument({ type: "composition", children: [] }, null);
      setShowBrowser(false);
      pushRoute({ kind: "projects" }, /* replace */ true);
    });

    platform.onAction("open", async () => {
      const result = await platform.openProject();
      if (!result) return;
      if ("error" in result) {
        setErrors([result.error]);
        return;
      }
      await openFromJson(result.json, result.filePath);
      setShowBrowser(false);
      pushRoute({ kind: "project", name: basename(result.filePath) });
    });

    platform.onAction("save", () => void handleSave());
    platform.onAction("save-as", () => void handleSaveAs());
    platform.onAction("export", () => void handleExport());
    platform.onAction("settings", () => setSettingsOpen(true));

    // Back/Forward (and direct loads / new tabs) re-derive state from the URL.
    if (platform.kind === "web") {
      const onPop = () => void applyRoute(parsePath(window.location.pathname));
      window.addEventListener("popstate", onPop);
      return () => window.removeEventListener("popstate", onPop);
    }
    // useEvent-wrapped handlers have stable identity — listing them as
    // deps is honest and won't re-fire this effect.
  }, [
    platform,
    openFromJson,
    loadDocument,
    handleSave,
    handleSaveAs,
    handleExport,
    applyRoute,
    pushRoute,
  ]);

  const basePath = filePath ? dirname(filePath) : "";
  // The boot-registered pmtiles resolver reads this when a map first opens
  // its archive, so it has to be current before the player renders.
  setMapBasePath(basePath);

  // Generator server selection (transcription / enhancement). Precedence:
  //   1. an explicit user setting (direct connection),
  //   2. the Seam Cloud authenticated proxy when connected + the cloud has a
  //      generator configured,
  //   3. the localhost default.
  const cloud = platform.kind === "web" ? (platform as WebPlatform).cloud : null;
  const cloudState = useCloud(cloud);
  const explicitGeneratorUrl = settings.generatorServerUrl.trim();
  const useGeneratorProxy =
    !explicitGeneratorUrl &&
    !!cloud &&
    cloudState?.status === "authed" &&
    !!cloudState?.generatorAvailable;
  const generatorServerUrl = explicitGeneratorUrl
    ? explicitGeneratorUrl
    : useGeneratorProxy
      ? `${cloud!.baseUrl}/api/generator`
      : DEFAULT_GENERATOR_SERVER_URL;
  const generatorAuthToken = useGeneratorProxy
    ? cloud!.authToken ?? undefined
    : undefined;

  // Transcription job: feeds the generator server one clip at a time and
  // appends a `data` attachment per response onto the root document.
  const transcriber = useTranscribe({
    serverUrl: generatorServerUrl,
    authToken: generatorAuthToken,
    platform,
    basePath,
  });

  useEffect(() => {
    if (transcriber.errors.length > 0) {
      setTranscribeNotice(transcriber.errors);
    }
  }, [transcriber.errors]);

  // Peak-normalize: analyze each selected clip/audio's source region and set
  // its `volume` (dB gain) so the peak lands at -1 dBFS. Commits one undo step.
  const normalizer = useNormalize({
    platform,
    basePath,
    onDocumentChange: updateDocument,
  });

  useEffect(() => {
    if (normalizer.errors.length > 0) setTranscribeNotice(normalizer.errors);
  }, [normalizer.errors]);

  const handleNormalize = useCallback(() => {
    if (selection.length === 0) return;
    setTranscribeNotice([]);
    void normalizer.run(document, selection);
  }, [normalizer, document, selection]);

  // Root-level selected nodes that are compositions — they need the mix-mode
  // modal before the job runs (clip/audio targets transcribe directly).
  const selectedCompositionCount = useMemo(() => {
    return rootSelectedIndices.filter(
      (idx) => (document.children ?? [])[idx]?.type === "composition",
    ).length;
  }, [rootSelectedIndices, document]);

  // The extension command waiting on the mix-mode choice (see
  // `commandContext.services.transcribe`).
  const compAudioWaiter = useRef<((mode: CompositionAudioMode | null) => void) | null>(null);

  const handleCompAudioChoose = useCallback(
    (mode: CompositionAudioMode) => {
      setCompAudioPromptOpen(false);
      setTranscribeNotice([]);
      const waiter = compAudioWaiter.current;
      compAudioWaiter.current = null;
      waiter?.(mode);
    },
    [],
  );

  const handleCompAudioClose = useCallback(() => {
    setCompAudioPromptOpen(false);
    const waiter = compAudioWaiter.current;
    compAudioWaiter.current = null;
    waiter?.(null);
  }, []);

  // What extensions add deeper in the tree (Properties sections), and the
  // per-extension store kept with the editor's settings.
  const extensionsValue = useMemo<EditorExtensionsValue>(
    () => ({
      extensions: editorExtensions,
      storage: (name) => ({
        get: (key) => settings.extensions[name]?.[key],
        set: (key, value) =>
          updateSettings({
            extensions: {
              ...settings.extensions,
              [name]: { ...settings.extensions[name], [key]: value },
            },
          }),
      }),
    }),
    [editorExtensions, settings.extensions, updateSettings],
  );

  // ── Extension views ──
  const extensionViews = useMemo(
    () => editorExtensions.flatMap((ext) => ext.views ?? []),
    [editorExtensions],
  );
  const handleOpenView = useCallback(
    (view: EditorView) => {
      const target = selection[0];
      if (target == null) return;
      setExtView({ view, target, openedOn: document, preview: null });
      // The timeline may show a preview whose paths differ from the real
      // document's; the view keeps its `target`.
      setSelection([]);
    },
    [selection, document],
  );
  const handleCloseView = useCallback(() => setExtView(null), []);
  const handleViewPreview = useCallback(
    (doc: SeamFile | null) => {
      if (doc != null) {
        // A preview that doesn't resolve would blank the editor (and the
        // view with it) — refuse it and say why.
        try {
          resolveDoc(seam, compileDocument(seam, doc).doc);
        } catch (err) {
          setTranscribeNotice([`Preview failed: ${String(err)}`]);
          doc = null;
        }
      }
      setExtView((v) => (v && v.preview !== doc ? { ...v, preview: doc } : v));
    },
    [seam],
  );
  // The document changed underneath the view (undo / redo, or the view's own
  // edit): its target and preview no longer mean anything.
  useEffect(() => {
    if (extView && extView.openedOn !== document) setExtView(null);
  }, [extView, document]);
  /** The timeline + viewport don't edit while a mode owns the document. */
  const readOnly = extView != null;

  // ── Extension commands ──
  // What each extension's toolbar command runs against: the editor's state
  // right now, its run-aware document tools, and the services it lends
  // (transcription through the generator connection configured above).
  const editorTools = useMemo(() => createEditorTools(seam), [seam]);
  const extensionCommands = useMemo(
    () => editorExtensions.flatMap((ext) => ext.commands ?? []),
    [editorExtensions],
  );
  // Undo / redo for the agent endpoint: says whether there was a step.
  const agentUndo = useEvent(() => (history.canUndo ? (handleUndo(), true) : false));
  const agentRedo = useEvent(() => (history.canRedo ? (handleRedo(), true) : false));
  const extensionGizmos = useMemo(
    () => editorExtensions.flatMap((ext) => ext.gizmos ?? []),
    [editorExtensions],
  );
  const commandContext = useMemo<EditorCommandContext>(
    () => ({
      seam,
      document,
      selection,
      node: (key) => (key === "" ? null : getNodeAtPath(document, parseNodePath(key)) ?? null),
      resolve: (key) => resolveStandalone(seam, document, key),
      edit: (next, opts) => {
        editDocument(next);
        if (opts?.select) setSelection(opts.select);
      },
      notify: (messages) => setTranscribeNotice(messages),
      tools: editorTools,
      services: {
        // Frames come through the platform's source resolution, like playback.
        videoFrames: (source, times, size) =>
          grabVideoFrames(platform.resolveSource(source, basePath), times, size),
        transcribe: async (): Promise<Transcript[]> => {
          // Nothing selected = the root composition (the whole timeline).
          const wholeTimeline = rootSelectedIndices.length === 0;
          if (wholeTimeline && selection.length > 0) return []; // only nested nodes selected
          setTranscribeNotice([]);
          let mode: CompositionAudioMode = "first-run";
          if (selectedCompositionCount > 0 || wholeTimeline) {
            // A composition in the selection needs a mix-mode choice first.
            const chosen = await new Promise<CompositionAudioMode | null>((resolve) => {
              compAudioWaiter.current = resolve;
              setCompAudioPromptOpen(true);
            });
            if (chosen == null) return [];
            mode = chosen;
          }
          const results = await transcriber.transcribe(document, rootSelectedIndices, mode);
          return results.map((r) => ({
            key: r.index === ROOT_INDEX ? "" : rootKeyFromIndex(r.index),
            anchorBase: r.anchorBase,
            rate: r.rate,
            segments: r.segments,
          }));
        },
      },
    }),
    [
      seam,
      document,
      selection,
      editDocument,
      editorTools,
      rootSelectedIndices,
      selectedCompositionCount,
      transcriber,
      platform,
      basePath,
    ],
  );


  // Selection bar appears once 2+ blocks are selected (Ctrl/Cmd+click).
  const showSelectionBar = selection.length >= 2;

  // ProjectBrowser uses (fp, json) order; WebTopBar's open flow goes
  // through platform.openProject(). Same destination, different entry
  // points — both clear the browser overlay on success.
  const handleOpenFromBrowser = useEvent((fp: string, json: string) => {
    void openFromJson(json, fp);
    setShowBrowser(false);
    pushRoute({ kind: "project", name: basename(fp) });
  });

  const handleNewProject = useEvent(() => {
    void loadDocument({ type: "composition", children: [] }, null);
    setShowBrowser(false);
    // A new, unsaved project isn't URL-addressable yet — sit at the root until
    // it's saved (Save As updates the URL to /projects/<name>).
    pushRoute({ kind: "projects" }, /* replace */ true);
  });

  const topBarOpen = useEvent(async () => {
    const result = await platform.openProject();
    if (!result) return;
    if ("error" in result) {
      setErrors([result.error]);
      return;
    }
    await openFromJson(result.json, result.filePath);
    setShowBrowser(false);
    pushRoute({ kind: "project", name: basename(result.filePath) });
  });

  const topBarBrowseProjects = useEvent(() => {
    setShowBrowser(true);
    pushRoute(tabRoute(browserTab));
  });

  const renderMain = () => {
    if (errors.length > 0) {
      return (
        <div style={{ padding: 20, color: "#ff6b6b", fontFamily: "monospace" }}>
          <h2>Validation Errors</h2>
          <ul>
            {errors.map((err, i) => (
              <li key={i}>{err}</li>
            ))}
          </ul>
        </div>
      );
    }

    if (showBrowser && platform.kind === "web") {
      return (
        <ProjectBrowser
          platform={platform as WebPlatform}
          onOpen={handleOpenFromBrowser}
          onNew={handleNewProject}
          tab={browserTab}
          onTabChange={handleTabChange}
        />
      );
    }

    if (!playerTimeline || !editorTimeline) {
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

    return (
      <Timeline
        // The player is built for one Seam instance (its shader, its
        // rasterizers): a new instance — a project with its own extensions
        // opened, or one of them was edited — gets a new player, at the
        // playhead the old one was on.
        key={seamGeneration}
        timeline={playerTimeline}
        seam={seam}
        basePath={basePath}
        preserveTime
        initialTime={playheadMemo.current}
      >
        <PlayheadMemo store={playheadMemo} />
        <AgentBridge
          platform={platform}
          seam={seam}
          document={document}
          filePath={filePath}
          selection={selection}
          errors={errors}
          edit={editDocument}
          select={setSelection}
          save={handleSave}
          open={openFromJson}
          undo={agentUndo}
          redo={agentRedo}
        />
        <div
          style={{
            display: "flex",
            flexDirection: "row",
            height: "100%",
            background: "#1a1a1a",
            color: "#fff",
            fontFamily: "sans-serif",
            minHeight: 0,
          }}
        >
          {/* Left pane (~1/3): the inspector accordion, or an extension's
              view (e.g. the Captions CC cut) while one is open. */}
          <div
            style={{
              // A view that asks for it is the workspace: it takes most of
              // the window.
              flex: extView?.view.layout === "wide" ? "4 1 0" : "1 1 0",
              minWidth: 0,
              display: "flex",
              borderRight: "1px solid #333",
            }}
          >
            {extView && editorTimeline ? (
              <ExtensionViewHost
                view={extView.view}
                target={extView.target}
                context={commandContext}
                shownDocument={activeDoc}
                shownTimeline={editorTimeline}
                onPreview={handleViewPreview}
                onClose={handleCloseView}
              />
            ) : (
              <EditorExtensionsContext.Provider value={extensionsValue}>
              <InspectorAccordion
                timeline={editorTimeline}
                document={activeDoc}
                jsonNode={jsonNode}
                onJsonNodeSave={handleJsonNodeSave}
                jsonJumpPath={jsonJumpPath}
                scriptComposition={scriptComposition}
                scriptError={scriptError}
                onScriptApply={handleScriptApply}
                rootDocument={document}
                onRootDocumentChange={updateDocument}
                platform={platform}
                selection={selection}
                onDocumentEdit={editDocument}
              />
              </EditorExtensionsContext.Provider>
            )}
          </div>
          {/* Right pane (~2/3): viewport on top, tools, then the timeline. */}
          <div
            style={{
              flex: "2 1 0",
              minWidth: 0,
              display: "flex",
              flexDirection: "column",
              minHeight: 0,
            }}
          >
            {/* VideoCanvas supplies its own flex:1 centering stage — don't
                wrap it in another flex box or the canvas loses a definite
                height to fit against and overflows vertically. When the frame
                editor is open the viewport splits: editor pane (left) + the
                usual preview (right), both flex:1 within a definite-height row
                so VideoCanvas still gets a height to fit against. */}
            <PreviewStage
              contentWidth={playerTimeline.contentWidth}
              contentHeight={playerTimeline.contentHeight}
              document={readOnly ? undefined : document}
              selection={selection}
              timeline={editorTimeline}
              history={history}
              gizmos={extensionGizmos}
            />
            <ControlsBar
              document={document}
              filePath={filePath}
              selectedIndices={rootSelectedIndices}
              selection={selection}
              timeline={editorTimeline}
              onSelectionChange={onRootSelectionChange}
              onPathSelectionChange={onSelectionChange}
              onDocumentChange={updateDocument}
              onUndo={handleUndo}
              onRedo={handleRedo}
              canUndo={history.canUndo}
              canRedo={history.canRedo}
              viewOpen={extView != null}
              extensionViews={extensionViews}
              onOpenView={handleOpenView}
              platform={platform}
              onNormalize={handleNormalize}
              extensionCommands={extensionCommands}
              commandContext={commandContext}
              normalizing={normalizer.normalizing}
            />
            <TimelinePanel
              timeline={editorTimeline}
              document={readOnly ? undefined : document}
              filePath={filePath}
              selection={selection}
              onSelectionChange={onSelectionChange}
              onDocumentChange={updateDocument}
              history={history}
              platform={platform}
              onJumpToJson={handleJumpToJson}
            />
            {showSelectionBar && (
              <SelectionBar
                count={selection.length}
                onDeselect={() => onSelectionChange([])}
              />
            )}
          </div>
        </div>
      </Timeline>
    );
  };

  return (
    <div
      style={{
        height: "100%",
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
      }}
    >
      {platform.kind === "web" && (
        <WebTopBar
          onNew={handleNewProject}
          onOpen={topBarOpen}
          onSave={handleSave}
          onSaveAs={handleSaveAs}
          onExport={handleExport}
          onExportSeam={handleExportSeam}
          onImportSeam={handleImportSeam}
          onBrowseProjects={topBarBrowseProjects}
          onSettings={() => setSettingsOpen(true)}
          canSave={!showBrowser}
          menus={
            (platform as WebPlatform).cloud && !showBrowser ? (
              <CloudMenu
                platform={platform as WebPlatform}
                client={(platform as WebPlatform).cloud!}
                projectName={filePath ? basename(filePath) : null}
                getDoc={() => history.current}
                onProjectDownloaded={reloadCurrentProject}
                onProjectImported={handleProjectImported}
              />
            ) : undefined
          }
          right={
            (platform as WebPlatform).cloud ? (
              <CloudStatus client={(platform as WebPlatform).cloud!} />
            ) : undefined
          }
        />
      )}

      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
        {renderMain()}
      </div>

      {/* Web-only UI: project picker + save-as prompt */}
      {pickerOpen && platform.kind === "web" && (
        <ProjectPicker
          platform={platform as WebPlatform}
          mode="open"
          onClose={() => {
            setPickerOpen(false);
            openPickerRef.current?.(null);
            openPickerRef.current = null;
          }}
          onResolve={(result) => {
            setPickerOpen(false);
            openPickerRef.current?.(result);
            openPickerRef.current = null;
          }}
        />
      )}
      {saveAsPromptOpen && platform.kind === "web" && (
        <ProjectPicker
          platform={platform as WebPlatform}
          mode="save-as"
          onClose={() => {
            setSaveAsPromptOpen(false);
            savePromptRef.current?.(null);
            savePromptRef.current = null;
          }}
          onSavePath={(path) => {
            setSaveAsPromptOpen(false);
            savePromptRef.current?.(path);
            savePromptRef.current = null;
          }}
        />
      )}

      {mediaSyncProgress && <MediaSyncOverlay progress={mediaSyncProgress} />}

      {exportProgress && <ExportProgressOverlay progress={exportProgress} />}

      {transcriber.progress && (
        <TranscribeProgressOverlay
          progress={transcriber.progress}
          onCancel={transcriber.cancel}
        />
      )}

      <Toast
        messages={transcribeNotice}
        kind="error"
        onDismiss={() => setTranscribeNotice([])}
      />

      <CompositionAudioDialog
        open={compAudioPromptOpen}
        compositionCount={Math.max(selectedCompositionCount, 1)}
        onChoose={handleCompAudioChoose}
        onClose={handleCompAudioClose}
      />

      <SettingsDialog
        open={settingsOpen}
        settings={settings}
        onSave={updateSettings}
        onReset={resetSettings}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}
