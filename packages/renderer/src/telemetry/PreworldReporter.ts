/**
 * RELEASE.preworld-outcomes — how a player's pre-world flow ended, reported
 * to the bridge (`POST /client-preworld`, services/ws-tcp-bridge/src/
 * clientPreworld.ts → one `client_preworld` log line).
 *
 * Launch night showed sessions that closed seconds after the handshake and
 * visitors who sat on pre-world screens for an hour, with nothing saying
 * whether they were refused, broken or browsing. The page now reports:
 * login refused / connection failed (with the server's own code), the
 * character list (count only), character creation (ok, or the server's
 * CharGenVerificationResponse code), enter-world refused (CharacterError) or
 * entered (time from login), a server drop before the world, and leaving or
 * hiding the page on a pre-world screen (which screen, chargen step, time).
 *
 * RELEASE.preworld-boot-stage: while the screen is still 'boot' (main()
 * before the launcher) every event also says which boot step main() is in,
 * the download's progress (percent and KiB of the bytes announced), the DAT
 * cache verdict (cold / warm / partial / off) and the capability problems
 * found; boot_slow goes out once if boot passes BOOT_SLOW_MS, boot_failed when
 * main() throws.
 *
 * Privacy: only codes, counts, durations and fixed identifiers go out. The
 * payload is built from a closed set of fields here and re-validated field
 * by field on the bridge; no account, password, character name or typed text
 * is ever an input to this module (the login events' `acct` arrives already
 * hashed, telemetry/LoginTags.ts). The page's `trace` id is random per page
 * load and rides on the WebSocket URL, so the bridge's session_open /
 * session_close carry the same id.
 */
import { WindowCap } from './WindowCap.js';
import { boundNetDiagnostics, NET_DIAG_END_CAUSES, type ConnectionEvent } from '@ac/network';
import { isAddressLimitReason, isProxyRefusalReason, PASSWORD_MISMATCH_BOOT_REASON } from '../session/AccountBoot.js';
import { CharacterError, CharacterGenerationVerificationResponse, characterCreateErrorToken } from '@ac/shared';
import type { ChargenResumeToken } from '../session/ChargenResume.js';
import type { ResumeHoldPhase } from '../session/ResumeRunner.js';
import { TelemetryOutbox, defaultTelemetrySend, markPageLeaving, type TelemetrySend } from './TelemetryOutbox.js';
import type { LoginRetryKind } from '../session/ProvenLoginRetry.js';
import type { AfterRefusal } from '../session/LoginRefusalMemory.js';
import type { LoginHolderTelemetry } from '../session/LoginHolder.js';
import { VISIT_SOURCE_PATTERN } from './VisitSource.js';
import { ACCOUNT_TAG_PATTERN, BROWSER_ID_PATTERN, wireTabId } from './LoginTags.js';
import { type BootNetSummary, boundBootNet } from '../dat/streaming/BootNetTiming.js';

export type PreworldOutcome =
  | 'login_refused' | 'connect_failed' | 'char_list' | 'char_error' | 'chargen_ok' | 'chargen_refused'
  | 'chargen_sent' | 'chargen_blocked'
  | 'enter_refused' | 'enter_ok' | 'dropped' | 'page_hidden' | 'page_left' | 'page_reload' | 'boot_slow' | 'boot_failed'
  | 'enter_retry' | 'left_for_launcher' | 'resume_ended' | 'login_retry' | 'handover' | 'boot_done' | 'enter_held' | 'login_held'
  | 'resume_held' | 'webgl_wait';

/**
 * A draining bridge's session moving to the new deployment (session/DrainHandover.ts): why
 * ('safe': the page found a safe moment; 'last_chance': it found none and moved anyway shortly before
 * the drain's cap, with what was in the way in `blockers`; 'hard_cut': the cap closed the session first; 'dropped': the connection ended well before it, for its own reasons)
 * and how ('adopt': the new bridge took the session's socket over; 'relogin': the resume logged
 * back in). The bridge accepts exactly these (clientPreworld.ts HANDOVER_REASONS / _PATHS).
 */
export type HandoverReason = 'safe' | 'last_chance' | 'hard_cut' | 'dropped';
export type HandoverPath = 'adopt' | 'relogin';

/**
 * BUG.resume-silent-launcher — why the page went back to the launcher
 * (left_for_launcher's token): the char-select World box, Exit Game (char
 * select's EXIT epilogue or Options → Exit Game before the world), Exit Game's
 * logoff from the world completing, or OK on a refused login / failed
 * connection's dialog, or (BUG.old-tab-quit-steals-account) Quit Game on the
 * Disconnected screen after the server or another login ended the account's
 * session ('account_ended'). Every return to the server select now says which.
 */
export const LAUNCHER_LEAVE_REASONS = ['world_box', 'exit_game', 'exit_logoff', 'refused', 'account_ended'] as const;
export type LauncherLeaveReason = typeof LAUNCHER_LEAVE_REASONS[number];

/**
 * Why FINISH sent no CharacterCreate (chargen_blocked's token): the no-name /
 * banned-name / unspent-credit dialogs, a request still pending, the host
 * having nothing to send on, an exception building it, or the character
 * already created and entering the world (BUG.chargen-double-create).
 */
export const CHARGEN_BLOCK_REASONS = ['no_name', 'name_banned', 'credit_warning', 'pending', 'not_sent', 'exception', 'entering_world'] as const;
export type ChargenBlockReason = typeof CHARGEN_BLOCK_REASONS[number];

export type PreworldScreen =
  | 'boot' | 'ai-connect' | 'server-select' | 'connecting' | 'resuming' | 'char-select' | 'chargen' | 'portal-space' | 'disconnected' | 'world';

/**
 * Why the page reloaded itself (page_reload's token): a world of another era
 * was picked on the launcher (switchEraFor), a new build arrived
 * (UpdateWatcher), the epilogue's Device::Done relaunched, or the player
 * pressed Reload on the lost-graphics notice (ui/ContextLostNotice.ts). A deliberate
 * reload is never a walk-away, so it sends page_reload instead of page_left.
 */
export const RELOAD_REASONS = ['era_switch', 'update', 'epilogue', 'context_lost'] as const;
export type ReloadReason = typeof RELOAD_REASONS[number];

/** What main.ts knows when it names the screen (preworldScreenFor). */
export interface PreworldScreenState {
  gameStarted: boolean;
  /** The Disconnected screen is up. */
  disconnected: boolean;
  /** The launcher (server select) is showing. */
  launcherActive: boolean;
  /** The launcher closed on a world of another era: its DATs are being checked / the reload is under way. */
  eraSwitchPending: boolean;
  /**
   * This page only pairs an AI app (?connect=, showConnectClaude): nothing logs in on it. It read "connecting", so a
   * pairing looked like a login left waiting for 95 s (production, 2026-12-25).
   */
  aiConnectPage?: boolean;
  /** GameUI's current screen ('character-select' is its default before any list arrives). */
  uiScreen: string | null;
  /** The portal-space tunnel hides the world. */
  portalSpace: boolean;
  /** This session's character list arrived (PreworldReporter.characterListReceived). */
  charListReceived: boolean;
  /**
   * GameUI's connecting screen is up (showConnectingScreen: Please Wait over
   * an empty select screen). Its uiScreen is 'character-select', and between
   * a drop and the next connect the last session's list still counts, so
   * this alone keeps it from reading as char select.
   */
  connectingScreen?: boolean;
  /**
   * The automatic resume after an in-world drop is under way
   * (SessionLifecycle.resumingAfterDrop): the connecting screen with the
   * reconnecting notice, not a first connect.
   */
  resuming?: boolean;
}

/**
 * The pre-world screen the player is actually on. Character select and
 * chargen count only once this session's character list arrived: before
 * that GameUI's screen is its 'character-select' default while the page is
 * still connecting (a wrong password used to read screen="char-select"),
 * and never while the connecting screen is up (a drop's resume and the
 * Disconnected screen's relaunch show it while the last list still counts).
 * The connecting screen of the automatic resume after an in-world drop is
 * 'resuming': production (2026-10-14, AC1999) had a page_left on
 * "connecting" from a player who had been in the world for eleven minutes.
 * An era switch leaves from the server select, not char select.
 */
export function preworldScreenFor(s: PreworldScreenState): PreworldScreen {
  if (s.gameStarted) return 'world';
  if (s.disconnected) return 'disconnected';
  if (s.aiConnectPage) return 'ai-connect';
  if (s.launcherActive || s.eraSwitchPending) return 'server-select';
  if (s.charListReceived && !s.connectingScreen) {
    if (s.uiScreen === 'character-create') return 'chargen';
    if (s.uiScreen === 'character-select' && !s.portalSpace) return 'char-select';
  }
  if (s.portalSpace) return 'portal-space';
  return s.resuming ? 'resuming' : 'connecting';
}

/** The chargen wizard's pages (CharacterCreate.ts CreateStep, in order). */
export const CHARGEN_STEP_NAMES = ['heritage', 'profession', 'skills', 'appearance', 'town', 'summary'] as const;
export type ChargenStepName = typeof CHARGEN_STEP_NAMES[number];

/**
 * RELEASE.preworld-boot-stage — where main() is while the screen is 'boot'
 * (before the launcher), in boot order. A closed list: main.ts sets each one
 * as it reaches that await.
 *  - capability: the browser capability probe.
 *  - capability_prompt: the "Before you continue" screen (soft problems) waits for a click;
 *    a hard problem's screen never resolves.
 *  - era: which era's DATs this load uses (planEraDats: hosted-file probes).
 *  - patch_check: the cache interrogation (HEAD requests; the ranged splash wait).
 *  - patch_download: the streamed set's boot (pointer, boot/local/skeleton packs, pre-world art)
 *    and every whole-DAT load (portal, world portal, cell, language, highres).
 *  - world_cache: a warm profile's streamed set loading its world + terrain packs and the UI
 *    art from the object cache before open() resolves (StreamingDats onWorldCache), once no
 *    set is still downloading (streamedBootStage). The patch meter already reads 100 here.
 *  - side_tables: the weenie side-table JSON fetches.
 *  - dat_parse: the DAT tables (MasterProperty, StringTables, SpellTable, …).
 *  - patch_restore: (within dat_parse; an AC1999 era-switch resume) the server's stored DAT
 *    patch files read back from the browser cache, then dat_parse again.
 *  - renderer_init: the scene, WebGL renderer and keymaps.
 *  - world_init: terrain materials, sky and the world systems' setup.
 *  - sky_art: (within world_init; a warm streamed world) the sky objects' art fetched
 *    before the world builds, then world_init again.
 *  - bridge_probe: waiting for the bridge health probe (bounded by its timeout).
 *  - ui_init: building the game UI, up to the launcher.
 */
export const BOOT_STAGES = [
  'capability', 'capability_prompt', 'era', 'patch_check', 'patch_download', 'world_cache', 'side_tables', 'dat_parse',
  'patch_restore', 'renderer_init', 'world_init', 'sky_art', 'bridge_probe', 'ui_init',
] as const;
export type BootStage = typeof BOOT_STAGES[number];

/** Where one streamed set's boot (main.ts bootStreamedDats) is. */
export type StreamBootPhase = 'download' | 'world_cache' | 'done';

/**
 * The boot stage while streamed sets boot (an era's world set boots beside
 * its interface set): patch_download while any set still downloads, then
 * world_cache while any set loads its world from the object cache, and
 * patch_download again once every set is in (whole DATs may still follow).
 */
export function streamedBootStage(phases: Iterable<StreamBootPhase>): 'patch_download' | 'world_cache' {
  let cacheWait = false;
  for (const p of phases) {
    if (p === 'download') return 'patch_download';
    if (p === 'world_cache') cacheWait = true;
  }
  return cacheWait ? 'world_cache' : 'patch_download';
}

/** The streamed set scopes (StreamingDats StreamScope). */
export const BOOT_STREAM_SCOPES = ['all', 'interface', 'world'] as const;
/** Bounds on a set's boot report: 16 GiB, 10 M objects, one day. */
export const BOOT_STREAM_MAX_BYTES = 16 * 1024 * 1024 * 1024;
export const BOOT_STREAM_MAX_OBJECTS = 10_000_000;
export const BOOT_STREAM_MAX_MS = 24 * 3600_000;

/**
 * One streamed set's open (StreamingDats.bootReport): how long open() took
 * (ms), how much of it was the warm-cache world wait (worldCacheMs, 0 when
 * the world was not cached), and what came from the object cache vs the network.
 */
export interface BootStreamReport {
  scope: typeof BOOT_STREAM_SCOPES[number];
  ms: number;
  worldCacheMs: number;
  worldCached: boolean;
  netBytes: number;
  cacheBytes: number;
  cacheObjects: number;
  /** Where `ms` went (StreamingDats StreamBootPhases), when the set reported it. */
  phases?: BootStreamPhases;
  /** OBS.cold-art-network: the boot downloads' network summary (BootNetTiming), only when some went to the network. */
  net?: BootNetSummary;
}

/**
 * PERF.warm-boot-slow-breakdown — the phase breakdown's fields (StreamingDats
 * StreamBootPhases; the bridge's clientPreworld BOOT_STREAM_PHASE_KEYS is the
 * same list). Every one is a non-negative integer: ms, bytes or a count.
 */
export const BOOT_STREAM_PHASE_KEYS = [
  'pointerMs', 'pointerTries', 'pointerBytes', 'dirMs', 'manifestMs', 'packsMs', 'splashMs', 'layoutMs', 'artMs', 'artFiles',
  'hasMs', 'cacheReadMs', 'cacheReadMaxMs', 'cacheMisses', 'inflateMs', 'retries', 'failures', 'rcvBytes', 'lagMs', 'lagMaxMs', 'hiddenMs',
  'hedges', 'hedgeWins', 'prerenderMs', 'splitMs', 'hasTimeouts', 'bypassReads', 'cacheBypassed',
] as const;
export type BootStreamPhases = Partial<Record<typeof BOOT_STREAM_PHASE_KEYS[number], number>>;

/** A report's phases, bounded: known keys with finite numbers only (null when none). */
export function boundBootStreamPhases(v: unknown): BootStreamPhases | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const src = v as Record<string, unknown>;
  const out: BootStreamPhases = {};
  for (const k of BOOT_STREAM_PHASE_KEYS) {
    const n = src[k];
    if (typeof n === 'number' && Number.isFinite(n)) out[k] = boundInt(n, BOOT_STREAM_MAX_BYTES);
  }
  return Object.keys(out).length ? out : null;
}

function boundInt(v: unknown, max: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.round(v))) : 0;
}

/** A set's bootReport as the wire's BootStreamReport (null for an unknown scope). */
export function boundBootStreamReport(scope: string, r: { ms?: unknown; worldCacheMs?: unknown; worldCached?: unknown; netBytes?: unknown; cacheBytes?: unknown; cacheObjects?: unknown; phases?: unknown; net?: unknown }): BootStreamReport | null {
  const sc = BOOT_STREAM_SCOPES.find((s) => s === scope);
  if (!sc) return null;
  const phases = boundBootStreamPhases(r.phases);
  const net = boundBootNet(r.net);
  return {
    scope: sc,
    ms: boundInt(r.ms, BOOT_STREAM_MAX_MS),
    worldCacheMs: boundInt(r.worldCacheMs, BOOT_STREAM_MAX_MS),
    worldCached: r.worldCached === true,
    netBytes: boundInt(r.netBytes, BOOT_STREAM_MAX_BYTES),
    cacheBytes: boundInt(r.cacheBytes, BOOT_STREAM_MAX_BYTES),
    cacheObjects: boundInt(r.cacheObjects, BOOT_STREAM_MAX_OBJECTS),
    ...(phases ? { phases } : {}),
    ...(net ? { net } : {}),
  };
}

/**
 * OBS.boot-stall-open-step — the steps a boot load can be waiting in (the
 * bridge's clientPreworld BOOT_STREAM_STEPS is the same list). A streamed
 * set's open, in order (StreamingDats STREAM_OPEN_STEPS): DatStore.open's
 * pointer / manifest / packs, then the split-pack check, the pre-world art,
 * the warm-profile check and the warm world wait. A whole DAT (named by its
 * role): 'probe', the era's hosted-file HEAD (stage era), and 'download', its
 * load (cache or network; stage patch_download).
 */
export const BOOT_STREAM_STEPS = ['pointer', 'manifest', 'packs', 'split', 'art', 'has', 'world_cache', 'probe', 'download'] as const;
/**
 * What a streamOpen entry names: a streamed set's scope, or a whole DAT's role
 * (era/EraProfiles DAT_ROLES). The bridge's BOOT_OPEN_SCOPES is the same list.
 */
export const BOOT_OPEN_SCOPES = [...BOOT_STREAM_SCOPES, 'portal', 'worldPortal', 'cell', 'local', 'highres'] as const;
export type BootStreamStep = typeof BOOT_STREAM_STEPS[number];
/** Pointer attempts a report may claim (DatStore retries 3 times: 4 attempts). */
export const BOOT_STREAM_MAX_TRIES = 100;

/**
 * A boot load that has not finished yet: a streamed set (the step it is in,
 * ms since its boot began, the pointer attempts started so far: 1 while the
 * first is in flight) or a whole DAT's probe or load (pointerTries 0).
 * Numbers and closed names only: no URL, host or set name.
 */
export interface BootStreamOpen {
  scope: typeof BOOT_OPEN_SCOPES[number];
  step: BootStreamStep;
  ms: number;
  pointerTries: number;
}

/**
 * The browser DAT cache's verdict for this boot: warm (nothing came over the
 * network), cold (everything did), partial (some), off (no OPFS storage:
 * every load is cold). Null until the patch knows.
 */
export const BOOT_CACHE_STATES = ['cold', 'warm', 'partial', 'off'] as const;
export type BootCacheState = typeof BOOT_CACHE_STATES[number];

/**
 * The cache verdict from what this boot's loads reported: `fromNetwork` /
 * `fromCache` are any measure (files, bytes) of what each source served; only
 * whether each is zero matters. No OPFS storage is 'off'; nothing known yet is null.
 */
export function bootCacheVerdict(o: { storage: boolean; fromNetwork: number; fromCache: number }): BootCacheState | null {
  if (!o.storage) return 'off';
  const net = o.fromNetwork > 0;
  const cached = o.fromCache > 0;
  if (!net && !cached) return null;
  return net ? (cached ? 'partial' : 'cold') : 'warm';
}

/** Boot/Capability.ts CapabilityProblem ids. */
export const CAPABILITY_ISSUES = ['webgl2', 'websocket', 'memory', 'pointer', 'software_gpu'] as const;
export type CapabilityIssue = typeof CAPABILITY_ISSUES[number];

/**
 * OBS.boot-page-left-progress — the boot-screen outcomes that say whether the page was ever
 * seen (PreworldEvent shownMs / prerendered): each one is read as a visitor's boot only if it was.
 */
/** UX.slow-server-waiting-line — what the reporter reads of the line (session/SlowServerLine.ts SlowServerLineReport). */
export interface SlowLineRead { kind: 'answer' | 'elsewhere' | 'list'; shownMs: number; showing: boolean }

/** UX.slow-server-waiting-line — the outcomes that carry slowLine / slowLineShownMs (the bridge's SLOW_LINE_OUTCOMES). */
export const SLOW_LINE_OUTCOMES: ReadonlySet<PreworldOutcome> = new Set<PreworldOutcome>(['page_left', 'page_hidden', 'char_list', 'login_refused', 'connect_failed', 'dropped']);

export const SHOWN_OUTCOMES: ReadonlySet<PreworldOutcome> = new Set<PreworldOutcome>(['page_left', 'page_hidden', 'boot_slow', 'boot_failed']);

/** A boot still on screen 'boot' this long after the reporter started sends one boot_slow. */
export const BOOT_SLOW_MS = 20_000;

/** The patch meter's events (ui/PatchScreen.ts PatchEvent), as far as boot progress reads them. */
export type BootPatchEvent = { kind: 'begin'; expected: number } | { kind: 'downloaded'; bytes: number } | { kind: 'end' } | { kind: string };

/** Exactly what goes on the wire: no other field exists. */
/** HeritageGroup's highest value (OlthoiAcid = 13; ACE HeritageGroup.cs): the bound on a reported heritage. */
export const MAX_HERITAGE = 13;

export interface PreworldEvent {
  outcome: PreworldOutcome;
  era: string;
  server: string | null;
  trace: string;
  build: string;
  screen: PreworldScreen;
  step: ChargenStepName | null;
  code: number | null;
  table: number | null;
  token: string | null;
  count: number | null;
  pageMs: number;
  screenMs: number;
  /**
   * Since this connect attempt's socket opened and its login request went out
   * (loginStarted). Null when the attempt's socket never opened (a
   * CantSocket): connectAttempt clears the previous session's mark, so a
   * failed reconnect never reports time since an older login.
   */
  sinceLoginMs: number | null;
  sinceEnterMs: number | null;
  /**
   * UX.slow-server-waiting-line — SLOW_LINE_OUTCOMES only, when this connect
   * attempt's "waiting for the server" line showed under Please Wait
   * (session/SlowServerLine.ts): which wording ('answer': the login had no
   * answer yet; 'elsewhere': the same past 12 s, the line naming the account
   * online elsewhere; 'list': answered, the character list late) and how long it
   * had shown (ms; on char_list / login_refused / connect_failed / dropped,
   * how long it showed before the attempt ended). Absent when it never showed.
   */
  slowLine?: 'answer' | 'elsewhere' | 'list';
  slowLineShownMs?: number;
  /** RELEASE.preworld-boot-stage — set only while the screen is 'boot' (else null). */
  stage: BootStage | null;
  /**
   * Download percent (0–100) over the bytes the patch announced plus what a
   * streamed set added after its Begin (bootPatchGrew); null before any Begin.
   * Equals the meter's percent except while a warm set's pre-world art loads
   * from the object cache (the meter's Begin grows only by downloaded art).
   */
  progress: number | null;
  /** Bytes downloaded / announced (with bootPatchGrew's), in KiB (null before the patch announced a total). */
  doneKB: number | null;
  totalKB: number | null;
  cache: BootCacheState | null;
  /** Capability problems the probe found (null when none). */
  caps: CapabilityIssue[] | null;
  /**
   * OBS.boot-page-left-progress — page_left / page_hidden / boot_slow / boot_failed on
   * the 'boot' screen only: how long the page has been on screen in all (visible and not
   * a prerender), in ms. 0 on a page nobody ever saw: a prerender discarded unopened
   * (with `prerendered`), or a tab opened in the background and closed unseen. Close to
   * pageMs: a visitor who watched the boot. Absent elsewhere.
   */
  shownMs?: number;
  /** OBS.boot-page-left-progress — with shownMs: the page started as a prerender (document.prerendering). Absent otherwise. */
  prerendered?: true;
  /** OBS.visit-source — the visit's source token (VisitSource.ts), on the page's first report only. */
  src?: string;
  /** UX.launcher-simple-select — the launcher A/B token (launcherViewTest.ts), on every report once the launcher has drawn it. */
  lv?: 'short' | 'full' | 'short-all';
  /**
   * OBS.dm-stall-diagnostics — 'dropped', when the session went silent or its
   * socket closed: the connection's NetDiagnostics, bounded (@ac/network
   * boundNetDiagnostics).
   *
   * OBS.preworld-page-left-net — and on the waits the page or the player gave
   * up on while this attempt's socket was open (since loginStarted):
   * page_left / page_hidden, connect_failed and the netError login_refused
   * (a login the server never answered, or answered with silence),
   * chargen_refused 'timeout' and enter_refused 'timeout'. Whether the
   * awaited reply sat in our reorder buffer behind a gap (rxHeld /
   * rxMissing) or never came (rxAgoMs, rxOpcode). Absent otherwise (a
   * launcher-only page, a socket that never opened).
   */
  net?: NonNullable<ReturnType<typeof boundNetDiagnostics>>;
  /**
   * Each streamed set's open (BootStreamReport), once it resolved: on events
   * sent from the boot screen, on boot_done and on the page's first char_list.
   * Absent otherwise.
   */
  stream?: BootStreamReport[];
  /**
   * OBS.boot-stall-open-step — each streamed set whose open has not resolved
   * (BootStreamOpen), on the same events as `stream`: where a boot that never
   * finished was waiting. Absent once every set that began has resolved.
   */
  streamOpen?: BootStreamOpen[];
  /**
   * BUG.chargen-olthoi-pending — chargen_ok / chargen_refused only: the
   * heritage the CharacterCreate asked for (HeritageGroup 1–13), so an
   * Olthoi refused by olthoi_play_disabled (code 2) shows as such. Absent
   * otherwise, or when not a known heritage.
   */
  heritage?: number;
  /** 'handover' only: from the handover's start (or the drop) to back in the world, why and how. */
  handoverMs?: number;
  reason?: HandoverReason;
  path?: HandoverPath;
  /** 'handover' only: a running macro held this long for the move (DrainHandover.noteYield); absent: none held. */
  yieldedMs?: number;
  /** 'handover' with reason 'last_chance' / 'hard_cut' / 'dropped': what kept it from a safe moment (DrainHandover HandoverBlocker). */
  blockers?: readonly string[];
  /** BUG.sleep-darkwake-resume-loop — 'resume_held' with token 'released' (OBS.resume-offline-wait: also 'back_online' / 'offline_grace') only: how long the resume was held. BUG.webgl-crash-block-wait — 'webgl_wait': how long the boot waited out a graphics-crash block. */
  heldMs?: number;
  /**
   * UX.gdle-first-login-retry — 'login_retry' only: why the page retried
   * ('proven': these credentials got in earlier on the page; 'first_time': a
   * first-time login on a GDLE world; 'case_verbatim': BUG.login-credential-case,
   * a lowercased password was refused and the page tried it as typed;
   * 'case_lower': UX.login-case-remember, the remembered as-typed form was
   * refused and the page tried it lowercased; 'server_crash_race':
   * BUG.ace-login-resend-race, the connection's own fresh login after ACE's
   * resent-login race, `code` the CharacterError; 'open_failed':
   * UX.first-open-retry, no refusal: the login's socket failed before it
   * opened, with openMs / hidden as on connect_failed). A
   * retry followed by the trace's char_list is a login the retry rescued.
   */
  retry?: LoginRetryKind;
  /**
   * OBS.login-after-refusal — 'char_list' only, when a login to the same
   * world was refused earlier on this page within 10 min
   * (session/LoginRefusalMemory.ts): whether this login used the same
   * account / password (as typed) as the latest refused one, how long after
   * it, and how many refused attempts there were. Absent otherwise.
   */
  afterRefusal?: AfterRefusal;
  /**
   * BUG.held-account-logon-failed — 'login_refused' / 'login_retry' only: a
   * tab of this browser answered that it holds this login's world + account
   * (session/LoginHolder.ts). Absent otherwise.
   */
  heldByTab?: true;
  /**
   * OBS.login-refusal-identity — 'login_refused' / 'login_retry' / 'char_list'
   * / 'login_held' only (telemetry/LoginTags.ts): `acct` an 8-hex salted
   * SHA-256 tag of this login's world + case-folded account (never the
   * account, nothing from the password), `bid` this browser profile's random
   * id (absent without localStorage), `tab` this page's AccountTabGuard id.
   * Each absent when unknown.
   */
  acct?: string;
  bid?: string;
  tab?: string;
  /**
   * OBS.login-refusal-identity — 'login_refused' / 'login_retry' of an
   * account-in-use or "Client logon failed" refusal only
   * (LoginHolderWait.telemetryFor): whether this connect cycle asked the
   * browser's other tabs who holds the account, how many did (holders), how
   * many tabs answered at all (tabs; a lower bound, older builds never ack)
   * and how many hold it with a closed session (holdersClosed). The counts
   * only with holderQuery 'ran'.
   */
  holderQuery?: 'ran' | 'skipped' | 'no_channel';
  holders?: number;
  tabs?: number;
  holdersClosed?: number;
  /**
   * BUG.resume-hung-socket — 'connect_failed' only: the network was out
   * ('open_timeout': the socket never answered within WS_OPEN_TIMEOUT_MS;
   * 'offline': navigator.onLine was false; 'open_failed', BUG.resume-outage-fast-fail:
   * the socket failed on its own before it ever opened, ConnectionEvent.openFailed).
   * Absent on any other client-side failure (a login that timed out).
   */
  why?: 'open_timeout' | 'offline' | 'open_failed';
  /**
   * OBS.upgrade-aborted — 'connect_failed' (and 'login_retry' retry 'open_failed') only: ms from the socket's creation
   * to its failure (ConnectionEvent.openMs), and whether the page was hidden
   * when it failed (2026-11-10: two hidden-tab resumes whose opens failed).
   * BUG.sleep-close-before-linkcheck — 'dropped' carries `hidden` too: whether
   * the page was hidden when the session ended (a sleep drop's resume waits for it).
   */
  openMs?: number;
  hidden?: boolean;
  /**
   * OBS.drop-during-logout — 'dropped' only, present (true) only when the player had asked to log
   * out of the world and CharacterLogOff had not come back. UX.logout-drop-resume: a logout to
   * character select then resumes there (resume_ended logout_restored); Exit Game's logout to the
   * launcher shows the Disconnected screen.
   */
  loggingOut?: true;
}

export interface PreworldReporterOptions {
  /** Full POST URL, or null to report nothing (no bridge configured). */
  endpoint: string | null;
  build: string;
  /** The era id (EraProfile.id). */
  era: () => string;
  /** The launcher world id (Servers.xml id), or null for a custom / local world. */
  server: () => string | null;
  screen: () => PreworldScreen;
  /** The chargen page while the screen is 'chargen'. */
  chargenStep?: () => ChargenStepName | null;
  now?: () => number;
  /**
   * Whether the page is a prerender nobody is looking at yet (default document.prerendering).
   * PERF.cache-read-slower-than-network: Chrome holds OPFS until the page is shown, so a
   * prerendered boot sits on 'boot' for as long as the player has not opened it. boot_slow
   * counts BOOT_SLOW_MS from when the page was shown.
   */
  prerendering?: () => boolean;
  /** Whether the page is hidden now (default document.visibilityState === 'hidden'); on connect_failed. */
  hidden?: () => boolean;
  /** A random id for this page load; generated when absent. */
  trace?: string;
  /**
   * Transport; defaults to fetch keepalive (visible or hidden), sendBeacon
   * only while the page unloads (TelemetryOutbox.defaultTelemetrySend). A
   * returned promise that rejects keeps the event in the outbox to go again.
   */
  send?: TelemetrySend;
  /**
   * OBS.login-after-refusal — told of every refused login attempt
   * (login_refused, and login_retry except the case and open_failed retries, whether or not
   * the event goes out), and asked on each char_list for its afterRefusal.
   */
  loginRefusals?: LoginRefusalSink;
  /** OBS.login-refusal-identity — this browser profile's id (LoginTags.browserId), null when storage failed. */
  browserId?: string | null;
  /**
   * OBS.visit-source — where the visit came from (telemetry/VisitSource.ts visitSource: a host
   * name, 'direct', 'internal' or 'other'). Sent on the page's first report only; absent: never sent.
   */
  source?: string | null;
}

/** The outcomes that carry acct / bid / tab (OBS.login-refusal-identity). */
const IDENTITY_OUTCOMES: ReadonlySet<PreworldOutcome> = new Set(['login_retry', 'login_refused', 'char_list', 'login_held']);
/** The bound on holders / tabs counts (BroadcastChannel tabs of one browser). */
export const MAX_HOLDER_TABS = 64;

/** The holder-query fields a login_refused / login_retry carries, bounded (none without holderQuery). */
function holderFields(opts: LoginHolderTelemetry): Partial<Pick<PreworldEvent, 'holderQuery' | 'holders' | 'tabs' | 'holdersClosed'>> {
  const q = opts.holderQuery;
  if (q !== 'ran' && q !== 'skipped' && q !== 'no_channel') return {};
  if (q !== 'ran') return { holderQuery: q };
  const n = (v: unknown): number => boundInt(v, MAX_HOLDER_TABS);
  return { holderQuery: q, holders: n(opts.holders), tabs: n(opts.tabs), holdersClosed: n(opts.holdersClosed) };
}

/** What the reporter needs from session/LoginRefusalMemory. */
export interface LoginRefusalSink {
  refused(): void;
  accepted(): AfterRefusal | null;
}

/** A page sends at most this many events in any six hours (WindowCap; the bridge also caps each address). */
export const MAX_PREWORLD_EVENTS = 40;
/** Handovers have their own budget: a tab left open for days meets a deploy every hour or two. */
export const MAX_HANDOVER_EVENTS = 60;

/**
 * Tell `onAttempt` whenever `conn.connect` starts a connect attempt, so every
 * path that connects (each call site in main.ts, and any later one) resets
 * the reporter's per-session state before the attempt can fail. Returns `conn`.
 */
export function reportConnectAttempts<C extends { connect(account: string, password: string): void }>(
  conn: C, onAttempt: (account: string, password: string) => void,
): C {
  const connect = conn.connect.bind(conn);
  conn.connect = (account: string, password: string): void => {
    try { onAttempt(account, password); } catch { /* reporting must never throw */ }
    connect(account, password);
  };
  return conn;
}

const PRE_WORLD = new Set<PreworldScreen>(['boot', 'ai-connect', 'server-select', 'connecting', 'resuming', 'char-select', 'chargen', 'portal-space', 'disconnected']);

function randomTrace(): string {
  const bytes = new Uint8Array(8);
  // Every browser that runs the client has Web Crypto; without it the trace
  // only needs to tell this page's lines apart, so the clock serves.
  try { crypto.getRandomValues(bytes); } catch {
    let t = Date.now() * 1000 + Math.floor((typeof performance !== 'undefined' ? performance.now() : 0) * 1000);
    for (let i = 0; i < 8; i++) { bytes[i] = t & 0xff; t = Math.floor(t / 256); }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The reporter's name for a CharacterCreate CreateStep value (null when out of range). */
export function chargenStepName(step: number): ChargenStepName | null {
  return CHARGEN_STEP_NAMES[step] ?? null;
}

/** A code-shaped token (ID_NetError_CantSocket, CharacterError names); anything else is dropped. */
/** Client-side NetErrors that report the server refusing the login (see connectionError). */
const SERVER_REFUSAL_NET_ERRORS: ReadonlySet<string> = new Set([
  'ID_ConnectionError_NetVersionMismatch',
  'ID_ConnectionError_ServerClosedConnection',
]);

function safeToken(t: string | null | undefined): string | null {
  return t && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(t) ? t : null;
}

/**
 * A boot reason (AccountBoot 0xF7DC's String16L) as a closed token: the
 * strings the servers actually send, each its own token, never the text
 * itself (an admin's free-text reason could name anyone).
 *  - ACE AuthenticationHandler.cs:174 (ClassicACE :217) wrong password.
 *  - ACE AuthenticationHandler.cs:114 / CharacterHandler.cs:139, ClassicACE :189 client version.
 *  - ACE / ClassicACE DDDHandler.cs dat_newer_warning_msg / dat_older_warning_msg (defaults
 *    "Your DAT files are newer than expected" / "Your DAT files are incomplete", PropertyManager.cs:677-678).
 *  - ClassicACE's dat_older_warning_msg under its Infiltration / CustomDM rulesets ("The location you
 *    are attempting to enter is not present in your data files", PropertyManager.cs) as
 *    boot_dat_location_missing: a world on its own custom DATs (Dark Destiny, 2026-11-03: boot_other before).
 *  - ACE PlayerManager.cs:818 world closed; :140 forced log off by system (a second login of an in-world character).
 *  - ACE DeveloperCommands.cs:2470 forced log off by an admin; SentinelCommands.cs:333 boot " - <reason>" (or none).
 *  - ClassicACE AuthenticationHandler.cs:265 VPN / proxy refused, and any other
 *    reason naming a VPN or proxy (JawnTide, 2026-10-29: boot_other before), as
 *    boot_vpn_blocked; a per-address (IP) limit as boot_address_limit.
 *  - GDLE / AC1999 CNetwork::KickClient (Network.cpp): an empty reason (u32 0).
 */
export const BOOT_REASON_TOKENS = [
  'boot_no_reason', 'boot_password_mismatch', 'boot_client_version', 'boot_dat_newer', 'boot_dat_incomplete',
  'boot_dat_location_missing', 'boot_world_closed', 'boot_forced_logoff_system', 'boot_forced_logoff_admin',
  'boot_vpn_blocked', 'boot_address_limit', 'boot_admin', 'boot_other',
] as const;
export type BootReasonToken = typeof BOOT_REASON_TOKENS[number];
export function bootReasonToken(reason: string | null | undefined): BootReasonToken {
  const r = reason ?? '';
  if (r === '') return 'boot_no_reason';
  if (r === PASSWORD_MISMATCH_BOOT_REASON) return 'boot_password_mismatch';
  if (r.startsWith(' because your client is not the correct version') || r.startsWith(' because you are not running the correct executable file version')) return 'boot_client_version';
  if (r.startsWith(' because ') && r.includes('DAT files are newer')) return 'boot_dat_newer';
  if (r.startsWith(' because ') && r.includes('DAT files are incomplete')) return 'boot_dat_incomplete';
  if (r.startsWith(' because ') && /location you are attempting to enter is not present in your data files/i.test(r)) return 'boot_dat_location_missing';
  if (r === ' because the world is now closed') return 'boot_world_closed';
  if (r === ' because the character was forced to log off by system') return 'boot_forced_logoff_system';
  if (r === ' because the character was forced to log off by an admin') return 'boot_forced_logoff_admin';
  if (isProxyRefusalReason(r)) return 'boot_vpn_blocked';
  if (isAddressLimitReason(r)) return 'boot_address_limit';
  if (r.startsWith(' - ')) return 'boot_admin';
  return 'boot_other';
}

/** The launcher world id in a bridge connect URL (`?server=`), or null. */
export function serverIdFromUrl(url: string): string | null {
  try {
    const id = new URL(url).searchParams.get('server');
    return id && /^[A-Za-z0-9._-]{1,64}$/.test(id) ? id : null;
  } catch { return null; }
}

/** The `server` token for a login through a custom bridge (no ?server= on our bridge to name it). */
export const CUSTOM_BRIDGE_SERVER = 'custom-bridge';

/**
 * The `server` field for a pre-world event: the multi-mode bridge's
 * `?server=<id>`, or `custom-bridge` for a launcher Custom… world (its
 * address is something the player typed, so never logged). A connect_failed
 * with no server at all left a 1999 → custom-bridge failure (2026-10-13)
 * looking like a broken era-switch login to a listed world.
 */
export function preworldServerFor(connectUrl: string, world: { kind: string } | null): string | null {
  return serverIdFromUrl(connectUrl) ?? (world?.kind === 'custom' ? CUSTOM_BRIDGE_SERVER : null);
}

export class PreworldReporter {
  readonly trace: string;
  private readonly now: () => number;
  private readonly outbox: TelemetryOutbox;
  private readonly startedAt: number;
  private readonly cap = new WindowCap(MAX_PREWORLD_EVENTS);
  private loginAt: number | null = null;
  private enterAt: number | null = null;
  private charListSeen = false;
  /** enter_retry went out for the current enter request. */
  private enterRetrySent = false;
  /** The chargen_blocked reasons already reported this page. */
  private readonly chargenBlockSeen = new Set<string>();
  private screenKey = '';
  private screenSince: number;
  private readonly hiddenOn = new Set<string>();
  private left = false;
  /** The screen when the page began to unload (pageUnloading): every later sample reads it. */
  private unloadSample: { screen: PreworldScreen; step: ChargenStepName | null } | null = null;
  private stage: BootStage = 'capability';
  private patchTotal = -1;
  private patchDone = 0;
  /**
   * Bytes a streamed set added to its own total after its one Begin (the
   * pre-world art, StreamingDats.openStreamingDats): the meter's Begin never
   * carries them, but its Downloaded events do, so the reporter's total adds them.
   */
  private patchGrown = 0;
  private cache: BootCacheState | null = null;
  private caps: CapabilityIssue[] = [];
  private bootSlowSent = false;
  private bootDoneSent = false;
  /** When the boot's slow clock started: the page's start, or its activation when it was a prerender. */
  private bootClockFrom: number;
  private streamReportedOnCharList = false;
  private readonly streams = new Map<string, BootStreamReport>();
  /** OBS.boot-stall-open-step — sets still opening: their step, when their boot began, pointer attempts. */
  private readonly streamsOpen = new Map<string, { step: BootStreamStep; since: number; tries: number }>();
  private readonly handoverCap = new WindowCap(MAX_HANDOVER_EVENTS);
  /** OBS.login-refusal-identity — this connect attempt's account tag, the attempt it belongs to, and this page's tab id. */
  private acct: string | null = null;
  private attemptSerial = 0;
  private tabId: string | null = null;
  private readonly bid: string | null;
  /** OBS.visit-source — the source token still to send (the page's first report takes it). */
  private source: string | null;
  /** OBS.preworld-page-left-net — the session connection's getDiagnostics (setNetDiagnostics). */
  private netDiagnostics: (() => unknown) | null = null;
  private slowServerLine: (() => SlowLineRead | null) | null = null;
  /** OBS.boot-page-left-progress — the page was a prerender when the reporter started. */
  private readonly startedPrerendered: boolean;
  /** On-screen time before the current shown span (ms), and when that span began (null: not shown now). */
  private shownBefore = 0;
  private shownSince: number | null;

  constructor(private readonly opts: PreworldReporterOptions) {
    this.now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.outbox = new TelemetryOutbox(opts.send ?? defaultTelemetrySend, this.now, true);
    this.trace = opts.trace && /^[a-z0-9]{8,32}$/.test(opts.trace) ? opts.trace : randomTrace();
    this.startedAt = this.now();
    this.screenSince = this.startedAt;
    this.bootClockFrom = this.startedAt;
    this.startedPrerendered = this.isPrerendering();
    this.shownSince = this.isShownNow() ? this.startedAt : null;
    this.bid = typeof opts.browserId === 'string' && BROWSER_ID_PATTERN.test(opts.browserId) ? opts.browserId : null;
    this.source = typeof opts.source === 'string' && VISIT_SOURCE_PATTERN.test(opts.source) ? opts.source : null;
  }

  private launcherView: 'short' | 'full' | 'short-all' | null = null;
  /** UX.launcher-simple-select — the launcher's A/B token; every later report carries it as `lv`. */
  setLauncherView(token: 'short' | 'full' | 'short-all'): void { this.launcherView = token; }

  /** OBS.login-refusal-identity — this page's AccountTabGuard id (the guard is made after the reporter). */
  setTabId(id: string | null): void {
    this.tabId = wireTabId(id);
  }

  /**
   * OBS.preworld-page-left-net — the session connection's diagnostics
   * (ClientConnection / NetWorkerClient getDiagnostics; the connection is
   * made after the reporter). Read only while this attempt's socket is open.
   */
  setNetDiagnostics(read: (() => unknown) | null): void {
    this.netDiagnostics = read;
  }

  /** UX.slow-server-waiting-line — the connecting screen's slow-server line (SlowServerLine.report; made after the reporter). */
  setSlowServerLine(read: (() => SlowLineRead | null) | null): void {
    this.slowServerLine = read;
  }

  /** page_left / page_hidden: the line showing as the player left; the attempt's end outcomes: the line it ended with too. */
  private slowLineFields(outcome: PreworldOutcome): Pick<PreworldEvent, 'slowLine' | 'slowLineShownMs'> {
    let r: SlowLineRead | null = null;
    try { r = this.slowServerLine?.() ?? null; } catch { /* reporting must never throw */ }
    if (!r || (r.kind !== 'answer' && r.kind !== 'elsewhere' && r.kind !== 'list') || !Number.isFinite(r.shownMs)) return {};
    if (!r.showing && (outcome === 'page_left' || outcome === 'page_hidden')) return {};
    return { slowLine: r.kind, slowLineShownMs: Math.max(0, Math.round(r.shownMs)) };
  }

  /**
   * The bounded diagnostics of this attempt's connection, when its socket
   * opened (loginStarted, cleared by connectAttempt) and a reader is set;
   * null otherwise (the launcher, a socket that never opened).
   */
  private liveNet(): PreworldEvent['net'] | null {
    if (this.loginAt === null || !this.netDiagnostics) return null;
    try { return boundNetDiagnostics(this.netDiagnostics()); } catch { return null; }
  }

  /** `{ net }` when liveNet has one, else nothing. */
  private liveNetField(): { net?: PreworldEvent['net'] } {
    const net = this.liveNet();
    return net ? { net } : {};
  }

  /** The bridge's event URL for a ws(s):// bridge URL (null when it isn't one). */
  static endpointFor(bridgeUrl: string): string | null {
    try {
      const u = new URL(bridgeUrl);
      if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null;
      return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}/client-preworld`;
    } catch { return null; }
  }

  /** `url` with this page's trace id on it, so the bridge's session lines carry it too. */
  tagUrl(url: string): string {
    try {
      const u = new URL(url);
      u.searchParams.set('trace', this.trace);
      return u.toString();
    } catch { return url; }
  }

  // ── Where the page decides an outcome ────────────────────────────────

  /**
   * A new connect attempt begins (NetConnection.connect: the page load, the
   * launcher's ENTER after the World box, the Disconnected screen's relaunch,
   * the auto-resume). The previous session's state goes: its character list
   * no longer makes the screen char select, and its login / enter marks no
   * longer time this attempt. loginStarted alone cannot do this, because a
   * socket that never opens never fires 'connected'.
   */
  connectAttempt(acct: Promise<string | null> | string | null = null): void {
    this.loginAt = null;
    this.charListSeen = false;
    this.enterAt = null;
    // OBS.login-refusal-identity — the attempt's account tag (LoginTags.accountTag), once its digest is in.
    const serial = ++this.attemptSerial;
    this.acct = null;
    const take = (t: string | null): void => {
      if (serial === this.attemptSerial) this.acct = typeof t === 'string' && ACCOUNT_TAG_PATTERN.test(t) ? t : null;
    };
    if (acct === null || typeof acct === 'string') take(acct);
    else acct.then(take, () => take(null));
  }

  /** The bridge socket opened and the login request is going out (both eras' 'connected'). */
  loginStarted(): void {
    this.loginAt = this.now();
    this.charListSeen = false;
    this.enterAt = null;
  }

  /** This session's character list arrived (reset by connectAttempt / loginStarted): char select / chargen are real screens. */
  get characterListReceived(): boolean {
    return this.charListSeen;
  }

  /** The server's character list arrived: the login is accepted. */
  characterList(count: number): void {
    this.charListSeen = true;
    const withStream = !this.streamReportedOnCharList && this.streams.size > 0;
    if (withStream) this.streamReportedOnCharList = true;
    let afterRefusal: AfterRefusal | null = null;
    try { afterRefusal = this.opts.loginRefusals?.accepted() ?? null; } catch { /* reporting must never throw */ }
    this.report('char_list', { count: Math.max(0, Math.min(1000, Math.trunc(count))), ...(afterRefusal ? { afterRefusal } : {}) }, withStream);
  }

  /** A CharacterGenerationVerificationResponse: Ok, or the refusal code with its string-table token (ID_Character_Err_*). */
  chargenResult(responseCode: number, heritage?: number | null): void {
    const h = typeof heritage === 'number' && Number.isInteger(heritage) && heritage >= 1 && heritage <= MAX_HERITAGE ? { heritage } : {};
    if (responseCode === CharacterGenerationVerificationResponse.Ok) this.report('chargen_ok', { code: responseCode, ...h });
    else this.report('chargen_refused', { code: responseCode >>> 0, token: safeToken(characterCreateErrorToken(responseCode)), ...h });
  }

  /** BUG.chargen-finish-silent — FINISH sent a CharacterCreate (the reply comes as chargen_ok / chargen_refused). */
  chargenSent(): void {
    this.report('chargen_sent', {});
  }

  /**
   * BUG.chargen-finish-silent — FINISH was pressed and the client sent
   * nothing: `reason` is a closed token (ChargenBlockReason). Each reason
   * once per page, so a player clicking on a dialog cannot spend the cap.
   */
  chargenBlocked(reason: ChargenBlockReason): void {
    if (this.chargenBlockSeen.has(reason)) return;
    this.chargenBlockSeen.add(reason);
    this.report('chargen_blocked', { token: safeToken(reason) });
  }

  /** BUG.chargen-finish-silent — a CharacterCreate went unanswered (CHARGEN_REPLY_TIMEOUT_MS): chargen_refused, token "timeout". */
  chargenNoReply(): void {
    this.report('chargen_refused', { token: 'timeout', ...this.liveNetField() });
  }

  /**
   * OBS.preworld-page-left-net — an enter-world request went unanswered for
   * retail's REQUEST_TIMEOUT (CPlayerSystem::UseTime @ 0x00563110 raises
   * ServerDied): enter_refused, token "timeout", with the connection's
   * diagnostics. Nothing reported this end before.
   */
  enterTimedOut(): void {
    const sinceEnterMs = this.enterAt !== null ? Math.round(this.now() - this.enterAt) : null;
    this.enterAt = null;
    this.report('enter_refused', { token: 'timeout', sinceEnterMs, ...this.liveNetField() });
  }

  /** CharacterEnterWorldRequest went out (character select, or straight after creation). */
  enterRequested(): void {
    this.enterAt = this.now();
    this.enterRetrySent = false;
  }

  /**
   * BUG.resume-silent-launcher — the server refused the enter with a code
   * the page retries on its own ("character still in the world", 0x0D):
   * enter_retry, once per enter request (the first retry; the last one ends
   * in enter_refused). `resume`: the enter is the automatic resume after an
   * in-world drop (token 'resume'), else 'enter'.
   */
  enterRetry(code: number, resume: boolean): void {
    if (this.enterRetrySent) return;
    this.enterRetrySent = true;
    this.report('enter_retry', {
      code: code >>> 0,
      token: resume ? 'resume' : 'enter',
      sinceEnterMs: this.enterAt !== null ? Math.round(this.now() - this.enterAt) : null,
    });
  }

  /**
   * BUG.second-tab-in-world-refusal — what this browser's other tabs answered
   * after the first "still in the world" refusal of an enter: enter_held with
   * token 'offer_logout' (a tab holds this account in the world on this
   * server), 'other_account' (a tab is in the world there under another
   * account) or 'none' (no tab: the retries go on).
   */
  enterHeld(kind: 'none' | 'offer-logout' | 'other-account'): void {
    this.report('enter_held', {
      token: kind.replace('-', '_'),
      sinceEnterMs: this.enterAt !== null ? Math.round(this.now() - this.enterAt) : null,
    });
  }

  /**
   * BUG.second-tab-login-refusal — a login refused as "Player already logged
   * on": login_held with token 'none' (no tab of this browser holds the
   * account), 'offer_logout' (one does: the Yes / No is up), 'logged_out'
   * (Yes: that tab was asked to log out), 'kept' (No) or 'spent' (the logins
   * after Yes were refused to the end); for a login the server never
   * answered (GDLE's silent form), 'silent_none' (no tab: the resends go on)
   * or 'silent_offer' (a tab holds it: the Yes / No is up); for a "Client
   * logon failed" a tab explains (BUG.held-account-logon-failed),
   * 'offer_logon_failed' (no event when no tab does: a wrong password).
   */
  loginHeld(kind: 'none' | 'offer-logout' | 'kept' | 'logged-out' | 'spent' | 'silent-none' | 'silent-offer' | 'offer-logon-failed'): void {
    this.report('login_held', { token: kind.replace(/-/g, '_') });
  }

  /**
   * BUG.gdle-transient-login-failed — a login refusal the page retries on its
   * own (a proven login's "Client logon failed", session/ProvenLoginRetry.ts):
   * login_retry with the refusal's code / table / token and the retry's
   * attempt number (count). The last refusal still ends in login_refused; a
   * retry that gets in shows up as the usual char_list. `kind` (the event's
   * `retry`): a proven login's retry, or a GDLE first-time login's
   * (UX.gdle-first-login-retry). UX.first-open-retry: 'open_failed' has no
   * refusal; it stands in for the connect_failed of an open that is tried
   * again (only the last one, shown to the player, is a connect_failed), so
   * it carries that event's openMs and hidden.
   */
  loginRetry(
    event: Pick<ConnectionEvent, 'characterError' | 'serverNetError' | 'netErrorId' | 'openMs'>, token: string | null, attempt: number,
    kind: LoginRetryKind = 'proven', opts: LoginHolderTelemetry = {},
  ): void {
    const count = Math.max(0, Math.min(1000, Math.trunc(attempt)));
    const retry: LoginRetryKind = kind === 'first_time' || kind === 'case_verbatim' || kind === 'case_lower' || kind === 'server_crash_race' || kind === 'open_failed' ? kind : 'proven';
    const held = { ...(opts.heldByTab === true ? { heldByTab: true as const } : {}), ...holderFields(opts) };
    if (event.serverNetError) {
      this.report('login_retry', {
        code: event.serverNetError.stringId >>> 0, table: event.serverNetError.tableId >>> 0, token: safeToken(token), count, retry, ...held,
      });
      return;
    }
    this.report('login_retry', {
      code: event.characterError !== undefined ? event.characterError >>> 0 : undefined,
      token: safeToken(token) ?? safeToken(event.netErrorId), count, retry, ...held,
      ...(retry === 'open_failed' ? this.openFields(event.openMs) : {}),
    });
  }

  /** OBS.upgrade-aborted — how long a socket that never opened took to fail, and whether the page was hidden then. */
  private openFields(openMs: number | undefined): Pick<PreworldEvent, 'openMs' | 'hidden'> {
    const ms = typeof openMs === 'number' && Number.isFinite(openMs) && openMs >= 0 ? Math.round(openMs) : null;
    return { ...(ms !== null ? { openMs: ms } : {}), hidden: this.pageHiddenNow() };
  }

  /** BUG.resume-silent-launcher — the page is going back to the launcher (server select), and why. */
  leftForLauncher(reason: LauncherLeaveReason): void {
    if (!(LAUNCHER_LEAVE_REASONS as readonly string[]).includes(reason)) return;
    this.report('left_for_launcher', { token: reason });
  }

  /**
   * BUG.resume-silent-launcher — the automatic resume after an in-world drop
   * stopped without the world: 'character_gone' (the character list no
   * longer has the character; the page stays at char select).
   *
   * UX.chargen-resume — and how a chargen resume ended (ChargenResumeToken):
   * 'chargen_restored' (chargen back with the draft), 'chargen_created'
   * (FINISH's character exists: no second create), 'chargen_invalid' (the
   * draft no longer fits: character select), and for a manual login after the
   * resume gave up 'chargen_offered' then 'chargen_offer_yes' / '_no'.
   *
   * UX.charselect-resume — 'charselect_restored': a drop at character select
   * came back there (the list and the selection; nothing entered). A drop
   * there without it ended on the Disconnected screen.
   *
   * UX.logout-drop-resume — 'logout_restored': a drop while logging out of the
   * world to character select came back on character select (the char-select
   * resume, the logged-out character selected; nothing entered). It follows a
   * `dropped` (and world_left) with `loggingOut: true`, or a world_left alone
   * for a logout deferred behind an inventory request.
   *
   * BUG.resume-loop-unbounded — 'loop_chain_spent': a drop came within
   * RESUME_HEALTHY_MS of a resume that had used every attempt, so no new
   * resume (the Disconnected screen); 'loop_page_cap': RESUME_PAGE_CAP
   * attempts in ten minutes (SessionLifecycle).
   *
   * BUG.resume-outage-fast-fail — 'budget_spent': a resume's attempts ran out
   * (the Disconnected screen), with `count` = the attempts it gave back while
   * the network was out (SessionLifecycle.resumeAttemptsGivenBack): 0 means
   * every failure was counted.
   *
   * BUG.ac1999-relogin-resume-pingpong — 'silent_again': a session a resume
   * brought back went silent again within RESUME_SILENT_AGAIN_WINDOW_MS on a
   * server that kills a session silently when its account logs in elsewhere
   * (the AC1999 server): no new resume, the Disconnected screen.
   */
  resumeEnded(reason: 'character_gone' | 'charselect_restored' | 'logout_restored' | 'loop_chain_spent' | 'loop_page_cap' | 'budget_spent' | 'silent_again' | ChargenResumeToken, count?: number): void {
    this.report('resume_ended', { token: reason, ...(count !== undefined ? { count } : {}) });
  }

  /**
   * BUG.sleep-darkwake-resume-loop — a resume after the machine slept waits while the tab is hidden
   * (session/ResumeRunner.ts): 'resume_held' with token 'held' when the wait begins, and 'released'
   * with `heldMs` when the tab is shown and the attempt goes.
   *
   * OBS.resume-offline-wait (prod 2026-11-25, trace 532dcc84ba768e0a) — an attempt due while the
   * browser is offline waits for 'online': token 'offline' when the wait begins, then 'back_online'
   * or 'offline_grace' (the grace ran out; the attempt went anyway) with `heldMs` = how long it
   * waited. The start is sent while offline, so it waits in the outbox and goes late (lateMs); the
   * end carries the whole fact on its own (heldMs) should the start be lost.
   *
   * BUG.sleep-close-then-freeze-resume — token 'stopped' with `heldMs` = how long the page's thread
   * stopped after the drop (the machine slept after a 'socket_closed' end): the resume became a sleep
   * resume, and a 'held' / 'released' pair follows when the tab is hidden.
   */
  resumeHeld(phase: ResumeHoldPhase, heldMs: number): void {
    const ended = phase === 'released' || phase === 'back_online' || phase === 'offline_grace' || phase === 'stopped';
    this.report('resume_held', { token: phase, ...(ended ? { heldMs: Math.max(0, Math.round(heldMs)) } : {}) });
  }

  /**
   * BUG.webgl-crash-block-wait — the boot's quiet wait for WebGL 2 after a graphics-crash block
   * (boot/Capability.ts runCapabilityGate) ended: token 'recovered' (the boot went on) or 'gave_up'
   * (the failure plate with Reload), with `heldMs` = how long this page waited.
   * UX.webgl-crash-wait-screen — token 'started' when the wait plate first shows (no `heldMs`), so a
   * player who left during the wait is told from a screen that never showed. Every token carries
   * `count` = this tab's reloads that landed on the wait while it was already running.
   */
  webglWait(result: 'started' | 'recovered' | 'gave_up', waitedMs: number, reloads = 0): void {
    const count = Math.max(0, Math.min(1000, Math.trunc(reloads)));
    this.report('webgl_wait', { token: result, count, ...(result !== 'started' ? { heldMs: Math.max(0, Math.round(waitedMs)) } : {}) });
  }

  /**
   * A planned handover finished (session/DrainHandover.ts): 'handover' with its time, why and
   * how; `token` names a failed attempt's step and reason (absent when it worked).
   */
  handover(f: { reason: HandoverReason; path: HandoverPath; ms: number; token?: string | null; yieldedMs?: number; blockers?: readonly string[] }): void {
    this.report('handover', {
      handoverMs: Math.max(0, Math.round(f.ms)), reason: f.reason, path: f.path, token: safeToken(f.token ?? null),
      ...(typeof f.yieldedMs === 'number' ? { yieldedMs: Math.max(0, Math.round(f.yieldedMs)) } : {}),
      ...(f.blockers?.length ? { blockers: f.blockers } : {}),
    });
  }

  /** The world is up (gameStarted). */
  enteredWorld(): void {
    const at = this.now();
    this.report('enter_ok', {
      sinceEnterMs: this.enterAt !== null ? Math.round(at - this.enterAt) : null,
    });
    this.enterAt = null;
  }

  /**
   * A connection 'error' the page acts on (after its own retry filters):
   * a CharacterError (both eras), a server NetError (GDLE / AC1999 refusal)
   * or a client-side NetError (socket, login timeout, version). `token` is
   * the notice token the page shows for it. `opts.heldByTab`
   * (BUG.held-account-logon-failed): a tab of this browser holds the
   * account, on the login_refused it makes.
   */
  connectionError(
    event: Pick<ConnectionEvent, 'characterError' | 'serverNetError' | 'netErrorId' | 'openTimedOut' | 'openFailed' | 'openMs'>, token: string | null = null,
    opts: LoginHolderTelemetry = {},
  ): void {
    const held = { ...(opts.heldByTab === true ? { heldByTab: true as const } : {}), ...holderFields(opts) };
    if (event.characterError !== undefined) {
      const code = event.characterError >>> 0;
      const name = safeToken(token) ?? safeToken(CharacterError[code]);
      if (this.enterAt !== null) {
        this.enterAt = null;
        this.report('enter_refused', { code, token: name });
      } else if (!this.charListSeen) {
        this.report('login_refused', { code, token: name, ...held });
      } else {
        this.report('char_error', { code, token: name });
      }
      return;
    }
    if (event.serverNetError) {
      this.report('login_refused', {
        code: event.serverNetError.stringId >>> 0, table: event.serverNetError.tableId >>> 0, token: safeToken(token), ...held,
      });
      return;
    }
    // The AC1999 server's version-reject grant, and its grant followed by silence (a session it dropped
    // at once, e.g. a banned account: ID_ConnectionError_ServerClosedConnection), are the server saying
    // no; the rest are the client giving up (no socket: ID_NetError_CantSocket; no answer:
    // ID_ConnectionError_ClientTimedOutServer).
    if (event.netErrorId) {
      if (SERVER_REFUSAL_NET_ERRORS.has(event.netErrorId)) {
        this.report('login_refused', { token: safeToken(event.netErrorId), ...this.liveNetField() });
        return;
      }
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      const why = event.openTimedOut ? 'open_timeout' : offline ? 'offline' : event.openFailed ? 'open_failed' : undefined;
      this.report('connect_failed', {
        token: safeToken(event.netErrorId), ...(why ? { why } : {}), ...this.openFields(event.openMs),
        ...this.liveNetField(),
      });
    }
  }

  /**
   * AccountBoot (0xF7DC) before the world: ACE's wrong-password refusal, a
   * version / DAT refusal, a duplicate login. Classified by phase like a
   * CharacterError; the reason goes out only as bootReasonToken's code.
   */
  accountBoot(reason: string | null | undefined): void {
    const token = bootReasonToken(reason);
    if (this.enterAt !== null) {
      this.enterAt = null;
      this.report('enter_refused', { token });
    } else {
      this.report(this.charListSeen ? 'char_error' : 'login_refused', { token });
    }
  }

  /** AccountBanned (0xF7C1): always a refused login; code = the ban's seconds to expiry as sent (0 / negative = permanent). */
  accountBanned(secondsUntilExpiry: number): void {
    this.report('login_refused', { token: 'boot_banned', code: Number.isFinite(secondsUntilExpiry) ? secondsUntilExpiry >>> 0 : null });
  }

  /**
   * The server ended the session before the world (the Disconnected screen).
   * `token` is the drop's endCause; `net` the connection's diagnostics, sent
   * when the session went silent or its socket closed (OBS.dm-stall-diagnostics),
   * and whether the page was hidden then (BUG.sleep-close-before-linkcheck).
   */
  dropped(code: number | null = null, token: string | null = null, net?: unknown, loggingOut = false): void {
    const diag = token !== null && NET_DIAG_END_CAUSES.includes(token) ? boundNetDiagnostics(net) : null;
    this.report('dropped', {
      code, token: safeToken(token), ...(diag ? { net: diag } : {}), hidden: this.pageHiddenNow(),
      ...(loggingOut === true ? { loggingOut: true as const } : {}),
    });
  }

  // ── Boot (RELEASE.preworld-boot-stage) ───────────────────────────────

  /** main() reached this boot step. */
  bootStage(stage: BootStage): void {
    if ((BOOT_STAGES as readonly string[]).includes(stage)) this.stage = stage;
  }

  /**
   * A streamed set's open() resolved: its bootReport (bounded; a later report
   * for the same scope replaces the earlier). Rides on boot-screen events,
   * boot_done and the page's first char_list.
   */
  bootStream(scope: string, report: Parameters<typeof boundBootStreamReport>[1]): void {
    const r = boundBootStreamReport(scope, report);
    if (r) this.streams.set(r.scope, r);
    this.streamsOpen.delete(scope);
  }

  /**
   * OBS.boot-stall-open-step — a streamed set's open entered a step (StreamingDats
   * onOpenStep), with the pointer attempts started so far. The set's first step
   * starts its clock; bootStream (its open resolved) ends it. Unknown scopes and
   * steps are dropped.
   */
  bootStreamStep(scope: string, step: string, pointerTries: number): void {
    const sc = BOOT_OPEN_SCOPES.find((s) => s === scope);
    const st = BOOT_STREAM_STEPS.find((s) => s === step);
    if (!sc || !st) return;
    const prev = this.streamsOpen.get(sc);
    this.streamsOpen.set(sc, { step: st, since: prev?.since ?? this.now(), tries: boundInt(pointerTries, BOOT_STREAM_MAX_TRIES) });
  }

  /** A whole DAT's probe or load (bootStreamStep with its role) settled: it is no longer open. */
  bootStreamDone(scope: string): void {
    this.streamsOpen.delete(scope);
  }

  /** The sets still opening, as the wire's BootStreamOpen (bounded). */
  private streamOpenSnapshot(at: number): BootStreamOpen[] {
    return [...this.streamsOpen].map(([scope, o]) => ({
      scope: scope as BootStreamOpen['scope'],
      step: o.step,
      ms: boundInt(at - o.since, BOOT_STREAM_MAX_MS),
      pointerTries: o.tries,
    }));
  }

  /** The capability probe's problem ids (closed list; anything else is dropped). */
  capabilityIssues(ids: readonly string[]): void {
    this.caps = CAPABILITY_ISSUES.filter((id) => ids.includes(id));
  }

  /** A patch meter event, before the connect gate holds it: begin = total bytes, downloaded = bytes, end = all done. */
  bootPatchEvent(event: BootPatchEvent): void {
    if (event.kind === 'begin' && 'expected' in event) {
      this.patchTotal = Math.max(0, Math.trunc(event.expected));
    } else if (event.kind === 'downloaded' && 'bytes' in event) {
      this.patchDone += Math.max(0, Math.trunc(event.bytes));
    } else if (event.kind === 'end') {
      if (this.patchTotal < 0) this.patchTotal = 0;
      this.patchDone = Math.max(this.patchDone, this.patchTotal + this.patchGrown);
    }
  }

  /**
   * A streamed set's byte total grew after its Begin (StreamedPatchFeed's
   * `grew`): the extra bytes join the announced total, so done and total
   * describe the same download. Every Begin re-announces only the meter's
   * running total, which does not include these, so they stay added on top
   * until a later Begin takes them in (a negative growth).
   */
  bootPatchGrew(bytes: number): void {
    // Negative: bytes told here earlier joined the meter's announced total (a re-sent Begin,
    // StreamedPatchFeed on downloaded art), so they leave this top-up. Never below zero.
    if (Number.isFinite(bytes)) this.patchGrown = Math.max(0, this.patchGrown + Math.trunc(bytes));
  }

  /** The DAT cache's verdict (a later call replaces an earlier one). */
  bootCache(state: BootCacheState | null): void {
    this.cache = state !== null && (BOOT_CACHE_STATES as readonly string[]).includes(state) ? state : null;
  }

  /** The boot's state right now: what boot events carry. */
  bootSnapshot(): Pick<PreworldEvent, 'stage' | 'progress' | 'doneKB' | 'totalKB' | 'cache' | 'caps'> {
    const total = this.patchTotal < 0 ? -1 : this.patchTotal + this.patchGrown;
    return {
      stage: this.stage,
      progress: total < 0 ? null : total === 0 ? 100 : Math.min(100, Math.trunc((this.patchDone * 100) / total)),
      doneKB: total < 0 ? null : Math.trunc(this.patchDone / 1024),
      totalKB: total < 0 ? null : Math.trunc(total / 1024),
      cache: this.cache,
      caps: this.caps.length ? [...this.caps] : null,
    };
  }

  /** main() failed (its catch): the stage it was in, and the error's class name only. */
  bootFailed(errorName: string | null = null): void {
    this.report('boot_failed', { token: safeToken(errorName) });
  }

  /**
   * The 1 s tick: re-sample the screen, and once the page has sat on 'boot'
   * BOOT_SLOW_MS send one boot_slow (so a visitor who waits it out is heard too).
   * A boot that was slow sends one boot_done when it leaves 'boot' (its pageMs
   * is the whole boot, with each streamed set's report).
   */
  tick(): void {
    this.noteVisibility();
    this.outbox.retry();
    const { screen } = this.sample();
    if (this.left) return;
    if (screen !== 'boot') {
      if (this.bootSlowSent && !this.bootDoneSent) {
        this.bootDoneSent = true;
        this.report('boot_done', {}, true);
      }
      return;
    }
    if (this.bootSlowSent) return;
    if (this.isPrerendering()) { this.bootClockFrom = this.now(); return; }
    if (this.now() - this.bootClockFrom < BOOT_SLOW_MS) return;
    this.bootSlowSent = true;
    this.report('boot_slow', {});
  }

  private pageHiddenNow(): boolean {
    try {
      if (this.opts.hidden) return this.opts.hidden();
      return typeof document !== 'undefined' && document.visibilityState === 'hidden';
    } catch { return false; }
  }

  /** On screen: visible and not a prerender. */
  private isShownNow(): boolean {
    return !this.isPrerendering() && !this.pageHiddenNow();
  }

  /**
   * OBS.boot-page-left-progress — re-read whether the page is on screen and keep the
   * shown-time total (visibilitychange, prerenderingchange, every tick, every report).
   */
  noteVisibility(): void {
    const shown = this.isShownNow();
    if (shown && this.shownSince === null) this.shownSince = this.now();
    else if (!shown && this.shownSince !== null) {
      this.shownBefore += Math.max(0, this.now() - this.shownSince);
      this.shownSince = null;
    }
  }

  /** How long the page has been on screen in all, in ms (visible and not prerendering). */
  shownMs(): number {
    this.noteVisibility();
    return Math.round(this.shownBefore + (this.shownSince !== null ? Math.max(0, this.now() - this.shownSince) : 0));
  }

  private isPrerendering(): boolean {
    try {
      if (this.opts.prerendering) return this.opts.prerendering();
      return typeof document !== 'undefined' && (document as Document & { prerendering?: boolean }).prerendering === true;
    } catch { return false; }
  }

  // ── Leaving ──────────────────────────────────────────────────────────

  /** Re-read the screen; resets the time-on-screen clock when it changed. Cheap; call often. */
  sample(): { screen: PreworldScreen; step: ChargenStepName | null } {
    if (this.unloadSample) return { ...this.unloadSample };
    let screen: PreworldScreen = 'boot';
    let step: ChargenStepName | null = null;
    try { screen = this.opts.screen(); } catch { /* keep boot */ }
    if (screen === 'chargen') {
      try { step = this.opts.chargenStep?.() ?? null; } catch { step = null; }
    }
    const key = screen;
    if (key !== this.screenKey) { this.screenKey = key; this.screenSince = this.now(); }
    return { screen, step };
  }

  /** The tab went to the background on a pre-world screen (once per screen + step). */
  pageHidden(): void {
    const { screen, step } = this.sample();
    if (!PRE_WORLD.has(screen) || this.left) return;
    const key = `${screen}|${step ?? ''}`;
    if (this.hiddenOn.has(key)) return;
    this.hiddenOn.add(key);
    this.report('page_hidden', this.liveNetField());
  }

  /** The page is going away (pagehide) on a pre-world screen. Once. */
  pageLeft(): void {
    if (this.left) return;
    const { screen } = this.sample();
    if (!PRE_WORLD.has(screen)) return;
    this.left = true;
    this.report('page_left', this.liveNetField());
  }

  /**
   * The page is leaving (pagehide), called BEFORE the leave path logs the
   * character off (session/PlayerModuleSave.ts installUnloadSessionClose). That logoff tears the world down
   * (gameStarted false, the session gone), so a screen read afterwards says
   * 'connecting' and every in-world tab close used to report a pre-world
   * page_left (production, build aaa40225). The screen is fixed here, as the
   * player left it: from the world nothing more is reported (no page_left,
   * no page_hidden); from a pre-world screen the pagehide that follows
   * reports that screen.
   */
  pageUnloading(): void {
    if (this.unloadSample) return;
    const s = this.sample();
    this.unloadSample = s;
    if (!PRE_WORLD.has(s.screen)) this.left = true;
  }

  /**
   * BUG.beforeunload-silent-disconnect — the page came back from the
   * back/forward cache (pageshow, persisted): it did not leave after all. The
   * screen is read live again and a later leave is reported. Until this, a
   * sample fixed by an unload that never happened (it was taken on
   * beforeunload then) reported every later event of the page from that
   * screen: a player who logged in again and entered the world still read
   * chargen/skills (production, AC1999, 2026-11-12).
   */
  pageRestored(): void {
    this.unloadSample = null;
    this.left = false;
  }

  /**
   * The page is about to reload itself on purpose (an era switch, a new
   * build, the epilogue's relaunch): one page_reload with the reason as its
   * token (on a pre-world screen), and the pagehide / hide that follow are
   * not reported as the player leaving.
   */
  leavingForReload(reason: ReloadReason): void {
    // The reload's own events (and the pagehide's) go by beacon (BUG.hidden-offline-telemetry-lost).
    markPageLeaving();
    if (this.left) return;
    this.left = true;
    const { screen } = this.sample();
    if (!PRE_WORLD.has(screen) || !(RELOAD_REASONS as readonly string[]).includes(reason)) return;
    this.report('page_reload', { token: reason });
  }

  /**
   * pagehide → page_left, visibilitychange (hidden) → page_hidden, and a 1 s
   * tick: a screen sample so time-on-screen is measured from when the screen
   * showed, and the boot_slow check.
   */
  install(win: Pick<Window, 'addEventListener' | 'setInterval'>, doc: Pick<Document, 'addEventListener'> & { visibilityState?: string }): void {
    // Events the network refused (a drop is when it is gone) go again: online, hidden, leaving, the tick.
    win.addEventListener('pagehide', () => { this.pageLeft(); this.outbox.retry(true); });
    doc.addEventListener('visibilitychange', () => { this.noteVisibility(); if (doc.visibilityState === 'hidden') { this.pageHidden(); this.outbox.retry(true); } });
    // OBS.boot-page-left-progress — a prerender's activation starts its shown time.
    doc.addEventListener('prerenderingchange', () => { this.noteVisibility(); });
    this.outbox.install(win);
    win.setInterval(() => { this.tick(); }, 1000);
  }

  // ── Transport ────────────────────────────────────────────────────────

  private report(outcome: PreworldOutcome, f: Partial<Pick<PreworldEvent, 'code' | 'table' | 'token' | 'count' | 'sinceEnterMs' | 'net' | 'heritage' | 'handoverMs' | 'reason' | 'path' | 'yieldedMs' | 'blockers' | 'retry' | 'why' | 'openMs' | 'hidden' | 'loggingOut' | 'afterRefusal' | 'heldByTab' | 'holderQuery' | 'holders' | 'tabs' | 'holdersClosed' | 'heldMs'>>, withStream = false): void {
    // OBS.login-after-refusal — every refused attempt, sent or not. A case retry's refusal
    // (case_verbatim / case_lower, LoginCaseFallback) is the page trying the password's other
    // case, not the server refusing what the player typed, so it is not counted; nor is
    // open_failed (UX.first-open-retry), which no server saw.
    if (outcome === 'login_refused' || (outcome === 'login_retry' && f.retry !== 'case_verbatim' && f.retry !== 'case_lower' && f.retry !== 'open_failed')) {
      try { this.opts.loginRefusals?.refused(); } catch { /* reporting must never throw */ }
    }
    if (!this.opts.endpoint) return;
    const at = this.now();
    if (!(outcome === 'handover' ? this.handoverCap : this.cap).take(at)) return;
    const { screen, step } = this.sample();
    let era = 'unknown';
    let server: string | null = null;
    try { era = this.opts.era(); } catch { /* unknown */ }
    try { server = this.opts.server(); } catch { /* null */ }
    const openRetry = outcome === 'login_retry' && f.retry === 'open_failed';
    const body: PreworldEvent = {
      outcome,
      era,
      server,
      trace: this.trace,
      build: this.opts.build,
      screen,
      step,
      code: f.code ?? null,
      table: f.table ?? null,
      token: f.token ?? null,
      count: f.count ?? null,
      pageMs: Math.round(at - this.startedAt),
      screenMs: Math.round(at - this.screenSince),
      sinceLoginMs: this.loginAt !== null ? Math.round(at - this.loginAt) : null,
      sinceEnterMs: f.sinceEnterMs ?? null,
      ...(screen === 'boot' ? this.bootSnapshot()
        : { stage: null, progress: null, doneKB: null, totalKB: null, cache: null, caps: null }),
      ...(screen === 'boot' && SHOWN_OUTCOMES.has(outcome) ? {
        shownMs: this.shownMs(),
        ...(this.startedPrerendered ? { prerendered: true as const } : {}),
      } : {}),
      ...((withStream || screen === 'boot') && this.streams.size > 0 ? { stream: [...this.streams.values()].map((r) => ({ ...r })) } : {}),
      ...((withStream || screen === 'boot') && this.streamsOpen.size > 0 ? { streamOpen: this.streamOpenSnapshot(at) } : {}),
      ...(this.source ? { src: this.source } : {}),
      ...(this.launcherView ? { lv: this.launcherView } : {}),
      ...(f.net ? { net: f.net } : {}),
      ...(f.heritage !== undefined ? { heritage: f.heritage } : {}),
      ...(outcome === 'handover' ? { handoverMs: f.handoverMs, reason: f.reason, path: f.path, ...(f.yieldedMs !== undefined ? { yieldedMs: f.yieldedMs } : {}), ...(f.blockers ? { blockers: f.blockers } : {}) } : {}),
      ...(outcome === 'login_retry' && f.retry ? { retry: f.retry } : {}),
      ...((outcome === 'resume_held' || outcome === 'webgl_wait') && f.heldMs !== undefined ? { heldMs: f.heldMs } : {}),
      ...((outcome === 'login_refused' || outcome === 'login_retry') && f.heldByTab === true ? { heldByTab: true as const } : {}),
      ...((outcome === 'login_refused' || outcome === 'login_retry') && f.holderQuery ? {
        holderQuery: f.holderQuery,
        ...(f.holderQuery === 'ran' ? { holders: f.holders ?? 0, tabs: f.tabs ?? 0, holdersClosed: f.holdersClosed ?? 0 } : {}),
      } : {}),
      ...(IDENTITY_OUTCOMES.has(outcome) ? {
        ...(this.acct ? { acct: this.acct } : {}),
        ...(this.bid ? { bid: this.bid } : {}),
        ...(this.tabId ? { tab: this.tabId } : {}),
      } : {}),
      ...(SLOW_LINE_OUTCOMES.has(outcome) ? this.slowLineFields(outcome) : {}),
      ...(outcome === 'connect_failed' && f.why ? { why: f.why } : {}),
      ...((outcome === 'connect_failed' || openRetry) && f.openMs !== undefined ? { openMs: f.openMs } : {}),
      ...((outcome === 'connect_failed' || outcome === 'dropped' || openRetry) && f.hidden !== undefined ? { hidden: f.hidden } : {}),
      ...(outcome === 'dropped' && f.loggingOut === true ? { loggingOut: true as const } : {}),
      ...(outcome === 'char_list' && f.afterRefusal ? { afterRefusal: {
        sameAccount: f.afterRefusal.sameAccount === true,
        samePassword: f.afterRefusal.samePassword === true,
        sinceRefusedMs: f.afterRefusal.sinceRefusedMs,
        refusals: f.afterRefusal.refusals,
      } } : {}),
    };
    this.source = null;
    this.outbox.post(this.opts.endpoint, JSON.stringify(body));
  }
}
