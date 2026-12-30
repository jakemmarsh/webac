/**
 * RELEASE.preworld-outcomes — how a player's pre-world flow ended.
 *
 * The web client POSTs one small event to `POST /client-preworld` (renderer
 * telemetry/PreworldReporter.ts) when a login is refused, the character
 * list arrives, a character is created or refused, the world is entered or
 * refused, or the page closes (or reloads itself: page_reload) on a pre-world screen. Each accepted event
 * becomes one JSON log line (`client_preworld`) beside session_open /
 * session_close; the page's random `trace` id is also on its WebSocket URL,
 * so session_open carries the same id.
 *
 * Privacy: every field is a code, a number, or a string that must match a
 * closed pattern (identifier tokens, a fixed screen list); anything else is
 * dropped. No free text survives, so an account, character name or anything
 * a player typed cannot reach the log through this route. The bridge logs
 * the address itself, as it does for client_error.
 */

import { eidField } from './eventIds.js';
import { netDiagField, type NetDiag } from './netDiag.js';

export const PREWORLD_OUTCOMES = [
  'login_refused', 'connect_failed', 'char_list', 'char_error', 'chargen_ok', 'chargen_refused',
  'chargen_sent', 'chargen_blocked',
  'enter_refused', 'enter_ok', 'dropped', 'page_hidden', 'page_left', 'page_reload', 'boot_slow', 'boot_failed',
  'enter_retry', 'left_for_launcher', 'resume_ended', 'login_retry', 'handover', 'boot_done', 'enter_held',
  'login_held', 'resume_held', 'webgl_wait',
] as const;
export type PreworldOutcome = typeof PREWORLD_OUTCOMES[number];

export const PREWORLD_SCREENS = [
  'boot', 'ai-connect', 'server-select', 'connecting', 'resuming', 'char-select', 'chargen', 'portal-space', 'disconnected', 'world',
] as const;
export type PreworldScreen = typeof PREWORLD_SCREENS[number];

/**
 * A draining bridge's session moving to the new deployment (outcome 'handover'): why it moved —
 * 'safe' (the page found a safe moment and handed it over), 'last_chance' (it found none and moved anyway
 * shortly before the drain's cap), 'hard_cut' (the cap closed it, and the page's resume brought it back) or
 * 'dropped' (the connection ended well before the cap, and the resume brought it back) — and how: 'adopt' (the new
 * bridge took the session's socket over; the server never saw a change) or 'relogin' (a fresh login and enter).
 */
export const HANDOVER_REASONS = ['safe', 'last_chance', 'hard_cut', 'dropped'] as const;
/** What kept a 'last_chance', 'hard_cut' or 'dropped' from a safe moment (the page's DrainHandover HandoverBlocker). */
export const HANDOVER_BLOCKERS = [
  'entering', 'portal_space', 'dead', 'combat_stance', 'recent_combat', 'hostile', 'trade', 'vendor', 'dialog',
] as const;
export const HANDOVER_PATHS = ['adopt', 'relogin'] as const;

/**
 * UX.gdle-first-login-retry — a 'login_retry''s kind: 'proven' (these
 * credentials got in earlier on the page) or 'first_time' (a first-time
 * login on a GDLE world, renderer session/ProvenLoginRetry.ts).
 * BUG.login-credential-case — or 'case_verbatim' (a lowercased password was
 * refused; the page tries it as typed, renderer session/LoginCredentialCase.ts)
 * or 'case_lower' (UX.login-case-remember: the as-typed form remembered from
 * an earlier page was refused; the page tries it lowercased).
 * BUG.ace-login-resend-race — or 'server_crash_race' (ACE refused a login it
 * was answering twice with CharacterError ServerCrash1 / 2; the connection logs
 * in once more on a fresh socket).
 * UX.first-open-retry — or 'open_failed' (no refusal: the login's socket failed
 * by itself before it opened, so this bridge saw no session; the page tries it
 * again quietly). Carries openMs / hidden as a connect_failed does; the
 * connect_failed itself comes only when the retries are spent.
 */
export const LOGIN_RETRY_KINDS = ['proven', 'first_time', 'case_verbatim', 'case_lower', 'server_crash_race', 'open_failed'] as const;

/**
 * BUG.resume-hung-socket — a 'connect_failed''s cause when the page knows the
 * network was out: 'open_timeout' (the socket stayed CONNECTING until the
 * client's open timeout, renderer network WsOpenTimeout.ts) or 'offline'
 * (navigator.onLine was false). BUG.resume-outage-fast-fail: 'open_failed' (the
 * socket failed on its own before it ever opened: DNS, no route, refused /
 * reset, ERR_INTERNET_DISCONNECTED). Absent on any other client-side failure.
 */
export const CONNECT_FAILED_CAUSES = ['open_timeout', 'offline', 'open_failed'] as const;
/** OBS.login-refusal-identity — whether the page asked its other tabs who holds the refused account. */
export const HOLDER_QUERY_STATES = ['ran', 'skipped', 'no_channel'] as const;
/** The outcomes that carry acct / bid / tab. */
const IDENTITY_OUTCOMES: ReadonlySet<string> = new Set(['login_retry', 'login_refused', 'char_list', 'login_held']);
/** The bound on the holder-query counts (tabs of one browser). */
const MAX_HOLDER_TABS = 64;

export const CHARGEN_STEPS = ['heritage', 'profession', 'skills', 'appearance', 'town', 'summary'] as const;

/** RELEASE.preworld-boot-stage — main()'s boot steps before the launcher (PreworldReporter BOOT_STAGES). */
export const BOOT_STAGES = [
  'capability', 'capability_prompt', 'era', 'patch_check', 'patch_download', 'world_cache', 'side_tables', 'dat_parse',
  'patch_restore', 'renderer_init', 'world_init', 'sky_art', 'bridge_probe', 'ui_init',
] as const;
/** A streamed DAT set's scope (renderer StreamingDats StreamScope; PreworldReporter BOOT_STREAM_SCOPES). */
export const BOOT_STREAM_SCOPES = ['all', 'interface', 'world'] as const;
/** At most this many streamed sets boot per page (an era's interface set and its world set). */
export const MAX_BOOT_STREAMS = 2;
const MAX_STREAM_BYTES = 16 * 1024 * 1024 * 1024;
const MAX_STREAM_OBJECTS = 10_000_000;
const MAX_STREAM_MS = 24 * 3600_000;

/** One streamed set's open (PreworldReporter BootStreamReport). */
export interface BootStream {
  scope: typeof BOOT_STREAM_SCOPES[number];
  ms: number;
  worldCacheMs: number;
  worldCached: boolean;
  netBytes: number;
  cacheBytes: number;
  cacheObjects: number;
  /** Where `ms` went (PERF.warm-boot-slow-breakdown): known keys, non-negative integers only. */
  phases?: Partial<Record<typeof BOOT_STREAM_PHASE_KEYS[number], number>>;
  /** OBS.cold-art-network: the boot downloads' network summary, per group, every key an in-bounds integer. */
  net?: Partial<Record<typeof BOOT_NET_GROUPS[number], Record<typeof BOOT_NET_KEYS[number], number>>>;
}
/**
 * OBS.cold-art-network — a streamed set's boot network summary (renderer
 * BootNetTiming; PreworldReporter boundBootNet): the manifest + boot packs
 * (`packs`) and the pre-world art (`art`), each read from Resource Timing.
 * Counts and ms only: no URL, host or protocol string.
 */
export const BOOT_NET_GROUPS = ['packs', 'art'] as const;
export const BOOT_NET_KEYS = [
  'objs', 'n', 'h1', 'h2', 'h3', 'unk', 'timed', 'ttfbMed', 'ttfbMax', 'totMed', 'totMax', 'overlap', 'wireOverlap', 'reused',
] as const;
const MAX_BOOT_NET = 24 * 3600_000;
/**
 * PERF.warm-boot-slow-breakdown — a streamed set's phase breakdown (renderer
 * StreamingDats StreamBootPhases; PreworldReporter BOOT_STREAM_PHASE_KEYS):
 * ms, bytes and counts, nothing else.
 */
export const BOOT_STREAM_PHASE_KEYS = [
  'pointerMs', 'pointerTries', 'pointerBytes', 'dirMs', 'manifestMs', 'packsMs', 'splashMs', 'layoutMs', 'artMs', 'artFiles',
  'hasMs', 'cacheReadMs', 'cacheReadMaxMs', 'cacheMisses', 'inflateMs', 'retries', 'failures', 'rcvBytes', 'lagMs', 'lagMaxMs', 'hiddenMs',
  'hedges', 'hedgeWins', 'prerenderMs', 'splitMs', 'hasTimeouts', 'bypassReads', 'cacheBypassed',
] as const;

/**
 * OBS.boot-stall-open-step — the steps a boot load can be waiting in
 * (PreworldReporter BOOT_STREAM_STEPS): a streamed set's open steps, then a
 * whole DAT's 'probe' and 'download'.
 */
export const BOOT_STREAM_STEPS = ['pointer', 'manifest', 'packs', 'split', 'art', 'has', 'world_cache', 'probe', 'download'] as const;
/** A streamed set's scope, or a whole DAT's role (PreworldReporter BOOT_OPEN_SCOPES). */
export const BOOT_OPEN_SCOPES = [...BOOT_STREAM_SCOPES, 'portal', 'worldPortal', 'cell', 'local', 'highres'] as const;
/** At most this many loads open at once: every set scope and every DAT role. */
export const MAX_BOOT_OPEN = BOOT_OPEN_SCOPES.length;
const MAX_STREAM_TRIES = 100;

/** A boot load that had not finished (PreworldReporter BootStreamOpen). */
export interface BootStreamOpen {
  scope: typeof BOOT_OPEN_SCOPES[number];
  step: typeof BOOT_STREAM_STEPS[number];
  ms: number;
  pointerTries: number;
}

/**
 * `{ streamOpen }` when the body carries valid still-opening sets: a known
 * scope and step and in-bounds numbers (an entry with anything else is dropped
 * whole), one per scope, at most MAX_BOOT_OPEN. Unknown keys are dropped.
 */
export function streamOpenField(v: unknown): { streamOpen?: BootStreamOpen[] } {
  if (!Array.isArray(v)) return {};
  const out: BootStreamOpen[] = [];
  for (const e of v.slice(0, 16)) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const r = e as Record<string, unknown>;
    const scope = pick(r.scope, BOOT_OPEN_SCOPES);
    const step = pick(r.step, BOOT_STREAM_STEPS);
    const ms = uint(r.ms, MAX_STREAM_MS);
    const pointerTries = uint(r.pointerTries, MAX_STREAM_TRIES);
    if (!scope || !step || ms === null || pointerTries === null || out.some((o) => o.scope === scope)) continue;
    out.push({ scope, step, ms, pointerTries });
    if (out.length >= MAX_BOOT_OPEN) break;
  }
  return out.length ? { streamOpen: out } : {};
}

/** A stream entry's phases: each known key that is an in-bounds integer; anything else is dropped. */
export function streamPhasesField(v: unknown): Pick<BootStream, 'phases'> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const src = v as Record<string, unknown>;
  const out: NonNullable<BootStream['phases']> = {};
  for (const k of BOOT_STREAM_PHASE_KEYS) {
    const n = uint(src[k], MAX_STREAM_BYTES);
    if (n !== null) out[k] = n;
  }
  return Object.keys(out).length ? { phases: out } : {};
}
/** A stream entry's net summary: a group is kept only when every key is an in-bounds integer; unknown keys are dropped. */
export function streamNetField(v: unknown): Pick<BootStream, 'net'> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const src = v as Record<string, unknown>;
  const out: NonNullable<BootStream['net']> = {};
  for (const g of BOOT_NET_GROUPS) {
    const gv = src[g];
    if (!gv || typeof gv !== 'object' || Array.isArray(gv)) continue;
    const grp = {} as Record<typeof BOOT_NET_KEYS[number], number>;
    let ok = true;
    for (const k of BOOT_NET_KEYS) {
      const n = uint((gv as Record<string, unknown>)[k], MAX_BOOT_NET);
      if (n === null) { ok = false; break; }
      grp[k] = n;
    }
    if (ok) out[g] = grp;
  }
  return Object.keys(out).length ? { net: out } : {};
}
export const BOOT_CACHE_STATES = ['cold', 'warm', 'partial', 'off'] as const;
export const CAPABILITY_ISSUES = ['webgl2', 'websocket', 'memory', 'pointer', 'software_gpu'] as const;
/** The largest download a boot announces, in KiB (16 GiB: every whole DAT is ~1.4 GB). */
const MAX_KB = 16 * 1024 * 1024;

export interface ClientPreworldEvent {
  outcome: PreworldOutcome;
  era: string | null;
  server: string | null;
  trace: string | null;
  build: string | null;
  screen: PreworldScreen | null;
  step: string | null;
  code: number | null;
  table: number | null;
  token: string | null;
  count: number | null;
  pageMs: number | null;
  screenMs: number | null;
  sinceLoginMs: number | null;
  sinceEnterMs: number | null;
  stage: typeof BOOT_STAGES[number] | null;
  progress: number | null;
  doneKB: number | null;
  totalKB: number | null;
  cache: typeof BOOT_CACHE_STATES[number] | null;
  caps: Array<typeof CAPABILITY_ISSUES[number]> | null;
  /**
   * OBS.boot-page-left-progress — SHOWN_OUTCOMES on the 'boot' screen only: ms the page
   * has been on screen in all (0: nobody ever saw it), and `prerendered` when it started
   * as a prerender. A boot page_left with prerendered=true shownMs=0 is a discarded
   * prerender, not a visitor. Absent otherwise.
   */
  shownMs?: number;
  prerendered?: true;
  /** OBS.visit-source — the visit's source token (sourceField), on a page's first report only. */
  src?: string;
  /** UX.launcher-simple-select — the launcher A/B token: which server screen a first-time browser was shown. */
  lv?: 'short' | 'full' | 'short-all';
  /**
   * Each streamed set's open (how long, how much of it the warm-cache world
   * wait took, cache vs network): boot-screen events, boot_done and the
   * page's first char_list. Absent otherwise or when nothing valid came.
   */
  stream?: BootStream[];
  /**
   * OBS.boot-stall-open-step — each streamed set whose open had not resolved
   * (its step, ms since its boot began, pointer attempts started), on the
   * same events as `stream`. Absent otherwise.
   */
  streamOpen?: BootStreamOpen[];
  /**
   * The event went out late: the network refused its first send (renderer
   * telemetry/TelemetryOutbox.ts) and this is how long it waited. Absent on
   * an event that went at once; the log line's time is when it arrived.
   */
  lateMs?: number;
  /** The page's id for this event, the same on every resend (eventIds.ts): the bridge logs each once. */
  eid?: string;
  /**
   * OBS.dm-stall-diagnostics — the connection's state (netDiag.ts) on NET_DIAG_OUTCOMES: 'dropped' when a
   * silent / closed session ended; OBS.preworld-page-left-net, page_left / page_hidden and the waits given up
   * (connect_failed, login_refused, chargen_refused / enter_refused 'timeout') while the socket was open.
   */
  net?: NetDiag;
  /** chargen_ok / chargen_refused only: the requested HeritageGroup, 1–13 (an Olthoi refused by olthoi_play_disabled is code 2 + 12/13). */
  heritage?: number;
  /** 'handover' only: from the handover's start (or the hard cut) to back in the world, in ms; why and how (HANDOVER_REASONS / _PATHS). */
  handoverMs?: number;
  reason?: typeof HANDOVER_REASONS[number];
  path?: typeof HANDOVER_PATHS[number];
  /** 'handover' only: a running macro held this long (ms) for the move (the page's DrainHandover.noteYield). */
  yieldedMs?: number;
  /** 'handover' only: what kept it from a safe moment, comma-joined (HANDOVER_BLOCKERS). */
  blockers?: string;
  /** BUG.sleep-darkwake-resume-loop — 'resume_held' only: how long the hidden tab held a resume after the machine slept (token 'released'), or (OBS.resume-offline-wait) how long an attempt waited for the browser to come back online (token 'back_online' / 'offline_grace'). 'webgl_wait' (BUG.webgl-crash-block-wait): how long the boot waited out a graphics-crash block. */
  heldMs?: number;
  /** 'login_retry' only: why the page retried (LOGIN_RETRY_KINDS). */
  retry?: typeof LOGIN_RETRY_KINDS[number];
  /**
   * BUG.held-account-logon-failed — 'login_refused' / 'login_retry' only: a
   * tab of the player's browser held this world + account when the login was
   * refused. Absent otherwise.
   */
  heldByTab?: true;
  /**
   * OBS.login-refusal-identity — 'login_refused' / 'login_retry' / 'char_list'
   * / 'login_held' only (renderer telemetry/LoginTags.ts): `acct` 8 hex of a
   * salted SHA-256 of world + case-folded account (matches events of one
   * account on one world; never the account), `bid` a random id per browser
   * profile (8 hex), `tab` the page's AccountTabGuard id (≤ 40 chars).
   */
  acct?: string;
  bid?: string;
  tab?: string;
  /**
   * OBS.login-refusal-identity — 'login_refused' / 'login_retry' only, on an
   * account-in-use or "Client logon failed" refusal: whether the page asked
   * its other tabs who holds the account (HOLDER_QUERY_STATES), and with
   * 'ran' how many held it, how many tabs answered at all (older builds never
   * answer: a lower bound) and how many hold it with a closed session.
   */
  holderQuery?: typeof HOLDER_QUERY_STATES[number];
  holders?: number;
  tabs?: number;
  holdersClosed?: number;
  /**
   * UX.slow-server-waiting-line — SLOW_LINE_OUTCOMES only: the connecting
   * screen's "waiting for the server" line showed ('answer': the login had no
   * answer; 'list': answered, the character list late) and for how long (ms).
   */
  slowLine?: typeof SLOW_LINE_KINDS[number];
  slowLineShownMs?: number;
  /** 'connect_failed' only: the network was out (CONNECT_FAILED_CAUSES). */
  why?: typeof CONNECT_FAILED_CAUSES[number];
  /**
   * OBS.upgrade-aborted — 'connect_failed' (and 'login_retry' retry 'open_failed') only: ms from the socket's creation to its failure
   * (clamped to MAX_OPEN_MS), and whether the page was hidden when it failed.
   * 'dropped' carries `hidden` too (BUG.sleep-close-before-linkcheck): hidden when the session ended.
   */
  openMs?: number;
  hidden?: boolean;
  /** OBS.drop-during-logout — 'dropped' only: the session ended while the player's logout was pending (present only when true). */
  loggingOut?: true;
  /**
   * OBS.login-after-refusal — 'char_list' only: a login to the same world was
   * refused earlier on the page within 10 min (renderer
   * session/LoginRefusalMemory.ts). Whether this login used the same account
   * (case-insensitive) and password (as typed) as the latest refused attempt
   * (compared by in-page salted digests; neither is ever sent), ms since that
   * refusal, and how many refused attempts. Absent otherwise or when malformed.
   */
  afterRefusal?: AfterRefusalField;
}

export interface AfterRefusalField {
  sameAccount: boolean;
  samePassword: boolean;
  sinceRefusedMs: number;
  refusals: number;
}

/** The client's window (LoginRefusalMemory AFTER_REFUSAL_WINDOW_MS) plus slack for a slow digest. */
const MAX_AFTER_REFUSAL_MS = 15 * 60_000;
const MAX_AFTER_REFUSALS = 1000;

/**
 * The route's body limit (client_preworld and client_world share it). 4 KiB since
 * OBS.dm-stall-tx-ring: a worst-case first_minute with a full txRecent ring is ~2.4 KiB.
 * 6 KiB since OBS.context-loss-reentry (2026-12-22): eight losses with their re-entry fields
 * bring a worst-case first_minute to ~5 KiB (it was ~4.05 KiB, at the old limit).
 * 8 KiB since PERF.radeon-gfx1035-slow-first-minute: with `loaf` that worst case is ~6.05 KiB.
 */
export const CLIENT_PREWORLD_MAX_BODY = 8 * 1024;

/** A random page id: what the client puts on its WebSocket URL and on each event. */
export const TRACE_PATTERN = /^[a-z0-9]{8,32}$/;

function pick<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  return allowed.find(a => a === v) ?? null;
}

function match(v: unknown, re: RegExp): string | null {
  return typeof v === 'string' && re.test(v) ? v : null;
}

function uint(v: unknown, max: number): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null;
}

/** A list of listed identifiers (each at most once, in the list's order); null when not an array or none is listed. */
function pickList<T extends string>(v: unknown, allowed: readonly T[]): T[] | null {
  if (!Array.isArray(v)) return null;
  const out = allowed.filter(a => v.includes(a));
  return out.length ? out : null;
}

/** The trace id on a WebSocket upgrade URL (`?trace=`), or null. */
export function traceFromUrl(url: string | undefined): string | null {
  try {
    return match(new URL(url ?? '/', 'http://bridge.local').searchParams.get('trace'), TRACE_PATTERN);
  } catch { return null; }
}

const MAX_MS = 7 * 24 * 3600_000;

/** `{ lateMs }` when the event carries a valid one (it went out late), else nothing. */
export function lateField(v: unknown, max: number): { lateMs?: number } {
  const n = uint(v, max);
  return n === null ? {} : { lateMs: n };
}

/**
 * The outcomes that may carry `net` (OBS.dm-stall-diagnostics, OBS.preworld-page-left-net): a drop, the
 * player leaving or hiding the page, and the waits the page gave up on. The page sends it only while
 * the attempt's socket was open.
 */
export const NET_DIAG_OUTCOMES: ReadonlySet<PreworldOutcome> = new Set<PreworldOutcome>([
  'dropped', 'page_left', 'page_hidden', 'connect_failed', 'login_refused', 'chargen_refused', 'enter_refused',
]);

/** UX.slow-server-waiting-line — the outcomes that may carry slowLine / slowLineShownMs (renderer PreworldReporter SLOW_LINE_OUTCOMES). */
export const SLOW_LINE_OUTCOMES: ReadonlySet<PreworldOutcome> = new Set<PreworldOutcome>(['page_left', 'page_hidden', 'char_list', 'login_refused', 'connect_failed', 'dropped']);
export const SLOW_LINE_KINDS = ['answer', 'elsewhere', 'list'] as const;

/** `{ slowLine, slowLineShownMs }` when the kind is known and the ms a whole number within a day; else nothing. */
export function slowLineFields(b: Record<string, unknown>): Pick<ClientPreworldEvent, 'slowLine' | 'slowLineShownMs'> {
  const slowLine = pick(b.slowLine, SLOW_LINE_KINDS);
  const slowLineShownMs = uint(b.slowLineShownMs, 24 * 3600_000);
  return slowLine && slowLineShownMs !== null ? { slowLine, slowLineShownMs } : {};
}

/**
 * OBS.boot-page-left-progress — the outcomes that may carry shownMs / prerendered
 * (renderer PreworldReporter SHOWN_OUTCOMES), and only from the 'boot' screen.
 */
export const SHOWN_OUTCOMES: ReadonlySet<PreworldOutcome> = new Set<PreworldOutcome>(['page_left', 'page_hidden', 'boot_slow', 'boot_failed']);

/** `{ shownMs, prerendered }` from a boot-screen body: shownMs a whole ms within a week, prerendered exactly true; each dropped when malformed. */
export function shownFields(b: Record<string, unknown>): Pick<ClientPreworldEvent, 'shownMs' | 'prerendered'> {
  const shownMs = uint(b.shownMs, MAX_MS);
  return { ...(shownMs !== null ? { shownMs } : {}), ...(b.prerendered === true ? { prerendered: true as const } : {}) };
}

/**
 * OBS.visit-source — where the visit came from (renderer telemetry/VisitSource.ts), on a page's
 * first report: 'direct', 'internal', 'other' or the referring site's host name. A host name
 * only: lowercase letters, digits, dots and hyphens, so no path, query or typed text fits.
 */
export const VISIT_SOURCE_PATTERN = /^[a-z0-9][a-z0-9.-]{0,62}$/;
export function sourceField(v: unknown): { src?: string } {
  const src = match(v, VISIT_SOURCE_PATTERN);
  return src ? { src } : {};
}

/** UX.launcher-simple-select — the launcher A/B token, or nothing. */
export function launcherViewField(v: unknown): { lv?: 'short' | 'full' | 'short-all' } {
  const lv = pick(v, ['short', 'full', 'short-all'] as const);
  return lv ? { lv } : {};
}

/** Validate a posted body field by field; null when it is not an event. Unknown fields are dropped. */
export function sanitizeClientPreworld(body: unknown): ClientPreworldEvent | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const outcome = pick(b.outcome, PREWORLD_OUTCOMES);
  if (!outcome) return null;
  return {
    outcome,
    era: match(b.era, /^[a-z0-9-]{1,32}$/),
    server: match(b.server, /^[A-Za-z0-9._-]{1,64}$/),
    trace: match(b.trace, TRACE_PATTERN),
    build: match(b.build, /^[A-Za-z0-9._-]{1,64}$/),
    screen: pick(b.screen, PREWORLD_SCREENS),
    step: pick(b.step, CHARGEN_STEPS),
    code: uint(b.code, 0xffffffff),
    table: uint(b.table, 0xffffffff),
    token: match(b.token, /^[A-Za-z][A-Za-z0-9_]{0,79}$/),
    count: uint(b.count, 1000),
    pageMs: uint(b.pageMs, MAX_MS),
    screenMs: uint(b.screenMs, MAX_MS),
    sinceLoginMs: uint(b.sinceLoginMs, MAX_MS),
    sinceEnterMs: uint(b.sinceEnterMs, MAX_MS),
    stage: pick(b.stage, BOOT_STAGES),
    progress: uint(b.progress, 100),
    doneKB: uint(b.doneKB, MAX_KB),
    totalKB: uint(b.totalKB, MAX_KB),
    cache: pick(b.cache, BOOT_CACHE_STATES),
    caps: pickList(b.caps, CAPABILITY_ISSUES),
    ...(SHOWN_OUTCOMES.has(outcome) && b.screen === 'boot' ? shownFields(b) : {}),
    ...sourceField(b.src),
    ...launcherViewField(b.lv),
    ...streamField(b.stream),
    ...streamOpenField(b.streamOpen),
    ...lateField(b.lateMs, MAX_MS),
    ...eidField(b.eid),
    ...(NET_DIAG_OUTCOMES.has(outcome) ? netDiagField(b.net) : {}),
    ...(outcome === 'handover' ? handoverFields(b) : {}),
    ...(outcome === 'login_retry' ? loginRetryField(b.retry) : {}),
    ...(outcome === 'resume_held' || outcome === 'webgl_wait' ? heldMsField(b.heldMs) : {}),
    ...(outcome === 'login_refused' || outcome === 'login_retry' ? heldByTabField(b.heldByTab) : {}),
    ...(outcome === 'login_refused' || outcome === 'login_retry' ? holderQueryFields(b) : {}),
    ...(IDENTITY_OUTCOMES.has(outcome) ? identityFields(b) : {}),
    ...(outcome === 'char_list' ? afterRefusalField(b.afterRefusal) : {}),
    ...(SLOW_LINE_OUTCOMES.has(outcome) ? slowLineFields(b) : {}),
    ...(outcome === 'connect_failed' ? connectFailedWhyField(b.why) : {}),
    ...(outcome === 'connect_failed' || (outcome === 'login_retry' && b.retry === 'open_failed') ? connectFailedOpenFields(b) : {}),
    // BUG.sleep-close-before-linkcheck — whether the page was hidden when the session dropped.
    ...(outcome === 'dropped' && typeof b.hidden === 'boolean' ? { hidden: b.hidden } : {}),
    // OBS.drop-during-logout — the drop came while a logout was pending: the Disconnected screen by design.
    ...(outcome === 'dropped' && b.loggingOut === true ? { loggingOut: true as const } : {}),
    ...(outcome === 'chargen_ok' || outcome === 'chargen_refused' ? heritageField(b.heritage) : {}),
  };
}

/** `{ heldMs }` when it is a whole number of ms within a week (a laptop can sleep for days), else nothing. */
export function heldMsField(v: unknown): { heldMs?: number } {
  const n = uint(v, 7 * 24 * 3600_000);
  return n !== null ? { heldMs: n } : {};
}

/** HeritageGroup's range (ACE HeritageGroup.cs: Aluvian 1 … OlthoiAcid 13). */
const MAX_HERITAGE = 13;

/** `{ heritage }` when it is a known HeritageGroup (1–13), else nothing. */
export function heritageField(v: unknown): { heritage?: number } {
  const n = uint(v, MAX_HERITAGE);
  return n !== null && n >= 1 ? { heritage: n } : {};
}

/**
 * `{ stream }` when the body carries valid streamed-set reports: each entry
 * needs a known scope and every number in bounds (an entry with any field
 * out of bounds is dropped whole), one per scope, at most MAX_BOOT_STREAMS.
 */
export function streamField(v: unknown): { stream?: BootStream[] } {
  if (!Array.isArray(v)) return {};
  const out: BootStream[] = [];
  for (const e of v.slice(0, 16)) { // the 4 KiB body holds few more
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const r = e as Record<string, unknown>;
    const scope = pick(r.scope, BOOT_STREAM_SCOPES);
    const ms = uint(r.ms, MAX_STREAM_MS);
    const worldCacheMs = uint(r.worldCacheMs, MAX_STREAM_MS);
    const netBytes = uint(r.netBytes, MAX_STREAM_BYTES);
    const cacheBytes = uint(r.cacheBytes, MAX_STREAM_BYTES);
    const cacheObjects = uint(r.cacheObjects, MAX_STREAM_OBJECTS);
    if (!scope || ms === null || worldCacheMs === null || netBytes === null || cacheBytes === null || cacheObjects === null
      || typeof r.worldCached !== 'boolean' || out.some((o) => o.scope === scope)) continue;
    out.push({ scope, ms, worldCacheMs, worldCached: r.worldCached, netBytes, cacheBytes, cacheObjects, ...streamPhasesField(r.phases), ...streamNetField(r.net) });
    if (out.length >= MAX_BOOT_STREAMS) break;
  }
  return out.length ? { stream: out } : {};
}

/** `{ why }` when it is a known CONNECT_FAILED_CAUSES value, else nothing. */
export function connectFailedWhyField(v: unknown): Pick<ClientPreworldEvent, 'why'> {
  const why = pick(v, CONNECT_FAILED_CAUSES);
  return why ? { why } : {};
}

/** `{ heldByTab: true }` when it is exactly true, else nothing. */
export function heldByTabField(v: unknown): Pick<ClientPreworldEvent, 'heldByTab'> {
  return v === true ? { heldByTab: true } : {};
}

/** `{ acct, bid, tab }`, each only when well formed (8 hex / 8 hex / ≤ 40 of [A-Za-z0-9-]). */
export function identityFields(b: Record<string, unknown>): Pick<ClientPreworldEvent, 'acct' | 'bid' | 'tab'> {
  const acct = match(b.acct, /^[0-9a-f]{8}$/);
  const bid = match(b.bid, /^[0-9a-f]{8}$/);
  const tab = match(b.tab, /^[A-Za-z0-9-]{1,40}$/);
  return { ...(acct ? { acct } : {}), ...(bid ? { bid } : {}), ...(tab ? { tab } : {}) };
}

/** `{ holderQuery }` (a known state), with its three counts when 'ran' and all in bounds; else nothing. */
export function holderQueryFields(b: Record<string, unknown>): Pick<ClientPreworldEvent, 'holderQuery' | 'holders' | 'tabs' | 'holdersClosed'> {
  const holderQuery = pick(b.holderQuery, HOLDER_QUERY_STATES);
  if (!holderQuery) return {};
  if (holderQuery !== 'ran') return { holderQuery };
  const holders = uint(b.holders, MAX_HOLDER_TABS);
  const tabs = uint(b.tabs, MAX_HOLDER_TABS);
  const holdersClosed = uint(b.holdersClosed, MAX_HOLDER_TABS);
  return holders === null || tabs === null || holdersClosed === null ? { holderQuery } : { holderQuery, holders, tabs, holdersClosed };
}

/** `{ retry }` when it is a known LOGIN_RETRY_KINDS value, else nothing. */
export function loginRetryField(v: unknown): Pick<ClientPreworldEvent, 'retry'> {
  const retry = pick(v, LOGIN_RETRY_KINDS);
  return retry ? { retry } : {};
}

/**
 * `{ afterRefusal }` when it is an object of exactly two booleans and two
 * in-bounds integers (refusals at least 1); anything else, or any extra key,
 * drops it whole.
 */
export function afterRefusalField(v: unknown): Pick<ClientPreworldEvent, 'afterRefusal'> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const r = v as Record<string, unknown>;
  const keys = Object.keys(r).sort();
  if (keys.join(',') !== 'refusals,sameAccount,samePassword,sinceRefusedMs') return {};
  const sinceRefusedMs = uint(r.sinceRefusedMs, MAX_AFTER_REFUSAL_MS);
  const refusals = uint(r.refusals, MAX_AFTER_REFUSALS);
  if (typeof r.sameAccount !== 'boolean' || typeof r.samePassword !== 'boolean' || sinceRefusedMs === null || refusals === null || refusals < 1) return {};
  return { afterRefusal: { sameAccount: r.sameAccount, samePassword: r.samePassword, sinceRefusedMs, refusals } };
}

/** The 'handover' outcome's own fields, each only when valid. */
function handoverFields(b: Record<string, unknown>): Pick<ClientPreworldEvent, 'handoverMs' | 'reason' | 'path' | 'yieldedMs' | 'blockers'> {
  const ms = uint(b.handoverMs, 24 * 3600_000);
  const reason = pick(b.reason, HANDOVER_REASONS);
  const path = pick(b.path, HANDOVER_PATHS);
  const yielded = uint(b.yieldedMs, 24 * 3600_000);
  const sent: unknown[] = Array.isArray(b.blockers) ? b.blockers : [];
  const blockers = HANDOVER_BLOCKERS.filter((x) => sent.includes(x)).join(',');
  return { ...(ms !== null ? { handoverMs: ms } : {}), ...(reason ? { reason } : {}), ...(path ? { path } : {}), ...(yielded !== null ? { yieldedMs: yielded } : {}), ...(blockers ? { blockers } : {}) };
}

/** The longest openMs kept; a longer one is clamped (an OS connect gives up within ~2 min; ours at 15 s). */
export const MAX_OPEN_MS = 10 * 60_000;

/**
 * OBS.upgrade-aborted — `{ openMs, hidden }` from a connect_failed body: openMs a finite
 * non-negative number (rounded, clamped to MAX_OPEN_MS), hidden a boolean; each dropped when malformed.
 */
export function connectFailedOpenFields(b: Record<string, unknown>): Pick<ClientPreworldEvent, 'openMs' | 'hidden'> {
  const ms = b.openMs;
  return {
    ...(typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? { openMs: Math.min(Math.round(ms), MAX_OPEN_MS) } : {}),
    ...(typeof b.hidden === 'boolean' ? { hidden: b.hidden } : {}),
  };
}
