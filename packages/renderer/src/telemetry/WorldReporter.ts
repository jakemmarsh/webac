/**
 * RELEASE.first-minute — what a player's first minute in the world was like,
 * reported to the bridge (`POST /client-preworld`, the pre-world reporter's
 * route; services/ws-tcp-bridge/src/clientWorld.ts → one `client_world` line).
 *
 * The pre-world reporter stops at enter_ok. Production showed new players
 * entering the world and closing the tab 15–60 s later on every server, while
 * headless and local first minutes looked fine. Per world entry the page now
 * sends ONE `first_minute` event: at 60 s in the world (exit "still_in"), or
 * when the player leaves sooner (tab closed, page hidden, logout, a drop),
 * whichever comes first. It says how the minute rendered (frames, median /
 * p95 / longest frame, a lost WebGL context, the GPU's class, the pixel
 * ratio and canvas size, the dynamic-resolution scale it settled on, whether
 * MSAA was off for software rendering and any adaptive draw-distance steps), when the world was first drawn after enter_ok,
 * where the player was at exit (world / portal space / …) with the streamed
 * DAT misses still unresolved, the first movement and world click, the
 * number of keypresses, the blocking window open at exit (welcome popup,
 * tutorial book) and for how long, and how many error reports the page made.
 * A session that outlives the first minute sends one light `world_left` when
 * it ends (closed tab / logout / drop) with its length.
 *
 * TELEM.resource-beat: while in the world the page also sends a `resource_beat`
 * per 15 min of page-visible time, and one at each of a session's first eight
 * game-canvas WebGL losses: the renderer's live textures / geometries /
 * programs, scene and server objects, the JS heap, the DOM's size and the
 * page's age, so growth over a long session shows in prod (ResourceBeatEvent).
 *
 * Overhead: frame() runs every rendered frame and only bumps counters in
 * preallocated storage (a fixed 1 ms frame-time histogram); everything else
 * is polled once a second or computed when the event is built.
 *
 * Privacy (the pre-world reporter's rules): codes, counts, durations and
 * closed class names only. The GPU renderer string is reduced to a class here
 * and never leaves the page; no key identity, typed text, name or chat is
 * ever an input to this module.
 */
import { WindowCap } from './WindowCap.js';
import { PageLoad, LagWatch, LAG_EPISODES_MAX, type LagReport, type PageCostMeter, type PageLoadMark, type WindowLoad } from './PageLoad.js';
import { boundNetDiagnostics, NET_DIAG_END_CAUSES } from '@ac/network';
import { TelemetryOutbox, defaultTelemetrySend, type TelemetrySend } from './TelemetryOutbox.js';
import { BOOT_REASON_TOKENS, type BootReasonToken } from './PreworldReporter.js';
// The leaf module, never boot/WebGlDiagnosis.js: that one imports this file (BUG.webgl-causes-init-cycle).
import { WEBGL_FAILURE_CAUSES } from '../boot/WebGlFailureCauses.js';
import { FRAME_PHASES, PHASE, ROUTINE_PHASES, opToken, type ProgramKindNote } from './MainThreadCost.js';
import type { WarmPhase } from '../scene/RendererWarmup.js';
import { LongFrameTally, watchLongFrames, type LongFrameEntry, type LongFrameSummary } from './LongFrames.js';

/** A first minute with this mean frame or worse is a slow one (tools/monitor/slow-minutes.py lists the same ones). */
export const SLOW_MINUTE_MEAN_MS = 100;

/** TELEM.first-minute-after-cover-programs — the most kinds a first_minute names (the bridge's cap too). */
export const PROGRAM_KINDS_MAX = 12;
/** Distinct kinds tallied per minute; the rest go to `other`. */
const PROGRAM_KINDS_TRACKED = 64;

/** How the player left (closed set; `still_in` = in the world at 60 s). */
export const WORLD_EXITS = ['closed_tab', 'hidden', 'logout', 'disconnected', 'still_in'] as const;
export type WorldExit = typeof WORLD_EXITS[number];

/** Where the player was when the event went out (closed set; main.ts worldScreen). */
export const WORLD_SCREENS = ['world', 'portal_space', 'disconnected', 'char_select', 'connecting'] as const;
export type WorldScreen = typeof WORLD_SCREENS[number];

/** The blocking window on screen (GameUI.openBlockingWindow), closed set. */
export const WORLD_MODALS = ['popup', 'message', 'confirm', 'dialog', 'book'] as const;
export type WorldModal = typeof WORLD_MODALS[number];

/** The GPU's class from the unmasked renderer string; the string itself is never sent. */
export const GPU_CLASSES = ['integrated', 'discrete', 'software', 'unknown'] as const;
export type GpuClass = typeof GPU_CLASSES[number];

/**
 * BUG.hidden-tab-session-drop — what ended a dropped session, closed set: the
 * connection's ConnectionEvent.endCause (@ac/network DisconnectCause), or the
 * page's own verdicts: 'link_dead' = the 40 s DISCONNECT_TIME link check
 * (main.ts link tick), 'server_boot' = an AccountBoot / AccountBanned or an
 * account-level CharacterError other than Logon. TELEMETRY.account-taken-endcause
 * (session/RefusalRoute.ts accountEndCause): 'account_taken' = the server ended
 * the session because the account logged in elsewhere (CharacterError.Logon),
 * 'other_tab' = another tab of this browser took the account
 * (AccountTabGuard). These three never resume, by design.
 */
export const WORLD_END_CAUSES = ['socket_closed', 'server_disconnect', 'server_net_error', 'server_silent', 'client_suspended', 'local', 'link_dead', 'server_boot', 'account_taken', 'other_tab'] as const;
export type WorldEndCause = typeof WORLD_END_CAUSES[number];

/** A drop's detail, from the 'disconnected' event (exit 'disconnected' only). */
export interface WorldDropDetail {
  endCause?: string | null;
  closeCode?: number | null;
  /**
   * OBS.dm-stall-diagnostics — the connection's NetDiagnostics at the end
   * (@ac/network NetDiagnostics.ts). Sent only for a session that went silent
   * or lost its socket (NET_DIAG_END_CAUSES), bounded field by field.
   */
  net?: unknown;
  /**
   * OBS.drop-during-logout — the player had asked to log out and CharacterLogOff had not come
   * back (SessionLifecycle.logoutPending). UX.logout-drop-resume: a logout to character select
   * then resumes there (resume_ended logout_restored); Exit Game's shows the Disconnected screen.
   */
  loggingOut?: boolean;
  /** OBS.server-boot-source — an account-level end's source (session/RefusalRoute.ts accountEnd). */
  bootKind?: string;
  bootCode?: number;
  bootReason?: string;
}

/**
 * OBS.server-boot-source — which message ended the account's session (prod 2026-12-08, trace
 * da72fb35479a0e37: a `server_boot` during a logout 30 s after a bridge handover, and nothing said
 * whether it was an AccountBoot, a ban or which CharacterError). Closed set, the bridge's too.
 * Sent only with an account-level endCause (WORLD_BOOT_END_CAUSES).
 */
export const WORLD_BOOT_KINDS = ['boot', 'banned', 'character_error', 'other_tab'] as const;
export type WorldBootKind = typeof WORLD_BOOT_KINDS[number];
/** The endCauses an account-level end reports (RefusalRoute AccountEndCause). */
const WORLD_BOOT_END_CAUSES: readonly string[] = ['server_boot', 'account_taken', 'other_tab'];
/** A CharacterError code as sent: the enum runs 1..0x18; anything past this is not one. */
export const BOOT_CODE_MAX = 255;

/** The source fields of an account-level end, bounded: bootCode for a CharacterError, bootReason for an AccountBoot. */
function bootFields(endCause: WorldEndCause | null, drop: WorldDropDetail | undefined): { bootKind?: WorldBootKind; bootCode?: number; bootReason?: BootReasonToken } {
  if (endCause === null || !WORLD_BOOT_END_CAUSES.includes(endCause)) return {};
  const kind = WORLD_BOOT_KINDS.find(k => k === drop?.bootKind);
  if (!kind) return {};
  const code = drop?.bootCode;
  const reason = BOOT_REASON_TOKENS.find(t => t === drop?.bootReason);
  return {
    bootKind: kind,
    ...(kind === 'character_error' && typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= BOOT_CODE_MAX ? { bootCode: code } : {}),
    ...(kind === 'boot' && reason ? { bootReason: reason } : {}),
  };
}

/** The bounded connection diagnostics an event carries (boundNetDiagnostics). */
export type WorldNetDiagnostics = NonNullable<ReturnType<typeof boundNetDiagnostics>>;

/**
 * OBS.context-loss-timeline — one webglcontextlost of the game canvas in this session, so a session with many
 * losses (prod 2026-12-03, trace d1505e57eb3885ad: 18 in 23 min, each restored) says when and in what state.
 */
export interface ContextLossEntry {
  /** ms from enter_ok to the loss. */
  atMs: number;
  /** ms from the loss to its webglcontextrestored; null when none came by the report. */
  restoreMs: number | null;
  /** The page was hidden at the loss. */
  hidden: boolean;
  /** Where the player was at the loss. */
  screen: WorldScreen;
  /** ms since the last teleport start or end (GameUI's teleport-in-progress edges, teleportEdge); null: none on this page. */
  sinceTeleportMs: number | null;
  /** WebGL contexts our own code held at the loss (ContextHealth liveWebGlContexts); null without a source. */
  glContexts: number | null;
  /** TELEM.resource-beat — the page's age at the loss, ms since page load (the reporter's clock). */
  pageMs: number;
  /**
   * OBS.context-loss-reentry (2026-12-22) — what tells a loss on a later world entry of a page apart: which
   * entry of the page this session is (1 = the first), and ms since the previous world session on this page
   * ended (null on the first).
   */
  entry: number;
  sinceLeftMs: number | null;
  /** A teleport animation was running at the loss (the last teleportEdge was a start); null: no edge yet. */
  tp: boolean | null;
  /** ms since our code last released a WebGL context on purpose (the tunnel's teardown); null: none, or no source. */
  tunnelMs: number | null;
  /** WebGL contexts our code made on this page so far (the game canvas's + one per tunnel + probes); null without a source. */
  glMade: number | null;
  /**
   * 2D canvas contexts the page lost from the second before this loss to 3 s after it (or its restore / the
   * report, whichever is first). Over 0: the whole GPU process went (Chrome loses and clears 2D canvases with
   * it); 0: only this WebGL context. Null without a source.
   */
  c2dLost: number | null;
  /**
   * renderer.info's growth over the 2-3 s before the loss (programs, geometries, textures made, less those
   * disposed; never below 0): the upload burst the driver was handed. Null before the session's third second
   * or without a source.
   */
  progNew: number | null;
  geoNew: number | null;
  texNew: number | null;
  /**
   * OBS.gtx960-context-lost — the GPU warm-up (scene/RendererWarmup) at the loss: its phase, and ms since the
   * last cover warm started (null: none on this page). Both null without a source.
   */
  warm: WarmPhase | null;
  warmMs: number | null;
}

/** OBS.context-loss-reentry — the 1 s samples kept for a loss's growth window, and how long a loss counts 2D losses. */
const LOSS_SAMPLES = 5;
const LOSS_GROWTH_MS = 2000;
const LOSS_C2D_WINDOW_MS = 3000;
const MAX_WORLD_ENTRIES = 100_000;
const MAX_LOSS_COUNT = 1_000_000;
/** The loss list keeps a session's first this many losses (the bridge's CONTEXT_LOSSES_MAX). */
export const MAX_CONTEXT_LOSSES = 8;

/**
 * TELEM.resource-beat — a `resource_beat` goes out after every this much page-visible time in the world
 * (the page's total, across its world sessions; hidden time never counts and never catches up).
 */
export const RESOURCE_BEAT_VISIBLE_MS = 15 * 60_000;
/**
 * A page sends at most this many resource beats in any hour, a budget apart from MAX_WORLD_EVENTS: the four quarter-hour
 * ones and a session's eight losses fit. A rate, not a count for good: 64 a page ended them at 16 h (TELEM.long-page-caps).
 */
export const RESOURCE_BEATS_PER_HOUR = 16;
/**
 * Why a beat went out: the visible-time interval, a WebGL loss of the game canvas (sampled at the loss), or
 * `hidden`: the same interval of time the page spent hidden in the world WITH ITS TICK RUNNING (a tab an
 * agent or a routine plays in the background: the frame step runs there without drawing, scene/BackgroundTicker.ts,
 * and it streams, uploads and frees like a visible one). Prod 2026-12-20: a tab driven hidden for hours lost
 * its context twice and had sent no interval beat, so nothing showed what it held before the losses. A tick
 * that ran late still counts as one stall at most: a frozen or sleeping page adds nothing, and a hidden page
 * whose timers the browser slowed to one a minute beats every three hours.
 */
export const RESOURCE_BEAT_WHYS = ['interval', 'context_lost', 'hidden'] as const;
export type ResourceBeatWhy = typeof RESOURCE_BEAT_WHYS[number];

/**
 * TELEM.resource-beat — the page's live resource counts, low-rate, so a long session's growth shows in prod
 * (prod 2026-12: one Chrome / macOS machine lost its WebGL context ~140 min after each page load; the
 * first_minute counts are one sample). Whole numbers only; a count with no source is null.
 */
/**
 * OBS.context-lost-probe — when the lost-graphics notice went up, could the browser make a new WebGL 2 context?
 * 'ok', or boot/WebGlDiagnosis.ts's cause ('context_lost_after_crash' = Chromium's crash block on the site).
 * 'ok' with the game context still lost means the browser has graphics again and only this context is gone.
 */
export const LOST_PROBES = ['ok', ...WEBGL_FAILURE_CAUSES] as const;
export type LostProbe = typeof LOST_PROBES[number];

/** Bounds of a beat's canvasPx (2^31 px = 8 GiB of RGBA) and viewRenders. */
export const MAX_CANVAS_PX = 2_147_483_647;
export const MAX_VIEW_RENDERS = 1_000_000_000;
/** Bounds of a beat's text-canvas gauges (live now / peak) and running totals (made / retired / revived). */
export const MAX_TEXT_CANVASES = 10_000_000;
export const MAX_TEXT_CANVASES_TOTAL = 1_000_000_000;

export interface ResourceBeatEvent extends WindowLoad {
  outcome: 'resource_beat';
  era: string;
  server: string | null;
  trace: string;
  build: string;
  why: ResourceBeatWhy;
  /** This page's beat number, from 1. */
  beat: number;
  /** ms since page load (the reporter's clock: performance.now()). */
  pageMs: number;
  /** ms since this world session's enter_ok. */
  sessionMs: number;
  /** Page-visible ms in the world on this page so far (every session). */
  visibleMs: number;
  /** three.js renderer.info: live textures, geometries, programs. */
  textures: number | null;
  geometries: number | null;
  programs: number | null;
  /** Object3Ds under the world scene, and live server objects. */
  sceneObjects: number | null;
  serverObjects: number | null;
  /** performance.memory.usedJSHeapSize in MiB (Chrome only; absent elsewhere). */
  heapMb?: number;
  /** Elements in the document, and the <canvas> elements among them. */
  domNodes: number | null;
  domCanvases: number | null;
  /** The pixels those canvases hold between them (sum of width × height; × 4 = bytes of backing store). */
  canvasPx: number | null;
  /**
   * TELEM.text-canvas-counts — the UI's 2D text canvases (CanvasBacking textCanvasCounts): those holding a backing
   * now, in the document or not (each is a GPU surface on Chrome for macOS: BUG.text-canvas-backing-churn), the
   * highest that count reached since the previous beat, and the running totals made / retired / revived.
   */
  textCanvases: number | null;
  textCanvasPeak: number | null;
  textCanvasesMade: number | null;
  textCanvasesRetired: number | null;
  textCanvasesRevived: number | null;
  /**
   * TELEM.text-canvas-peak-source — what the raw peak was made of (CanvasBacking takeTextCanvasWindow), each since
   * the previous beat: the highest count at a settled moment (nothing left to retire: after the observer's settle,
   * at a frame's top, at the beat); canvases backed but out of the document now and at most; the most canvases one
   * observer delivery retired and the UI that owned them; the UI holding most of them at the settled peak. Labels
   * are element ids / layout ids / class names (LABEL_PATTERN), never text.
   */
  textCanvasSettledPeak: number | null;
  textCanvasLoose: number | null;
  textCanvasLoosePeak: number | null;
  /**
   * TELEM.text-canvas-loose-source — who the loose canvases were when the loose peak was set: the commonest group
   * of a sample of up to 64, `<how>:<where>` (how = n made and never attached / r drawn again while out of the
   * document / k kept by a rebuild and not attached; where = the detached window, panel or layout element, `bare:`
   * for a canvas with no parent; CanvasBacking readLooseOwner), that group's share of the sample in percent, and
   * the text canvases the garbage collector took while still backed since the previous beat. The label is null
   * below 64 loose.
   */
  textCanvasLooseAt: string | null;
  textCanvasLooseAtPct: number | null;
  textCanvasCollected: number | null;
  textCanvasBurst: number | null;
  textCanvasBurstAt: string | null;
  textCanvasPeakAt: string | null;
  /**
   * AUDIT.canvas2d-other-kinds — the kept 2D canvases that are not text (CanvasBacking viewCanvasCounts: the 3D
   * views, the map, plugin maps, the radar): those holding a backing now, in the document or not, and how many
   * were ever registered. A HUD holds four, each open panel one; `viewCanvases` climbing with the total means
   * they are not being released.
   */
  viewCanvases: number | null;
  viewCanvasesMade: number | null;
  /** Offscreen view renders since page load (CreatureViewRender.viewRenderCount): each a render target + readback. */
  viewRenders: number | null;
  /** BUG.hidden-page-runs-minutes-behind — how far behind the server's messages the page ran, worst of the last 30-60 s. */
  pageLagMs: number | null;
  /** WebGL contexts our own code holds (ContextHealth liveWebGlContexts). */
  glContexts: number | null;
  /** The fx phase's live emitters / scripts / detached holders (PhysicsScriptPlayer.fxState). */
  fxEmitters: number | null;
  fxScripts: number | null;
  fxDetached: number | null;
  /** TELEM.fx-emitter-holders — emitters drawing nothing; the most one object holds; its kind and commonest emitter. */
  fxIdle: number | null;
  fxMostOn: number | null;
  fxMostOnAt: string | null;
  /** This session's game-canvas WebGL losses so far (a context_lost beat counts its own). */
  contextLossCount: number;
  /** The player's landblock ("xxyy"): beats of one trace in one landblock with rising counts = growth, not travel. */
  landblock: string | null;
  screen: WorldScreen;
  hidden: boolean;
}

/**
 * TELEM.page-behind — the page fell behind the server's messages (`step` = behind / worse), and how it ended (caught_up /
 * left). `win*` say what the main thread did since the report before it (behind: over the 30-60 s before); PageLoad.ts.
 */
export interface PageLagEvent extends LagReport {
  outcome: 'page_lag';
  era: string;
  server: string | null;
  trace: string;
  build: string;
  pageMs: number;
  sessionMs: number;
  serverObjects: number | null;
  heapMb: number | null;
  landblock: string | null;
  screen: WorldScreen;
  hidden: boolean;
}

/** The first-minute window. */
export const FIRST_MINUTE_MS = 60_000;
/** A page sends at most this many first_minute / world_left events (relogs, resumes) in any six hours (WindowCap). */
export const MAX_WORLD_EVENTS = 20;
/**
 * The frame-time histogram: 1 ms bins 0..HIST_MAX_MS-1, the last bin holds everything longer.
 * It reached only 250 ms, so the median and p95 of a 3-4 FPS minute (prod 2026-10-20: 294 ms
 * frames) both read 250, the cap: blind exactly for the minutes they exist to describe.
 * 2000 ms (0.5 FPS) holds every playable pace; the arrays are 8 KB each.
 */
export const HIST_MAX_MS = 2000;
/** A gap this long between frames is a stall of the tab (hidden, minimised), not a frame: not counted. */
const STALL_MS = 5_000;

export interface FirstMinuteEvent {
  outcome: 'first_minute';
  era: string;
  server: string | null;
  trace: string;
  build: string;
  exit: WorldExit;
  /** Since enter_ok; null when still in the world at 60 s. */
  leftAfterMs: number | null;
  /** This entry was the automatic resume after a drop (SessionLifecycle), not a fresh enter. */
  resumed: boolean;
  /** The page was hidden when the world came up (the player tabbed away during the load). */
  startedHidden: boolean;
  /** Animation frames in the minute (portal space included) and frames that drew the world. */
  frames: number;
  worldFrames: number;
  frameMedianMs: number | null;
  frameP95Ms: number | null;
  frameMaxMs: number | null;
  contextLost: boolean;
  /**
   * TELEMETRY.context-restore — whether a webglcontextrestored on the game canvas followed this session's latest
   * loss (null: no loss), the losses this session, ms from the latest loss to its restore (null: not restored),
   * and ms the context had been lost and not restored at the report (null: not lost, or restored).
   */
  contextRestored: boolean | null;
  contextLossCount: number;
  restoreMs: number | null;
  lostForMs: number | null;
  /**
   * BUG.webgl-lost-no-notice — the lost-graphics notice (ui/ContextLostNotice.ts) went up this session, and the
   * player pressed its Reload (the page then leaves: exit closed_tab).
   */
  lostNoticeShown: boolean;
  lostNoticeReload: boolean;
  /** OBS.context-lost-probe — a new WebGL 2 context at the notice: 'ok' or the cause (LOST_PROBES); absent with no notice. */
  lostProbe?: LostProbe;
  /** OBS.context-loss-timeline — the session's first MAX_CONTEXT_LOSSES losses, oldest first (empty: none). */
  contextLosses: ContextLossEntry[];
  gpu: GpuClass;
  /** devicePixelRatio to the nearest 0.25. */
  dpr: number | null;
  /** The canvas's CSS size, rounded down to 100 px. */
  canvasW: number | null;
  canvasH: number | null;
  /** PERF.render-adapt — the world buffer's scale at the event, percent of full (scene/DynamicResolution.ts). */
  renderScalePct: number;
  /** The world context was created without MSAA (software rendering, scene/RenderScale.ts). */
  msaaOff: boolean;
  /** Adaptive draw-distance steps below the player's setting at the event (0 = none). */
  drawDistanceSteps: number;
  /** enter_ok → the first frame that drew the world with no portal space over it; null if never. */
  worldDrawnMs: number | null;
  screen: WorldScreen;
  /** Streamed-DAT reads that missed and have not landed (null when the DATs are not streamed). */
  unresolvedMisses: number | null;
  firstMoveMs: number | null;
  firstClickMs: number | null;
  keys: number;
  modal: WorldModal | null;
  modalMs: number | null;
  errors: number;
  /**
   * PERF.slow-first-minute-diagnostics (2026-10-20: ~10% of end-of-retail first minutes ran at 3-4 fps,
   * discrete GPUs included, with nothing to say why). The mean frame interval, uncapped (the median /
   * p95 histogram stops at HIST_MAX_MS, 250 ms until 2026-10-20).
   */
  frameMeanMs?: number | null;
  /** Our own JS per frame (frameStep: update + render submit), 1 ms histogram capped at HIST_MAX_MS. */
  workMedianMs?: number | null;
  workP95Ms?: number | null;
  /** Main-thread long tasks (> 50 ms) in the minute, total ms; null where the browser has no longtask timing. */
  longTaskMs?: number | null;
  /** Per drawn world frame, means: renderer draw calls and triangles (three.js renderer.info: the whole frame, both passes of an indoor view (IndoorView.renderIndoorView)). */
  drawCalls?: number | null;
  triangles?: number | null;
  /** The player's landblock at the event, 4 hex digits (XXYY), or null. */
  landblock?: string | null;
  /** The browser and OS family + major version (closed sets), the WebGL renderer string, and the device's cores / memory. */
  browser?: BrowserFamily;
  browserMajor?: number | null;
  os?: OsFamily;
  gpuName?: string | null;
  cores?: number | null;
  memGb?: number | null;
  /**
   * PERF.slow-first-minute-diagnostics, second pass (2026-10-20: a 294 ms-a-frame minute on an RX 7900 XTX
   * with frameStep at 117 ms and 34.6 s of long tasks, so ~22 s ran outside frameStep). frameStep's mean
   * ms per measured frame by phase (MainThreadCost FRAME_PHASES), the ten largest, 0.1 ms; null when unmeasured.
   */
  phaseMs?: Partial<Record<typeof FRAME_PHASES[number], number>> | null;
  /**
   * PERF.routine-phase-split (2026-11-25: 46.8 ms a frame of 'routine' with no way to tell which part) — phaseMs's
   * 'routine' by part of the routine engine's tick (MainThreadCost ROUTINE_PHASES), mean ms per measured frame, 0.1 ms,
   * parts with time only. Present only when the minute had routine time; phaseMs.routine stays the total.
   */
  routinePhaseMs?: Partial<Record<typeof ROUTINE_PHASES[number], number>>;
  /**
   * PERF.first-minute-warmup-phase — phaseMs's shape over the frames from the first world-drawn one on (the cover-time
   * warm's frames left out): the mean ms per frame, and each phase's LONGEST single frame (steady vs a few long
   * frames). phaseMs stays the whole minute, as frameMeanMs (the monitor's slow-minute threshold) is. Null before a
   * world-drawn frame. (The 2026-12-02 build sent a whole-minute `phaseMaxMs`; no longer sent.)
   */
  phaseMsAfterCover?: Partial<Record<typeof FRAME_PHASES[number], number>> | null;
  phaseMaxMsAfterCover?: Partial<Record<typeof FRAME_PHASES[number], number>> | null;
  /**
   * PERF.first-minute-warmup-phase — the renderer warm's play-time work in the minute (RendererWarmup.stats deltas from
   * entry): streamed subtrees compiled during play and its 1x1 geometry-upload draws. Null without a warm.
   */
  warmPlayCompiles?: number | null;
  warmPlayUploads?: number | null;
  /** Synchronous main-thread ms in the minute: server-message handling (onSessionEvent) and streamed-DAT landings / rebuilds. */
  netHandlerMs?: number | null;
  streamHandlerMs?: number | null;
  /** The single longest of those handler calls and its op ("objectCreate", "m:f745", "ge:13", "s:bundle"). */
  longestHandlerMs?: number | null;
  longestHandlerOp?: string | null;
  /** The longest single long task in the minute (null where the browser has no longtask timing). */
  longTaskMaxMs?: number | null;
  /** three.js at the event: live WebGL programs, geometries and textures (renderer.info). */
  programs?: number | null;
  geometries?: number | null;
  textures?: number | null;
  /** WebGL programs created in the minute (a program thrown away and rebuilt counts again). */
  programsCreated?: number | null;
  /** The render + warmup phase ms of the frames in which programs were created (their compile cost, roughly). */
  compileMs?: number | null;
  /**
   * TELEM.first-minute-cover-split — the enter fires while the portal-space cover still hides the
   * world, so the fields above mix the cover-time warm (RendererWarmup, meant to compile there) with
   * work after the world shows. `parallelCompile`: the renderer has KHR_parallel_shader_compile (null:
   * unknown). `coverMs`: enter to the first world-drawn frame (null: never drawn). The *AfterCover
   * fields count only from that frame on (its own compile included; a long task when its startTime is
   * at or after it), with the same rules and caps as programsCreated / compileMs / longTaskMaxMs /
   * longTaskMs; null when the world was never drawn or the base field is null.
   */
  parallelCompile?: boolean | null;
  coverMs?: number | null;
  programsAfterCover?: number | null;
  compileMsAfterCover?: number | null;
  longTaskMaxAfterCover?: number | null;
  longTaskMsAfterCover?: number | null;
  /**
   * TELEM.first-minute-after-cover-programs — which programs were created from the first world-drawn frame
   * on: up to PROGRAM_KINDS_MAX `"<kind>×<n>"` strings, most first (MainThreadCost programKindLabel; a 12th
   * `other×<n>` sums the rest, `?` = programs past the log's cap). `…NewContent`: programs drawn for an object
   * added to the world scene after that frame; `…Existing`: for one it already held (the warm could have
   * compiled it). Programs not created by a draw count in neither. All null when the world never drew or the
   * page has no kind source.
   */
  programsAfterCoverKinds?: string[] | null;
  programsAfterCoverNewContent?: number | null;
  programsAfterCoverExisting?: number | null;
  /**
   * PERF.radeon-gfx1035-slow-first-minute — sent only for a slow minute (frameMeanMs >= SLOW_MINUTE_MEAN_MS), counted
   * from the first world-drawn frame on (the whole minute when the world never drew). `rafGapMs` / `rafGapMaxMs`: our
   * animation-frame callback's time outside every phase, mean per frame (0.1 ms) and longest. `loaf`: the browser's
   * account of its long animation frames (LongFrames.ts); null where it has none (Firefox, Safari, Chromium before 123).
   */
  rafGapMs?: number | null;
  rafGapMaxMs?: number | null;
  loaf?: LongFrameSummary | null;
  /** Object3Ds under the world scene, counted at the event; live server objects at the event. */
  sceneObjects?: number | null;
  serverObjects?: number | null;
  /**
   * FX.relog-leak — the 'fx' phase's live work at the event: DAT particle emitters
   * (SpellEffects), queued physics scripts + timed hooks (PhysicsScriptPlayer), and
   * objects still holding script state though no scene draws them (a leak's signature).
   */
  fxEmitters?: number | null;
  fxScripts?: number | null;
  fxDetached?: number | null;
  /** Exit 'disconnected': what ended the session, and the socket's close code (1006 = dropped with no close frame). */
  endCause?: WorldEndCause | null;
  closeCode?: number | null;
  /** OBS.drop-during-logout — exit 'disconnected' while a logout was pending (present only when true). */
  loggingOut?: true;
  /** OBS.server-boot-source — an account-level end (server_boot / account_taken / other_tab): which message ended it, the CharacterError code, the AccountBoot reason's closed code. */
  bootKind?: WorldBootKind;
  bootCode?: number;
  bootReason?: BootReasonToken;
  /** OBS.dm-stall-diagnostics — the connection's state when a silent / closed session ended. */
  net?: WorldNetDiagnostics;
  /**
   * BUG.hud-text-blank-font-sheet — page totals at the event: bitmap-font glyph sheets that read back
   * blank (rebuilt; text took the fallback meanwhile) and 2D canvases that lost their context
   * (ContextHealth, `__acHealth`). Nonzero means the HUD text may have drawn blank or as fallback.
   */
  fontSheetBad?: number | null;
  canvas2dLost?: number | null;
  /**
   * PERF.slow-minute-power-evidence (2026-11-04: an RTX 3060 laptop on Edge ran its first minute at 101 ms a
   * frame with 83 ms of our own JS per frame, where weaker machines at the same landblock ran 17-23 ms; most
   * likely battery saver or efficiency mode, which nothing in the event could show). navigator.getBattery()
   * at the event: on mains power and the level to 0.05. Null where the API is missing (Firefox, Safari) or
   * failed. A desktop with no battery reads charging true, level 1 in Chromium.
   */
  charging?: boolean | null;
  batteryLevel?: number | null;
  /**
   * The fastest of up to CPU_PROBE_SAMPLES runs of a fixed integer loop (cpuProbeMs()), 0.1 ms, timed in the
   * 1 s tick during the minute; null when none ran. ~0.75 ms on an Apple M-series core; a CPU held at a low
   * clock (battery saver, thermal limits, an efficiency-mode tab) reads several times that.
   */
  cpuProbeMs?: number | null;
  /**
   * BUG.dungeon-login-black (The Tower, 2026-11-07: four logins into the dungeon 0x5950 reported the world drawn,
   * ~475 draw calls a frame, no errors, while the player saw a black world). What the world canvas showed: the
   * latest of the samples taken right after a world draw (1 s after the first one, then every 10 s): the mean
   * luma (0..255) of a LUMA_SAMPLE_W × LUMA_SAMPLE_H downscale of the canvas, the share of those samples darker
   * than LUMA_DARK (percent), and when it was taken (ms since enter_ok). Null when none was taken.
   */
  lumaMean?: number | null;
  lumaDarkPct?: number | null;
  lumaAtMs?: number | null;
  /**
   * BUG.dungeon-login-black — indoors (a dungeon or a building's room) at the event: the player's interior cell
   * (8 hex digits), whether the body is in that cell's volume, the camera's cell (8 hex digits; "00000000" when
   * the camera is in no cell's volume), and how many interior cells drew that frame. All null outdoors.
   */
  viewCell?: string | null;
  viewCellFound?: boolean | null;
  cameraCell?: string | null;
  visibleCells?: number | null;
}

/** BUG.dungeon-login-black — the canvas downscale a luma sample reads, and the luma below which a sample counts dark. */
export const LUMA_SAMPLE_W = 32;
export const LUMA_SAMPLE_H = 18;
export const LUMA_DARK = 16;
/** The first luma sample's delay after the first world draw, and the spacing of the later ones. */
export const LUMA_FIRST_MS = 1_000;
export const LUMA_EVERY_MS = 10_000;

/** A luma sample of the world canvas (lumaStats). */
export interface LumaSample { mean: number; darkPct: number }

/** The indoor view at the event (WorldReporterSources.indoorView). */
export interface IndoorViewState {
  /** The player's interior cell (full id). */
  cell: number;
  /** The body is in that cell's volume (a containment test found it). */
  cellFound: boolean;
  /** The camera's cell (full id), 0 when the camera is in no cell's volume. */
  cameraCell: number;
  /** Interior cells drawn in the last frame. */
  visibleCells: number;
}

/**
 * BUG.dungeon-login-black — the mean Rec. 709 luma (0..255, of the sRGB bytes) of RGBA pixels and the percent of
 * them darker than LUMA_DARK; null for no pixels.
 */
export function lumaStats(rgba: ArrayLike<number>): LumaSample | null {
  const n = Math.floor(rgba.length / 4);
  if (n === 0) return null;
  let sum = 0;
  let dark = 0;
  for (let i = 0; i < n; i++) {
    const l = 0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2];
    sum += l;
    if (l < LUMA_DARK) dark++;
  }
  return { mean: Math.round(sum / n), darkPct: Math.round((dark / n) * 100) };
}

/** A full cell id as sent: 8 lowercase hex digits. */
function cellHex(v: unknown): string | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff ? (v >>> 0).toString(16).padStart(8, '0') : null;
}

export interface WorldLeftEvent {
  outcome: 'world_left';
  era: string;
  server: string | null;
  trace: string;
  build: string;
  exit: Exclude<WorldExit, 'hidden' | 'still_in'>;
  sessionMs: number;
  contextLost: boolean;
  /**
   * TELEMETRY.context-restore — whether a webglcontextrestored on the game canvas followed this session's latest
   * loss (null: no loss), the losses this session, ms from the latest loss to its restore (null: not restored),
   * and ms the context had been lost and not restored at the report (null: not lost, or restored).
   */
  contextRestored: boolean | null;
  contextLossCount: number;
  restoreMs: number | null;
  lostForMs: number | null;
  /**
   * BUG.webgl-lost-no-notice — the lost-graphics notice (ui/ContextLostNotice.ts) went up this session, and the
   * player pressed its Reload (the page then leaves: exit closed_tab).
   */
  lostNoticeShown: boolean;
  lostNoticeReload: boolean;
  /** OBS.context-lost-probe — a new WebGL 2 context at the notice: 'ok' or the cause (LOST_PROBES); absent with no notice. */
  lostProbe?: LostProbe;
  /** OBS.context-loss-timeline — the session's first MAX_CONTEXT_LOSSES losses, oldest first (empty: none). */
  contextLosses: ContextLossEntry[];
  errors: number;
  /** Exit 'disconnected': what ended the session, and the socket's close code. */
  endCause?: WorldEndCause | null;
  closeCode?: number | null;
  /** OBS.drop-during-logout — exit 'disconnected' while a logout was pending (present only when true). */
  loggingOut?: true;
  /** OBS.server-boot-source — an account-level end (server_boot / account_taken / other_tab): which message ended it, the CharacterError code, the AccountBoot reason's closed code. */
  bootKind?: WorldBootKind;
  bootCode?: number;
  bootReason?: BootReasonToken;
  /** How long the page had been hidden when the session ended; null when it was visible. */
  hiddenMs?: number | null;
  /**
   * Page-lifecycle freezes (document 'freeze') during the session, and their total length so far.
   * A freeze still open when the report is built (no 'resume' yet: the tab closed while frozen)
   * counts, up to the report (TELEMETRY.freeze-ending-in-close). Null where the browser has no
   * page-lifecycle events (Firefox, Safari: COMPAT.telemetry-browser-unknowns), so "no freeze" is
   * never claimed where a freeze could not have been seen.
   */
  freezes?: number | null;
  frozenMs?: number | null;
  /**
   * How long before this report the page's 1 s telemetry tick last ran (since the enter when it
   * never ran). Up to ~1 s on a running visible page and ~60 s on a hidden one (Chrome's intensive
   * timer throttling); far more means the page's JavaScript was not running: a page-lifecycle
   * freeze, an OS suspend, or a main thread stalled (TELEMETRY.freeze-ending-in-close).
   */
  lastBeatAgoMs?: number;
  /**
   * How long the session's bridge had been draining (a deploy) with the session not yet handed over,
   * when the session ended; null when it was not draining (session/DrainHandover.ts). A session that
   * never found a safe moment, then closed or was cut, reports its wait here.
   */
  drainWaitMs?: number | null;
  /** OBS.dm-stall-diagnostics — the connection's state when a silent / closed session ended. */
  net?: WorldNetDiagnostics;
}

export type WorldEvent = FirstMinuteEvent | WorldLeftEvent | ResourceBeatEvent | PageLagEvent;

/** What main.ts supplies; each is read only when an event is built or once a second. */
export interface WorldReporterSources {
  /** How long the session's bridge has been draining without a handover, or null (DrainHandover.drainingForMs). */
  drainWaitMs?: () => number | null;
  screen?: () => WorldScreen;
  modal?: () => WorldModal | null;
  unresolvedMisses?: () => number | null;
  /** Total error reports the page has made (ErrorReporter.reportCount). */
  errors?: () => number;
  /** The player's movement input is active (CameraController.isMoving); polled per frame. */
  moving?: () => boolean;
  canvas?: () => { width: number; height: number } | null;
  dpr?: () => number;
  hidden?: () => boolean;
  /** Dynamic resolution's scale, 0..1 (1 = full; DynamicResolution.scale). */
  renderScale?: () => number;
  /** The world context has no MSAA (RenderScale.contextAntialias false). */
  msaaOff?: () => boolean;
  /** Adaptive draw-distance steps (DynamicResolution.distanceSteps). */
  drawDistanceSteps?: () => number;
  /** The last rendered frame's draw calls and triangles (three.js renderer.info.render). */
  drawStats?: () => { calls: number; triangles: number } | null;
  /** The player's landblock, 0xXXYY, or null. */
  landblock?: () => number | null;
  /** WebGL programs created so far, a running total (MainThreadCost ProgramCreationCounter); read per measured frame. */
  programsCreated?: () => number | null;
  /** TELEM.first-minute-cover-split — the renderer has KHR_parallel_shader_compile (renderer.extensions.has), read at the event. */
  parallelCompile?: () => boolean | null;
  /**
   * TELEM.first-minute-after-cover-programs — the programs created since the last call (MainThreadCost
   * ProgramKindLog.drain), called once per measured frame; `coverLift` on the first world-drawn frame.
   */
  programKinds?: (coverLift: boolean) => ReadonlyArray<ProgramKindNote>;
  /** renderer.info at the event: live programs, geometries, textures. */
  rendererState?: () => { programs: number; geometries: number; textures: number } | null;
  /** Object3Ds under the world scene (counted once, at the event). */
  sceneObjects?: () => number | null;
  /** Live server objects (ServerObjectManager), at the event. */
  serverObjects?: () => number | null;
  /** PERF.first-minute-warmup-phase — the renderer warm's play-time counters, cumulative (RendererWarmup.stats). */
  warmState?: () => { playCompiles: number; playUploadRenders: number } | null;
  /** FX.relog-leak — the fx phase's live counts at the event (PhysicsScriptPlayer.fxState). */
  fxState?: () => { emitters: number; scripts: number; detached: number } | null;
  /** TELEM.fx-emitter-holders — who holds them (PhysicsScriptPlayer.fxHolders): resource_beat only. */
  fxHolders?: () => { idle: number; most: number; mostAt: string | null } | null;
  /** The page's blank font sheets and lost 2D contexts so far (ContextHealth.uiCanvasHealth), at the event. */
  uiCanvasHealth?: () => { fontSheetBad: number; canvas2dLost: number } | null;
  /**
   * BUG.dungeon-login-black — ask for a luma sample of the world canvas, taken right after the next world draw
   * (SceneManager.requestLumaSample); `done` gets it, or null when it could not be read.
   */
  requestLuma?: (done: (sample: LumaSample | null) => void) => void;
  /** BUG.dungeon-login-black — the indoor view now; null outdoors. */
  indoorView?: () => IndoorViewState | null;
  /** OBS.context-loss-timeline — WebGL contexts our code holds now (ContextHealth liveWebGlContexts), read at a loss. */
  glContexts?: () => number;
  /** OBS.context-loss-reentry — contexts made on this page and ms since our last deliberate release (ContextHealth webGlContextHistory), read at a loss. */
  glHistory?: () => { made: number; sinceReleaseMs: number | null } | null;
  /** OBS.gtx960-context-lost — the GPU warm-up's phase and ms since its last cover warm started (RendererWarmup.lossState), read at a loss. */
  warmAtLoss?: () => { phase: WarmPhase; sinceStartMs: number | null } | null;
  /** TELEM.resource-beat — the JS heap in use, MiB (pageResourceSources); null where the browser has no performance.memory. */
  heapMb?: () => number | null;
  /** TELEM.resource-beat — elements in the document / its <canvas> elements (pageResourceSources), read at a beat. */
  domNodes?: () => number | null;
  domCanvases?: () => number | null;
  /** TELEM.resource-beat — width × height summed over the document's canvases (pageResourceSources), read at a beat. */
  canvasPx?: () => number | null;
  /**
   * TELEM.text-canvas-counts — the text canvases' counters (CanvasBacking textCanvasCounts), and the peak of
   * `backed` since the last read (takeTextCanvasBackedPeak: reading it starts the next peak). Read at a beat only.
   */
  textCanvases?: () => { tracked: number; retired: number; revived: number; backed: number } | null;
  textCanvasPeak?: () => number | null;
  /** TELEM.text-canvas-peak-source — the window's settled peak, loose count and burst / peak owners (CanvasBacking takeTextCanvasWindow: reading starts the next window). Read at a beat only. */
  textCanvasWindow?: () => { settledPeak: number; loose: number | null; loosePeak: number | null; burst: number; burstAt: string | null; peakAt: string | null; looseAt?: string | null; looseAtPct?: number | null; collected?: number | null } | null;
  /** AUDIT.canvas2d-other-kinds — the view canvases' counters (CanvasBacking viewCanvasCounts). Read at a beat only. */
  viewCanvases?: () => { tracked: number; backed: number } | null;
  /** TELEM.resource-beat — offscreen view renders since page load (CreatureViewRender.viewRenderCount). */
  viewRenders?: () => number;
  /** How far behind the server's messages the page ran, worst of the last 30-60 s (NetWorkerClient pageLagMaxMs). Read at a beat only. */
  pageLagMs?: () => number | null;
  /** TELEM.page-behind — how old the last worker message the page handled is now (NetDiagnostics.snapAgeMs); read once a second. */
  behindMs?: () => number | null;
}

/**
 * TELEM.resource-beat — the page-level readers a beat uses, for main.ts's setSources. Each is one read of a
 * live collection's length or a number the browser keeps; none is called outside a beat.
 */
export function pageResourceSources(
  doc: { getElementsByTagName(name: string): ArrayLike<{ width?: unknown; height?: unknown }> } | null | undefined,
  perf: { memory?: { usedJSHeapSize?: unknown } } | null | undefined,
): Pick<WorldReporterSources, 'heapMb' | 'domNodes' | 'domCanvases' | 'canvasPx'> {
  return {
    heapMb: () => {
      const used = perf?.memory?.usedJSHeapSize;
      return typeof used === 'number' && Number.isFinite(used) && used >= 0 ? Math.round(used / (1024 * 1024)) : null;
    },
    domNodes: () => (doc ? doc.getElementsByTagName('*').length : null),
    domCanvases: () => (doc ? doc.getElementsByTagName('canvas').length : null),
    canvasPx: () => {
      if (!doc) return null;
      const list = doc.getElementsByTagName('canvas');
      let px = 0;
      for (let i = 0; i < list.length; i++) {
        const w = list[i].width, h = list[i].height;
        if (typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0) px += w * h;
      }
      return px;
    },
  };
}

/** A HandlerMeter as the reporter reads it (MainThreadCost). */
export interface HandlerCostMeter extends PageCostMeter {
  readonly totalMs: number;
  readonly longestMs: number;
  readonly longestOp: string | null;
  reset(): void;
}

/** phaseMs keeps the largest this many phases. */
export const MAX_PHASE_KEYS = 10;
/** A per-frame phase mean above this is not a frame phase (the bridge's bound too). */
export const MAX_PHASE_MS = 5000;

export const BROWSER_FAMILIES = ['chrome', 'edge', 'firefox', 'safari', 'opera', 'other'] as const;
export type BrowserFamily = typeof BROWSER_FAMILIES[number];
export const OS_FAMILIES = ['windows', 'mac', 'linux', 'chromeos', 'android', 'ios', 'other'] as const;
export type OsFamily = typeof OS_FAMILIES[number];

/** Browser and OS family + major version from a user-agent string (closed sets; the string itself is never sent). */
export function browserOf(ua: string | null | undefined): { browser: BrowserFamily; browserMajor: number | null; os: OsFamily } {
  const u = ua ?? '';
  const ver = (re: RegExp): number | null => { const m = re.exec(u); const n = m ? parseInt(m[1], 10) : NaN; return Number.isFinite(n) && n >= 0 && n < 1000 ? n : null; };
  let browser: BrowserFamily = 'other';
  let browserMajor: number | null = null;
  if (/Edg\//.test(u)) { browser = 'edge'; browserMajor = ver(/Edg\/(\d+)/); }
  else if (/OPR\//.test(u)) { browser = 'opera'; browserMajor = ver(/OPR\/(\d+)/); }
  else if (/Firefox\//.test(u)) { browser = 'firefox'; browserMajor = ver(/Firefox\/(\d+)/); }
  else if (/Chrome\/|CriOS\//.test(u)) { browser = 'chrome'; browserMajor = ver(/(?:Chrome|CriOS)\/(\d+)/); }
  else if (/Safari\//.test(u)) { browser = 'safari'; browserMajor = ver(/Version\/(\d+)/); }
  const os: OsFamily = /Windows/.test(u) ? 'windows'
    : /iPhone|iPad|iPod/.test(u) ? 'ios'
    : /Android/.test(u) ? 'android'
    : /CrOS/.test(u) ? 'chromeos'
    : /Mac OS X|Macintosh/.test(u) ? 'mac'
    : /Linux/.test(u) ? 'linux' : 'other';
  return { browser, browserMajor, os };
}

/** A WebGL renderer string as sent: printable ASCII, at most 96 characters (null when hidden or empty). */
export function gpuNameOf(renderer: string | null | undefined): string | null {
  const t = (renderer ?? '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 96);
  return t || null;
}

/** The CPU probe: iterations of the fixed loop, samples per minute, the first sample's delay and the spacing. */
export const CPU_PROBE_ITERATIONS = 500_000;
export const CPU_PROBE_SAMPLES = 5;
export const CPU_PROBE_FIRST_MS = 5_000;
export const CPU_PROBE_EVERY_MS = 10_000;
/** A probe time is sent up to this (ms); anything slower reads as this. */
export const CPU_PROBE_MAX_MS = 1000;
let cpuProbeSink = 0;

/**
 * PERF.slow-minute-power-evidence — time CPU_PROBE_ITERATIONS steps of an xorshift (pure integer work, no
 * allocation, no memory traffic), so the number follows the core's clock and nothing else. The result is
 * kept in a module sink so the loop is not optimised away. Returns ms (performance.now resolution: 0.1 ms
 * in Chromium without cross-origin isolation).
 */
export function cpuProbeMs(now: () => number = () => performance.now()): number {
  let x = 0x9e3779b9 | 0;
  const t = now();
  for (let i = 0; i < CPU_PROBE_ITERATIONS; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; }
  const d = now() - t;
  cpuProbeSink ^= x;
  return d;
}

/** A BatteryManager as the reporter reads it. */
export interface BatteryLike { charging?: unknown; level?: unknown }

/** A battery level 0..1 to the nearest 0.05, else null. */
export function batteryLevelOf(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? Math.round(v * 20) / 20 : null;
}

/** navigator.deviceMemory's values (GiB); anything else reads as unknown. */
const MEM_GB = [0.25, 0.5, 1, 2, 4, 8, 16, 32] as const;

export interface WorldReporterOptions {
  endpoint: string | null;
  build: string;
  trace: string;
  era: () => string;
  server: () => string | null;
  now?: () => number;
  /** As PreworldReporterOptions.send: a rejected promise keeps the event to go again. */
  send?: TelemetrySend;
  /** The CPU probe (tests swap it); cpuProbeMs by default. */
  cpuProbe?: () => number;
  /** TELEM.resource-beat — the visible time between beats (tests shorten it); RESOURCE_BEAT_VISIBLE_MS by default. */
  resourceBeatMs?: number;
}

/**
 * The GPU class of an UNMASKED_RENDERER_WEBGL string (ANGLE wraps it:
 * "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 …)"). Apple silicon and
 * AMD APUs ("AMD Radeon(TM) Graphics", "Radeon Vega 8 Graphics") are
 * integrated; Radeon RX / Pro and Intel Arc are discrete.
 */
export function classifyGpu(renderer: string | null | undefined): GpuClass {
  const r = (renderer ?? '').toLowerCase();
  if (!r) return 'unknown';
  if (/swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic/.test(r)) return 'software';
  if (/nvidia|geforce|quadro|tesla|rtx|gtx/.test(r)) return 'discrete';
  if (/intel.*\barc\b|\barc a\d/.test(r)) return 'discrete';
  if (/radeon\s*(\(tm\)\s*)?(rx|pro|r9|r7|vii|hd \d{4})/.test(r)) return 'discrete';
  if (/intel|iris|uhd graphics|hd graphics|apple|\bm\d\b|mali|adreno|powervr|videocore|radeon.*graphics|vega \d+/.test(r)) return 'integrated';
  if (/radeon|amd/.test(r)) return 'discrete';
  return 'unknown';
}

/** WebGL RENDERER strings that name the browser, not the GPU (the masked values). */
const MASKED_RENDERERS = new Set(['webkit webgl', 'mozilla', 'webkit', 'google inc.', '']);
/** gl.RENDERER (0x1F01). */
const GL_RENDERER = 0x1f01;

/**
 * The unmasked renderer string of a WebGL context (null when the browser hides it).
 * COMPAT.telemetry-browser-unknowns — gl.RENDERER first: Firefox (110+) already returns the
 * sanitized GPU name there ("Radeon R9 200 Series, or similar") and logs a deprecation warning
 * for every WEBGL_debug_renderer_info request, so the extension is asked only when RENDERER is
 * the masked browser name (Chrome, Safari: "WebKit WebGL").
 */
export function unmaskedRenderer(gl: { getExtension(name: string): unknown; getParameter(p: number): unknown } | null | undefined): string | null {
  try {
    if (!gl) return null;
    const plain = gl.getParameter(GL_RENDERER);
    if (typeof plain === 'string' && !MASKED_RENDERERS.has(plain.trim().toLowerCase())) return plain;
    const ext = gl.getExtension('WEBGL_debug_renderer_info') as { UNMASKED_RENDERER_WEBGL: number } | null;
    const v = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null;
    return typeof v === 'string' && v ? v : null;
  } catch { return null; }
}

/** The `q` quantile (0..1) of a 1 ms histogram holding `n` samples. */
function histQuantile(hist: Uint32Array, n: number, q: number): number | null {
  if (n === 0) return null;
  const rank = Math.max(1, Math.ceil(q * n));
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    seen += hist[i];
    if (seen >= rank) return i;
  }
  return hist.length - 1;
}

/** A scale 0..1 as a whole percent (1..100); anything unusable reads as full. */
function scalePct(v: number): number {
  return Number.isFinite(v) && v > 0 ? Math.min(100, Math.max(1, Math.round(v * 100))) : 100;
}

/** 0xXXYY as 4 hex digits; anything else null. */
function landblockHex(v: number | null): string | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffff ? v.toString(16).padStart(4, '0') : null;
}

/** A first-minute total in ms is at most this (the bridge's bound: 60 s with slack for a late tick). */
const MINUTE_CAP_MS = 120_000;

/** The draw-distance ladder has six entries: at most five steps down. */
export const MAX_DRAW_DISTANCE_STEPS = 5;

/** A drop's endCause (closed set) and close code (a WebSocket code, 1000–4999). */
function dropFields(drop: WorldDropDetail | undefined): {
  endCause: WorldEndCause | null; closeCode: number | null; loggingOut?: true;
  bootKind?: WorldBootKind; bootCode?: number; bootReason?: BootReasonToken; net?: WorldNetDiagnostics;
} {
  const cause = drop?.endCause;
  const code = drop?.closeCode;
  const endCause = (WORLD_END_CAUSES as readonly string[]).includes(cause ?? '') ? cause as WorldEndCause : null;
  const net = endCause !== null && NET_DIAG_END_CAUSES.includes(endCause) ? boundNetDiagnostics(drop?.net) : null;
  return {
    endCause,
    closeCode: typeof code === 'number' && Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : null,
    // OBS.drop-during-logout — present only when true (before net: the monitor cuts long lines).
    ...(drop?.loggingOut === true ? { loggingOut: true as const } : {}),
    // OBS.server-boot-source — never alongside net (an account-level cause is not a NET_DIAG_END_CAUSE).
    ...bootFields(endCause, drop),
    ...(net ? { net } : {}),
  };
}

/** A count as sent: a whole number 0..max (clamped), else null. */
/** TELEM.text-canvas-peak-source — a text-canvas owner label: ids, layout ids and class names only. */
export const CANVAS_OWNER_LABEL = /^[A-Za-z0-9_#.:-]{1,40}$/;
function canvasOwnerLabel(v: unknown): string | null {
  return typeof v === 'string' && CANVAS_OWNER_LABEL.test(v) ? v : null;
}
function count(v: unknown, max: number): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(max, Math.round(v)) : null;
}

/** A session-length field's cap (the bridge's SESSION_MS: 7 days). */
const SESSION_CAP_MS = 7 * 24 * 3600_000;
/** A live-WebGL-context count is sent up to this (the bridge's GL_CONTEXTS_MAX); more reads as the cap. */
const MAX_GL_CONTEXTS = 64;

function safe<T>(f: (() => T) | undefined, fallback: T): T {
  if (!f) return fallback;
  try { return f(); } catch { return fallback; }
}

export class WorldReporter {
  private readonly now: () => number;
  private readonly outbox: TelemetryOutbox;
  private src: WorldReporterSources = {};
  private readonly cap = new WindowCap(MAX_WORLD_EVENTS);
  private gpu: GpuClass = 'unknown';

  // ── The current world session (null enterAt = not in the world) ──
  private enterAt: number | null = null;
  private resumed = false;
  private startedHidden = false;
  /** The first-minute event went out for this session. */
  private minuteSent = false;
  private errorsAtEnter = 0;
  private contextLost = false;
  /** TELEMETRY.context-restore — this session's losses, and the latest loss's time and its restore's (null: none). */
  private contextLossCount = 0;
  private contextLostAt: number | null = null;
  private contextRestoredAt: number | null = null;
  /** OBS.context-loss-timeline — the session's first losses, and the latest loss's entry (null: past the cap, or none). */
  private contextLosses: ContextLossEntry[] = [];
  private contextLossEntry: ContextLossEntry | null = null;
  /** The last teleport start or end on this page (teleportEdge); null: none yet. */
  private lastTeleportAt: number | null = null;
  /** OBS.context-loss-reentry — the last edge's direction, this page's world entries, and when the last one ended. */
  private teleportRunning: boolean | null = null;
  private worldEntries = 0;
  private lastLeftAt: number | null = null;
  /** The tick's last samples (newest last), and the latest loss's 2D-loss baseline. */
  private lossSamples: Array<{ at: number; programs: number; geometries: number; textures: number }> = [];
  private c2dAtTick: number | null = null;
  private lossC2dBase: number | null = null;
  /** BUG.webgl-lost-no-notice — the lost-graphics notice showed this session / its Reload was pressed. */
  private lostNoticeShown = false;
  private lostProbe: LostProbe | null = null;
  private lostNoticeReload = false;
  /** A loss before the world (character select, creation) with no restore yet, and whether its notice went up: the entry starts with it. */
  private lostBefore: { shown: boolean; probe: LostProbe | null } | null = null;
  private frames = 0;
  private worldFrames = 0;
  private lastFrameAt: number | null = null;
  private readonly hist = new Uint32Array(HIST_MAX_MS + 1);
  private intervals = 0;
  private intervalSum = 0;
  private maxFrame = 0;
  private readonly workHist = new Uint32Array(HIST_MAX_MS + 1);
  private works = 0;
  private drawCallSum = 0;
  private triangleSum = 0;
  private drawSamples = 0;
  /** Long-task ms in this session's first minute (null: no longtask timing in this browser). */
  private longTaskMs: number | null = null;
  private longTasksSupported = false;
  private longTaskMax = 0;
  /** Phase sums over the measured frames (FRAME_PHASES order). */
  private readonly phaseSum = new Float64Array(FRAME_PHASES.length);
  /** From the first world-drawn frame on: phase sums, each phase's longest single frame, the frames (FRAME_PHASES order). */
  private readonly phaseSumAfter = new Float64Array(FRAME_PHASES.length);
  private readonly phaseMaxAfter = new Float64Array(FRAME_PHASES.length);
  private phaseFramesAfter = 0;
  /** The warm's play-time counters at entry (null: no source). */
  private warmAtEnter: { playCompiles: number; playUploadRenders: number } | null = null;
  private readonly routinePartSum = new Float64Array(ROUTINE_PHASES.length);
  private phaseFrames = 0;
  private compileSum = 0;
  /** The callback time outside the phases (frameCallback), and this frame's phase total (null: not measured). */
  private rafGapSum = 0;
  private rafGapMax = 0;
  private rafGaps = 0;
  private framePhaseTotal: number | null = null;
  private readonly longFrames = new LongFrameTally();
  private longFrameWatch: { stop(): void } | null = null;
  /** The program-creation total at the session's start and at the last measured frame (null: no source). */
  private programsAtEnter: number | null = null;
  private programsLast: number | null = null;
  /** TELEM.first-minute-cover-split — the same counters from the first world-drawn frame on. */
  private compileSumAfterCover = 0;
  private programsAtCover: number | null = null;
  private longTaskMsAfterCover = 0;
  private longTaskMaxAfterCover = 0;
  /** TELEM.first-minute-after-cover-programs — program kinds (label → count) and new / existing content from that frame on. */
  private kindsAfterCover = new Map<string, number>();
  private kindsOther = 0;
  private kindsNew = 0;
  private kindsExisting = 0;
  private meters: { net: HandlerCostMeter; stream: HandlerCostMeter } | null = null;
  private device: Pick<FirstMinuteEvent, 'browser' | 'browserMajor' | 'os' | 'cores' | 'memGb'> = {};
  private gpuName: string | null = null;
  /** navigator.getBattery()'s manager once it resolved (its fields are live); null: none, or not yet. */
  private battery: BatteryLike | null = null;
  /** This session's fastest CPU probe (ms), samples taken, and when the next one is due. */
  private cpuBest: number | null = null;
  private cpuSamples = 0;
  private cpuNextAt = 0;
  /** BUG.dungeon-login-black — this session's latest luma sample, when it was taken, the next one's due time, and a session stamp. */
  private luma: LumaSample | null = null;
  private lumaAt: number | null = null;
  private lumaNextAt: number | null = null;
  private lumaInFlight = false;
  private lumaSession = 0;
  private worldDrawnAt: number | null = null;
  private firstMoveAt: number | null = null;
  private firstClickAt: number | null = null;
  private keys = 0;
  private modal: WorldModal | null = null;
  private modalSince = 0;
  /** When the page last went hidden (null while visible); page-wide, not per session. */
  private hiddenSince: number | null = null;
  /** Page-lifecycle freezes this session ('freeze' → 'resume'). */
  private freezes = 0;
  private frozenMs = 0;
  /**
   * COMPAT.telemetry-browser-unknowns — false once install() finds no document 'freeze' event
   * (only Chromium has the Page Lifecycle API; https://caniuse.com/mdn-api_document_freeze_event).
   */
  private freezeEventsSupported = true;
  private frozenAt: number | null = null;
  /** The last 1 s tick this session (the enter until one runs): when the page's JavaScript last ran on its own. */
  private lastBeatAt = 0;
  /**
   * TELEM.resource-beat — page-visible ms in the world on this page (every session), the part of it since the
   * last interval beat, and the beats sent. Page-wide: a relog or resume does not restart the clock.
   */
  private worldVisibleMs = 0;
  private sinceBeatVisibleMs = 0;
  private sinceBeatHiddenMs = 0;
  private beats = 0;
  private readonly beatCap = new WindowCap(RESOURCE_BEATS_PER_HOUR, 3600_000);
  /** TELEM.page-behind — the main thread's running totals, where the last beat left them, and the session's lag watch. */
  private readonly load = new PageLoad();
  private beatMark: PageLoadMark = this.load.mark(0);
  private readonly lagCap = new WindowCap(LAG_EPISODES_MAX);
  private lag: LagWatch | null = null;

  constructor(private readonly opts: WorldReporterOptions) {
    this.now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.outbox = new TelemetryOutbox(opts.send ?? defaultTelemetrySend, this.now, true);
  }

  /** Events the network refused, waiting to go again (TelemetryOutbox). */
  get pendingSends(): number { return this.outbox.pending; }

  /** main.ts's state readers (set once the game objects exist). */
  setSources(src: WorldReporterSources): void {
    this.src = { ...this.src, ...src };
  }

  /** The server-message and streamed-DAT handler meters (MainThreadCost); reset at each world entry. */
  setHandlerMeters(net: HandlerCostMeter, stream: HandlerCostMeter): void {
    this.meters = { net, stream };
    this.load.setMeters(net, stream);
  }

  /** The renderer's GPU class (classifyGpu of the unmasked string, read once at renderer init). */
  setGpu(gpu: GpuClass, rendererName?: string | null): void {
    this.gpu = (GPU_CLASSES as readonly string[]).includes(gpu) ? gpu : 'unknown';
    if (rendererName !== undefined) this.gpuName = gpuNameOf(rendererName);
  }

  /** The device: navigator's user agent, cores and memory (read once at install). */
  setDevice(nav: { userAgent?: string; hardwareConcurrency?: number; deviceMemory?: number } | null | undefined): void {
    const cores = nav?.hardwareConcurrency;
    const mem = nav?.deviceMemory;
    this.device = {
      ...browserOf(nav?.userAgent),
      cores: typeof cores === 'number' && Number.isInteger(cores) && cores > 0 && cores <= 256 ? cores : null,
      memGb: typeof mem === 'number' && (MEM_GB as readonly number[]).includes(mem) ? mem : null,
    };
  }

  /**
   * PERF.slow-minute-power-evidence — ask navigator.getBattery() once (call it early; main.ts does at boot).
   * Never awaited: the manager is kept when it resolves and its live fields are read when an event is built.
   * A missing API, a throw or a rejection leaves charging / batteryLevel null.
   */
  readBattery(nav: { getBattery?: () => Promise<unknown> } | null | undefined): void {
    try {
      const get = nav?.getBattery;
      if (typeof get !== 'function') return;
      const p = get.call(nav);
      if (p && typeof (p as Promise<unknown>).then === 'function') {
        (p as Promise<unknown>).then(
          (b) => { if (b && typeof b === 'object') this.battery = b as BatteryLike; },
          () => { /* no battery reading */ },
        );
      }
    } catch { /* no battery reading */ }
  }

  /** The battery fields at the event. */
  private batteryFields(): Pick<FirstMinuteEvent, 'charging' | 'batteryLevel'> {
    const b = this.battery;
    let charging: unknown = null;
    let level: unknown = null;
    try { charging = b?.charging; level = b?.level; } catch { /* a getter threw */ }
    return { charging: typeof charging === 'boolean' ? charging : null, batteryLevel: batteryLevelOf(level) };
  }

  /** A main-thread long task finished (PerformanceObserver 'longtask'); counted inside the first minute only. */
  longTask(durationMs: number, startTime?: number): void {
    if (this.enterAt === null || this.minuteSent || !(durationMs > 0)) return;
    this.longTaskMs = (this.longTaskMs ?? 0) + durationMs;
    if (durationMs > this.longTaskMax) this.longTaskMax = durationMs;
    // TELEM.first-minute-cover-split — after the cover when it began at or after the first world-drawn
    // frame's time (both the performance.now() timebase). A task running when that frame's vsync came
    // started before it, so it stays with the cover.
    if (this.worldDrawnAt !== null && typeof startTime === 'number' && Number.isFinite(startTime) && startTime >= this.worldDrawnAt) {
      this.longTaskMsAfterCover += durationMs;
      if (durationMs > this.longTaskMaxAfterCover) this.longTaskMaxAfterCover = durationMs;
    }
  }

  /** TELEM.first-minute-after-cover-programs — one ProgramKindLog note into the after-cover tally. */
  private tallyKind(n: ProgramKindNote): void {
    const c = typeof n.count === 'number' && n.count > 0 && Number.isFinite(n.count) ? Math.round(n.count) : 1;
    const label = typeof n.label === 'string' && n.label ? n.label : '?';
    const had = this.kindsAfterCover.get(label);
    if (had !== undefined) this.kindsAfterCover.set(label, had + c);
    else if (this.kindsAfterCover.size < PROGRAM_KINDS_TRACKED) this.kindsAfterCover.set(label, c);
    else this.kindsOther += c;
    if (n.content === 'new') this.kindsNew += c;
    else if (n.content === 'existing') this.kindsExisting += c;
  }

  /** The tally as sent: most first (ties by label), `other×<n>` for the rest past PROGRAM_KINDS_MAX - 1. */
  private kindsSummary(): string[] {
    const sorted = [...this.kindsAfterCover].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    let other = this.kindsOther;
    if (sorted.length > PROGRAM_KINDS_MAX || (other > 0 && sorted.length === PROGRAM_KINDS_MAX)) {
      for (const [, n] of sorted.splice(PROGRAM_KINDS_MAX - 1)) other += n;
    }
    const out = sorted.map(([label, n]) => `${label}×${Math.min(n, 1_000_000)}`);
    if (other > 0) out.push(`other×${Math.min(other, 1_000_000)}`);
    return out;
  }

  get inWorld(): boolean { return this.enterAt !== null; }

  /** OBS.automation-usage — told when a world session starts and ends (every exit), as AutomationReporter is. */
  private readonly starts: Array<() => void> = [];
  private readonly ends: Array<(exit: 'closed_tab' | 'logout' | 'disconnected') => void> = [];
  onSessionStart(f: () => void): void { this.starts.push(f); }
  onSessionEnd(f: (exit: 'closed_tab' | 'logout' | 'disconnected') => void): void { this.ends.push(f); }

  /** The world is up (gameStarted, beside PreworldReporter.enteredWorld). `resumed`: the auto-resume after a drop. */
  enteredWorld(resumed = false): void {
    if (this.enterAt !== null) this.left('disconnected');
    const at = this.now();
    this.enterAt = at;
    this.resumed = resumed;
    this.startedHidden = safe(this.src.hidden, false);
    if (this.startedHidden && this.hiddenSince === null) this.hiddenSince = at;
    this.freezes = 0;
    this.frozenMs = 0;
    this.lastBeatAt = at;
    this.lag = null;
    this.minuteSent = false;
    this.errorsAtEnter = safe(this.src.errors, 0);
    this.contextLost = false;
    this.contextLossCount = 0;
    this.contextLostAt = null;
    this.contextRestoredAt = null;
    this.contextLosses = [];
    this.contextLossEntry = null;
    this.worldEntries++;
    this.lossSamples = [];
    this.c2dAtTick = null;
    this.lossC2dBase = null;
    this.lostNoticeShown = this.lostBefore?.shown ?? false;
    this.lostProbe = this.lostBefore?.probe ?? null;
    this.lostNoticeReload = false;
    if (this.lostBefore) { this.contextLost = true; this.contextLossCount = 1; this.contextLostAt = at; }
    this.frames = 0;
    this.worldFrames = 0;
    this.lastFrameAt = null;
    this.hist.fill(0);
    this.intervals = 0;
    this.intervalSum = 0;
    this.maxFrame = 0;
    this.workHist.fill(0);
    this.works = 0;
    this.cpuBest = null;
    this.cpuSamples = 0;
    this.cpuNextAt = at + CPU_PROBE_FIRST_MS;
    this.luma = null;
    this.lumaAt = null;
    this.lumaNextAt = null;
    this.lumaInFlight = false;
    this.lumaSession++;
    this.drawCallSum = 0;
    this.triangleSum = 0;
    this.drawSamples = 0;
    this.longTaskMs = this.longTasksSupported ? 0 : null;
    this.longTaskMax = 0;
    this.phaseSum.fill(0);
    this.phaseSumAfter.fill(0);
    this.phaseMaxAfter.fill(0);
    this.phaseFramesAfter = 0;
    this.routinePartSum.fill(0);
    this.phaseFrames = 0;
    this.compileSum = 0;
    this.resetFrameRemainder();
    this.framePhaseTotal = null;
    this.longFrameWatch?.stop();
    this.longFrameWatch = watchLongFrames((e) => this.longFrame(e));
    const warm = safe(this.src.warmState, null);
    this.warmAtEnter = warm ? { playCompiles: warm.playCompiles, playUploadRenders: warm.playUploadRenders } : null;
    const programs = safe(this.src.programsCreated, null);
    this.programsAtEnter = typeof programs === 'number' && Number.isFinite(programs) ? programs : null;
    this.programsLast = this.programsAtEnter;
    this.compileSumAfterCover = 0;
    this.programsAtCover = null;
    this.longTaskMsAfterCover = 0;
    this.longTaskMaxAfterCover = 0;
    this.kindsAfterCover.clear();
    this.kindsOther = 0;
    this.kindsNew = 0;
    this.kindsExisting = 0;
    // Programs noted before this entry (the last session, the login) are not this minute's.
    if (this.src.programKinds) { try { this.src.programKinds(false); } catch { /* ignore */ } }
    if (this.meters) { this.meters.net.reset(); this.meters.stream.reset(); }
    this.worldDrawnAt = null;
    this.firstMoveAt = null;
    this.firstClickAt = null;
    this.keys = 0;
    this.modal = null;
    this.modalSince = at;
    this.pollModal(at);
    for (const f of this.starts) { try { f(); } catch { /* a listener never breaks the report */ } }
  }

  /**
   * One animation frame (main.ts frameStep with draw). `worldDrawn`: this frame
   * drew the 3D world with no portal space over it. Counters only. `phases`:
   * this frame's ms per FRAME_PHASES phase (MainThreadCost FramePhaseTimer.frameMs). `routineParts`: its
   * routine phase by part (ROUTINE_PHASES, FramePhaseTimer.routineMs).
   */
  frame(now: number, worldDrawn: boolean, workMs?: number, phases?: ArrayLike<number>, routineParts?: ArrayLike<number>): void {
    if (this.enterAt === null || this.minuteSent) return;
    this.frames++;
    // TELEM.first-minute-cover-split — this frame is after the cover from the first world-drawn one on.
    const coverLifting = worldDrawn && this.worldDrawnAt === null;
    const afterCover = worldDrawn || this.worldDrawnAt !== null;
    let created = false;
    if (this.src.programsCreated) {
      const total = safe(this.src.programsCreated, null);
      if (typeof total === 'number' && Number.isFinite(total)) {
        if (this.programsLast === null) { this.programsLast = total; this.programsAtEnter ??= total; }
        // The total before this frame's programs: what the cover-time warm left.
        if (coverLifting) this.programsAtCover = this.programsLast;
        created = total > this.programsLast;
        this.programsLast = total;
      }
    }
    // TELEM.first-minute-after-cover-programs — this frame's programs by kind, counted from the same frame on.
    if (this.src.programKinds) {
      let notes: ReadonlyArray<ProgramKindNote> = [];
      try { notes = this.src.programKinds(coverLifting); } catch { /* diagnostics never break a frame */ }
      if (afterCover) for (const n of notes) this.tallyKind(n);
    }
    if (coverLifting) this.resetFrameRemainder();
    this.framePhaseTotal = null;
    if (phases && phases.length === FRAME_PHASES.length) {
      let total = 0;
      for (let i = 0; i < FRAME_PHASES.length; i++) {
        const v = phases[i];
        if (v > 0 && Number.isFinite(v)) {
          total += v;
          this.phaseSum[i] += v;
          if (afterCover) {
            this.phaseSumAfter[i] += v;
            if (v > this.phaseMaxAfter[i]) this.phaseMaxAfter[i] = v;
          }
        }
      }
      this.framePhaseTotal = total;
      if (afterCover) this.phaseFramesAfter++;
      if (routineParts && routineParts.length === ROUTINE_PHASES.length) {
        for (let i = 0; i < ROUTINE_PHASES.length; i++) {
          const v = routineParts[i];
          if (v > 0 && Number.isFinite(v)) this.routinePartSum[i] += v;
        }
      }
      this.phaseFrames++;
      if (created) {
        const ms = Math.max(0, phases[PHASE.render] || 0) + Math.max(0, phases[PHASE.warmup] || 0);
        this.compileSum += ms;
        if (afterCover) this.compileSumAfterCover += ms;
      }
    }
    if (workMs !== undefined && workMs >= 0 && Number.isFinite(workMs)) {
      this.workHist[workMs >= HIST_MAX_MS ? HIST_MAX_MS : Math.floor(workMs)]++;
      this.works++;
    }
    if (worldDrawn) {
      const d = safe(this.src.drawStats, null);
      if (d && d.calls >= 0 && d.triangles >= 0) { this.drawCallSum += d.calls; this.triangleSum += d.triangles; this.drawSamples++; }
    }
    if (this.lastFrameAt !== null) {
      const dt = now - this.lastFrameAt;
      if (dt >= 0 && dt < STALL_MS) {
        this.hist[dt >= HIST_MAX_MS ? HIST_MAX_MS : Math.floor(dt)]++;
        this.intervals++;
        this.intervalSum += dt;
        if (dt > this.maxFrame) this.maxFrame = dt;
      }
    }
    this.lastFrameAt = now;
    if (worldDrawn) {
      this.worldFrames++;
      if (this.worldDrawnAt === null) {
        this.worldDrawnAt = now;
        this.lumaNextAt = now + LUMA_FIRST_MS;
      }
    }
    if (this.firstMoveAt === null && this.src.moving) {
      let moving = false;
      try { moving = this.src.moving(); } catch { /* no movement */ }
      if (moving) this.firstMoveAt = now;
    }
  }

  /** The whole animation-frame callback that frame() was called in took `ms` (main.ts animate). */
  frameCallback(ms: number): void {
    const phases = this.framePhaseTotal;
    this.framePhaseTotal = null;
    if (phases === null || this.minuteSent || !Number.isFinite(ms)) return;
    const gap = Math.max(0, ms - phases);
    this.rafGapSum += gap;
    if (gap > this.rafGapMax) this.rafGapMax = gap;
    this.rafGaps++;
  }

  /** A long animation frame ended. One that began before the world was drawn belongs to the cover, as longTask has it. */
  private longFrame(e: LongFrameEntry): void {
    if (e.startTime >= (this.worldDrawnAt ?? this.enterAt ?? Infinity)) this.longFrames.add(e);
  }

  private resetFrameRemainder(): void {
    this.rafGapSum = 0;
    this.rafGapMax = 0;
    this.rafGaps = 0;
    this.longFrames.reset();
  }

  /** The slow-minute fields; ends the watch. A minute that was not slow adds nothing. */
  private slowMinuteFields(): Pick<FirstMinuteEvent, 'rafGapMs' | 'rafGapMaxMs' | 'loaf'> {
    const watched = this.longFrameWatch !== null;
    this.longFrameWatch?.stop();
    this.longFrameWatch = null;
    if (!this.intervals || this.intervalSum / this.intervals < SLOW_MINUTE_MEAN_MS) return {};
    return {
      rafGapMs: this.rafGaps ? Math.min(MAX_PHASE_MS, Math.round(this.rafGapSum / this.rafGaps * 10) / 10) : null,
      rafGapMaxMs: this.rafGaps ? count(this.rafGapMax, MINUTE_CAP_MS) : null,
      loaf: watched ? this.longFrames.summary() : null,
    };
  }

  /** frameStep ended, drawn or not: its ms, whole and per phase (FRAME_PHASES order). Every frame, so counters only. */
  step(drawn: boolean, ms: number, phaseMs: ArrayLike<number>, routineMs?: ArrayLike<number>, agentMs?: ArrayLike<number>): void { this.load.step(drawn, ms, phaseMs, routineMs, agentMs); }

  /** A press on the world canvas (select / use / mouse-look). */
  worldClick(): void {
    if (this.enterAt !== null && !this.minuteSent && this.firstClickAt === null) this.firstClickAt = this.now();
  }

  /** A key went down (not a repeat). Counted only; the key itself is never read. */
  keyDown(): void {
    if (this.enterAt !== null && !this.minuteSent) this.keys++;
  }

  /** The WebGL context was lost. */
  contextLostNow(): void {
    this.lostBefore = { shown: false, probe: null };
    if (this.enterAt === null) return;
    this.contextLost = true;
    this.contextLossCount++;
    const at = this.now();
    this.contextLostAt = at;
    this.contextRestoredAt = null;
    // OBS.context-loss-timeline — when, and in what state (read now: a later read would describe the restore).
    this.contextLossEntry = null;
    if (this.contextLosses.length < MAX_CONTEXT_LOSSES) {
      const screen = safe(this.src.screen, 'world' as WorldScreen);
      const gl = safe(this.src.glContexts, NaN);
      this.contextLossEntry = {
        atMs: count(Math.max(0, at - this.enterAt), SESSION_CAP_MS) ?? 0,
        restoreMs: null,
        hidden: safe(this.src.hidden, false) === true,
        screen: (WORLD_SCREENS as readonly string[]).includes(screen) ? screen : 'world',
        sinceTeleportMs: this.lastTeleportAt === null ? null : count(Math.max(0, at - this.lastTeleportAt), SESSION_CAP_MS),
        glContexts: count(gl, MAX_GL_CONTEXTS),
        pageMs: count(at, SESSION_CAP_MS) ?? 0,
        ...this.lossReentryFields(at),
      };
      this.contextLosses.push(this.contextLossEntry);
      // TELEM.resource-beat — the counts at the loss (renderer.info and the DOM are plain reads; no GL call).
      this.sendResourceBeat('context_lost', at);
    }
  }

  /** The WebGL context came back (webglcontextrestored): the latest loss in this session was restored. */
  contextRestoredNow(): void {
    this.lostBefore = null;
    if (this.enterAt === null || this.contextLostAt === null || this.contextRestoredAt !== null) return;
    this.contextRestoredAt = this.now();
    if (this.contextLossEntry) this.contextLossEntry.restoreMs = count(this.contextRestoredAt - this.contextLostAt, SESSION_CAP_MS);
    this.settleLossC2d(this.contextRestoredAt, true);
  }

  /** OBS.context-loss-reentry — the fields of a loss that say what led up to it (read at the loss). */
  private lossReentryFields(at: number): Pick<ContextLossEntry, 'entry' | 'sinceLeftMs' | 'tp' | 'tunnelMs' | 'glMade' | 'c2dLost' | 'progNew' | 'geoNew' | 'texNew' | 'warm' | 'warmMs'> {
    const hist = safe(this.src.glHistory, null);
    const warm = safe(this.src.warmAtLoss, null);
    const c2d = safe(this.src.uiCanvasHealth, null)?.canvas2dLost;
    const c2dNow = typeof c2d === 'number' && Number.isFinite(c2d) ? c2d : null;
    // 2D losses of the same GPU reset can come just before the WebGL event: count from the last tick's total.
    this.lossC2dBase = c2dNow === null ? null : Math.min(c2dNow, this.c2dAtTick ?? c2dNow);
    // The newest sample at least LOSS_GROWTH_MS old (ticks are 1 s apart, so 2-3 s back).
    let base: { programs: number; geometries: number; textures: number } | null = null;
    for (const s of this.lossSamples) if (at - s.at >= LOSS_GROWTH_MS) base = s;
    const cur = base ? safe(this.src.rendererState, null) : null;
    const grew = (a: number | undefined, b: number | undefined): number | null =>
      typeof a === 'number' && typeof b === 'number' ? count(Math.max(0, a - b), MAX_LOSS_COUNT) : null;
    return {
      entry: count(this.worldEntries, MAX_WORLD_ENTRIES) ?? 0,
      sinceLeftMs: this.lastLeftAt === null ? null : count(Math.max(0, at - this.lastLeftAt), SESSION_CAP_MS),
      tp: this.teleportRunning,
      tunnelMs: count(hist?.sinceReleaseMs, SESSION_CAP_MS),
      glMade: count(hist?.made, MAX_LOSS_COUNT),
      c2dLost: this.lossC2dBase === null ? null : count(Math.max(0, c2dNow! - this.lossC2dBase), MAX_LOSS_COUNT),
      progNew: grew(cur?.programs, base?.programs),
      geoNew: grew(cur?.geometries, base?.geometries),
      texNew: grew(cur?.textures, base?.textures),
      warm: warm?.phase ?? null,
      warmMs: count(warm?.sinceStartMs, SESSION_CAP_MS),
    };
  }

  /**
   * OBS.context-loss-reentry — bring the latest loss's 2D-loss count up to date (the 2D events of one GPU reset
   * arrive around the WebGL one), until its restore or LOSS_C2D_WINDOW_MS after it; `last` closes it.
   */
  private settleLossC2d(at: number, last = false): void {
    const e = this.contextLossEntry;
    if (!e || this.lossC2dBase === null || this.contextLostAt === null) return;
    const c2d = safe(this.src.uiCanvasHealth, null)?.canvas2dLost;
    if (typeof c2d === 'number' && Number.isFinite(c2d)) e.c2dLost = count(Math.max(0, c2d - this.lossC2dBase), MAX_LOSS_COUNT);
    if (last || at - this.contextLostAt >= LOSS_C2D_WINDOW_MS) this.lossC2dBase = null;
  }

  /** OBS.context-loss-reentry — one sample a tick in the world: renderer.info's counts and the page's 2D losses (plain reads). */
  private sampleForLoss(at: number): void {
    this.settleLossC2d(at);
    const c2d = safe(this.src.uiCanvasHealth, null)?.canvas2dLost;
    this.c2dAtTick = typeof c2d === 'number' && Number.isFinite(c2d) ? c2d : null;
    if (!this.src.rendererState) return;
    const r = safe(this.src.rendererState, null);
    if (!r) return;
    this.lossSamples.push({ at, programs: r.programs, geometries: r.geometries, textures: r.textures });
    if (this.lossSamples.length > LOSS_SAMPLES) this.lossSamples.shift();
  }

  /**
   * OBS.context-loss-timeline — a teleport started or ended (GameUI onTeleportInProgressChanged: the portal
   * tunnel's PortalSpaceRenderer makes and releases its own WebGL context around these). Kept across sessions:
   * a login's own tunnel counts.
   */
  teleportEdge(inProgress?: boolean): void {
    this.lastTeleportAt = this.now();
    if (typeof inProgress === 'boolean') this.teleportRunning = inProgress;
  }

  /**
   * TELEM.move-limiter-stall-context — ms since the last teleport start / end in this world session, or since the
   * world came up when there was none (the move_limiter event's sincePortalMs). Null outside the world.
   */
  sinceTeleportOrEnterMs(): number | null {
    if (this.enterAt === null) return null;
    const from = this.lastTeleportAt !== null && this.lastTeleportAt > this.enterAt ? this.lastTeleportAt : this.enterAt;
    return Math.max(0, Math.round(this.now() - from));
  }

  /**
   * BUG.webgl-lost-no-notice — the lost-graphics notice went up. `probe` (OBS.context-lost-probe): whether a
   * new WebGL 2 context could be made at that moment, 'ok' or why not (a LOST_PROBES token).
   */
  lostNoticeShownNow(probe?: string | null): void {
    const how = (LOST_PROBES as readonly string[]).includes(probe ?? '') ? probe as LostProbe : null;
    if (this.lostBefore) this.lostBefore = { shown: true, probe: how };
    if (this.enterAt === null) return;
    this.lostNoticeShown = true;
    this.lostProbe = how;
  }

  /** BUG.webgl-lost-no-notice — the player pressed the notice's Reload (the pagehide's report carries it). */
  lostNoticeReloadNow(): void {
    if (this.enterAt !== null) this.lostNoticeReload = true;
  }

  /** TELEMETRY.context-restore — the loss / restore fields at `at`. */
  private contextFields(at: number): Pick<FirstMinuteEvent, 'contextRestored' | 'contextLossCount' | 'restoreMs' | 'lostForMs' | 'lostNoticeShown' | 'lostNoticeReload' | 'lostProbe'> {
    const lostAt = this.contextLostAt;
    const restoredAt = this.contextRestoredAt;
    return {
      contextRestored: lostAt === null ? null : restoredAt !== null,
      contextLossCount: this.contextLossCount,
      restoreMs: lostAt !== null && restoredAt !== null ? count(restoredAt - lostAt, SESSION_CAP_MS) : null,
      lostForMs: lostAt !== null && restoredAt === null ? count(Math.max(0, at - lostAt), SESSION_CAP_MS) : null,
      lostNoticeShown: this.lostNoticeShown,
      lostNoticeReload: this.lostNoticeReload,
      ...(this.lostProbe !== null ? { lostProbe: this.lostProbe } : {}),
    };
  }

  /** The 1 s tick: the blocking window's open time, and the 60 s mark. */
  tick(): void {
    this.outbox.retry();
    if (this.enterAt === null) return;
    const at = this.now();
    // TELEM.resource-beat — visible time only, and a tick that ran late (a throttled or sleeping page) counts as one
    // stall at most, so a wake or a tab coming forward never owes a burst of beats.
    const sinceTick = at - this.lastBeatAt;
    this.lastBeatAt = at;
    if (this.hiddenSince === null && sinceTick > 0) {
      const visible = Math.min(sinceTick, STALL_MS);
      this.worldVisibleMs += visible;
      this.sinceBeatVisibleMs += visible;
      if (this.sinceBeatVisibleMs >= (this.opts.resourceBeatMs ?? RESOURCE_BEAT_VISIBLE_MS)) {
        this.sinceBeatVisibleMs = 0;
        this.sendResourceBeat('interval', at);
      }
    } else if (sinceTick > 0) {
      // Hidden and running (RESOURCE_BEAT_WHYS 'hidden'): its own count, so visibleMs stays visible time.
      this.sinceBeatHiddenMs += Math.min(sinceTick, STALL_MS);
      if (this.sinceBeatHiddenMs >= (this.opts.resourceBeatMs ?? RESOURCE_BEAT_VISIBLE_MS)) {
        this.sinceBeatHiddenMs = 0;
        this.sendResourceBeat('hidden', at);
      }
    }
    this.sampleForLoss(at);
    this.pollModal(at);
    // TELEM.page-behind — from the first minute's end: the login's own burst is first_minute's to tell.
    if (this.minuteSent) {
      this.lag ??= new LagWatch(this.load, at, this.lagCap, (r) => this.sendLag(r));
      this.lag.look(at, safe(this.src.behindMs, null));
    }
    if (!this.minuteSent && this.cpuSamples < CPU_PROBE_SAMPLES && at >= this.cpuNextAt) {
      this.cpuSamples++;
      this.cpuNextAt = at + CPU_PROBE_EVERY_MS;
      const ms = safe(this.opts.cpuProbe ?? cpuProbeMs, NaN);
      if (Number.isFinite(ms) && ms >= 0 && (this.cpuBest === null || ms < this.cpuBest)) this.cpuBest = ms;
    }
    if (!this.minuteSent && this.lumaNextAt !== null && at >= this.lumaNextAt && !this.lumaInFlight && this.src.requestLuma) {
      this.lumaNextAt = at + LUMA_EVERY_MS;
      this.requestLuma();
    }
    if (!this.minuteSent && at - this.enterAt >= FIRST_MINUTE_MS) this.sendFirstMinute('still_in', at);
  }

  /** BUG.dungeon-login-black — one luma sample, kept when it lands in this session's first minute. */
  private requestLuma(): void {
    const session = this.lumaSession;
    this.lumaInFlight = true;
    try {
      this.src.requestLuma!((sample) => {
        if (session !== this.lumaSession) return;
        this.lumaInFlight = false;
        if (this.minuteSent || !sample) return;
        this.luma = sample;
        this.lumaAt = this.now();
      });
    } catch { this.lumaInFlight = false; }
  }

  /** The page went to the background: the first minute ends there (the session goes on). */
  hidden(): void {
    if (this.hiddenSince === null) this.hiddenSince = this.now();
    if (this.enterAt === null || this.minuteSent) return;
    this.sendFirstMinute('hidden', this.now());
  }

  /** The page is visible again. */
  visible(): void {
    this.hiddenSince = null;
  }

  /** document 'freeze' (Chrome's page lifecycle: the page and its workers stop running). */
  frozen(): void {
    if (this.frozenAt === null) this.frozenAt = this.now();
  }

  /** document 'resume' after a freeze. */
  pageResumed(): void {
    if (this.frozenAt === null) return;
    if (this.enterAt !== null) {
      this.freezes++;
      this.frozenMs += this.openFreezeMs(this.now());
    }
    this.frozenAt = null;
  }

  /** The open freeze's length inside this session up to `at` (0 when none is open). */
  private openFreezeMs(at: number): number {
    if (this.frozenAt === null || this.enterAt === null) return 0;
    return Math.max(0, at - Math.max(this.frozenAt, this.enterAt));
  }

  /**
   * The world session ended (tab closed / logout / drop). Idempotent: only the
   * first call of a session counts. `drop`: the 'disconnected' event's
   * endCause / closeCode (BUG.hidden-tab-session-drop).
   */
  left(exit: 'closed_tab' | 'logout' | 'disconnected', drop?: WorldDropDetail): void {
    if (this.enterAt === null) return;
    const at = this.now();
    this.settleLossC2d(at, true);
    this.lastLeftAt = at;
    this.lag?.left(at);
    this.lag = null;
    const detail = exit === 'disconnected' ? dropFields(drop) : {};
    if (!this.minuteSent) {
      this.sendFirstMinute(exit, at, detail);
    } else {
      this.post({
        outcome: 'world_left', ...this.ids(), exit,
        sessionMs: Math.round(at - this.enterAt),
        contextLost: this.contextLost,
        errors: this.errorsSince(),
        ...this.contextFields(at),
        ...detail,
        hiddenMs: this.hiddenSince === null ? null : Math.max(0, Math.round(at - Math.max(this.hiddenSince, this.enterAt))),
        // A freeze still open (the tab closed or the session dropped before 'resume') counts up to
        // now. The session ends here, so a later 'resume' (enterAt null) adds nothing.
        freezes: this.freezeEventsSupported ? this.freezes + (this.frozenAt !== null ? 1 : 0) : null,
        frozenMs: this.freezeEventsSupported ? Math.round(this.frozenMs + this.openFreezeMs(at)) : null,
        lastBeatAgoMs: count(Math.max(0, at - this.lastBeatAt), SESSION_CAP_MS) ?? 0,
        drainWaitMs: count(safe(this.src.drainWaitMs, null), SESSION_CAP_MS),
        contextLosses: this.contextLossList(),
      });
    }
    this.enterAt = null;
    for (const f of this.ends) { try { f(exit); } catch { /* a listener never breaks the report */ } }
  }

  /** pagehide / visibilitychange (hidden) / the 1 s tick / the canvas's webglcontextlost and webglcontextrestored. */
  install(
    win: Pick<Window, 'addEventListener' | 'setInterval'>,
    doc: Pick<Document, 'addEventListener'> & { visibilityState?: string },
    canvas?: Pick<HTMLCanvasElement, 'addEventListener'> | null,
  ): void {
    // A drop's world_left goes out when the network may be gone: it waits and goes again
    // (online, hidden, leaving, the tick).
    win.addEventListener('pagehide', () => { this.left('closed_tab'); this.outbox.retry(true); });
    doc.addEventListener('visibilitychange', () => {
      if (doc.visibilityState === 'hidden') { this.hidden(); this.outbox.retry(true); } else this.visible();
    });
    this.freezeEventsSupported = 'onfreeze' in doc;
    doc.addEventListener('freeze', () => this.frozen());
    doc.addEventListener('resume', () => this.pageResumed());
    doc.addEventListener('keydown', ((e: KeyboardEvent) => { if (!e.repeat) this.keyDown(); }) as EventListener, true);
    canvas?.addEventListener('pointerdown', () => this.worldClick());
    canvas?.addEventListener('webglcontextlost', () => this.contextLostNow());
    canvas?.addEventListener('webglcontextrestored', () => this.contextRestoredNow());
    this.installLongTasks();
    this.outbox.install(win);
    win.setInterval(() => this.tick(), 1000);
  }

  /** PerformanceObserver 'longtask' (Chromium); elsewhere longTaskMs stays null. */
  private installLongTasks(): void {
    try {
      const PO = (globalThis as { PerformanceObserver?: typeof PerformanceObserver }).PerformanceObserver;
      if (!PO || !(PO.supportedEntryTypes ?? []).includes('longtask')) return;
      new PO((list) => { for (const e of list.getEntries()) this.longTask(e.duration, e.startTime); }).observe({ entryTypes: ['longtask'] });
      this.longTasksSupported = true;
      if (this.enterAt !== null && !this.minuteSent && this.longTaskMs === null) this.longTaskMs = 0;
    } catch { /* no longtask timing */ }
  }

  // ── Building and sending ─────────────────────────────────────────

  private pollModal(at: number): void {
    const m = safe(this.src.modal, null);
    const kind = m !== null && (WORLD_MODALS as readonly string[]).includes(m) ? m : null;
    if (kind !== this.modal) { this.modal = kind; this.modalSince = at; }
  }

  private errorsSince(): number {
    return Math.max(0, safe(this.src.errors, 0) - this.errorsAtEnter);
  }

  private ids(): Pick<FirstMinuteEvent, 'era' | 'server' | 'trace' | 'build'> {
    return { era: safe(this.opts.era, 'unknown'), server: safe(this.opts.server, null), trace: this.opts.trace, build: this.opts.build };
  }

  private sendFirstMinute(exit: WorldExit, at: number, detail: Pick<FirstMinuteEvent, 'endCause' | 'closeCode' | 'loggingOut' | 'bootKind' | 'bootCode' | 'bootReason' | 'net'> = {}): void {
    const enterAt = this.enterAt!;
    this.minuteSent = true;
    this.settleLossC2d(at);
    this.pollModal(at);
    const rel = (t: number | null): number | null => (t === null ? null : Math.max(0, Math.round(t - enterAt)));
    const screen = safe(this.src.screen, 'world' as WorldScreen);
    const canvas = safe(this.src.canvas, null);
    const dpr = safe(this.src.dpr, NaN);
    this.post({
      outcome: 'first_minute', ...this.ids(), exit,
      leftAfterMs: exit === 'still_in' ? null : rel(at),
      resumed: this.resumed,
      startedHidden: this.startedHidden,
      frames: this.frames,
      worldFrames: this.worldFrames,
      frameMedianMs: histQuantile(this.hist, this.intervals, 0.5),
      frameP95Ms: histQuantile(this.hist, this.intervals, 0.95),
      frameMaxMs: this.intervals ? Math.round(this.maxFrame) : null,
      contextLost: this.contextLost,
      ...this.contextFields(at),
      gpu: this.gpu,
      dpr: Number.isFinite(dpr) && dpr > 0 ? Math.min(8, Math.max(0.25, Math.round(dpr * 4) / 4)) : null,
      canvasW: canvas ? Math.max(0, Math.floor(canvas.width / 100) * 100) : null,
      canvasH: canvas ? Math.max(0, Math.floor(canvas.height / 100) * 100) : null,
      renderScalePct: scalePct(safe(this.src.renderScale, 1)),
      msaaOff: safe(this.src.msaaOff, false) === true,
      drawDistanceSteps: Math.min(MAX_DRAW_DISTANCE_STEPS, Math.max(0, Math.floor(safe(this.src.drawDistanceSteps, 0)) || 0)),
      worldDrawnMs: rel(this.worldDrawnAt),
      screen: (WORLD_SCREENS as readonly string[]).includes(screen) ? screen : 'world',
      unresolvedMisses: safe(this.src.unresolvedMisses, null),
      firstMoveMs: rel(this.firstMoveAt),
      firstClickMs: rel(this.firstClickAt),
      keys: this.keys,
      modal: this.modal,
      modalMs: this.modal !== null ? Math.max(0, Math.round(at - this.modalSince)) : null,
      errors: this.errorsSince(),
      frameMeanMs: this.intervals ? Math.round(this.intervalSum / this.intervals) : null,
      workMedianMs: histQuantile(this.workHist, this.works, 0.5),
      workP95Ms: histQuantile(this.workHist, this.works, 0.95),
      longTaskMs: this.longTaskMs === null ? null : Math.round(this.longTaskMs),
      drawCalls: this.drawSamples ? Math.round(this.drawCallSum / this.drawSamples) : null,
      triangles: this.drawSamples ? Math.round(this.triangleSum / this.drawSamples) : null,
      landblock: landblockHex(safe(this.src.landblock, null)),
      ...this.device,
      gpuName: this.gpuName,
      ...this.costFields(),
      ...this.slowMinuteFields(),
      ...this.uiCanvasFields(),
      ...this.batteryFields(),
      cpuProbeMs: this.cpuBest === null ? null : Math.min(CPU_PROBE_MAX_MS, Math.round(this.cpuBest * 10) / 10),
      ...this.viewFields(enterAt),
      ...detail,
      // Last, as the bridge logs it: the list sits after the head fields the monitor reads.
      contextLosses: this.contextLossList(),
    });
  }

  /**
   * TELEM.resource-beat — one sample of the page's live resource counts. Called from the 1 s tick once per
   * RESOURCE_BEAT_VISIBLE_MS of visible time and at a game-canvas WebGL loss, never per frame.
   */
  private sendResourceBeat(why: ResourceBeatWhy, at: number): void {
    if (this.enterAt === null || !this.opts.endpoint || !this.beatCap.take(at)) return;
    this.beats++;
    const rs = safe(this.src.rendererState, null);
    const fx = safe(this.src.fxState, null);
    const fxHeld = safe(this.src.fxHolders, null);
    const heap = count(safe(this.src.heapMb, null), 1_000_000);
    const screen = safe(this.src.screen, 'world' as WorldScreen);
    const text = safe(this.src.textCanvases, null);
    const textWindow = safe(this.src.textCanvasWindow, null);
    const views = safe(this.src.viewCanvases, null);
    const ev: ResourceBeatEvent = {
      outcome: 'resource_beat', ...this.ids(), why,
      beat: this.beats,
      pageMs: count(at, SESSION_CAP_MS) ?? 0,
      sessionMs: count(at - this.enterAt, SESSION_CAP_MS) ?? 0,
      visibleMs: count(this.worldVisibleMs, SESSION_CAP_MS) ?? 0,
      textures: count(rs?.textures, 10_000_000),
      geometries: count(rs?.geometries, 10_000_000),
      programs: count(rs?.programs, 100_000),
      sceneObjects: count(safe(this.src.sceneObjects, null), 10_000_000),
      serverObjects: count(safe(this.src.serverObjects, null), 1_000_000),
      ...(heap !== null ? { heapMb: heap } : {}),
      domNodes: count(safe(this.src.domNodes, null), 10_000_000),
      domCanvases: count(safe(this.src.domCanvases, null), 1_000_000),
      canvasPx: count(safe(this.src.canvasPx, null), MAX_CANVAS_PX),
      textCanvases: count(text?.backed, MAX_TEXT_CANVASES),
      textCanvasPeak: count(safe(this.src.textCanvasPeak, null), MAX_TEXT_CANVASES),
      textCanvasesMade: count(text?.tracked, MAX_TEXT_CANVASES_TOTAL),
      textCanvasesRetired: count(text?.retired, MAX_TEXT_CANVASES_TOTAL),
      textCanvasesRevived: count(text?.revived, MAX_TEXT_CANVASES_TOTAL),
      textCanvasSettledPeak: count(textWindow?.settledPeak, MAX_TEXT_CANVASES),
      textCanvasLoose: count(textWindow?.loose, MAX_TEXT_CANVASES),
      textCanvasLoosePeak: count(textWindow?.loosePeak, MAX_TEXT_CANVASES),
      textCanvasLooseAt: canvasOwnerLabel(textWindow?.looseAt),
      textCanvasLooseAtPct: count(textWindow?.looseAtPct, 100),
      textCanvasCollected: count(textWindow?.collected, MAX_TEXT_CANVASES_TOTAL),
      textCanvasBurst: count(textWindow?.burst, MAX_TEXT_CANVASES),
      textCanvasBurstAt: canvasOwnerLabel(textWindow?.burstAt),
      textCanvasPeakAt: canvasOwnerLabel(textWindow?.peakAt),
      viewCanvases: count(views?.backed, MAX_TEXT_CANVASES),
      viewCanvasesMade: count(views?.tracked, MAX_TEXT_CANVASES_TOTAL),
      viewRenders: count(safe(this.src.viewRenders, NaN), MAX_VIEW_RENDERS),
      pageLagMs: count(safe(this.src.pageLagMs, null), SESSION_CAP_MS),
      glContexts: count(safe(this.src.glContexts, NaN), MAX_GL_CONTEXTS),
      fxEmitters: count(fx?.emitters, 1_000_000),
      fxScripts: count(fx?.scripts, 1_000_000),
      fxDetached: count(fx?.detached, 1_000_000),
      fxIdle: count(fxHeld?.idle, 1_000_000),
      fxMostOn: count(fxHeld?.most, 1_000_000),
      fxMostOnAt: canvasOwnerLabel(fxHeld?.mostAt),
      contextLossCount: this.contextLossCount,
      landblock: landblockHex(safe(this.src.landblock, null)),
      screen: (WORLD_SCREENS as readonly string[]).includes(screen) ? screen : 'world',
      hidden: safe(this.src.hidden, false) === true,
      // Since the previous beat, wherever the page was.
      ...this.load.since(this.beatMark, at),
    };
    this.beatMark = this.load.mark(at);
    this.outbox.post(this.opts.endpoint, JSON.stringify(ev));
  }

  /** TELEM.page-behind — LagWatch's reports, under its own cap. */
  private sendLag(r: LagReport): void {
    if (this.enterAt === null || !this.opts.endpoint) return;
    const at = this.now();
    const screen = safe(this.src.screen, 'world' as WorldScreen);
    const ev: PageLagEvent = {
      outcome: 'page_lag', ...this.ids(), ...r,
      pageMs: count(at, SESSION_CAP_MS) ?? 0,
      sessionMs: count(at - this.enterAt, SESSION_CAP_MS) ?? 0,
      serverObjects: count(safe(this.src.serverObjects, null), 1_000_000),
      heapMb: count(safe(this.src.heapMb, null), 1_000_000),
      landblock: landblockHex(safe(this.src.landblock, null)),
      screen: (WORLD_SCREENS as readonly string[]).includes(screen) ? screen : 'world',
      hidden: safe(this.src.hidden, false) === true,
    };
    this.outbox.post(this.opts.endpoint, JSON.stringify(ev));
  }

  /** OBS.context-loss-timeline — copies of the session's loss entries (a later restore never edits a sent event). */
  private contextLossList(): ContextLossEntry[] {
    return this.contextLosses.map((e) => ({ ...e }));
  }

  /** BUG.dungeon-login-black — what the canvas showed (the latest luma sample) and the indoor view at the event. */
  private viewFields(enterAt: number): Pick<FirstMinuteEvent, 'lumaMean' | 'lumaDarkPct' | 'lumaAtMs' | 'viewCell' | 'viewCellFound' | 'cameraCell' | 'visibleCells'> {
    const l = this.luma;
    const v = safe(this.src.indoorView, null);
    return {
      lumaMean: l ? count(l.mean, 255) : null,
      lumaDarkPct: l ? count(l.darkPct, 100) : null,
      lumaAtMs: l && this.lumaAt !== null ? count(this.lumaAt - enterAt, FIRST_MINUTE_MS * 2) : null,
      viewCell: v ? cellHex(v.cell) : null,
      viewCellFound: v ? v.cellFound === true : null,
      cameraCell: v ? cellHex(v.cameraCell) : null,
      visibleCells: v ? count(v.visibleCells, 100_000) : null,
    };
  }

  /** BUG.hud-text-blank-font-sheet — blank font sheets and lost 2D contexts (page totals). */
  private uiCanvasFields(): Pick<FirstMinuteEvent, 'fontSheetBad' | 'canvas2dLost'> {
    const h = safe(this.src.uiCanvasHealth, null);
    return { fontSheetBad: count(h?.fontSheetBad, 1_000_000), canvas2dLost: count(h?.canvas2dLost, 1_000_000) };
  }

  /** PERF.slow-first-minute-diagnostics, second pass: where the minute's main thread went. */
  private costFields(): Pick<FirstMinuteEvent, 'phaseMs' | 'routinePhaseMs' | 'netHandlerMs' | 'streamHandlerMs' | 'longestHandlerMs' | 'longestHandlerOp'
    | 'longTaskMaxMs' | 'programs' | 'geometries' | 'textures' | 'programsCreated' | 'compileMs' | 'sceneObjects' | 'serverObjects'
    | 'fxEmitters' | 'fxScripts' | 'fxDetached' | 'parallelCompile' | 'coverMs' | 'programsAfterCover' | 'compileMsAfterCover'
    | 'longTaskMaxAfterCover' | 'longTaskMsAfterCover' | 'programsAfterCoverKinds' | 'programsAfterCoverNewContent' | 'programsAfterCoverExisting'
    | 'phaseMsAfterCover' | 'phaseMaxMsAfterCover' | 'warmPlayCompiles' | 'warmPlayUploads'> {
    const topPhases = (perPhase: (i: number) => number): Partial<Record<typeof FRAME_PHASES[number], number>> =>
      Object.fromEntries(FRAME_PHASES.map((p, i) => [p, Math.min(MAX_PHASE_MS, Math.round(perPhase(i) * 10) / 10)] as const)
        .filter(([, v]) => v > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_PHASE_KEYS));
    let phaseMs: FirstMinuteEvent['phaseMs'] = null;
    if (this.phaseFrames > 0) phaseMs = topPhases(i => this.phaseSum[i] / this.phaseFrames);
    let phaseMsAfterCover: FirstMinuteEvent['phaseMsAfterCover'] = null;
    let phaseMaxMsAfterCover: FirstMinuteEvent['phaseMaxMsAfterCover'] = null;
    if (this.phaseFramesAfter > 0) {
      phaseMsAfterCover = topPhases(i => this.phaseSumAfter[i] / this.phaseFramesAfter);
      phaseMaxMsAfterCover = topPhases(i => this.phaseMaxAfter[i]);
    }
    const warmNow = safe(this.src.warmState, null);
    const warmAt = this.warmAtEnter;
    // The routine's parts: only when the minute had any (the event's shape is unchanged for everyone else).
    let routinePhaseMs: FirstMinuteEvent['routinePhaseMs'];
    if (this.phaseFrames > 0) {
      const parts = ROUTINE_PHASES.map((p, i) => [p, Math.min(MAX_PHASE_MS, Math.round(this.routinePartSum[i] / this.phaseFrames * 10) / 10)] as const)
        .filter(([, v]) => v > 0);
      if (parts.length) routinePhaseMs = Object.fromEntries(parts);
    }
    const m = this.meters;
    const longest = m ? (m.net.longestMs >= m.stream.longestMs ? m.net : m.stream) : null;
    const longestOp = longest && longest.longestOp !== null && longest.longestMs > 0
      ? opToken(longest === m!.stream ? `s:${longest.longestOp}` : longest.longestOp) : null;
    const rs = safe(this.src.rendererState, null);
    const programsNow = safe(this.src.programsCreated, null);
    const fx = safe(this.src.fxState, null);
    const parallel = safe(this.src.parallelCompile, null);
    const drawnAt = this.worldDrawnAt;
    const enterAt = this.enterAt;
    return {
      phaseMs,
      ...(routinePhaseMs ? { routinePhaseMs } : {}),
      phaseMsAfterCover,
      phaseMaxMsAfterCover,
      warmPlayCompiles: warmNow && warmAt ? count(warmNow.playCompiles - warmAt.playCompiles, 1_000_000) : null,
      warmPlayUploads: warmNow && warmAt ? count(warmNow.playUploadRenders - warmAt.playUploadRenders, 1_000_000) : null,
      netHandlerMs: m ? count(m.net.totalMs, MINUTE_CAP_MS) : null,
      streamHandlerMs: m ? count(m.stream.totalMs, MINUTE_CAP_MS) : null,
      longestHandlerMs: longestOp !== null ? count(longest!.longestMs, MINUTE_CAP_MS) : null,
      longestHandlerOp: longestOp,
      longTaskMaxMs: this.longTaskMs === null ? null : count(this.longTaskMax, MINUTE_CAP_MS),
      programs: count(rs?.programs, 100_000),
      geometries: count(rs?.geometries, 10_000_000),
      textures: count(rs?.textures, 10_000_000),
      programsCreated: this.programsAtEnter !== null && typeof programsNow === 'number' ? count(programsNow - this.programsAtEnter, 1_000_000) : null,
      compileMs: this.phaseFrames > 0 && this.programsAtEnter !== null ? count(this.compileSum, MINUTE_CAP_MS) : null,
      sceneObjects: count(safe(this.src.sceneObjects, null), 10_000_000),
      serverObjects: count(safe(this.src.serverObjects, null), 1_000_000),
      fxEmitters: count(fx?.emitters, 1_000_000),
      fxScripts: count(fx?.scripts, 1_000_000),
      fxDetached: count(fx?.detached, 1_000_000),
      // TELEM.first-minute-cover-split — the cover-time warm vs work after the world shows.
      parallelCompile: typeof parallel === 'boolean' ? parallel : null,
      coverMs: drawnAt !== null && enterAt !== null ? count(drawnAt - enterAt, MINUTE_CAP_MS) : null,
      programsAfterCover: drawnAt !== null && this.programsAtCover !== null && typeof programsNow === 'number'
        ? count(programsNow - this.programsAtCover, 1_000_000) : null,
      compileMsAfterCover: drawnAt !== null && this.phaseFrames > 0 && this.programsAtEnter !== null ? count(this.compileSumAfterCover, MINUTE_CAP_MS) : null,
      longTaskMaxAfterCover: drawnAt !== null && this.longTaskMs !== null ? count(this.longTaskMaxAfterCover, MINUTE_CAP_MS) : null,
      longTaskMsAfterCover: drawnAt !== null && this.longTaskMs !== null ? count(this.longTaskMsAfterCover, MINUTE_CAP_MS) : null,
      ...this.kindFields(drawnAt !== null),
    };
  }

  /** TELEM.first-minute-after-cover-programs — the after-cover programs by kind and by content. */
  private kindFields(drawn: boolean): Pick<FirstMinuteEvent, 'programsAfterCoverKinds' | 'programsAfterCoverNewContent' | 'programsAfterCoverExisting'> {
    if (!drawn || !this.src.programKinds) return { programsAfterCoverKinds: null, programsAfterCoverNewContent: null, programsAfterCoverExisting: null };
    // Programs since the last measured frame, as programsAfterCover counts them (the total read at the event).
    try { for (const n of this.src.programKinds(false)) this.tallyKind(n); } catch { /* ignore */ }
    return {
      programsAfterCoverKinds: this.kindsSummary(),
      programsAfterCoverNewContent: count(this.kindsNew, 1_000_000),
      programsAfterCoverExisting: count(this.kindsExisting, 1_000_000),
    };
  }

  private post(ev: WorldEvent): void {
    if (!this.opts.endpoint || !this.cap.take(this.now())) return;
    this.outbox.post(this.opts.endpoint, JSON.stringify(ev));
  }
}
