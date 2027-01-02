/**
 * RELEASE.first-minute — what a player's first minute in the world was like,
 * and how long the world session lasted.
 *
 * The web client (renderer telemetry/WorldReporter.ts) POSTs these to the
 * pre-world route, `POST /client-preworld`, with outcome `first_minute`
 * (one per world entry: at 60 s in the world, or when the player leaves
 * sooner) or `world_left` (a session that outlived its first minute ended).
 * TELEM.resource-beat: `resource_beat` is the page's live resource counts, one
 * per 15 min of page-visible time in the world and one at a WebGL loss.
 * Each accepted event becomes one JSON log line, `client_world`, carrying the
 * page's `trace` id like client_preworld and session_open do.
 *
 * Privacy: as clientPreworld.ts — every field is a number in bounds, a
 * boolean, or a member of a closed list; anything else is dropped, so no
 * name, typed text or GPU string can reach the log through this route.
 */
import { TRACE_PATTERN, lateField } from './clientPreworld.js';
import { eidField } from './eventIds.js';
import { WEBGL_FAILURE_CAUSES } from './clientErrors.js';
import { netDiagField, type NetDiag } from './netDiag.js';

export const WORLD_OUTCOMES = ['first_minute', 'world_left', 'resource_beat', 'page_lag'] as const;
/** TELEM.resource-beat — why a beat went out (renderer WorldReporter RESOURCE_BEAT_WHYS). */
export const RESOURCE_BEAT_WHYS = ['interval', 'context_lost', 'hidden'] as const;
export type WorldOutcome = typeof WORLD_OUTCOMES[number];
export const WORLD_EXITS = ['closed_tab', 'hidden', 'logout', 'disconnected', 'still_in'] as const;
/** world_left's exits: a real end of the session (never a hidden tab or still_in). */
export const WORLD_LEFT_EXITS = ['closed_tab', 'logout', 'disconnected'] as const;
export const WORLD_SCREENS = ['world', 'portal_space', 'disconnected', 'char_select', 'connecting'] as const;
export const WORLD_MODALS = ['popup', 'message', 'confirm', 'dialog', 'book'] as const;
export const GPU_CLASSES = ['integrated', 'discrete', 'software', 'unknown'] as const;
/** BUG.hidden-tab-session-drop — what ended a dropped session (renderer WorldReporter WORLD_END_CAUSES). */
export const WORLD_END_CAUSES = ['socket_closed', 'server_disconnect', 'server_net_error', 'server_silent', 'client_suspended', 'local', 'link_dead', 'server_boot', 'account_taken', 'other_tab'] as const;
/**
 * OBS.server-boot-source — which message ended an account-level session (renderer WorldReporter
 * WORLD_BOOT_KINDS), the CharacterError code (BOOT_CODE_MAX) and an AccountBoot reason's closed code
 * (renderer PreworldReporter BOOT_REASON_TOKENS; never the reason text).
 */
export const WORLD_BOOT_KINDS = ['boot', 'banned', 'character_error', 'other_tab'] as const;
export const BOOT_CODE_MAX = 255;
export const BOOT_REASON_TOKENS = [
  'boot_no_reason', 'boot_password_mismatch', 'boot_client_version', 'boot_dat_newer', 'boot_dat_incomplete',
  'boot_dat_location_missing', 'boot_world_closed', 'boot_forced_logoff_system', 'boot_forced_logoff_admin',
  'boot_vpn_blocked', 'boot_address_limit', 'boot_admin', 'boot_other',
] as const;

interface WorldIds {
  era: string | null;
  server: string | null;
  trace: string | null;
  build: string | null;
  /**
   * The event went out late (renderer telemetry/TelemetryOutbox.ts): the
   * network refused its first send, typically the world_left of a drop, and
   * this is how long it waited. Absent on an event that went at once.
   */
  lateMs?: number;
  /** The page's id for this event, the same on every resend (eventIds.ts): the bridge logs each once. */
  eid?: string;
}

/** A session that outlived its first minute ended. */
export interface ClientWorldLeftEvent extends WorldIds {
  outcome: 'world_left';
  exit: typeof WORLD_LEFT_EXITS[number] | null;
  sessionMs: number | null;
  contextLost: boolean | null;
  errors: number | null;
  /** Exit 'disconnected': what ended the session, and the browser socket's close code. */
  endCause?: typeof WORLD_END_CAUSES[number] | null;
  closeCode?: number | null;
  /** OBS.drop-during-logout — the session ended while the player's logout was pending (present only when true). */
  loggingOut?: true;
  /** OBS.server-boot-source — an account-level end's source: which message, the CharacterError code, the AccountBoot reason's closed code. */
  bootKind?: typeof WORLD_BOOT_KINDS[number] | null;
  bootCode?: number | null;
  bootReason?: typeof BOOT_REASON_TOKENS[number] | null;
  /** How long the page had been hidden at the end (null = visible), and its page-lifecycle freezes. */
  hiddenMs?: number | null;
  freezes?: number | null;
  frozenMs?: number | null;
  /** How long before the report the page's 1 s tick last ran: a large gap = its JavaScript was not running (frozen / suspended). */
  lastBeatAgoMs?: number | null;
  /** How long the session's bridge had been draining without a handover when it ended; null = not draining. */
  drainWaitMs?: number | null;
  /** OBS.dm-stall-diagnostics — the connection's state when a silent / closed session ended (netDiag.ts). */
  net?: NetDiag;
  contextRestored?: boolean | null;
  contextLossCount?: number | null;
  restoreMs?: number | null;
  lostForMs?: number | null;
  /** BUG.webgl-lost-no-notice (renderer ui/ContextLostNotice.ts): the lost-graphics notice showed / its Reload was pressed. */
  lostNoticeShown?: boolean | null;
  lostNoticeReload?: boolean | null;
  lostProbe?: typeof LOST_PROBES[number];
  /** OBS.context-loss-timeline — the session's first CONTEXT_LOSSES_MAX game-canvas losses (contextLossesField). */
  contextLosses?: ClientContextLoss[] | null;
}

/** The first minute after enter_ok (renderer WorldReporter FirstMinuteEvent). */
export interface ClientFirstMinuteEvent extends WorldIds {
  outcome: 'first_minute';
  exit: typeof WORLD_EXITS[number] | null;
  leftAfterMs: number | null;
  resumed: boolean | null;
  startedHidden: boolean | null;
  frames: number | null;
  worldFrames: number | null;
  frameMedianMs: number | null;
  frameP95Ms: number | null;
  frameMaxMs: number | null;
  contextLost: boolean | null;
  gpu: typeof GPU_CLASSES[number] | null;
  dpr: number | null;
  canvasW: number | null;
  canvasH: number | null;
  /** Dynamic resolution's scale at the event, percent of full (renderer scene/DynamicResolution.ts). */
  renderScalePct: number | null;
  /** The world context had no MSAA (software rendering). */
  msaaOff: boolean | null;
  /** Adaptive draw-distance steps below the player's setting. */
  drawDistanceSteps: number | null;
  worldDrawnMs: number | null;
  screen: typeof WORLD_SCREENS[number] | null;
  unresolvedMisses: number | null;
  firstMoveMs: number | null;
  firstClickMs: number | null;
  keys: number | null;
  modal: typeof WORLD_MODALS[number] | null;
  modalMs: number | null;
  errors: number | null;
  endCause?: typeof WORLD_END_CAUSES[number] | null;
  closeCode?: number | null;
  /** OBS.drop-during-logout — the session ended while the player's logout was pending (present only when true). */
  loggingOut?: true;
  /** OBS.server-boot-source — an account-level end's source: which message, the CharacterError code, the AccountBoot reason's closed code. */
  bootKind?: typeof WORLD_BOOT_KINDS[number] | null;
  bootCode?: number | null;
  bootReason?: typeof BOOT_REASON_TOKENS[number] | null;
  /** OBS.dm-stall-diagnostics — the connection's state when a silent / closed session ended (netDiag.ts). */
  net?: NetDiag;
  /** PERF.slow-first-minute-diagnostics (renderer WorldReporter): why a first minute was slow. */
  frameMeanMs?: number | null;
  workMedianMs?: number | null;
  workP95Ms?: number | null;
  longTaskMs?: number | null;
  drawCalls?: number | null;
  triangles?: number | null;
  landblock?: string | null;
  browser?: typeof BROWSER_FAMILIES[number] | null;
  browserMajor?: number | null;
  os?: typeof OS_FAMILIES[number] | null;
  gpuName?: string | null;
  cores?: number | null;
  memGb?: number | null;
  /** PERF.slow-first-minute-diagnostics, second pass: which part of the page's code the minute went to. */
  phaseMs?: Partial<Record<typeof FRAME_PHASES[number], number>> | null;
  /** PERF.routine-phase-split: phaseMs's 'routine' by part of the routine engine's tick (sent only when it had time). */
  routinePhaseMs?: Partial<Record<typeof ROUTINE_PHASES[number], number>> | null;
  /**
   * PERF.first-minute-warmup-phase: phaseMs's shape from the first world-drawn frame on (mean, and each phase's longest
   * frame); the warm's play-time compiles and upload draws. phaseMaxMs: the whole minute's longest frames, sent by the
   * 2026-12-02 build only.
   */
  phaseMaxMs?: Partial<Record<typeof FRAME_PHASES[number], number>> | null;
  phaseMsAfterCover?: Partial<Record<typeof FRAME_PHASES[number], number>> | null;
  phaseMaxMsAfterCover?: Partial<Record<typeof FRAME_PHASES[number], number>> | null;
  warmPlayCompiles?: number | null;
  warmPlayUploads?: number | null;
  netHandlerMs?: number | null;
  streamHandlerMs?: number | null;
  longestHandlerMs?: number | null;
  longestHandlerOp?: string | null;
  longTaskMaxMs?: number | null;
  programs?: number | null;
  programsCreated?: number | null;
  geometries?: number | null;
  textures?: number | null;
  sceneObjects?: number | null;
  compileMs?: number | null;
  /** TELEM.first-minute-cover-split — KHR_parallel_shader_compile, enter to the first world-drawn frame, and the counters from that frame on. */
  parallelCompile?: boolean | null;
  coverMs?: number | null;
  programsAfterCover?: number | null;
  compileMsAfterCover?: number | null;
  longTaskMaxAfterCover?: number | null;
  longTaskMsAfterCover?: number | null;
  /** TELEM.first-minute-after-cover-programs — the after-cover programs by kind ("<kind>×<n>", most first) and by content. */
  programsAfterCoverKinds?: string[] | null;
  programsAfterCoverNewContent?: number | null;
  programsAfterCoverExisting?: number | null;
  /** PERF.radeon-gfx1035-slow-first-minute — slow minutes only: our frame callback's time outside the phases, and the browser's long animation frames. */
  rafGapMs?: number | null;
  rafGapMaxMs?: number | null;
  loaf?: ClientLongFrames | null;
  serverObjects?: number | null;
  /** FX.relog-leak — live particle emitters, queued physics scripts, script holders no scene draws. */
  fxEmitters?: number | null;
  fxScripts?: number | null;
  fxDetached?: number | null;
  /** BUG.hud-text-blank-font-sheet — page totals: blank bitmap-font sheets (rebuilt) and lost 2D canvas contexts. */
  fontSheetBad?: number | null;
  canvas2dLost?: number | null;
  /** PERF.slow-minute-power-evidence — on mains power, battery level (0..1 in 0.05 steps), the CPU probe's fastest run (ms, 0.1). */
  charging?: boolean | null;
  batteryLevel?: number | null;
  cpuProbeMs?: number | null;
  /**
   * BUG.dungeon-login-black — what the world canvas showed (the latest luma sample: mean 0..255, percent dark,
   * ms since enter) and the indoor view at the event (cells as 8 hex digits, the cells drawn).
   */
  lumaMean?: number | null;
  lumaDarkPct?: number | null;
  lumaAtMs?: number | null;
  viewCell?: string | null;
  viewCellFound?: boolean | null;
  cameraCell?: string | null;
  visibleCells?: number | null;
  /**
   * TELEMETRY.context-restore (renderer WorldReporter contextFields): a webglcontextrestored followed the latest
   * loss (null: no loss), the session's losses, loss → restore ms, and ms lost and not restored at the report.
   */
  contextRestored?: boolean | null;
  contextLossCount?: number | null;
  restoreMs?: number | null;
  lostForMs?: number | null;
  /** BUG.webgl-lost-no-notice (renderer ui/ContextLostNotice.ts): the lost-graphics notice showed / its Reload was pressed. */
  lostNoticeShown?: boolean | null;
  lostNoticeReload?: boolean | null;
  lostProbe?: typeof LOST_PROBES[number];
  /** OBS.context-loss-timeline — the session's first CONTEXT_LOSSES_MAX game-canvas losses (contextLossesField). */
  contextLosses?: ClientContextLoss[] | null;
}

/** OBS.context-loss-timeline — the page sends at most this many losses (renderer WorldReporter MAX_CONTEXT_LOSSES). */
export const CONTEXT_LOSSES_MAX = 8;
/** Live WebGL contexts the page counts at a loss: anything above this is not a count of ours. */
const GL_CONTEXTS_MAX = 64;

/** OBS.context-loss-timeline — one WebGL loss of the game canvas (renderer WorldReporter ContextLossEntry). */
export interface ClientContextLoss {
  /** ms from enter_ok to the loss. */
  atMs: number;
  /** ms from the loss to its restore; null = not restored by the report. */
  restoreMs: number | null;
  /** The page was hidden at the loss. */
  hidden: boolean | null;
  screen: typeof WORLD_SCREENS[number] | null;
  /** ms since the last teleport start or end; null = none on this page. */
  sinceTeleportMs: number | null;
  /** WebGL contexts the page's own code held at the loss; null = not counted. */
  glContexts: number | null;
  /** TELEM.resource-beat — the page's age at the loss, ms since page load; only when the page sent it. */
  pageMs?: number | null;
  /**
   * OBS.context-loss-reentry — each only when the page sent it: which world entry of the page (1 = first), ms
   * since the previous world session ended, a teleport animation running, ms since the page last released a
   * WebGL context of its own (the tunnel's teardown), WebGL contexts made on the page, 2D canvas contexts lost
   * around this loss (over 0 = the GPU process went), and renderer.info's growth over the 2-3 s before it.
   */
  entry?: number | null;
  sinceLeftMs?: number | null;
  tp?: boolean | null;
  tunnelMs?: number | null;
  glMade?: number | null;
  c2dLost?: number | null;
  progNew?: number | null;
  geoNew?: number | null;
  texNew?: number | null;
  /** OBS.gtx960-context-lost — the page's GPU warm-up phase at the loss and ms since its last cover warm started; only when sent. */
  warm?: typeof WARM_PHASES[number] | null;
  warmMs?: number | null;
}
/** The renderer's RendererWarmup WARM_PHASES. */
export const WARM_PHASES = ['idle', 'uploading', 'compiling', 'slicing', 'sweeping'] as const;
/** OBS.context-loss-reentry — bounds of the counts above. */
const LOSS_ENTRIES_MAX = 100_000;
const LOSS_COUNT_MAX = 1_000_000;

/**
 * TELEM.resource-beat — the page's live resource counts (renderer WorldReporter ResourceBeatEvent): whole
 * numbers in bounds and closed sets only. Read growth across the beats of one trace (docs/monitoring.md).
 */
export interface ClientResourceBeatEvent extends WorldIds, ClientWindowLoad {
  outcome: 'resource_beat';
  why: typeof RESOURCE_BEAT_WHYS[number] | null;
  /** The page's beat number, from 1. */
  beat: number | null;
  /** ms since page load / since this session's enter_ok / page-visible in the world on this page. */
  pageMs: number | null;
  sessionMs: number | null;
  visibleMs: number | null;
  textures: number | null;
  geometries: number | null;
  programs: number | null;
  sceneObjects: number | null;
  serverObjects: number | null;
  /** The JS heap in use, MiB (Chrome only). */
  heapMb: number | null;
  domNodes: number | null;
  domCanvases: number | null;
  /** Width × height summed over the document's canvases; offscreen view renders since page load. */
  canvasPx: number | null;
  /**
   * TELEM.text-canvas-counts — the UI's text canvases holding a backing now / the peak since the previous beat /
   * running totals made, retired, revived. Absent from the log line of a page older than 2026-12-21 (null).
   */
  textCanvases: number | null;
  textCanvasPeak: number | null;
  textCanvasesMade: number | null;
  textCanvasesRetired: number | null;
  textCanvasesRevived: number | null;
  /**
   * TELEM.text-canvas-peak-source — since the previous beat: the highest count at a settled moment, canvases
   * backed but out of the document (now / at most), the largest single retirement and the UI that owned it, the UI
   * holding most canvases at the settled peak (labels: ids, layout ids, class names). Null from an older page.
   */
  textCanvasSettledPeak: number | null;
  textCanvasLoose: number | null;
  textCanvasLoosePeak: number | null;
  /** TELEM.text-canvas-loose-source — the commonest group of loose canvases at the loose peak (`<how>:<where>`), its share of the sample (percent), and text canvases collected while backed since the previous beat. Null from a page older than 2026-12-22. */
  textCanvasLooseAt: string | null;
  textCanvasLooseAtPct: number | null;
  textCanvasCollected: number | null;
  textCanvasBurst: number | null;
  textCanvasBurstAt: string | null;
  textCanvasPeakAt: string | null;
  /** AUDIT.canvas2d-other-kinds — kept non-text 2D canvases (views, maps, radar) backed now / ever registered. Null from a page older than 2026-12-21. */
  viewCanvases: number | null;
  viewCanvasesMade: number | null;
  viewRenders: number | null;
  pageLagMs: number | null;
  glContexts: number | null;
  fxEmitters: number | null;
  fxScripts: number | null;
  fxDetached: number | null;
  /** TELEM.fx-emitter-holders — emitters drawing nothing; the most one object holds; `<kind>:<emitter>x<n>`. */
  fxIdle: number | null;
  fxMostOn: number | null;
  fxMostOnAt: string | null;
  contextLossCount: number | null;
  landblock: string | null;
  screen: typeof WORLD_SCREENS[number] | null;
  hidden: boolean | null;
}
/** A page's beat number: they go on as long as the page does (16 an hour at most, renderer RESOURCE_BEATS_PER_HOUR; 64 for good until 2026-12-31). */
const BEAT_NUMBER_MAX = 1_000_000;

/** TELEM.page-behind — what the page's main thread did over a window (renderer telemetry/PageLoad.ts WindowLoad). Null from an older page. */
export interface ClientWindowLoad {
  winMs: number | null;
  winFrames: number | null;
  winFrameMs: number | null;
  winSteps: number | null;
  winStepMs: number | null;
  winNetMsgs: number | null;
  winNetMs: number | null;
  winStreamMs: number | null;
  winPhaseMs: Record<string, number> | null;
  /** TELEM.window-automation-parts: the routine's and the agent tick's time by part (builds before 2027-01-02: absent). */
  winRoutineMs?: Record<string, number> | null;
  winAgentMs?: Record<string, number> | null;
}
function windowLoad(b: Record<string, unknown>): ClientWindowLoad {
  const parts = (p: unknown, keys: readonly string[]): Record<string, number> | null => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(p).slice(0, MAX_PHASE_KEYS)) {
      const n = uint(v, SESSION_MS);
      if (n !== null && keys.includes(k)) out[k] = n;
    }
    return out;
  };
  return {
    winMs: uint(b.winMs, SESSION_MS),
    winFrames: uint(b.winFrames, 1_000_000_000), winFrameMs: uint(b.winFrameMs, SESSION_MS),
    winSteps: uint(b.winSteps, 1_000_000_000), winStepMs: uint(b.winStepMs, SESSION_MS),
    winNetMsgs: uint(b.winNetMsgs, 1_000_000_000), winNetMs: uint(b.winNetMs, SESSION_MS),
    winStreamMs: uint(b.winStreamMs, SESSION_MS),
    winPhaseMs: parts(b.winPhaseMs, FRAME_PHASES),
    ...(b.winRoutineMs !== undefined ? { winRoutineMs: parts(b.winRoutineMs, ROUTINE_PHASES) } : {}),
    ...(b.winAgentMs !== undefined ? { winAgentMs: parts(b.winAgentMs, AGENT_PHASES) } : {}),
  };
}

/** TELEM.page-behind — a page behind the server's messages (renderer WorldReporter PageLagEvent). */
export const LAG_STEPS = ['behind', 'worse', 'caught_up', 'left'] as const;
export interface ClientPageLagEvent extends WorldIds, ClientWindowLoad {
  outcome: 'page_lag';
  step: typeof LAG_STEPS[number] | null;
  lagMs: number | null;
  lagMaxMs: number | null;
  lagForMs: number | null;
  lagMsgs: number | null;
  longHandlerMs: number | null;
  longHandlerOp: string | null;
  pageMs: number | null;
  sessionMs: number | null;
  serverObjects: number | null;
  heapMb: number | null;
  landblock: string | null;
  screen: typeof WORLD_SCREENS[number] | null;
  hidden: boolean | null;
}

/**
 * OBS.context-loss-timeline — the bounded loss list: at most CONTEXT_LOSSES_MAX entries (the rest dropped),
 * each an object with a whole atMs within a session (others skipped), every other field bounded or null.
 * Present only when the page sent it (older pages send none); null when it is not an array.
 */
function contextLossesField(b: Record<string, unknown>): Pick<ClientFirstMinuteEvent, 'contextLosses'> {
  if (!('contextLosses' in b)) return {};
  const v = b.contextLosses;
  if (!Array.isArray(v)) return { contextLosses: null };
  const out: ClientContextLoss[] = [];
  for (const x of v.slice(0, CONTEXT_LOSSES_MAX)) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) continue;
    const e = x as Record<string, unknown>;
    const atMs = uint(e.atMs, SESSION_MS);
    if (atMs === null) continue;
    out.push({
      atMs,
      restoreMs: uint(e.restoreMs, SESSION_MS),
      hidden: bool(e.hidden),
      screen: pick(e.screen, WORLD_SCREENS),
      sinceTeleportMs: uint(e.sinceTeleportMs, SESSION_MS),
      glContexts: uint(e.glContexts, GL_CONTEXTS_MAX),
      ...('pageMs' in e ? { pageMs: uint(e.pageMs, SESSION_MS) } : {}),
      ...('entry' in e ? { entry: uint(e.entry, LOSS_ENTRIES_MAX) } : {}),
      ...('sinceLeftMs' in e ? { sinceLeftMs: uint(e.sinceLeftMs, SESSION_MS) } : {}),
      ...('tp' in e ? { tp: bool(e.tp) } : {}),
      ...('tunnelMs' in e ? { tunnelMs: uint(e.tunnelMs, SESSION_MS) } : {}),
      ...('glMade' in e ? { glMade: uint(e.glMade, LOSS_COUNT_MAX) } : {}),
      ...('c2dLost' in e ? { c2dLost: uint(e.c2dLost, LOSS_COUNT_MAX) } : {}),
      ...('progNew' in e ? { progNew: uint(e.progNew, LOSS_COUNT_MAX) } : {}),
      ...('geoNew' in e ? { geoNew: uint(e.geoNew, LOSS_COUNT_MAX) } : {}),
      ...('texNew' in e ? { texNew: uint(e.texNew, LOSS_COUNT_MAX) } : {}),
      ...('warm' in e ? { warm: pick(e.warm, WARM_PHASES) } : {}),
      ...('warmMs' in e ? { warmMs: uint(e.warmMs, SESSION_MS) } : {}),
    });
  }
  return { contextLosses: out };
}

/** TELEMETRY.context-restore — the WebGL loss / restore fields, each only when the page sent it (older pages send none). */
/** OBS.context-lost-probe — the page's LOST_PROBES: a new WebGL 2 context at the lost-graphics notice, 'ok' or why not. */
export const LOST_PROBES = ['ok', ...WEBGL_FAILURE_CAUSES] as const;

function contextFields(b: Record<string, unknown>): Pick<ClientFirstMinuteEvent, 'contextRestored' | 'contextLossCount' | 'restoreMs' | 'lostForMs' | 'lostNoticeShown' | 'lostNoticeReload' | 'lostProbe'> {
  return {
    ...('contextRestored' in b ? { contextRestored: bool(b.contextRestored) } : {}),
    ...('contextLossCount' in b ? { contextLossCount: uint(b.contextLossCount, 100_000) } : {}),
    ...('restoreMs' in b ? { restoreMs: uint(b.restoreMs, SESSION_MS) } : {}),
    ...('lostForMs' in b ? { lostForMs: uint(b.lostForMs, SESSION_MS) } : {}),
    ...('lostNoticeShown' in b ? { lostNoticeShown: bool(b.lostNoticeShown) } : {}),
    ...('lostNoticeReload' in b ? { lostNoticeReload: bool(b.lostNoticeReload) } : {}),
    ...(pick(b.lostProbe, LOST_PROBES) ? { lostProbe: pick(b.lostProbe, LOST_PROBES)! } : {}),
  };
}

/** frameStep's phases (renderer telemetry/MainThreadCost.ts FRAME_PHASES): phaseMs keeps only these keys. */
export const FRAME_PHASES = ['nav', 'tags', 'agent', 'routine', 'ub', 'mag', 'physics', 'sweep', 'anim', 'sync', 'camera', 'fx', 'stream', 'hud', 'lod', 'warmup', 'render'] as const;
/** phaseMs holds at most this many phases (the renderer sends its ten largest). */
export const MAX_PHASE_KEYS = 10;
/** A per-frame phase mean, ms, at most this. */
export const MAX_PHASE_MS = 5000;

/** The routine phase's parts (renderer telemetry/MainThreadCost.ts ROUTINE_PHASES): routinePhaseMs keeps only these keys. */
export const ROUTINE_PHASES = ['scan', 'meta', 'plan', 'loot', 'nav', 'upkeep', 'other'] as const;
/** The agent phase's parts (renderer AGENT_PHASES): winAgentMs keeps only these keys. */
export const AGENT_PHASES = ['task', 'self', 'watch', 'objects'] as const;

/** TELEM.first-minute-after-cover-programs — programsAfterCoverKinds: at most this many entries (the renderer's PROGRAM_KINDS_MAX). */
export const PROGRAM_KINDS_MAX = 12;
/** One `"<kind>×<n>"` entry: the renderer's programKindLabel (≤ 48 chars of a closed set) and a count. */
const PROGRAM_KIND_ENTRY = /^[A-Za-z0-9_./:+?-]{1,48}×[0-9]{1,7}$/;

/** The after-cover program kinds: well-formed entries only (others dropped); null when not an array or longer than the cap. */
function programKinds(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > PROGRAM_KINDS_MAX) return null;
  return v.filter((x): x is string => typeof x === 'string' && PROGRAM_KIND_ENTRY.test(x));
}

/** PerformanceScriptTiming.invokerType's values (the renderer's SCRIPT_INVOKER_TYPES). */
const SCRIPT_INVOKER_TYPES = ['user-callback', 'event-listener', 'resolve-promise', 'reject-promise', 'classic-script', 'module-script'] as const;
/** loaf.scripts holds at most this many (the renderer's LONG_FRAME_SCRIPTS_MAX). */
export const LONG_FRAME_SCRIPTS_MAX = 4;

/** The renderer's telemetry/LongFrames.ts LongFrameSummary, whole ms. */
export interface ClientLongFrames {
  n: number | null;
  ms: number | null;
  maxMs: number | null;
  blockMs: number | null;
  scriptMs: number | null;
  otherMs: number | null;
  renderMs: number | null;
  forcedMs: number | null;
  scripts: Array<{
    by: string | null;
    type: typeof SCRIPT_INVOKER_TYPES[number] | null;
    fn: string | null;
    at: string | null;
    ms: number | null;
    n: number | null;
    maxMs: number | null;
    forcedMs: number | null;
  }>;
}

function longFrames(v: unknown): ClientLongFrames | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const f = v as Record<string, unknown>;
  const rows = Array.isArray(f.scripts) ? f.scripts.slice(0, LONG_FRAME_SCRIPTS_MAX) : [];
  return {
    n: uint(f.n, MAX_FRAMES), ms: uint(f.ms, MINUTE_MS), maxMs: uint(f.maxMs, MINUTE_MS), blockMs: uint(f.blockMs, MINUTE_MS),
    scriptMs: uint(f.scriptMs, MINUTE_MS), otherMs: uint(f.otherMs, MINUTE_MS), renderMs: uint(f.renderMs, MINUTE_MS), forcedMs: uint(f.forcedMs, MINUTE_MS),
    scripts: rows.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object').map((r) => ({
      by: match(r.by, /^[A-Za-z0-9_.:?-]{1,48}$/),
      type: pick(r.type, SCRIPT_INVOKER_TYPES),
      fn: match(r.fn, /^[A-Za-z0-9_$.<>-]{1,40}$/),
      at: match(r.at, /^[A-Za-z0-9_.-]{1,48}(:[0-9]{1,9})?$/),
      ms: uint(r.ms, MINUTE_MS), n: uint(r.n, 1_000_000), maxMs: uint(r.maxMs, MINUTE_MS), forcedMs: uint(r.forcedMs, MINUTE_MS),
    })),
  };
}

/** Mean ms per frame by phase: whitelisted keys, numbers 0..MAX_PHASE_MS at 0.1 ms; null when not an object. */
function phaseMs<K extends string>(v: unknown, keys: readonly K[] = FRAME_PHASES as unknown as readonly K[]): Partial<Record<K, number>> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Partial<Record<K, number>> = {};
  let n = 0;
  // The page's order (largest first) is kept; unknown keys are dropped.
  for (const k of Object.keys(v)) {
    if (!(keys as readonly string[]).includes(k)) continue;
    const x = (v as Record<string, unknown>)[k];
    if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > MAX_PHASE_MS) continue;
    if (n++ >= MAX_PHASE_KEYS) break;
    out[k as K] = Math.round(x * 10) / 10;
  }
  return out;
}

/** Closed sets, as the renderer's WorldReporter BROWSER_FAMILIES / OS_FAMILIES. */
export const BROWSER_FAMILIES = ['chrome', 'edge', 'firefox', 'safari', 'opera', 'other'] as const;
export const OS_FAMILIES = ['windows', 'mac', 'linux', 'chromeos', 'android', 'ios', 'other'] as const;
const MEM_GB = [0.25, 0.5, 1, 2, 4, 8, 16, 32];
/**
 * The renderer's frame / work histogram cap (WorldReporter HIST_MAX_MS): medians and p95s up to it.
 * It was 250 ms, which read every 3-4 FPS minute as 250 (2026-10-20). Accepting up to 2000 here
 * before the web build sends them keeps a newer page's slow minutes from reading as null.
 */
export const FRAME_HIST_MAX_MS = 2000;

/** The slow-first-minute fields, each only when the client sent it (older builds send none). */
function perfFields(b: Record<string, unknown>): Partial<ClientFirstMinuteEvent> {
  const out: Partial<ClientFirstMinuteEvent> = {};
  const set = <K extends keyof ClientFirstMinuteEvent>(k: K, v: ClientFirstMinuteEvent[K]): void => { if (k in b) out[k] = v; };
  set('frameMeanMs', uint(b.frameMeanMs, 5_000));
  set('workMedianMs', uint(b.workMedianMs, FRAME_HIST_MAX_MS));
  set('workP95Ms', uint(b.workP95Ms, FRAME_HIST_MAX_MS));
  set('longTaskMs', uint(b.longTaskMs, MINUTE_MS));
  set('drawCalls', uint(b.drawCalls, 1_000_000));
  set('triangles', uint(b.triangles, 100_000_000));
  set('landblock', match(b.landblock, /^[0-9a-f]{4}$/));
  set('browser', pick(b.browser, BROWSER_FAMILIES));
  set('browserMajor', uint(b.browserMajor, 999));
  set('os', pick(b.os, OS_FAMILIES));
  set('gpuName', match(b.gpuName, /^[\x20-\x7e]{1,96}$/));
  set('cores', uint(b.cores, 256));
  set('memGb', typeof b.memGb === 'number' && MEM_GB.includes(b.memGb) ? b.memGb : null);
  set('phaseMs', phaseMs(b.phaseMs));
  set('routinePhaseMs', phaseMs(b.routinePhaseMs, ROUTINE_PHASES));
  set('phaseMaxMs', phaseMs(b.phaseMaxMs));
  set('phaseMsAfterCover', phaseMs(b.phaseMsAfterCover));
  set('phaseMaxMsAfterCover', phaseMs(b.phaseMaxMsAfterCover));
  set('warmPlayCompiles', uint(b.warmPlayCompiles, 1_000_000));
  set('warmPlayUploads', uint(b.warmPlayUploads, 1_000_000));
  set('netHandlerMs', uint(b.netHandlerMs, MINUTE_MS));
  set('streamHandlerMs', uint(b.streamHandlerMs, MINUTE_MS));
  set('longestHandlerMs', uint(b.longestHandlerMs, MINUTE_MS));
  set('longestHandlerOp', match(b.longestHandlerOp, /^[A-Za-z0-9:_]{1,24}$/));
  set('longTaskMaxMs', uint(b.longTaskMaxMs, MINUTE_MS));
  set('programs', uint(b.programs, 100_000));
  set('programsCreated', uint(b.programsCreated, 1_000_000));
  set('geometries', uint(b.geometries, 10_000_000));
  set('textures', uint(b.textures, 10_000_000));
  set('sceneObjects', uint(b.sceneObjects, 10_000_000));
  set('compileMs', uint(b.compileMs, MINUTE_MS));
  set('parallelCompile', bool(b.parallelCompile));
  set('coverMs', uint(b.coverMs, MINUTE_MS));
  set('programsAfterCover', uint(b.programsAfterCover, 1_000_000));
  set('compileMsAfterCover', uint(b.compileMsAfterCover, MINUTE_MS));
  set('longTaskMaxAfterCover', uint(b.longTaskMaxAfterCover, MINUTE_MS));
  set('longTaskMsAfterCover', uint(b.longTaskMsAfterCover, MINUTE_MS));
  set('programsAfterCoverKinds', programKinds(b.programsAfterCoverKinds));
  set('programsAfterCoverNewContent', uint(b.programsAfterCoverNewContent, 1_000_000));
  set('programsAfterCoverExisting', uint(b.programsAfterCoverExisting, 1_000_000));
  set('rafGapMs', typeof b.rafGapMs === 'number' && b.rafGapMs >= 0 && b.rafGapMs <= MAX_PHASE_MS ? Math.round(b.rafGapMs * 10) / 10 : null);
  set('rafGapMaxMs', uint(b.rafGapMaxMs, MINUTE_MS));
  set('loaf', longFrames(b.loaf));
  set('serverObjects', uint(b.serverObjects, 1_000_000));
  set('fxEmitters', uint(b.fxEmitters, 1_000_000));
  set('fxScripts', uint(b.fxScripts, 1_000_000));
  set('fxDetached', uint(b.fxDetached, 1_000_000));
  set('fontSheetBad', uint(b.fontSheetBad, 1_000_000));
  set('canvas2dLost', uint(b.canvas2dLost, 1_000_000));
  set('charging', bool(b.charging));
  set('batteryLevel', batteryLevel(b.batteryLevel));
  set('cpuProbeMs', tenths(b.cpuProbeMs, CPU_PROBE_MAX_MS));
  set('lumaMean', uint(b.lumaMean, 255));
  set('lumaDarkPct', uint(b.lumaDarkPct, 100));
  set('lumaAtMs', uint(b.lumaAtMs, MINUTE_MS));
  set('viewCell', match(b.viewCell, /^[0-9a-f]{8}$/));
  set('viewCellFound', bool(b.viewCellFound));
  set('cameraCell', match(b.cameraCell, /^[0-9a-f]{8}$/));
  set('visibleCells', uint(b.visibleCells, 100_000));
  return out;
}

/**
 * TELEMETRY.portal-use-failed — a portal the player used or walked into that did nothing within 5 s
 * of the last progress (renderer telemetry/PortalUseReporter.ts; ACE Portal.cs), and the light
 * success event with the try → PlayerTeleport time. One per portal per minute per page.
 * BUG.portal-walk-in-nothing: a try the server answered with a refusal (a WeenieError other than
 * ActionCancelled, or a portal chat line: a quest, level or age gate, "teleported too recently") is
 * `portal_refused`, with the failure's fields; `portal_use_failed` is left for tries nothing answered.
 * BUG.portal-use-held-keys: a use the player's own MoveToState went out on while it was unanswered is
 * `portal_cancelled` (ACE GameActionMoveToState.cs StopExistingMoveToChains ends the walk and the use),
 * and every failure carries sends / busyHeld / serverMoves / keysAtSend / movesSent / useDones / firstUseDoneMs.
 * BUG.portal-refusal-before-watch: a portal refusal that came just before the watch began (the server's
 * collision beat the page's 100 ms touch check) is the watch's answer; `refusalLeadMs` says how early.
 * BUG.portal-rim-brush-telemetry: a silent walk-in whose path as SENT to the server (MoveToState /
 * AutonomousPosition segments) never came within the server's collision reach is `portal_rim_brush` (the body
 * brushed the rim between positions; the server collides on the sent path only); every failure carries
 * `sentClosest` (m) / `sentReached`. BUG.portal-rim-brush-indoor-reach: `sentReach` (m) is the collision reach the
 * sent path was judged against (the largest radius sum + the tolerance: 0.1 m for a landcell portal, 0 indoors).
 * BUG.portal-walkin-body-spheres-unknown: `sentDz` (m) is the portal's origin height minus the sent body's feet at
 * `sentClosest` (a slope turns a horizontal graze into a wider 3-D one).
 * OBS.portal-use-server-walk-run: each server movement in the watch (`moveTypes`, MovementType 6-9) and how the
 * page's MoveToManager ended it (`moveEnds`, PORTAL_MOVE_ENDS); the last MoveTo's distance to its target at the
 * start / end (`moveDist` / `moveLeft`, m), how far the body moved (`moveMoved`, m), how long it ran (`moveMs`),
 * its last sampled phase (`movePhase`, PORTAL_MOVE_PHASES); and the actions sent after the Use that stop ACE's
 * move-to chain besides a MoveToState (`chainBreaks`, `chainBreakTypes`: GameActionType codes).
 * OBS.portal-use-pk-status: `pk`, the player's raw PlayerKillerStatus (PropertyInt 134) when the watch began (a
 * non-negative integer, else null): PK 0x04 / PKLite 0x40 = ACE walked the use on server physics (FastTick).
 * OBS.portal-use-late-reply: after a `portal_use_failed` the page listens 30 s more and sends one `portal_late_reply`
 * (trigger, wcid, the failure's waitedMs): `lateReplyType` (PORTAL_LATE_REPLY_TYPES) = the first UseDone, server
 * movement of the player, teleport or WeenieError, else none / new_try / left_world; `lateReplyMs` = the try → that
 * answer; `lateCode` = its UseDone / WeenieError code or MovementType; `lateActions` = GameActions (not movement) the
 * page sent after the verdict (0: the answer can only be the try's).
 * OBS.portal-fail-teleport-state: the four failure outcomes carry `tp` (PortalTeleportState): was a LoginComplete
 * owed when the portal did nothing, and was the server still echoing the player's positions.
 * OBS.portal-fail-net-snapshot: the four failure outcomes and `portal_late_reply` carry `net`, the connection's
 * diagnostics when the page built the event, validated by netDiag.ts as world_left's is (absent when none).
 */
export const PORTAL_OUTCOMES = ['portal_use_failed', 'portal_refused', 'portal_cancelled', 'portal_rim_brush', 'portal_used', 'portal_late_reply', 'portal_unasked_move', 'portal_arrival_held', 'portal_arrival_held_end'] as const;
/**
 * OBS.arrival-held-by-server (2026-12-25) — `portal_arrival_held`: 16 s after the teleport animation finished the
 * player's own PhysicsState still had Hidden (renderer PortalUseReporter PORTAL_ARRIVAL_HELD has the reading); once per
 * arrival. `portal_arrival_held_end`: it ended (`endedBy`), `heldMs` after the animation. `login`: the login's arrival.
 * `nearObjects` / `objects`: server objects within 100 m / in all; `parked`: messages for objects the client lacks.
 */
export const PORTAL_ARRIVAL_HELD_ENDS = ['unhidden', 'teleport', 'left_world'] as const;
/**
 * OBS.unasked-server-move (2026-12-20) — `portal_unasked_move`: the server placed the player with no portal try
 * watched (renderer PortalUseReporter UNASKED_MOVE). `via`: `tp` a PlayerTeleport that landed within 50 m, `blip` a
 * forced position (no tunnel), `recreate` the player's own CreateObject again; `dist` / `dz` m from the last position
 * the server was sent; `sameBlock`; `indoors` (the placement's cell is an interior one); `transition` (a forced
 * position that changed the page's movement mode); `tp` the teleport ledger.
 * TELEM.unasked-move-place-and-contact (2026-12-21): `cell` / `fromCell` (world cells, a place in the game, not a
 * person), and the ground contact the server had been sent: `contactSent`, `contactMs`, `apMs`, `groundDz`, with the
 * page's own `airborne` / `animAirborne` (renderer UNASKED_MOVE has the reading).
 * TELEM.unasked-move-last-sends (2026-12-21): `mtsMs` / `jumpMs` (ms since the page's last MoveToState / Jump sent)
 * and `mtsDist` (m from that MoveToState's position to the last position sent).
 * TELEM.unasked-move-mts-source (2026-12-21): `mtsDz` (the vertical part of `mtsDist`), `mtsVia` (that MoveToState's
 * caller, PORTAL_MTS_VIAS) and `mtsFirst` (it went before any AutonomousPosition since the arrival).
 * TELEM.unasked-move-server-drift (2026-12-21): `apDist` / `apTo` (m from the last AutonomousPosition to the last
 * position sent / to where the server put us), `mtsCmd` / `mtsPrevCmd` / `mtsPrevMs` (the motion letters of the last
 * two MoveToStates), `mts5` / `ap5` (sent in the last 5 s), `moveMs`, `ctl`, `keyHeld`, `smType` / `smFwd` / `smMs` (the server's
 * last movement of our own body) and `castMs` (renderer UNASKED_MOVE has the reading).
 * TELEM.unasked-move-own-moveto (2026-12-27): `ownMove`, the last MoveTo / TurnTo the server ordered of our own body.
 * TELEM.unasked-move-stick (2026-12-29): `stick` (the last sticky hold of our body), `keyMs`, `resume` / `resumeMts` (a run
 * the page's held keys resumed with no MoveToState; renderer telemetry/StickLedger.ts).
 * TELEM.unasked-move-stood-why (2026-12-22): `stood` / `stoodMs` / `stoodAgo` (renderer telemetry/StandLedger.ts: the
 * last 300 ms+ in which the page's body stood though its commands asked it to move: cause letters + ms, total, ms since).
 * TELEM.unasked-move-stop-overshoot (2026-12-22): `bodyTo` / `bodyDist` (m from the page's body just before the
 * placement to the placement / to the last position sent), `fwdTo` (the part of body → placement along the body's
 * facing: + ahead, − behind), `stanceMs` (ms since the last combat mode change sent), `mtsPrev2Cmd` / `mtsPrev2Ms`
 * (the third-last MoveToState), `fpWas` / `fpNow` / `tpWas` / `tpNow` (the force-position and teleport stamps held
 * before the forcing packet and the packet's), `fFlags` (its PositionPack flags' low three bits: 1 velocity, 2
 * placement id, 4 grounded) and `fVel` (its velocity's size, m/s) (renderer UNASKED_MOVE has the reading).
 * TELEM.unasked-move-landing (2026-12-25): `land` ([x, y, z] of the placement in `cell`'s frame), `sentNearMs` /
 * `sentNearDist` (the last position we had sent within 1 m of it, of the kept 5 s: ms before, m off).
 */
export const PORTAL_UNASKED_VIAS = ['tp', 'blip', 'recreate'] as const;
/** renderer PortalUseReporter MTS_VIAS. */
export const PORTAL_MTS_VIAS = ['event', 'update_state', 'update_jump', 'update_turn', 'held', 'position', 'arrival', 'emote'] as const;
/** A cell id as the page sends it (renderer cellHex). */
const CELL_HEX = /^[0-9a-f]{8}$/;
/** renderer MovementSync moveToStateMotionCode. */
const MOTION_CODE = /^[fbostre]{0,7}$/;
/** renderer telemetry/StandLedger.ts STOOD_CODE. */
const STOOD_CODE = /^(?:[hgqdamzc]\d{1,6}){1,8}$/;
/** renderer telemetry/StandLedger.ts STOOD_SEQ_CODE. */
const STOOD_SEQ_CODE = /^[-0-9a-z:@,/+*]{1,240}$/;
/** The renderer's LATE_REPLY_TYPES (telemetry/PortalUseReporter.ts). */
export const PORTAL_LATE_REPLY_TYPES = ['use_done', 'server_move', 'teleport', 'weenie_error', 'none', 'new_try', 'left_world'] as const;
export const PORTAL_TRIGGERS = ['use', 'walk_in'] as const;
export const PORTAL_USE_HELD = ['stale', 'busy', 'decided'] as const;
/** The renderer's MOVE_TO_ENDS (telemetry/PortalUseReporter.ts) and MOVE_TO_PHASES (controllers/MoveToManager.ts). */
export const PORTAL_MOVE_ENDS = [
  'arrived', 'superseded', 'input', 'teleport', 'death', 'teardown', 'target_gone', 'too_far', 'cancelled', 'failed',
  'running', 'not_started',
] as const;
export const PORTAL_MOVE_PHASES = ['move', 'turn', 'turn_wait', 'no_progress', 'no_contact', 'target_wait'] as const;
/** Server movement records / chain-break codes a page keeps (renderer MAX_MOVE_RECORDS). */
const PORTAL_MOVE_RECORDS = 4;
/** A portal watch's longest wait (renderer PORTAL_MAX_WAIT_MS 30 s, with slack for a late tick). */
const PORTAL_WAIT_MS = 120_000;

export interface ClientPortalUseFailedEvent extends WorldIds {
  outcome: 'portal_use_failed' | 'portal_refused' | 'portal_cancelled' | 'portal_rim_brush';
  trigger: typeof PORTAL_TRIGGERS[number] | null;
  wcid: number | null;
  itemType: number | null;
  descFlags: number | null;
  physicsState: number | null;
  ethereal: boolean | null;
  reportCollisions: boolean | null;
  useRadius: number | null;
  reach: number | null;
  dx: number | null;
  dy: number | null;
  dz: number | null;
  dist: number | null;
  endDist: number | null;
  playerCell: string | null;
  portalCell: string | null;
  useSent: boolean | null;
  held: typeof PORTAL_USE_HELD[number] | null;
  attempts: number | null;
  overlapped: boolean | null;
  /** The body's closest horizontal approach to the portal's centre during the watch (m 0.01). */
  closest: number | null;
  serverWalk: boolean | null;
  /** The player's own movement keys moved them during the watch (after a use: they walked off). */
  playerMoved: boolean | null;
  useDone: number | null;
  sends: number | null;
  busyHeld: number | null;
  serverMoves: number | null;
  keysAtSend: boolean | null;
  movesSent: number | null;
  useDones: number | null;
  firstUseDoneMs: number | null;
  weenieErrors: number[] | null;
  chatLines: number | null;
  chatType: number | null;
  chatTemplate: string | null;
  waitedMs: number | null;
  /** A refusal that came before the watch began: ms before (renderer PORTAL_EARLY_REFUSAL_MS 2 s). */
  refusalLeadMs: number | null;
  /** The sent path's nearest horizontal approach to the portal (m 0.01), and whether it came within the server's collision reach. */
  sentClosest: number | null;
  sentReached: boolean | null;
  /** The reach the sent path was judged against: the largest body/portal radius sum + the cell's tolerance (m 0.01). */
  sentReach: number | null;
  sentDz: number | null;
  /** Each server movement's MovementType (6-9) and how the page's MoveToManager ended it, index-aligned. */
  moveTypes: number[] | null;
  moveEnds: (typeof PORTAL_MOVE_ENDS[number] | null)[] | null;
  /** The last MoveTo: distance to its target at start / end, body displacement (m 0.01), ms run, last sampled phase. */
  moveDist: number | null;
  moveLeft: number | null;
  moveMoved: number | null;
  moveMs: number | null;
  movePhase: typeof PORTAL_MOVE_PHASES[number] | null;
  /** Actions sent after the Use that stop ACE's move-to chain (not MoveToState), and their GameActionType codes. */
  chainBreaks: number | null;
  chainBreakTypes: number[] | null;
  /** OBS.portal-use-pk-status — the player's raw PlayerKillerStatus (PropertyInt 134) when the watch began; null = unknown. */
  pk: number | null;
  /** OBS.portal-fail-net-snapshot — the connection's diagnostics at the verdict (netDiag.ts); absent from older pages. */
  net?: NetDiag;
  /** OBS.portal-fail-teleport-state — the page's teleport ledger at the verdict; absent from older pages. */
  tp?: PortalTeleportState;
  /** TELEM.portal-object-life — how the page came by its copy of the portal; absent from older pages. */
  life?: PortalObjectLife;
}

/**
 * TELEM.portal-object-life (renderer ServerObjectManager.objectLife, at the try): ms since the portal's CreateObject,
 * PlayerTeleports since, ms since the server last placed it, times its cell was released (queued for destruction), ms
 * since it was last shown again and how long it had been out, and re-made from the kept record (`revived`).
 */
export interface PortalObjectLife {
  coMs: number | null;
  tps: number | null;
  placedMs: number | null;
  outs: number | null;
  shownMs: number | null;
  outMs: number | null;
  revived: boolean | null;
}
function objectLifeField(v: unknown): { life?: PortalObjectLife } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const l = v as Record<string, unknown>;
  return {
    life: {
      coMs: uint(l.coMs, TELEPORT_MS_MAX), tps: uint(l.tps, TELEPORT_COUNT_MAX), placedMs: uint(l.placedMs, TELEPORT_MS_MAX),
      outs: uint(l.outs, TELEPORT_COUNT_MAX), shownMs: uint(l.shownMs, TELEPORT_MS_MAX), outMs: uint(l.outMs, TELEPORT_MS_MAX),
      revived: bool(l.revived),
    },
  };
}

/**
 * OBS.portal-fail-teleport-state — the page's teleport ledger (renderer telemetry/TeleportLedger.ts): PlayerTeleports
 * received, their arrivals applied and LoginCompletes sent this world session; whether a LoginComplete is owed (the
 * server still holds the player Teleporting by the page's doing); ms since each; the last teleport's kind; and the
 * age (ms) and distance (m 0.1, from the last position sent) of the server's last echo of the player's position.
 */
export const PORTAL_TELEPORT_KINDS = ['portal', 'other'] as const;
export interface PortalTeleportState {
  tpRecv: number | null;
  tpPlaced: number | null;
  lcSent: number | null;
  lcOwed: boolean | null;
  tpMs: number | null;
  placedMs: number | null;
  lcMs: number | null;
  tpKind: typeof PORTAL_TELEPORT_KINDS[number] | null;
  echoMs: number | null;
  echoDist: number | null;
  /**
   * OBS.portal-teleport-unseen — own position updates whose teleport stamp was newer than the page's with no
   * PlayerTeleport pending, PlayerTeleports ignored outside a world session, and the session event gate's hold
   * (ms, null = not holding) with the server messages queued behind it. Absent from older pages.
   */
  echoTp?: number | null;
  tpIgnored?: number | null;
  gateMs?: number | null;
  gateQueued?: number | null;
  /**
   * BUG.portal-space-body-not-held — the player's own PhysicsState has Hidden now (the body is held), frames its
   * own physics moved the body while a LoginComplete was owed, how the last LoginComplete went out, and whether the
   * last tunnel viewport's renderer failed to start (with the page's count of those). Absent from older pages.
   */
  hidden?: boolean | null;
  /** OBS.portal-own-physics-state — the player's own PhysicsState bits as the server last sent them. Absent from older pages. */
  ownState?: number | null;
  moveOwed?: number | null;
  lcVia?: typeof PORTAL_LC_VIAS[number] | null;
  tunFailed?: boolean | null;
  tunFails?: number | null;
  /** OBS.arrival-held-by-server — world objects created since the last PlayerTeleport, ms since one, ms since the server's own Age update. Absent from older pages. */
  coTp?: number | null;
  coMs?: number | null;
  ageMs?: number | null;
}
export const PORTAL_LC_VIAS = ['anim', 'contents', 'valve'] as const;
const TELEPORT_COUNT_MAX = 9999;
const TELEPORT_MS_MAX = 86_400_000;

/** `{ tp }` validated field by field, or nothing when the page sent none. */
function teleportStateField(v: unknown): { tp?: PortalTeleportState } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const t = v as Record<string, unknown>;
  return {
    tp: {
      tpRecv: uint(t.tpRecv, TELEPORT_COUNT_MAX),
      tpPlaced: uint(t.tpPlaced, TELEPORT_COUNT_MAX),
      lcSent: uint(t.lcSent, TELEPORT_COUNT_MAX),
      lcOwed: bool(t.lcOwed),
      tpMs: uint(t.tpMs, TELEPORT_MS_MAX),
      placedMs: uint(t.placedMs, TELEPORT_MS_MAX),
      lcMs: uint(t.lcMs, TELEPORT_MS_MAX),
      tpKind: pick(t.tpKind, PORTAL_TELEPORT_KINDS),
      echoMs: uint(t.echoMs, TELEPORT_MS_MAX),
      echoDist: metres(t.echoDist, 100_000, 1),
      ...('echoTp' in t ? { echoTp: uint(t.echoTp, TELEPORT_COUNT_MAX) } : {}),
      ...('tpIgnored' in t ? { tpIgnored: uint(t.tpIgnored, TELEPORT_COUNT_MAX) } : {}),
      ...('gateMs' in t ? { gateMs: uint(t.gateMs, TELEPORT_MS_MAX) } : {}),
      ...('gateQueued' in t ? { gateQueued: uint(t.gateQueued, TELEPORT_COUNT_MAX) } : {}),
      ...('hidden' in t ? { hidden: bool(t.hidden) } : {}),
      ...('ownState' in t ? { ownState: uint(t.ownState, 0xffff_ffff) } : {}),
      ...('moveOwed' in t ? { moveOwed: uint(t.moveOwed, TELEPORT_COUNT_MAX) } : {}),
      ...('lcVia' in t ? { lcVia: pick(t.lcVia, PORTAL_LC_VIAS) } : {}),
      ...('tunFailed' in t ? { tunFailed: bool(t.tunFailed) } : {}),
      ...('tunFails' in t ? { tunFails: uint(t.tunFails, TELEPORT_COUNT_MAX) } : {}),
      ...('coTp' in t ? { coTp: uint(t.coTp, TELEPORT_COUNT_MAX) } : {}),
      ...('coMs' in t ? { coMs: uint(t.coMs, TELEPORT_MS_MAX) } : {}),
      ...('ageMs' in t ? { ageMs: uint(t.ageMs, TELEPORT_MS_MAX) } : {}),
    },
  };
}

/** renderer PortalUseReporter PORTAL_MISSED_AS. */
export const PORTAL_MISSED_AS = ['new', 'pending', 'inside'] as const;

export interface ClientPortalUsedEvent extends WorldIds {
  atTeleport?: boolean;
  sentClosest?: number | null;
  checkMs?: number | null;
  missedAs?: typeof PORTAL_MISSED_AS[number] | null;
  outcome: 'portal_used';
  trigger: typeof PORTAL_TRIGGERS[number] | null;
  wcid: number | null;
  ms: number | null;
  useSent: boolean | null;
  serverWalk: boolean | null;
  attempts: number | null;
}

export interface ClientPortalUnaskedMoveEvent extends WorldIds {
  outcome: 'portal_unasked_move';
  via: typeof PORTAL_UNASKED_VIAS[number] | null;
  dist: number | null;
  dz: number | null;
  sameBlock: boolean | null;
  indoors: boolean | null;
  transition: boolean | null;
  /** TELEM.unasked-move-place-and-contact (2026-12-21) — the placement's cell and the last sent position's, 8 hex digits. */
  cell: string | null;
  fromCell: string | null;
  /** TELEM.unasked-move-landing (2026-12-25) — the placement in `cell`'s frame [x, y, z] (m); the last position we had sent within 1 m of it: ms before, m off. Null: none, or an older page. */
  land: [number, number, number] | null;
  /** TELEM.unasked-move-sent-path: the last positions sent, oldest first. */
  sent: Array<[number, number | null, number, number, number]> | null;
  sentNearMs: number | null;
  sentNearDist: number | null;
  /** The last AutonomousPosition's contact flag, ms since one with contact / since any, and the sent z over the last contact z (m). */
  contactSent: boolean | null;
  contactMs: number | null;
  apMs: number | null;
  groundDz: number | null;
  airborne: boolean | null;
  animAirborne: boolean | null;
  /**
   * TELEM.unasked-move-own-recall (2026-12-21) — ms from the page's own recall request (a recall action, a cast of a
   * spell that moves its caster), its player's death and its last Use to the PlayerTeleport (`tp`) or the placement.
   */
  portalM: number | null;
  recallMs: number | null;
  diedMs: number | null;
  useMs: number | null;
  /** TELEM.unasked-move-last-sends (2026-12-21) — ms since the last MoveToState / Jump sent, and that MoveToState's distance (m) from the last position sent. */
  mtsMs: number | null;
  mtsDist: number | null;
  jumpMs: number | null;
  /** TELEM.blip-jump-skill — [Jump skill, load, power 0-1, m the formula gives, m reached over the take-off]. */
  jump: [number, number, number, number, number | null] | null;
  /** TELEM.unasked-move-mts-source (2026-12-21) — that MoveToState's z minus the last position sent's (m), its caller, and whether it went before any AutonomousPosition since the arrival. */
  mtsDz: number | null;
  mtsVia: typeof PORTAL_MTS_VIAS[number] | null;
  mtsFirst: boolean | null;
  /** TELEM.unasked-move-server-drift (2026-12-21). */
  apDist: number | null;
  apTo: number | null;
  mtsCmd: string | null;
  mtsPrevCmd: string | null;
  mtsPrevMs: number | null;
  mts5: number | null;
  ap5: number | null;
  /** Of `ap5`, those sent only because the server's copy had run ahead of a held body. */
  apLead5: number | null;
  moveMs: number | null;
  ctl: boolean | null;
  keyHeld: boolean | null;
  /** TELEM.unasked-move-stick — ms the longest listed key has been held; [ms, m] of an unannounced resumed run, now and at the last MoveToState. */
  keyMs: number | null;
  resume: [number, number | null] | null;
  resumeMts: [number, number | null] | null;
  smType: number | null;
  smFwd: number | null;
  smMs: number | null;
  /** TELEM.unasked-move-own-moveto — [type, ms, m to the target, end, ms since the end, m moved]. */
  ownMove: [number, number, number | null, typeof PORTAL_MOVE_ENDS[number] | null, number | null, number | null] | null;
  /** TELEM.unasked-move-stick — [source, ms, ms since the end, why, m moved, m to the target, m the target is off its server place, ms since that]. */
  stick: [typeof PORTAL_STICK_SOURCES[number], number, number | null, typeof PORTAL_STICK_ENDS[number] | null, number | null, number | null, number | null, number | null] | null;
  castMs: number | null;
  /** TELEM.unasked-move-stood-why (2026-12-22) — renderer StandLedger: why our body last stood though asked to move, for how long, ms since. */
  stood: string | null;
  stoodMs: number | null;
  stoodAgo: number | null;
  /** TELEM.unasked-move-sequence (2026-12-25) — a `z` stand over 1 s: what the page's sequence played and had queued 1 s in, and at its end. */
  stoodSeq: string | null;
  stoodSeqEnd: string | null;
  /** TELEM.unasked-move-stop-overshoot (2026-12-22) — the body against the placement, the last stance change, the third-last MoveToState, the forcing packet's stamps, flags and velocity. */
  bodyTo: number | null;
  bodyDist: number | null;
  fwdTo: number | null;
  stanceMs: number | null;
  mtsPrev2Cmd: string | null;
  mtsPrev2Ms: number | null;
  fpWas: number | null;
  fpNow: number | null;
  tpWas: number | null;
  tpNow: number | null;
  fFlags: number | null;
  fVel: number | null;
  /** TELEM.unasked-move-echo-trail (2026-12-22) — the server's last echoes of our own position before the snap: [ms before, m from what we had sent, dz, ms that send was old]. */
  echo: Array<[number, number | null, number | null, number | null]> | null;
  /** TELEM.unasked-move-body-trail (2026-12-23) — our body since the last AutonomousPosition: [ms before, m along its heading, m to the right, degrees turned right]; its last collision; the previous MoveToState's position to the placement; the motion playing when it last moved. */
  trail: Array<[number, number | null, number | null, number | null]> | null;
  hit: [number, typeof PORTAL_HIT_KINDS[number], boolean, number | null, number | null] | null;
  /** TELEM.unasked-move-hit-object (2026-12-24) — [DAT id of what `hit` ran into, body x, y in fromCell's landblock]; null from older pages. */
  hitAt: [number | null, number, number] | null;
  mtsPrevDist: number | null;
  turns: (number | null)[] | null;
  motion: number | null;
  tp?: PortalTeleportState;
  /** TELEM.unasked-move-net (2026-12-24) — the connection at the snap: did our positions reach the server? Absent from older pages. */
  net?: NetDiag;
}

export interface ClientPortalArrivalHeldEvent extends WorldIds {
  outcome: 'portal_arrival_held' | 'portal_arrival_held_end';
  heldMs: number | null;
  endedBy?: typeof PORTAL_ARRIVAL_HELD_ENDS[number] | null;
  login: boolean | null;
  cell: string | null;
  nearObjects: number | null;
  objects: number | null;
  parked: number | null;
  tp?: PortalTeleportState;
  net?: NetDiag;
}

export interface ClientPortalLateReplyEvent extends WorldIds {
  outcome: 'portal_late_reply';
  trigger: typeof PORTAL_TRIGGERS[number] | null;
  wcid: number | null;
  waitedMs: number | null;
  lateReplyType: typeof PORTAL_LATE_REPLY_TYPES[number] | null;
  lateReplyMs: number | null;
  lateCode: number | null;
  lateActions: number | null;
  /** OBS.portal-fail-net-snapshot — the connection's diagnostics when the page built the event (netDiag.ts); absent from older pages. */
  net?: NetDiag;
}

/** A finite number within ±max, rounded to `decimals` places (metres). */
/** TELEM.unasked-move-echo-trail — at most 8 entries of [ms, m, m, ms]; an entry that is not that shape is left out. */
function echoTrail(v: unknown): Array<[number, number | null, number | null, number | null]> | null {
  if (!Array.isArray(v)) return null;
  const out: Array<[number, number | null, number | null, number | null]> = [];
  for (const e of v.slice(0, 8)) {
    if (!Array.isArray(e) || e.length !== 4) continue;
    const ms = uint(e[0], 10_000);
    if (ms === null) continue;
    out.push([ms, metres(e[1], 100_000, 1), metres(e[2], 100_000, 1), uint(e[3], 86_400_000)]);
  }
  return out;
}
/** TELEM.unasked-move-body-trail — at most 5 entries of [ms, m, m, degrees]; an entry that is not that shape is left out. */
function bodyTrail(v: unknown): Array<[number, number | null, number | null, number | null]> | null {
  if (!Array.isArray(v)) return null;
  const out: Array<[number, number | null, number | null, number | null]> = [];
  for (const e of v.slice(0, 5)) {
    if (!Array.isArray(e) || e.length !== 4) continue;
    const ms = uint(e[0], 86_400_000);
    if (ms === null) continue;
    const deg = metres(e[3], 180, 1);
    out.push([ms, metres(e[1], 100_000, 1), metres(e[2], 100_000, 1), deg]);
  }
  return out;
}
/** TELEM.unasked-move-body-trail — renderer BodyTrail HIT_KINDS. */
export const PORTAL_HIT_KINDS = ['creature', 'player', 'object', 'static', 'terrain', 'cell'] as const;
/** [ms, kind, dying, m, wcid]; a player's wcid is never kept. */
function bodyHit(v: unknown): ClientPortalUnaskedMoveEvent['hit'] {
  if (!Array.isArray(v) || v.length !== 5) return null;
  const ms = uint(v[0], 10_000);
  const kind = pick(v[1], PORTAL_HIT_KINDS);
  if (ms === null || kind === null) return null;
  return [ms, kind, v[2] === true, metres(v[3], 100_000, 1), kind === 'player' ? null : uint(v[4], U32)];
}
/** [DAT id, m, m]. */
function hitPlace(v: unknown): ClientPortalUnaskedMoveEvent['hitAt'] {
  if (!Array.isArray(v) || v.length !== 3) return null;
  const x = metres(v[1], 100_000, 2), y = metres(v[2], 100_000, 2);
  return x === null || y === null ? null : [uint(v[0], U32), x, y];
}
/** TELEM.unasked-move-own-moveto — a type and an age, or nothing. */
function ownMove(v: unknown): ClientPortalUnaskedMoveEvent['ownMove'] {
  if (!Array.isArray(v) || v.length !== 6) return null;
  const type = uint(v[0], 255), ms = uint(v[1], 86_400_000);
  return type === null || ms === null ? null
    : [type, ms, metres(v[2], 100_000, 1), pick(v[3], PORTAL_MOVE_ENDS), uint(v[4], 86_400_000), metres(v[5], 100_000, 1)];
}
/** TELEM.unasked-move-stick — renderer StickLedger STICK_SOURCES / STICK_ENDS. */
export const PORTAL_STICK_SOURCES = ['arrival', 'swing'] as const;
export const PORTAL_STICK_ENDS = ['timeout', 'action_done', 'server_motion', 'new_move', 'target_gone', 'target_teleported', 'teleport', 'death', 'left_world'] as const;
/** A source and an age, or nothing. */
function stick(v: unknown): ClientPortalUnaskedMoveEvent['stick'] {
  if (!Array.isArray(v) || v.length !== 8) return null;
  const source = pick(v[0], PORTAL_STICK_SOURCES), ms = uint(v[1], 86_400_000);
  return source === null || ms === null ? null
    : [source, ms, uint(v[2], 86_400_000), pick(v[3], PORTAL_STICK_ENDS), metres(v[4], 100_000, 1), metres(v[5], 100_000, 1), metres(v[6], 100_000, 1), uint(v[7], 86_400_000)];
}
/** TELEM.blip-jump-skill — the four launch numbers, or nothing. */
function jumpLaunch(v: unknown): ClientPortalUnaskedMoveEvent['jump'] {
  if (!Array.isArray(v) || v.length !== 5) return null;
  const skill = uint(v[0], 1_000_000), load = metres(v[1], 1000, 2), power = metres(v[2], 1, 2), height = metres(v[3], 1000, 1);
  return skill === null || load === null || power === null || height === null ? null : [skill, load, power, height, metres(v[4], 100_000, 1)];
}
function resumedRun(v: unknown): [number, number | null] | null {
  if (!Array.isArray(v) || v.length !== 2) return null;
  const ms = uint(v[0], 86_400_000);
  return ms === null ? null : [ms, metres(v[1], 100_000, 1)];
}

/** TELEM.unasked-move-sent-path: `sent`, at most 6 rows `[ms, cell & 0xFFFF or null, x, y, z]`; a bad row is dropped. */
function sentPath(v: unknown): ClientPortalUnaskedMoveEvent['sent'] {
  if (!Array.isArray(v)) return null;
  const out: NonNullable<ClientPortalUnaskedMoveEvent['sent']> = [];
  for (const e of v.slice(0, 6)) {
    if (!Array.isArray(e) || e.length !== 5) continue;
    const ms = uint(e[0], 86_400_000), at = landing([e[2], e[3], e[4]]);
    if (ms === null || !at) continue;
    out.push([ms, e[1] === null ? null : uint(e[1], 0xffff), ...at]);
  }
  return out;
}
/** TELEM.unasked-move-landing — [m, m, m]; anything else is null. */
function landing(v: unknown): ClientPortalUnaskedMoveEvent['land'] {
  if (!Array.isArray(v) || v.length !== 3) return null;
  const x = metres(v[0], 100_000, 1), y = metres(v[1], 100_000, 1), z = metres(v[2], 100_000, 1);
  return x === null || y === null || z === null ? null : [x, y, z];
}
function metres(v: unknown, max: number, decimals: 1 | 2): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > max) return null;
  const k = decimals === 2 ? 100 : 10;
  return Math.round(v * k) / k + 0; // + 0: no -0 in the log
}
const U32 = 0xffff_ffff;

export function isPortalOutcome(v: unknown): boolean {
  return pick(v, PORTAL_OUTCOMES) !== null;
}

/** Validate a posted portal event field by field (the world events' ids and rules); null when it is not one. */
export function sanitizeClientPortal(body: unknown): ClientPortalEvent | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const outcome = pick(b.outcome, PORTAL_OUTCOMES);
  if (!outcome) return null;
  return sanitizePortal(outcome, worldIds(b), b);
}

function sanitizePortal(outcome: typeof PORTAL_OUTCOMES[number], ids: WorldIds, b: Record<string, unknown>): ClientPortalEvent {
  if (outcome === 'portal_unasked_move') {
    return {
      outcome, ...ids,
      via: pick(b.via, PORTAL_UNASKED_VIAS),
      dist: metres(b.dist, 100_000, 1),
      dz: metres(b.dz, 100_000, 1),
      sameBlock: bool(b.sameBlock),
      indoors: bool(b.indoors),
      transition: bool(b.transition),
      cell: match(b.cell, CELL_HEX),
      fromCell: match(b.fromCell, CELL_HEX),
      land: landing(b.land),
      sentNearMs: uint(b.sentNearMs, 86_400_000),
      sentNearDist: metres(b.sentNearDist, 1, 1),
      contactSent: bool(b.contactSent),
      contactMs: uint(b.contactMs, 86_400_000),
      apMs: uint(b.apMs, 86_400_000),
      groundDz: metres(b.groundDz, 100_000, 1),
      airborne: bool(b.airborne),
      animAirborne: bool(b.animAirborne),
      portalM: metres(b.portalM, 100_000, 1),
      recallMs: uint(b.recallMs, 86_400_000),
      diedMs: uint(b.diedMs, 86_400_000),
      useMs: uint(b.useMs, 86_400_000),
      mtsMs: uint(b.mtsMs, 86_400_000),
      mtsDist: metres(b.mtsDist, 100_000, 1),
      jumpMs: uint(b.jumpMs, 86_400_000),
      jump: jumpLaunch(b.jump),
      mtsDz: metres(b.mtsDz, 100_000, 1),
      mtsVia: pick(b.mtsVia, PORTAL_MTS_VIAS),
      mtsFirst: bool(b.mtsFirst),
      apDist: metres(b.apDist, 100_000, 1),
      apTo: metres(b.apTo, 100_000, 1),
      mtsCmd: match(b.mtsCmd, MOTION_CODE),
      mtsPrevCmd: match(b.mtsPrevCmd, MOTION_CODE),
      mtsPrevMs: uint(b.mtsPrevMs, 86_400_000),
      mts5: uint(b.mts5, 99),
      ap5: uint(b.ap5, 99),
      apLead5: uint(b.apLead5, 99),
      moveMs: uint(b.moveMs, 86_400_000),
      ctl: bool(b.ctl),
      keyHeld: bool(b.keyHeld),
      keyMs: uint(b.keyMs, 86_400_000),
      resume: resumedRun(b.resume),
      resumeMts: resumedRun(b.resumeMts),
      smType: uint(b.smType, 255),
      smFwd: uint(b.smFwd, 0xffff),
      smMs: uint(b.smMs, 86_400_000),
      ownMove: ownMove(b.ownMove),
      stick: stick(b.stick),
      castMs: uint(b.castMs, 86_400_000),
      stood: match(b.stood, STOOD_CODE),
      stoodMs: uint(b.stoodMs, 999_999),
      stoodAgo: uint(b.stoodAgo, 86_400_000),
      stoodSeq: match(b.stoodSeq, STOOD_SEQ_CODE),
      stoodSeqEnd: match(b.stoodSeqEnd, STOOD_SEQ_CODE),
      bodyTo: metres(b.bodyTo, 100_000, 1),
      bodyDist: metres(b.bodyDist, 100_000, 1),
      fwdTo: metres(b.fwdTo, 100_000, 1),
      stanceMs: uint(b.stanceMs, 86_400_000),
      mtsPrev2Cmd: match(b.mtsPrev2Cmd, MOTION_CODE),
      mtsPrev2Ms: uint(b.mtsPrev2Ms, 86_400_000),
      fpWas: uint(b.fpWas, 0xffff),
      fpNow: uint(b.fpNow, 0xffff),
      tpWas: uint(b.tpWas, 0xffff),
      tpNow: uint(b.tpNow, 0xffff),
      fFlags: uint(b.fFlags, 7),
      fVel: metres(b.fVel, 1000, 1),
      echo: echoTrail(b.echo),
      trail: bodyTrail(b.trail),
      hit: bodyHit(b.hit),
      hitAt: hitPlace(b.hitAt),
      sent: sentPath(b.sent),
      mtsPrevDist: metres(b.mtsPrevDist, 100_000, 1),
      turns: Array.isArray(b.turns) && b.turns.length === 5 ? b.turns.map((d) => metres(d, 180, 1)) : null,
      motion: uint(b.motion, 0xffff),
      ...teleportStateField(b.tp),
      ...netDiagField(b.net),
    };
  }
  if (outcome === 'portal_arrival_held' || outcome === 'portal_arrival_held_end') {
    return {
      outcome, ...ids,
      heldMs: uint(b.heldMs, TELEPORT_MS_MAX),
      ...(outcome === 'portal_arrival_held_end' ? { endedBy: pick(b.endedBy, PORTAL_ARRIVAL_HELD_ENDS) } : {}),
      login: bool(b.login),
      cell: match(b.cell, CELL_HEX),
      nearObjects: uint(b.nearObjects, 1_000_000),
      objects: uint(b.objects, 1_000_000),
      parked: uint(b.parked, 1_000_000),
      ...teleportStateField(b.tp),
      ...netDiagField(b.net),
    };
  }
  if (outcome === 'portal_late_reply') {
    return {
      outcome, ...ids,
      trigger: pick(b.trigger, PORTAL_TRIGGERS),
      wcid: uint(b.wcid, U32),
      waitedMs: uint(b.waitedMs, PORTAL_WAIT_MS),
      lateReplyType: pick(b.lateReplyType, PORTAL_LATE_REPLY_TYPES),
      lateReplyMs: uint(b.lateReplyMs, PORTAL_WAIT_MS),
      lateCode: uint(b.lateCode, U32),
      lateActions: uint(b.lateActions, 100_000),
      ...netDiagField(b.net),
    };
  }
  const common = {
    trigger: pick(b.trigger, PORTAL_TRIGGERS),
    wcid: uint(b.wcid, U32),
    useSent: bool(b.useSent),
    serverWalk: bool(b.serverWalk),
    attempts: uint(b.attempts, 1000),
  };
  if (outcome === 'portal_used') {
    return {
      outcome, ...ids, ...common, ms: uint(b.ms, PORTAL_WAIT_MS),
      // MON.academy-courtyard-walkin-unasked — a walk-in found only as the teleport came.
      ...(b.atTeleport === true ? { atTeleport: true, sentClosest: metres(b.sentClosest, FAR_M, 2), checkMs: uint(b.checkMs, SESSION_MS), missedAs: pick(b.missedAs, PORTAL_MISSED_AS) } : {}),
    };
  }
  const codes = Array.isArray(b.weenieErrors) ? b.weenieErrors.slice(0, 4).map((c) => uint(c, U32)).filter((c): c is number => c !== null) : null;
  return {
    outcome, ...ids, ...common,
    itemType: uint(b.itemType, U32),
    descFlags: uint(b.descFlags, U32),
    physicsState: uint(b.physicsState, U32),
    ethereal: bool(b.ethereal),
    reportCollisions: bool(b.reportCollisions),
    useRadius: metres(b.useRadius, 1000, 2),
    reach: metres(b.reach, 1000, 2),
    dx: metres(b.dx, 100_000, 1),
    dy: metres(b.dy, 100_000, 1),
    dz: metres(b.dz, 100_000, 1),
    dist: metres(b.dist, 100_000, 1),
    endDist: metres(b.endDist, 100_000, 1),
    playerCell: match(b.playerCell, /^[0-9a-f]{8}$/),
    portalCell: match(b.portalCell, /^[0-9a-f]{8}$/),
    held: pick(b.held, PORTAL_USE_HELD),
    overlapped: bool(b.overlapped),
    closest: metres(b.closest, 100_000, 2),
    playerMoved: bool(b.playerMoved),
    useDone: uint(b.useDone, U32),
    sends: uint(b.sends, 1000),
    busyHeld: uint(b.busyHeld, 1000),
    serverMoves: uint(b.serverMoves, 10_000),
    keysAtSend: bool(b.keysAtSend),
    movesSent: uint(b.movesSent, 10_000),
    useDones: uint(b.useDones, 1000),
    firstUseDoneMs: uint(b.firstUseDoneMs, PORTAL_WAIT_MS),
    weenieErrors: codes,
    chatLines: uint(b.chatLines, 10_000),
    chatType: uint(b.chatType, U32),
    // The page's template: printable ASCII, numbers already '#'; a digit here means it is not one.
    chatTemplate: match(b.chatTemplate, /^[\x20-\x2f\x3a-\x7e]{1,96}$/),
    waitedMs: uint(b.waitedMs, PORTAL_WAIT_MS),
    refusalLeadMs: uint(b.refusalLeadMs, 10_000),
    sentClosest: metres(b.sentClosest, 100_000, 2),
    sentReached: bool(b.sentReached),
    sentReach: metres(b.sentReach, 1000, 2),
    sentDz: metres(b.sentDz, 1000, 2),
    moveTypes: Array.isArray(b.moveTypes) ? b.moveTypes.slice(0, PORTAL_MOVE_RECORDS).map((c) => uint(c, 255)).filter((c): c is number => c !== null) : null,
    moveEnds: Array.isArray(b.moveEnds) ? b.moveEnds.slice(0, PORTAL_MOVE_RECORDS).map((e) => pick(e, PORTAL_MOVE_ENDS)) : null,
    moveDist: metres(b.moveDist, 100_000, 2),
    moveLeft: metres(b.moveLeft, 100_000, 2),
    moveMoved: metres(b.moveMoved, 100_000, 2),
    moveMs: uint(b.moveMs, PORTAL_WAIT_MS),
    movePhase: pick(b.movePhase, PORTAL_MOVE_PHASES),
    chainBreaks: uint(b.chainBreaks, 10_000),
    chainBreakTypes: Array.isArray(b.chainBreakTypes) ? b.chainBreakTypes.slice(0, PORTAL_MOVE_RECORDS).map((c) => uint(c, U32)).filter((c): c is number => c !== null) : null,
    pk: uint(b.pk, U32),
    ...netDiagField(b.net),
    ...teleportStateField(b.tp),
    ...objectLifeField(b.life),
  };
}

/**
 * TELEMETRY.objsend-diagnostics — the client's object table when the player typed ACE's @objsend, and
 * 5 s later (renderer telemetry/ObjsendReporter.ts). Counts, a hex cell and wcid / ItemType numbers only.
 */
export const OBJSEND_OUTCOMES = ['objsend', 'objsend_after'] as const;
/** The command count a page reports (renderer MAX_OBJSEND_EVENTS 10, with slack). */
const OBJSEND_MAX_SEQ = 100;
/** An object count: the client's whole table stays far below this. */
const OBJ_COUNT = 1_000_000;
/** wcids / ItemTypes kept (renderer OBJSEND_TOP). */
const OBJSEND_TOP = 5;

export interface ClientObjsendEvent extends WorldIds {
  outcome: typeof OBJSEND_OUTCOMES[number];
  seq: number | null;
  msSinceTeleport: number | null;
  playerCell: string | null;
  serverObjects: number | null;
  placed: number | null;
  inView: number | null;
  unrendered: number | null;
  lostCell: number | null;
  noMesh: number | null;
  detached: number | null;
  invisible: number | null;
  hiddenByState: number | null;
  culledByCell: number | null;
  topWcids: number[] | null;
  topItemTypes: number[] | null;
  released: number | null;
  releasedInView: number | null;
  pendingLoads: number | null;
  unresolvedMisses: number | null;
  portalSpace: boolean | null;
  /** objsend_after only. */
  createsNew?: number | null;
  createsKnown?: number | null;
  deletes?: number | null;
  /** objsend_after only: OBS.portal-fail-net-snapshot — the connection's diagnostics (netDiag.ts); absent from older pages. */
  net?: NetDiag;
}

export function isObjsendOutcome(v: unknown): boolean {
  return pick(v, OBJSEND_OUTCOMES) !== null;
}

/** Up to OBJSEND_TOP u32s; null when not an array. */
function u32List(v: unknown): number[] | null {
  if (!Array.isArray(v)) return null;
  return v.slice(0, OBJSEND_TOP).map((x) => uint(x, U32)).filter((x): x is number => x !== null);
}

/** Validate a posted objsend event field by field (the world events' ids and rules); null when it is not one. */
export function sanitizeClientObjsend(body: unknown): ClientObjsendEvent | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const outcome = pick(b.outcome, OBJSEND_OUTCOMES);
  if (!outcome) return null;
  const n = (k: string): number | null => uint(b[k], OBJ_COUNT);
  return {
    outcome, ...worldIds(b),
    seq: uint(b.seq, OBJSEND_MAX_SEQ),
    msSinceTeleport: uint(b.msSinceTeleport, SESSION_MS),
    playerCell: match(b.playerCell, /^[0-9a-f]{8}$/),
    serverObjects: n('serverObjects'),
    placed: n('placed'),
    inView: n('inView'),
    unrendered: n('unrendered'),
    lostCell: n('lostCell'),
    noMesh: n('noMesh'),
    detached: n('detached'),
    invisible: n('invisible'),
    hiddenByState: n('hiddenByState'),
    culledByCell: n('culledByCell'),
    topWcids: u32List(b.topWcids),
    topItemTypes: u32List(b.topItemTypes),
    released: n('released'),
    releasedInView: n('releasedInView'),
    pendingLoads: n('pendingLoads'),
    unresolvedMisses: n('unresolvedMisses'),
    portalSpace: bool(b.portalSpace),
    ...(outcome === 'objsend_after' ? { createsNew: n('createsNew'), createsKnown: n('createsKnown'), deletes: n('deletes'), ...netDiagField(b.net) } : {}),
  };
}

/**
 * TELEM.attacker-unheld — an attack on the player by a creature whose name the client holds nobody live under (renderer
 * telemetry/UnheldAttackerReporter.ts). Counts, a hex cell, a wcid and a closed set of removal paths; the name
 * only when the page found it in the era's monster table. `attacker_far`: it holds live ones, all too far off to have
 * landed the blow.
 */
export const UNHELD_ATTACKER_OUTCOMES = ['attacker_unheld', 'attacker_far'] as const;
/** TELEM.attacker-far — why the far one may be beside the player on the server (renderer world/AttackReach.ts BehindEvidence). */
export const FAR_ATTACKER_EVIDENCE = ['swung', 'held', 'stale'] as const;
/** renderer ServerObjectManager ObjectRemovalReason. */
export const OBJECT_REMOVAL_REASONS = ['server', 'recreate', 'maint', 'clear', 'own-inventory', 'pickup', 'wield'] as const;

export interface ClientUnheldAttackerEvent extends WorldIds {
  outcome: typeof UNHELD_ATTACKER_OUTCOMES[number];
  cell: string | null;
  wcid: number | null;
  lost: number | null;
  /** TELEM.attacker-lost-place — the nearest lost one of the name: metres off, up or down, its cell, ms since the server placed it. Absent from older pages. */
  lostM?: number | null; lostDzM?: number | null; lostCell?: string | null; lostPlacedMs?: number | null; lostShoots?: boolean | null;
  released: number | null;
  /** The nearest released one: metres off where it was last placed, ms since the page let it go. */
  relM?: number | null; relMs?: number | null;
  creatures: number | null;
  goneMs: number | null;
  goneBy: typeof OBJECT_REMOVAL_REASONS[number] | null;
  parked: number | null;
  revived: number | null;
  /** MON.attacker-unheld-wcid0-classic — the server named no attacker ("A mysterious source"). Absent from older pages. */
  nameless?: boolean | null;
  /** MON.attacker-unheld-named — the notification, same-named things that are no creature, near-named creatures, and the monster-table name. */
  by?: 'hit' | 'evade' | null;
  others?: number | null;
  loose?: number | null;
  monster?: string | null;
  /** attacker_far only: live ones of the name, none in reach of the blow, and the likeliest one's figures. */
  live?: number | null;
  drawnM?: number | null; dzM?: number | null; strayedM?: number | null;
  serverM?: number | null; placedMs?: number | null;
  evidence?: typeof FAR_ATTACKER_EVIDENCE[number] | null;
  moving?: boolean | null; aims?: boolean | null; aimMs?: number | null; swungMs?: number | null;
  chaseMs?: number | null; placements?: number | null; orderMs?: number | null; placementsSinceOrder?: number | null;
  heldM?: number | null; holdStartM?: number | null; holdMaxM?: number | null;
  style?: number | null; contact?: boolean | null; queue?: number | null; stuck?: boolean | null;
  /** BUG.attacker-reach-while-running — the nearest place the page lately told the server the player is at: how far off, its age, how far from it they are drawn. Absent from older pages. */
  sentM?: number | null; sentMs?: number | null; movedM?: number | null;
  /** OBS.eor-chaser-dropped-a-floor — absent from older pages. */
  serverDzM?: number | null; fellM?: number | null; fellMs?: number | null;
  otherAimMs?: number | null; missileStyleMs?: number | null;
  /** OBS.gdl-chaser-left-behind-indoors — whether the page could keep up. Absent from older pages. */
  hidden?: boolean | null; lastFrameMs?: number | null; maxFrameMs?: number | null;
  slowPart?: string | null; slowPartMs?: number | null; pageLagMs?: number | null;
}

const FAR_M = 100_000;

export function isUnheldAttackerOutcome(v: unknown): boolean {
  return pick(v, UNHELD_ATTACKER_OUTCOMES) !== null;
}

/** Validate a posted attacker_unheld event field by field; null when it is not one. */
export function sanitizeClientUnheldAttacker(body: unknown): ClientUnheldAttackerEvent | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const outcome = pick(b.outcome, UNHELD_ATTACKER_OUTCOMES);
  if (!outcome) return null;
  const far = (k: string): number | null => (typeof b[k] === 'number' && (b[k] as number) < 0 ? null : metres(b[k], FAR_M, 1));
  return {
    outcome, ...worldIds(b),
    cell: match(b.cell, /^[0-9a-f]{8}$/),
    ...(outcome === 'attacker_far' ? {
      live: uint(b.live, OBJ_COUNT),
      drawnM: far('drawnM'), dzM: metres(b.dzM, FAR_M, 1), serverM: far('serverM'), placedMs: uint(b.placedMs, SESSION_MS), strayedM: far('strayedM'),
      evidence: pick(b.evidence, FAR_ATTACKER_EVIDENCE),
      moving: bool(b.moving), aims: bool(b.aims), aimMs: uint(b.aimMs, SESSION_MS), swungMs: uint(b.swungMs, SESSION_MS),
      chaseMs: uint(b.chaseMs, SESSION_MS), placements: uint(b.placements, OBJ_COUNT), orderMs: uint(b.orderMs, SESSION_MS), placementsSinceOrder: uint(b.placementsSinceOrder, OBJ_COUNT),
      heldM: far('heldM'), holdStartM: far('holdStartM'), holdMaxM: far('holdMaxM'),
      style: uint(b.style, 0xffff), contact: bool(b.contact), queue: uint(b.queue, OBJ_COUNT), stuck: bool(b.stuck),
      sentM: far('sentM'), sentMs: uint(b.sentMs, SESSION_MS), movedM: far('movedM'),
      ...('fellM' in b ? { serverDzM: metres(b.serverDzM, FAR_M, 1), fellM: metres(b.fellM, FAR_M, 1), fellMs: uint(b.fellMs, SESSION_MS) } : {}),
      ...('otherAimMs' in b ? { otherAimMs: uint(b.otherAimMs, SESSION_MS), missileStyleMs: uint(b.missileStyleMs, SESSION_MS) } : {}),
      ...('maxFrameMs' in b ? { hidden: bool(b.hidden), lastFrameMs: uint(b.lastFrameMs, SESSION_MS), maxFrameMs: uint(b.maxFrameMs, SESSION_MS),
        slowPart: match(b.slowPart, /^[a-z]{1,12}$/), slowPartMs: uint(b.slowPartMs, SESSION_MS), pageLagMs: uint(b.pageLagMs, SESSION_MS) } : {}),
    } : {}),
    wcid: uint(b.wcid, U32),
    lost: uint(b.lost, OBJ_COUNT),
    ...('lostM' in b ? { lostM: far('lostM'), lostDzM: metres(b.lostDzM, FAR_M, 1), lostCell: match(b.lostCell, /^[0-9a-f]{8}$/), lostPlacedMs: uint(b.lostPlacedMs, SESSION_MS), lostShoots: bool(b.lostShoots) } : {}),
    released: uint(b.released, OBJ_COUNT),
    ...('relM' in b ? { relM: far('relM'), relMs: uint(b.relMs, SESSION_MS) } : {}),
    ...(outcome === 'attacker_unheld' && 'pageLagMs' in b ? { pageLagMs: uint(b.pageLagMs, SESSION_MS) } : {}),
    creatures: uint(b.creatures, OBJ_COUNT),
    goneMs: uint(b.goneMs, SESSION_MS),
    goneBy: pick(b.goneBy, OBJECT_REMOVAL_REASONS),
    parked: uint(b.parked, OBJ_COUNT),
    revived: uint(b.revived, OBJ_COUNT),
    ...('nameless' in b ? { nameless: bool(b.nameless) } : {}),
    ...('by' in b ? { by: pick(b.by, ['hit', 'evade'] as const), others: uint(b.others, OBJ_COUNT), loose: uint(b.loose, OBJ_COUNT), monster: match(b.monster, /^[A-Za-z][A-Za-z' .-]{0,47}$/) } : {}),
  };
}

/**
 * TELEM.bolt-no-effect — a projectile spell of the player's at a creature that ended with no damage line, resist, fizzle,
 * refusal or kill (renderer telemetry/BoltOutcomeReporter.ts, which says what each figure is). Numbers, booleans, a hex
 * cell and closed lists; the target's name only when the page found it in the era's monster table.
 */
export const BOLT_OUTCOMES = ['bolt_no_effect'] as const;
export const BOLT_READS = ['no_sign', 'no_bolt', 'born_hit', 'born_blocked', 'hit_thing', 'at_target', 'expired', 'unclear'] as const;
export const BOLT_ENDS = ['explode', 'state', 'delete', 'flying'] as const;
const BOLT_MS = ['wordsMs', 'compsMs', 'manaMs', 'doneMs', 'turnMs', 'gestureMs', 'movedAgoMs', 'echoAgoMs', 'boltMs', 'launchMs', 'explodeMs', 'stateMs', 'deleteMs', 'lifeMs', 'sincePortalMs', 'sinceFailMs', 'pageLagMs', 'sincePressMs', 'sinceDoneMs', 'sinceUseMs', 'srvStanceMs'] as const;
const BOLT_COUNTS = ['row', 'overlap', 'manaSent', 'manaLow', 'manaEnd', 'turns', 'gestures', 'movesAfter', 'bolts', 'otherBolts', 'loneLaunches', 'loneExplodes', 'nearCreatures', 'nearCorpses', 'lineCreatures', 'lineCorpses', 'owed', 'usesAfter'] as const;
const BOLT_METRES = ['distM', 'targetMovedM', 'echoM', 'boltM', 'flownM', 'endTargetM', 'otherM'] as const;
/** Where the bolt was made and ended, from the landblock's corner (renderer BoltOutcomeReporter). An older client never sends them. */
const BOLT_SPOT = ['fromX', 'fromY', 'fromZ', 'endX', 'endY', 'endZ'] as const;
const BOLT_FLAGS = ['agent', 'hidden', 'drained', 'stopSent', 'boltEthereal'] as const;

export interface ClientBoltEvent extends WorldIds,
  Record<typeof BOLT_MS[number] | typeof BOLT_COUNTS[number] | typeof BOLT_METRES[number], number | null>,
  Record<typeof BOLT_FLAGS[number], boolean | null> {
  outcome: typeof BOLT_OUTCOMES[number];
  read: typeof BOLT_READS[number] | null;
  spellId: number | null; cell: string | null; monster: string | null;
  dzM: number | null; boltDzM: number | null; endTargetDzM?: number | null; solidM?: number | null; dyingM?: number | null; otherToTarget: number | null; otherToUs: number | null;
  launchPitchDeg?: number | null; launchOffDeg?: number | null; launchTargetM?: number | null; launchTargetDzM?: number | null;
  fromX?: number | null; fromY?: number | null; fromZ?: number | null; endX?: number | null; endY?: number | null; endZ?: number | null;
  movedKind: string | null; faceOffDeg: number | null; echoOffDeg: number | null;
  boltEnd: typeof BOLT_ENDS[number] | null;
  stance: string | null; srvStance: string | null;
}

export function isBoltOutcome(v: unknown): boolean {
  return pick(v, BOLT_OUTCOMES) !== null;
}

/** Validate a posted bolt_no_effect event field by field; null when it is not one. */
export function sanitizeClientBolt(body: unknown): ClientBoltEvent | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const outcome = pick(b.outcome, BOLT_OUTCOMES);
  if (!outcome) return null;
  const each = <K extends string, V>(keys: readonly K[], f: (v: unknown) => V): Record<K, V> => Object.fromEntries(keys.map((k) => [k, f(b[k])])) as Record<K, V>;
  return {
    outcome, ...worldIds(b),
    read: pick(b.read, BOLT_READS),
    spellId: uint(b.spellId, U32), cell: match(b.cell, /^[0-9a-f]{8}$/), monster: match(b.monster, /^[A-Za-z][A-Za-z' .-]{0,47}$/),
    ...each(BOLT_FLAGS, bool),
    ...each(BOLT_COUNTS, (v) => uint(v, OBJ_COUNT)),
    ...each(BOLT_METRES, (v) => (typeof v === 'number' && v < 0 ? null : metres(v, FAR_M, 1))),
    dzM: metres(b.dzM, FAR_M, 1), boltDzM: metres(b.boltDzM, FAR_M, 1), ...('endTargetDzM' in b ? { endTargetDzM: metres(b.endTargetDzM, FAR_M, 1) } : {}), ...('solidM' in b ? { solidM: typeof b.solidM === 'number' && b.solidM < 0 ? null : metres(b.solidM, FAR_M, 1) } : {}), ...('dyingM' in b ? { dyingM: typeof b.dyingM === 'number' && b.dyingM < 0 ? null : metres(b.dyingM, FAR_M, 1) } : {}), otherToTarget: metres(b.otherToTarget, FAR_M, 1), otherToUs: metres(b.otherToUs, FAR_M, 1),
    ...each(BOLT_MS, (v) => uint(v, SESSION_MS)),
    movedKind: match(b.movedKind, /^[a-z0-9_.+-]{1,12}$/i),
    ...('launchPitchDeg' in b ? { launchPitchDeg: metres(b.launchPitchDeg, 90, 1), launchOffDeg: uint(b.launchOffDeg, 180), launchTargetM: typeof b.launchTargetM === 'number' && b.launchTargetM < 0 ? null : metres(b.launchTargetM, FAR_M, 1), launchTargetDzM: metres(b.launchTargetDzM, FAR_M, 1) } : {}),
    ...('endX' in b ? each(BOLT_SPOT, (v) => metres(v, FAR_M, 1)) : {}),
    faceOffDeg: uint(b.faceOffDeg, 180), echoOffDeg: uint(b.echoOffDeg, 180),
    boltEnd: pick(b.boltEnd, BOLT_ENDS),
    stance: match(b.stance, /^[0-9a-f]{1,4}$/), srvStance: match(b.srvStance, /^[0-9a-f]{1,4}$/),
  };
}

/**
 * BUG.movetostate-burst-abuse-close — the first time in a world session that an outgoing limiter engaged (renderer
 * telemetry/MoveLimiterReporter.ts): MovementSync's MoveToState budget or identical-repeat cap, or the connection's
 * SendPacer. Closed vocabularies and counts only.
 */
export const MOVE_LIMITER_OUTCOMES = ['move_limiter'] as const;
export const MOVE_LIMITERS = ['budget', 'repeat', 'pacer'] as const;
/** renderer MovementSync MOVE_STATE_FIELDS. */
export const MOVE_STATE_FIELDS = [
  'forward', 'backward', 'turnLeft', 'turnRight', 'strafeLeft', 'strafeRight', 'running', 'forwardHoldRun', 'runToggle',
  'turnSpeed', 'serverControlled', 'movementEvent', 'standingLongJump', 'substate', 'jumpCharging',
] as const;
/** renderer MovementSync MOVE_SEND_ORIGINS. */
export const MOVE_SEND_ORIGINS = ['event', 'update_state', 'update_jump', 'update_turn', 'held', 'position', 'arrival'] as const;
/**
 * renderer CameraController MOVEMENT_EVENT_SOURCES (agent_key_down / agent_key_up: keys the agent API pressed;
 * OBS.stop-moving-input-source: Stop Moving by input (mouse_ / ui_ / agent_ / synthetic_stop_moving), untrusted
 * keydowns (synthetic_*), a mouse button holding a movement (mouse_button_*); OBS.mouse-look-toggle-source: what
 * toggled mouse-look besides a mouse button (mouse_look_key / _unlock / _blur); an older client never sends them).
 */
export const MOVEMENT_EVENT_SOURCES = [
  'key_down', 'key_up', 'autorun', 'stop_moving', 'mouse_left', 'mouse_turn', 'mouse_look', 'agent_key_down', 'agent_key_up',
  'mouse_stop_moving', 'ui_stop_moving', 'agent_stop_moving', 'synthetic_stop_moving', 'synthetic_key_down', 'synthetic_key_up',
  'synthetic_autorun', 'mouse_button_down', 'mouse_button_up', 'mouse_look_key', 'mouse_look_unlock', 'mouse_look_blur',
  'focus_lost',
] as const;
/**
 * BUG.agent-stop-moving-repeat-after-keyup — renderer AgentApi AGENT_STOP_REASONS: why an agent's Stop Moving went out
 * (its own attack order, autorun, server control, an attack pending, a held posture, not standing as last sent).
 */
export const AGENT_STOP_REASONS = ['own_attack', 'auto_run', 'server', 'attack', 'substate', 'not_standing', 'unknown'] as const;
const MOVE_LIMITER_DRIVERS = ['player', 'agent'] as const;
const MOVE_LIMITER_KINDS = ['macro', 'meta', 'rules'] as const;
/** List lengths kept (renderer: 15 fields, 6 recent sends, 8 recent events). */
const MOVE_LIST_MAX = 16;
/**
 * BUG.pacer-burst-telemetry — the pacer's held-message labels (network NetDiagnostics messageLabel: "f7b1:<action>"
 * or an opcode, lowercase hex; SendPacer's "other" / "unknown" / "short"), at most SendPacer.TOP_LABELS of them.
 */
const PACED_LABEL = /^(?:[0-9a-f]{1,8}(?::[0-9a-f]{1,8})?|other|unknown|short)$/;
const PACED_TOP_MAX = 8;
/** TELEM.move-limiter-stall-context — the most a move_limiter ms field may read (a week, as pacedDrainMs). */
const MOVE_LIMITER_MS_MAX = 7 * 24 * 3600_000;

export interface ClientMoveLimiterEvent extends WorldIds {
  outcome: typeof MOVE_LIMITER_OUTCOMES[number];
  limiter: typeof MOVE_LIMITERS[number] | null;
  recent: number | null;
  fields: string[] | null;
  origins: string[] | null;
  sources: string[] | null;
  agentStops: string[] | null;
  fps: number | null;
  driver: typeof MOVE_LIMITER_DRIVERS[number] | null;
  kind: typeof MOVE_LIMITER_KINDS[number] | null;
  txPaced: number | null;
  pacedTop: Array<{ op: string; n: number }> | null;
  pacedBurst: number | null;
  pacedDrainMs: number | null;
  pacedPending: number | null;
  agent: boolean | null;
  /** TELEM.move-limiter-stall-context — ms since the last teleport edge or the world entry. */
  sincePortalMs: number | null;
  /** The last frame interval and the longest of the last 2 s (ms), and whether the page was hidden. */
  lastFrameMs: number | null;
  maxFrameMs: number | null;
  hidden: boolean | null;
  /** ms between the first and the last of the `recent` sends. */
  burstSpanMs: number | null;
}

/** The pacer's held-label histogram: well-formed entries only (others dropped); null when not an array. */
function pacedTop(v: unknown): Array<{ op: string; n: number }> | null {
  if (!Array.isArray(v)) return null;
  const out: Array<{ op: string; n: number }> = [];
  for (const e of v.slice(0, PACED_TOP_MAX)) {
    if (!e || typeof e !== 'object') continue;
    const { op, n } = e as { op?: unknown; n?: unknown };
    const count = uint(n, U32);
    if (typeof op === 'string' && PACED_LABEL.test(op) && count !== null) out.push({ op, n: count });
  }
  return out;
}

export function isMoveLimiterOutcome(v: unknown): boolean {
  return pick(v, MOVE_LIMITER_OUTCOMES) !== null;
}

/** Each entry of a list that is in the vocabulary (others dropped); null when not an array. */
function vocabList(v: unknown, allowed: readonly string[]): string[] | null {
  if (!Array.isArray(v)) return null;
  return v.slice(0, MOVE_LIST_MAX).filter((x): x is string => typeof x === 'string' && allowed.includes(x));
}

/** Validate a posted move_limiter event field by field; null when it is not one. */
export function sanitizeClientMoveLimiter(body: unknown): ClientMoveLimiterEvent | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const outcome = pick(b.outcome, MOVE_LIMITER_OUTCOMES);
  if (!outcome) return null;
  return {
    outcome, ...worldIds(b),
    limiter: pick(b.limiter, MOVE_LIMITERS),
    recent: uint(b.recent, 100_000),
    fields: vocabList(b.fields, MOVE_STATE_FIELDS),
    origins: vocabList(b.origins, MOVE_SEND_ORIGINS),
    sources: vocabList(b.sources, MOVEMENT_EVENT_SOURCES),
    agentStops: vocabList(b.agentStops, AGENT_STOP_REASONS),
    fps: uint(b.fps, 10_000),
    driver: pick(b.driver, MOVE_LIMITER_DRIVERS),
    kind: pick(b.kind, MOVE_LIMITER_KINDS),
    txPaced: uint(b.txPaced, U32),
    pacedTop: pacedTop(b.pacedTop),
    pacedBurst: uint(b.pacedBurst, U32),
    pacedDrainMs: uint(b.pacedDrainMs, 7 * 24 * 3600_000),
    pacedPending: uint(b.pacedPending, U32),
    agent: bool(b.agent),
    sincePortalMs: uint(b.sincePortalMs, MOVE_LIMITER_MS_MAX),
    lastFrameMs: uint(b.lastFrameMs, MOVE_LIMITER_MS_MAX),
    maxFrameMs: uint(b.maxFrameMs, MOVE_LIMITER_MS_MAX),
    hidden: bool(b.hidden),
    burstSpanMs: uint(b.burstSpanMs, MOVE_LIMITER_MS_MAX),
  };
}

/**
 * TELEM.attack-repeat-ended — a Repeat Attacks chain that ended on the client for a reason other than its target
 * dying (attack_repeat_ended), a body the server's Aim / Reload still held after it (attack_repeat_stuck), and how
 * a hold reported as `none_yet` ended (attack_repeat_stuck_end, TELEM.attack-repeat-stuck-early-check).
 * renderer telemetry/AttackRepeatReporter.ts; closed vocabularies, numbers and booleans only.
 */
export const ATTACK_REPEAT_OUTCOMES = ['attack_repeat_ended', 'attack_repeat_stuck', 'attack_repeat_stuck_end'] as const;
/** renderer controllers/AttackRequest.ts REPEAT_END_REASONS. */
export const REPEAT_END_REASONS = [
  'ready_wait', 'not_ready', 'commence_wait', 'attack_done_error', 'repeat_off', 'selection', 'take_control',
  'weenie_error', 'escape', 'jump', 'mode_change', 'mode_refused', 'reset', 'abort', 'unknown', 'out_of_ammo',
] as const;
const ATTACK_REPEAT_MODES = ['melee', 'missile', 'none'] as const;
/** renderer AttackRepeatReporter STUCK_ENDED_BY. */
export const STUCK_ENDED_BY = ['attack_press', 'move_key', 'none_yet', 'server_ready', 'still_held', 'page_left', 'other', 'revived'] as const;
/** renderer AttackRepeatReporter SELECTION_KINDS / WEAPON_CLASSES. */
export const ATTACK_REPEAT_SELECTION_KINDS = ['creature', 'item', 'other', 'none'] as const;
export const ATTACK_REPEAT_WEAPON_CLASSES = ['bow', 'crossbow', 'atlatl', 'thrown', 'melee', 'magic', 'peace', 'other'] as const;
/** The most an attack_repeat ms field may read (a day). */
const ATTACK_REPEAT_MS_MAX = 24 * 3600_000;

export interface ClientAttackRepeatEvent extends WorldIds {
  outcome: typeof ATTACK_REPEAT_OUTCOMES[number];
  reason: typeof REPEAT_END_REASONS[number] | null;
  /** The AttackDone / WeenieError code. */
  error: number | null;
  mode: typeof ATTACK_REPEAT_MODES[number] | null;
  /** AttackDone {0} received during the repeat. */
  shots: number | null;
  /** CommenceAttacks that arrived with the one before unanswered (BUG.commence-twice-busy-pin). */
  recommences: number | null;
  sinceDoneMs: number | null;
  sinceCommenceMs: number | null;
  sinceSentMs: number | null;
  /** The interpreted forward command (lowercase hex). */
  forward: string | null;
  heldByServer: boolean | null;
  motionsPending: boolean | null;
  controlledByServer: boolean | null;
  moveToActive: boolean | null;
  /** The kind of object selected when the repeat ended, and the combat style (weapon class + style id, hex). */
  selection: typeof ATTACK_REPEAT_SELECTION_KINDS[number] | null;
  weapon: typeof ATTACK_REPEAT_WEAPON_CLASSES[number] | null;
  style: string | null;
  /** attack_repeat_stuck / attack_repeat_stuck_end only. */
  stuckMs: number | null;
  endedBy: typeof STUCK_ENDED_BY[number] | null;
  /** Since the repeat ended: server motions applied to the player, attacks sent, attack presses, movement-key events. */
  serverMotionsSinceEnd: number | null;
  sinceServerMotionMs: number | null;
  /** The last server motion's forward command as sent (hex, 16 bits) and its movement type. */
  lastServerForward: string | null;
  lastServerMoveType: number | null;
  attacksSentSinceEnd: number | null;
  attackPresses: number | null;
  moveKeys: number | null;
  /** TELEM.attack-repeat-stuck-trail: the unbroken hold's ms, times the body left the pose, the event trail. */
  heldMs: number | null;
  releases: number | null;
  trail: string | null;
  /** TELEM.attack-repeat-stuck-jump-net: off the ground at the read; ms off the ground since the end; the connection at the read. */
  airborne: boolean | null;
  airMs: number | null;
  /** TELEM.attack-repeat-stuck-death: the player was dead at any read of the body since the repeat ended (stuck events only). */
  dead: boolean | null;
  net?: NetDiag;
}

export function isAttackRepeatOutcome(v: unknown): boolean {
  return pick(v, ATTACK_REPEAT_OUTCOMES) !== null;
}

/** Validate a posted attack_repeat_ended / attack_repeat_stuck / attack_repeat_stuck_end event field by field; null when it is not one. */
export function sanitizeClientAttackRepeat(body: unknown): ClientAttackRepeatEvent | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const outcome = pick(b.outcome, ATTACK_REPEAT_OUTCOMES);
  if (!outcome) return null;
  const stuck = outcome !== 'attack_repeat_ended';
  return {
    outcome, ...worldIds(b),
    reason: pick(b.reason, REPEAT_END_REASONS),
    error: uint(b.error, 0xffff),
    mode: pick(b.mode, ATTACK_REPEAT_MODES),
    shots: uint(b.shots, 100_000),
    recommences: uint(b.recommences, 100_000),
    sinceDoneMs: uint(b.sinceDoneMs, ATTACK_REPEAT_MS_MAX),
    sinceCommenceMs: uint(b.sinceCommenceMs, ATTACK_REPEAT_MS_MAX),
    sinceSentMs: uint(b.sinceSentMs, ATTACK_REPEAT_MS_MAX),
    forward: match(b.forward, /^[0-9a-f]{1,8}$/),
    heldByServer: bool(b.heldByServer),
    motionsPending: bool(b.motionsPending),
    controlledByServer: bool(b.controlledByServer),
    moveToActive: bool(b.moveToActive),
    airborne: bool(b.airborne),
    selection: pick(b.selection, ATTACK_REPEAT_SELECTION_KINDS),
    weapon: pick(b.weapon, ATTACK_REPEAT_WEAPON_CLASSES),
    style: match(b.style, /^[0-9a-f]{1,4}$/),
    stuckMs: stuck ? uint(b.stuckMs, ATTACK_REPEAT_MS_MAX) : null,
    endedBy: stuck ? pick(b.endedBy, STUCK_ENDED_BY) : null,
    serverMotionsSinceEnd: stuck ? uint(b.serverMotionsSinceEnd, 100_000) : null,
    sinceServerMotionMs: stuck ? uint(b.sinceServerMotionMs, ATTACK_REPEAT_MS_MAX) : null,
    lastServerForward: stuck ? match(b.lastServerForward, /^[0-9a-f]{1,4}$/) : null,
    lastServerMoveType: stuck ? uint(b.lastServerMoveType, 255) : null,
    attacksSentSinceEnd: stuck ? uint(b.attacksSentSinceEnd, 100_000) : null,
    attackPresses: stuck ? uint(b.attackPresses, 100_000) : null,
    moveKeys: stuck ? uint(b.moveKeys, 100_000) : null,
    heldMs: stuck ? uint(b.heldMs, ATTACK_REPEAT_MS_MAX) : null,
    releases: stuck ? uint(b.releases, 100_000) : null,
    // `<ms from the end>:<m<style>.<forward>.<type> | d<code> | c | a | x | j | q | g | l>`, comma separated: hex, digits and those letters only.
    trail: stuck ? match(b.trail, /^[-0-9a-f:.,mxjqgl]{0,400}$/) : null,
    airMs: stuck ? uint(b.airMs, ATTACK_REPEAT_MS_MAX) : null,
    dead: stuck ? bool(b.dead) : null,
    ...(stuck ? netDiagField(b.net) : {}),
  };
}

export type ClientWorldEvent = ClientFirstMinuteEvent | ClientWorldLeftEvent | ClientResourceBeatEvent | ClientPageLagEvent;
export type ClientPortalEvent = ClientPortalArrivalHeldEvent | ClientPortalUseFailedEvent | ClientPortalUsedEvent | ClientPortalLateReplyEvent | ClientPortalUnaskedMoveEvent;

function pick<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  return allowed.find(a => a === v) ?? null;
}
function match(v: unknown, re: RegExp): string | null {
  return typeof v === 'string' && re.test(v) ? v : null;
}
function uint(v: unknown, max: number): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null;
}
function bool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}
/** A whole percent 1..100 (the render scale). */
function pct(v: unknown): number | null {
  const n = uint(v, 100);
  return n !== null && n >= 1 ? n : null;
}
/** A device pixel ratio in quarter steps, 0.25–8. */
function dpr(v: unknown): number | null {
  return typeof v === 'number' && v >= 0.25 && v <= 8 && Number.isInteger(v * 4) ? v : null;
}
/** A canvas dimension the page rounded down to 100 px (at most 16000). */
function px100(v: unknown): number | null {
  const n = uint(v, 16_000);
  return n !== null && n % 100 === 0 ? n : null;
}

/** The renderer's CPU_PROBE_MAX_MS: a probe time is at most this. */
export const CPU_PROBE_MAX_MS = 1000;
/** A battery level 0..1 in 0.05 steps (the renderer rounds to them). */
function batteryLevel(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return null;
  const k = Math.round(v * 20);
  return Math.abs(v * 20 - k) < 1e-6 ? k / 20 : null;
}
/** A number 0..max at 0.1 steps. */
function tenths(v: unknown, max: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > max) return null;
  const k = Math.round(v * 10);
  return Math.abs(v * 10 - k) < 1e-6 ? k / 10 : null;
}

/** A WebSocket close code (1000–4999). */
function closeCode(v: unknown): number | null {
  const n = uint(v, 4999);
  return n !== null && n >= 1000 ? n : null;
}
/** The drop fields, present only when the page sent them (older pages do not). */
function dropFields(b: Record<string, unknown>): {
  endCause?: typeof WORLD_END_CAUSES[number] | null; closeCode?: number | null; loggingOut?: true;
  bootKind?: typeof WORLD_BOOT_KINDS[number] | null; bootCode?: number | null; bootReason?: typeof BOOT_REASON_TOKENS[number] | null;
  net?: NetDiag;
} {
  return {
    ...('endCause' in b ? { endCause: pick(b.endCause, WORLD_END_CAUSES) } : {}),
    ...('closeCode' in b ? { closeCode: closeCode(b.closeCode) } : {}),
    // OBS.drop-during-logout — exactly true or absent (tools/monitor/resume-check.py reads loggingOut=true).
    ...(b.loggingOut === true ? { loggingOut: true as const } : {}),
    // OBS.server-boot-source — closed sets and a small int; anything else is null (the log line drops nulls).
    ...('bootKind' in b ? { bootKind: pick(b.bootKind, WORLD_BOOT_KINDS) } : {}),
    ...('bootCode' in b ? { bootCode: uint(b.bootCode, BOOT_CODE_MAX) } : {}),
    ...('bootReason' in b ? { bootReason: pick(b.bootReason, BOOT_REASON_TOKENS) } : {}),
    ...netDiagField(b.net),
  };
}

const MINUTE_MS = 120_000; // a first-minute timing (60 s, with slack for a late tick)
const SESSION_MS = 7 * 24 * 3600_000;
/** Frames in one minute: 60 s at a 500 Hz display, with headroom. */
const MAX_FRAMES = 60_000;

function worldIds(b: Record<string, unknown>): WorldIds {
  return {
    era: match(b.era, /^[a-z0-9-]{1,32}$/),
    server: match(b.server, /^[A-Za-z0-9._-]{1,64}$/),
    trace: match(b.trace, TRACE_PATTERN),
    build: match(b.build, /^[A-Za-z0-9._-]{1,64}$/),
    ...lateField(b.lateMs, SESSION_MS),
    ...eidField(b.eid),
  };
}

export function isWorldOutcome(v: unknown): v is WorldOutcome {
  return pick(v, WORLD_OUTCOMES) !== null;
}

/** Validate a posted world event field by field; null when it is not one. Unknown fields are dropped. */
export function sanitizeClientWorld(body: unknown): ClientWorldEvent | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const outcome = pick(b.outcome, WORLD_OUTCOMES);
  if (!outcome) return null;
  const ids = worldIds(b);
  if (outcome === 'resource_beat') {
    // The counts first: the monitor cuts a line at 700 characters.
    return {
      outcome, ...ids,
      why: pick(b.why, RESOURCE_BEAT_WHYS),
      beat: uint(b.beat, BEAT_NUMBER_MAX),
      pageMs: uint(b.pageMs, SESSION_MS),
      sessionMs: uint(b.sessionMs, SESSION_MS),
      visibleMs: uint(b.visibleMs, SESSION_MS),
      textures: uint(b.textures, 10_000_000),
      geometries: uint(b.geometries, 10_000_000),
      programs: uint(b.programs, 100_000),
      sceneObjects: uint(b.sceneObjects, 10_000_000),
      serverObjects: uint(b.serverObjects, 1_000_000),
      heapMb: uint(b.heapMb, 1_000_000),
      domNodes: uint(b.domNodes, 10_000_000),
      domCanvases: uint(b.domCanvases, 1_000_000),
      canvasPx: uint(b.canvasPx, 2_147_483_647),
      textCanvases: uint(b.textCanvases, 10_000_000),
      textCanvasPeak: uint(b.textCanvasPeak, 10_000_000),
      textCanvasesMade: uint(b.textCanvasesMade, 1_000_000_000),
      textCanvasesRetired: uint(b.textCanvasesRetired, 1_000_000_000),
      textCanvasesRevived: uint(b.textCanvasesRevived, 1_000_000_000),
      textCanvasSettledPeak: uint(b.textCanvasSettledPeak, 10_000_000),
      textCanvasLoose: uint(b.textCanvasLoose, 10_000_000),
      textCanvasLoosePeak: uint(b.textCanvasLoosePeak, 10_000_000),
      textCanvasLooseAt: match(b.textCanvasLooseAt, /^[A-Za-z0-9_#.:-]{1,40}$/),
      textCanvasLooseAtPct: uint(b.textCanvasLooseAtPct, 100),
      textCanvasCollected: uint(b.textCanvasCollected, 1_000_000_000),
      textCanvasBurst: uint(b.textCanvasBurst, 10_000_000),
      textCanvasBurstAt: match(b.textCanvasBurstAt, /^[A-Za-z0-9_#.:-]{1,40}$/),
      textCanvasPeakAt: match(b.textCanvasPeakAt, /^[A-Za-z0-9_#.:-]{1,40}$/),
      viewCanvases: uint(b.viewCanvases, 10_000_000),
      viewCanvasesMade: uint(b.viewCanvasesMade, 1_000_000_000),
      viewRenders: uint(b.viewRenders, 1_000_000_000),
      pageLagMs: uint(b.pageLagMs, SESSION_MS),
      glContexts: uint(b.glContexts, GL_CONTEXTS_MAX),
      fxEmitters: uint(b.fxEmitters, 1_000_000),
      fxScripts: uint(b.fxScripts, 1_000_000),
      fxDetached: uint(b.fxDetached, 1_000_000),
      fxIdle: uint(b.fxIdle, 1_000_000),
      fxMostOn: uint(b.fxMostOn, 1_000_000),
      fxMostOnAt: match(b.fxMostOnAt, /^[A-Za-z0-9_#.:-]{1,40}$/),
      contextLossCount: uint(b.contextLossCount, 100_000),
      landblock: match(b.landblock, /^[0-9a-f]{4}$/),
      screen: pick(b.screen, WORLD_SCREENS),
      hidden: bool(b.hidden),
      ...windowLoad(b),
    };
  }
  if (outcome === 'page_lag') {
    return {
      outcome, ...ids,
      step: pick(b.step, LAG_STEPS),
      lagMs: uint(b.lagMs, SESSION_MS), lagMaxMs: uint(b.lagMaxMs, SESSION_MS), lagForMs: uint(b.lagForMs, SESSION_MS),
      lagMsgs: uint(b.lagMsgs, 1_000_000_000),
      ...windowLoad(b),
      longHandlerMs: uint(b.longHandlerMs, SESSION_MS),
      longHandlerOp: match(b.longHandlerOp, /^[A-Za-z0-9:_]{1,26}$/),
      pageMs: uint(b.pageMs, SESSION_MS),
      sessionMs: uint(b.sessionMs, SESSION_MS),
      serverObjects: uint(b.serverObjects, 1_000_000),
      heapMb: uint(b.heapMb, 1_000_000),
      landblock: match(b.landblock, /^[0-9a-f]{4}$/),
      screen: pick(b.screen, WORLD_SCREENS),
      hidden: bool(b.hidden),
    };
  }
  if (outcome === 'world_left') {
    return {
      outcome, ...ids,
      exit: pick(b.exit, WORLD_LEFT_EXITS),
      sessionMs: uint(b.sessionMs, SESSION_MS),
      contextLost: bool(b.contextLost),
      errors: uint(b.errors, 100_000),
      ...dropFields(b),
      ...('hiddenMs' in b ? { hiddenMs: uint(b.hiddenMs, SESSION_MS) } : {}),
      ...('freezes' in b ? { freezes: uint(b.freezes, 100_000) } : {}),
      ...('frozenMs' in b ? { frozenMs: uint(b.frozenMs, SESSION_MS) } : {}),
      ...('lastBeatAgoMs' in b ? { lastBeatAgoMs: uint(b.lastBeatAgoMs, SESSION_MS) } : {}),
      ...('drainWaitMs' in b ? { drainWaitMs: uint(b.drainWaitMs, SESSION_MS) } : {}),
      // After freezes: the monitor's launch-filter reads "contextLost=true errors=1 freezes=0" in that order.
      ...contextFields(b),
      // Last: a list of up to 8 objects, after the head fields the monitor reads within its 700-character cut.
      ...contextLossesField(b),
    };
  }
  return {
    outcome, ...ids,
    exit: pick(b.exit, WORLD_EXITS),
    leftAfterMs: uint(b.leftAfterMs, MINUTE_MS),
    resumed: bool(b.resumed),
    startedHidden: bool(b.startedHidden),
    frames: uint(b.frames, MAX_FRAMES),
    worldFrames: uint(b.worldFrames, MAX_FRAMES),
    frameMedianMs: uint(b.frameMedianMs, FRAME_HIST_MAX_MS),
    frameP95Ms: uint(b.frameP95Ms, FRAME_HIST_MAX_MS),
    frameMaxMs: uint(b.frameMaxMs, MINUTE_MS),
    contextLost: bool(b.contextLost),
    // Beside contextLost: the monitor cuts a line at 700 characters, and first_minute lines run longer.
    ...contextFields(b),
    gpu: pick(b.gpu, GPU_CLASSES),
    dpr: dpr(b.dpr),
    canvasW: px100(b.canvasW),
    canvasH: px100(b.canvasH),
    renderScalePct: pct(b.renderScalePct),
    msaaOff: bool(b.msaaOff),
    drawDistanceSteps: uint(b.drawDistanceSteps, 5),
    worldDrawnMs: uint(b.worldDrawnMs, MINUTE_MS),
    screen: pick(b.screen, WORLD_SCREENS),
    unresolvedMisses: uint(b.unresolvedMisses, 1_000_000),
    firstMoveMs: uint(b.firstMoveMs, MINUTE_MS),
    firstClickMs: uint(b.firstClickMs, MINUTE_MS),
    keys: uint(b.keys, 100_000),
    modal: pick(b.modal, WORLD_MODALS),
    modalMs: uint(b.modalMs, SESSION_MS),
    errors: uint(b.errors, 100_000),
    ...dropFields(b),
    ...perfFields(b),
    ...contextLossesField(b),
  };
}
