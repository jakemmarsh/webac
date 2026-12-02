/**
 * perf-measure-lib - shared guards and a pure helper for the Phase 0 measurement tools
 * (perf-login-hitch, perf-material-census, perf-park, perf-profile-full).
 *
 * - refuseAttach: these tools launch their own muted Chromium; the CDP attach path
 *   (tools/lib/game-session.ts openSession) does not add --mute-audio, so attach is refused.
 * - assertLocalTarget: the page URL host and its bridge= value must be loopback, so a measurement
 *   tool (which sends admin commands) can never be pointed at a hosted or live environment by an
 *   AC_URL / AC_BASE / AC_BRIDGE environment override. AC_ALLOW_REMOTE=1 overrides.
 * - tagLongFrame: pairs each long frame with the portal-space state before and after it.
 * - isTunnelVisible / isWorldCovered / PORTAL_RECORDER_JS: the "teleport animation active" predicate, the
 *   "world hidden from the player" predicate, and the one per-rAF state recorder (perf-login-hitch and
 *   hitch-probe both use them). longFrameStates / coveredCadence / coverSplit answer "which long frames
 *   can the player see".
 * - tunnelCadence: frame cadence while the tunnel is visible, from main-thread rAF ticks and, when
 *   the page exposes it, from window.__ac.portalTunnel.frames (the worker-drawn tunnel: on by default in the
 *   DreamWeave edition, off with ?portalworker=0, so an OFF run must put portalworker=0 in AC_URL).
 * - perFrameDeltas: per-animation-frame counter deltas (perf-chat-layout).
 * - phaseAt: the phase in force at a page time (long frames are attributed by START time, not delivery time).
 * - chooseProfileClock / profileTimeToPage / mapProfileSamples: CPU-profile timestamp -> page time (exact NavigationStart offset,
 *   bracket as check and fallback). analysisBasis / basisMismatch: refuse to compare result files with different bases.
 */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Exit non-zero when --attach or AC_ATTACH is present (unmuted CDP path). */
export function refuseAttach(tool: string, argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): void {
  if (argv.includes('--attach') || env.AC_ATTACH) {
    console.error(`[${tool}] --attach / AC_ATTACH is not supported: an attached Chrome is not launched with --mute-audio. This tool launches its own muted Chromium.`);
    process.exit(1);
  }
}

/** Returns an error message when the URL or its bridge= value is not loopback, else null. Pure. */
export function localTargetError(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return `unparseable URL: ${url.replace(/password=[^&]*/, 'password=...')}`; }
  if (!LOOPBACK.has(u.hostname)) return `page host ${u.hostname} is not localhost / 127.0.0.1 / [::1]`;
  const bridge = u.searchParams.get('bridge');
  if (bridge) {
    let b: URL;
    try { b = new URL(bridge); } catch { return `unparseable bridge= value: ${bridge}`; }
    if (!LOOPBACK.has(b.hostname)) return `bridge host ${b.hostname} is not localhost / 127.0.0.1 / [::1]`;
  }
  return null;
}

/** Exit 2 unless the target is local (override: AC_ALLOW_REMOTE=1). Call before any navigation. */
export function assertLocalTarget(tool: string, url: string, env: NodeJS.ProcessEnv = process.env): void {
  const err = localTargetError(url);
  if (err && env.AC_ALLOW_REMOTE !== '1') {
    console.error(`[${tool}] refusing non-local target: ${err}. These tools send admin commands; set AC_ALLOW_REMOTE=1 only if you mean it.`);
    process.exit(2);
  }
}

/** The portal-space state a per-rAF record carries: gameUI.portalSpaceState / portalSpaceCovering / worldHiddenByPortalSpace. */
export interface PortalState { st: unknown; cover: boolean | null; hid: boolean | null }
/** `state` is optional so older callers (and the cadence code, which reads only `tunnel`) keep working. */
export interface StateRecord { t: number; tunnel: boolean; state?: PortalState }
export type TunnelTransition = 'in' | 'out' | 'inside' | 'none';
export interface FrameTag { before: boolean; after: boolean; tunnel: boolean; transition: TunnelTransition }

/** The records bracketing a long frame: prev = last record with t <= start, next = first with t >= end (the last record when none is later). The one lookup tagLongFrame and longFrameStates share. */
function locateRecords(records: StateRecord[], start: number, end: number): { prev: StateRecord | undefined; next: StateRecord | undefined } {
  let prev: StateRecord | undefined;
  for (let i = records.length - 1; i >= 0; i--) if (records[i].t <= start) { prev = records[i]; break; }
  const next = records.find((r) => r.t >= end) ?? records[records.length - 1];
  return { prev, next };
}

/**
 * Tag a long frame [start, end] (page ms) with the portal-space state BEFORE it and AFTER it.
 * `records` are per-rAF-tick samples sorted by t; the record at tick t_k holds the state after the
 * work of the frame that ended at t_k. before = last record with t <= start; after = first record
 * with t >= end (the last record when none is later). A frame is tunnel when before || after.
 * With no earlier record, `before` is false.
 */
export function tagLongFrame(records: StateRecord[], start: number, end: number): FrameTag {
  const { prev, next } = locateRecords(records, start, end);
  const before = !!prev && prev.tunnel;
  const after = !!next && next.tunnel;
  const transition: TunnelTransition = before && after ? 'inside' : after ? 'in' : before ? 'out' : 'none';
  return { before, after, tunnel: before || after, transition };
}

/**
 * The "teleport animation active" predicate, shared by every tool that tags frames. NAME CAVEAT: despite
 * "tunnel visible" this is NOT "the world is covered". It is true through the WorldFadeOut and WorldFadeIn
 * states (1 and 6), where the world is still drawn (fading), and through TunnelFadeOut (5), so use
 * isWorldCovered for "can the player see the world". A frame is tunnel-visible when
 * the teleport animation state is anything but Off (TeleportAnimState in
 * packages/renderer/src/effects/PortalSpaceModel.ts: 1 WorldFadeOut, 2 TunnelFadeIn, 3 Tunnel,
 * 4 TunnelContinue, 5 TunnelFadeOut, 6 WorldFadeIn), OR the portal-space cover is up
 * (gameUI.portalSpaceCovering), OR the world draw is hidden under it (gameUI.worldHiddenByPortalSpace).
 * An unknown state (null: the page had not exposed gameUI yet) is not tunnel. This is byte-identical in
 * meaning to the inline `tunnelOf` it replaced in perf-login-hitch (so old JSON stays reproducible): an
 * undefined state would count as tunnel there too, but the recorder always writes null or a number.
 */
export function isTunnelVisible(f: { st: unknown; cover: boolean | null; hid: boolean | null }): boolean {
  return (f.st !== null && f.st !== 0 && f.st !== 'off' && f.st !== 'Off') || f.cover === true || f.hid === true;
}

/**
 * "The tunnel is on screen" predicate (the name predates the finding: it does NOT mean the world is harmless to
 * stall under). True when the portal-space cover is up (gameUI.portalSpaceCovering = GameUI.tunnelUp: the tunnel
 * overlay is mounted, or the teleport state is Tunnel or TunnelContinue) OR the world draw is hidden
 * (gameUI.worldHiddenByPortalSpace = tunnelUp and state != TunnelFadeOut). The second implies the first, so in
 * practice this equals `cover === true`; both are tested so it stays right if the page reports them independently.
 * What the player sees: while this is true they look at the opaque full-screen TUNNEL overlay, never the world, so
 * a long frame here freezes the tunnel (the tunnel is drawn on the main thread today). State 5 (TunnelFadeOut)
 * is included: the world draws again under the still-opaque overlay (its first draw happens there), but the
 * overlay is what is on screen. In states 1 (WorldFadeOut) and 6 (WorldFadeIn) this is false and the WORLD is on
 * screen, so a long frame there freezes the world. Null (page not ready) is false here; shownPlane keeps that
 * case apart as 'unknown'.
 */
export function isWorldCovered(f: { cover: boolean | null; hid: boolean | null }): boolean {
  return f.cover === true || f.hid === true;
}

export type ShownPlane = 'tunnel' | 'world' | 'unknown';

/**
 * What is on screen for a portal record: 'tunnel' when cover === true or hid === true (a stall freezes the
 * tunnel), 'unknown' when there is no record or cover is null (the page's game UI does not exist yet: boot and
 * loading frames), else 'world' (a stall freezes the world).
 */
export function shownPlane(f: { cover: boolean | null; hid: boolean | null } | null | undefined): ShownPlane {
  if (!f || f.cover === null) return 'unknown';
  return f.cover === true || f.hid === true ? 'tunnel' : 'world';
}

/** A per-rAF record as the page recorder writes it (window.__fr). `phase` is window.__phase when a tool sets one. */
export interface RafRecord { t: number; d: number; st: unknown; cover: boolean | null; hid: boolean | null; phase?: string }

/** The StateRecord for one per-rAF page record: tunnel flag plus the state it was computed from. */
export function stateRecordOf(f: { t: number; st: unknown; cover: boolean | null; hid: boolean | null }): StateRecord {
  return { t: f.t, tunnel: isTunnelVisible(f), state: { st: f.st, cover: f.cover, hid: f.hid } };
}

/** A StateRecord whose `tunnel` flag is isWorldCovered, for the covered-only cadence. A record without state is not covered. */
export function coveredRecordOf(r: StateRecord): StateRecord {
  return { t: r.t, tunnel: !!r.state && isWorldCovered(r.state) };
}

export interface LongFrameStates {
  /** The portal state record before / after the frame, as tagLongFrame finds them; null when absent or the record carries no state. */
  stateBefore: PortalState | null;
  stateAfter: PortalState | null;
  /** isWorldCovered of each = tunnel on screen (false when the state is null; see `shows` to tell that from world). */
  covered: { before: boolean; after: boolean };
  /** shownPlane of each: what the player is looking at before / after the frame. */
  shows: { before: ShownPlane; after: ShownPlane };
}

/** The numeric portal state around a long frame, from the same lookup tagLongFrame uses (so the two cannot disagree). */
export function longFrameStates(records: StateRecord[], start: number, end: number): LongFrameStates {
  const { prev, next } = locateRecords(records, start, end);
  const stateBefore = prev?.state ?? null, stateAfter = next?.state ?? null;
  return { stateBefore, stateAfter, covered: { before: !!stateBefore && isWorldCovered(stateBefore), after: !!stateAfter && isWorldCovered(stateAfter) }, shows: { before: shownPlane(stateBefore), after: shownPlane(stateAfter) } };
}

/** Just the `covered` and `shows` keys of longFrameStates, for tools that do not write the full state records. */
export function coverFields(ls: LongFrameStates): { covered: LongFrameStates['covered']; shows: LongFrameStates['shows'] } {
  return { covered: ls.covered, shows: ls.shows };
}

export interface CoverSplitBucket { n: number; over100: number; over250: number; worstMs: number }
export interface CoverSplit { n: number; covered: CoverSplitBucket; visible: CoverSplitBucket; edge: CoverSplitBucket; unknown: CoverSplitBucket }

/**
 * Split long frames by what the player is looking at (shownPlane before and after the frame). Exhaustive and
 * mutually exclusive: n = covered.n + visible.n + edge.n + unknown.n.
 *  - covered = TUNNEL on screen both before and after: a stall here freezes the tunnel.
 *  - visible = WORLD on screen both before and after: a stall here freezes the world.
 *  - edge = tunnel one side, world the other (the frame that raises or lowers the cover).
 *  - unknown = either side has no record or no game UI yet (boot / loading); never counted in the other three.
 * over100 / over250 count durations strictly greater than 100 / 250 ms (as tunnelCadence does); `dur` is ms.
 */
export function coverSplit(rows: Array<{ dur: number; shows: { before: ShownPlane; after: ShownPlane } }>): CoverSplit {
  const b = (): CoverSplitBucket => ({ n: 0, over100: 0, over250: 0, worstMs: 0 });
  const out: CoverSplit = { n: rows.length, covered: b(), visible: b(), edge: b(), unknown: b() };
  for (const r of rows) {
    const { before, after } = r.shows;
    const k = before === 'unknown' || after === 'unknown' ? out.unknown : before === 'tunnel' && after === 'tunnel' ? out.covered : before === 'world' && after === 'world' ? out.visible : out.edge;
    k.n++; if (r.dur > 100) k.over100++; if (r.dur > 250) k.over250++; k.worstMs = Math.max(k.worstMs, r.dur);
  }
  return out;
}

/** One window of the arrival cover in page time: [start, end] ms, closed. end is Infinity when the recording ends inside it. */
export interface ArrivalWindow { start: number; end: number }

/**
 * Each maximal run of states in `states`, as windows: from the t of its first entry to the t of the first entry after it
 * whose state is not in the set (Infinity when the sequence ends inside). `st` is the number the recorder writes.
 */
function stateRunWindows(seq: Array<{ t: number; st: unknown }>, states: readonly number[]): ArrivalWindow[] {
  const out: ArrivalWindow[] = [];
  let open: ArrivalWindow | null = null;
  for (const e of [...seq].sort((a, b) => a.t - b.t)) {
    const inRun = typeof e.st === 'number' && states.includes(e.st);
    if (inRun && !open) { open = { start: e.t, end: Infinity }; out.push(open); }
    else if (!inRun && open) { open.end = e.t; open = null; }
  }
  return out;
}

/**
 * The arrival cover windows of a login (or teleport) state sequence: each maximal run of states 4 (TunnelContinue, called
 * CONTINUE) and 5 (TunnelFadeOut), from the t of its first entry to the t of the first entry after it whose state is
 * neither (Infinity when the sequence ends inside). State 3 is `Tunnel` (the tunnel before CONTINUE): see loginCoverWindows.
 * The enum is packages/renderer/src/effects/PortalSpaceModel.ts.
 */
export function arrivalWindows(seq: Array<{ t: number; st: unknown }>): ArrivalWindow[] {
  return stateRunWindows(seq, [4, 5]);
}

/**
 * The login cover windows: each maximal run of states 3 (Tunnel), 4 (TunnelContinue) and 5 (TunnelFadeOut). Pass them to
 * arrivalWorstMs for `loaf.loginCoverWorstMs`: the same rule as `loaf.arrivalWorstMs`, over a window that also holds state 3,
 * so work moved from the startGame frame into the tunnel before CONTINUE still shows up.
 */
export function loginCoverWindows(seq: Array<{ t: number; st: unknown }>): ArrivalWindow[] {
  return stateRunWindows(seq, [3, 4, 5]);
}

/**
 * The tunnel-before-CONTINUE windows: each maximal run of state 3 (Tunnel) alone. Pass them to arrivalWorstMs for
 * `loaf.state3WorstMs`, the worst covered frame inside state 3 (the frame the HUD-first build moves work into). Same rule and
 * RECORD_LAG_MS allowance as `loaf.loginCoverWorstMs`; no window (the run never entered state 3) means the row is null, not 0.
 */
export function state3Windows(seq: Array<{ t: number; st: unknown }>): ArrivalWindow[] {
  return stateRunWindows(seq, [3]);
}

/**
 * The worst long frame that overlaps the arrival cover: any frame in coverSplit's `covered` OR `edge` bucket whose
 * [start, start + dur] interval touches one of the given windows (edges inclusive; the arrival windows of states 4-5 for
 * `loaf.arrivalWorstMs`, the login cover windows of states 3-5 for `loaf.loginCoverWorstMs`). Why it exists: coverSplit puts a
 * frame in `covered` only when the tunnel is up both before AND after it, so the frozen startGame frame that begins a
 * few ms before the state-4 record (world before, tunnel after) lands in `edge`, and `loaf.covered.worstMs` then
 * reports the next largest frame (the shader warm-up frame) instead. An A/B on the arrival work compared different
 * frames run to run, and a 1.6 s freeze could vanish from the headline number. The window test keeps out edge frames
 * that are not part of the arrival (a frame that raises or lowers a cover unrelated to it); `visible` and `unknown`
 * frames are never counted. It counts BOTH the raising edge frame (world -> tunnel) and the lowering one (tunnel ->
 * world, the reveal frame): that is intended, because the reveal frame is a real hitch the player sees. The window
 * start is loosened by RECORD_LAG_MS because the recorder's state can land one record late, so the rising-edge frame
 * may END just before the state-4 record. A cost measure only: no gate, no content row. 0 when no frame qualifies
 * in the given windows (callers pass none when the run had no arrival cover and report null instead).
 */
/** Allowance for the recorder's one-record-late state changes (PORTAL_RECORDER_JS caveat): how far before a window start a frame may end and still count. */
export const RECORD_LAG_MS = 50;

export function arrivalWorstMs(frames: Array<{ start: number; dur: number; shows: { before: ShownPlane; after: ShownPlane } }>, windows: ArrivalWindow[]): number {
  let worst = 0;
  for (const f of frames) {
    const { before, after } = f.shows;
    if (before === 'unknown' || after === 'unknown' || (before === 'world' && after === 'world')) continue;
    if (windows.some((w) => f.start <= w.end && f.start + f.dur >= w.start - RECORD_LAG_MS)) worst = Math.max(worst, f.dur);
  }
  return worst;
}

/**
 * Page script: records one RafRecord per animation frame into window.__fr (the record at tick t holds
 * the state AFTER that frame's work). Install it before the page loads (addInitScript) or on a running
 * page (evaluate). Idempotent. Clock = performance.now(), the same clock as Long Animation Frames.
 * Caveat: "the record holds the state AFTER that tick's frame" depends on this rAF callback running after GameUI's
 * own teleport rAF loop in the same browser frame, which is registration order, not a guarantee. A state change
 * can therefore land one record late, so the `edge` bucket of coverSplit is one frame fuzzy at state transitions.
 */
export const PORTAL_RECORDER_JS = `(() => {
  if (window.__frRec) return; window.__frRec = true; window.__fr = window.__fr || [];
  let last = -1;
  requestAnimationFrame(function tick(t) {
    const ui = window.__ac && window.__ac.gameUI;
    if (last >= 0) window.__fr.push({ t, d: t - last, st: ui ? ui.portalSpaceState : null, cover: ui ? !!ui.portalSpaceCovering : null, hid: ui ? !!ui.worldHiddenByPortalSpace : null, phase: window.__phase });
    last = t; requestAnimationFrame(tick);
  });
})()`;

/** Page expression: window.__ac.portalTunnel.frames copied to plain objects, or null when the page does not expose it. */
export const PORTAL_TUNNEL_FRAMES_JS = `(() => { const p = window.__ac && window.__ac.portalTunnel; return p && Array.isArray(p.frames) ? p.frames.map((f) => ({ t: f.t, source: f.source })) : null; })()`;

/** One tunnel frame as the worker/main tunnel renderer reports it: t in main-clock ms (performance.now()). */
export interface TunnelFrame { t: number; source: 'worker' | 'main' }

/** What the page's portalTunnel.frames payload held: the valid frames, the raw entry count, and how many entries were malformed. */
export interface NormalizedTunnelFrames { frames: TunnelFrame[]; rawFrames: number; droppedMalformed: number }

/**
 * Validate the page's portalTunnel.frames payload; null when absent or not an array. Malformed entries
 * are dropped but counted, so a schema mismatch shows as droppedMalformed == rawFrames rather than as
 * "the worker rendered nothing".
 */
export function normalizeTunnelFrames(raw: unknown): NormalizedTunnelFrames | null {
  if (!Array.isArray(raw)) return null;
  const frames: TunnelFrame[] = [];
  for (const f of raw) {
    const r = f as { t?: unknown; source?: unknown } | null;
    if (r && typeof r.t === 'number' && Number.isFinite(r.t) && (r.source === 'worker' || r.source === 'main')) frames.push({ t: r.t, source: r.source });
  }
  return { frames, rawFrames: raw.length, droppedMalformed: raw.length - frames.length };
}

export interface TunnelCadence {
  /** Frames inside tunnel-visible spans (for portalTunnel: inside the extended span windows, see tunnelCadence). */
  frames: number;
  /** Interior gaps only: between two frames of one span. The gaps INTO and OUT OF a span are the entry / exit fields. */
  maxGapMs: number;
  gapsOver50: number;
  gapsOver100: number;
  /** Nearest-rank 95th percentile of the interior gaps (0 with no gap). */
  p95GapMs: number;
  /** 'main-raf' (main-thread rAF ticks), or 'portalTunnel:worker' / 'portalTunnel:main' / 'portalTunnel:mixed' / 'portalTunnel:none'. */
  source: string;
  /** Number of separate tunnel-visible spans (one per teleport). */
  spans: number;
  /** main-raf only: per span, the gap into its first tick and out of its last (null at the start / end of the recording). */
  spanEdges?: Array<{ start: number; end: number; entryGapMs: number | null; exitGapMs: number | null }>;
  /** main-raf only: the worst entry / exit gap over all spans (null when no span has that edge). */
  maxEntryGapMs?: number | null;
  maxExitGapMs?: number | null;
  /** portalTunnel only: payload entries seen, and how many were malformed (dropped). */
  rawFrames?: number;
  droppedMalformed?: number;
}

/** Spans over time-sorted records, with the index of each span's first and last record. */
function spanIndexes(sorted: StateRecord[]): Array<{ i: number; j: number }> {
  const out: Array<{ i: number; j: number }> = [];
  for (let k = 0; k < sorted.length; k++) {
    if (!sorted[k].tunnel) continue;
    const open = out[out.length - 1];
    if (open && open.j === k - 1) open.j = k; else out.push({ i: k, j: k });
  }
  return out;
}

/**
 * Tunnel-visible spans: maximal runs of consecutive per-rAF records whose `tunnel` flag is true. A
 * span is [t of the run's first tunnel record, t of its last tunnel record]. The record at tick t holds
 * the state AFTER the frame that ended at t, so the frame that raises the cover is the span's first
 * record and the frame that tears it down ends at the first non-tunnel record after the span.
 */
export function tunnelSpans(records: StateRecord[]): Array<{ start: number; end: number }> {
  const sorted = [...records].sort((a, b) => a.t - b.t);
  return spanIndexes(sorted).map(({ i, j }) => ({ start: sorted[i].t, end: sorted[j].t }));
}

function cadenceOf(spans: Array<{ times: number[] }>, source: string): TunnelCadence {
  const gaps: number[] = [];
  let frames = 0;
  for (const s of spans) {
    frames += s.times.length;
    for (let i = 1; i < s.times.length; i++) gaps.push(s.times[i] - s.times[i - 1]);
  }
  const sorted = [...gaps].sort((a, b) => a - b);
  const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)] : 0;
  const r1 = (v: number) => Math.round(v * 10) / 10;
  return {
    frames, maxGapMs: r1(sorted.length ? sorted[sorted.length - 1] : 0), gapsOver50: gaps.filter((g) => g > 50).length,
    gapsOver100: gaps.filter((g) => g > 100).length, p95GapMs: r1(p95), source, spans: spans.length,
  };
}

/**
 * Frame cadence while the tunnel is visible. Clock assumption: the worker's frame `t` is main-clock
 * performance.now() ms, the same clock as the rAF records, whose `t` is the frame START (the rAF callback's timestamp).
 *  - main: the main-thread rAF ticks whose record is tunnel-visible; maxGapMs / gapsOver* / p95GapMs are
 *    INTERIOR gaps (between two ticks of one span, never across spans). The edge gaps are separate:
 *    entryGapMs = previous record -> the span's first record (the 'in' frame that raised the cover) and
 *    exitGapMs = the span's last record -> the next record (the frame that tore it down); null where the
 *    recording starts or ends inside the span. maxEntryGapMs / maxExitGapMs are the worst of each.
 *  - portalTunnel (null unless `tunnel` is given): the timestamps the tunnel renderer reports. A span's
 *    window is [span start, the next record's t) (+Infinity for the last span), so frames a worker
 *    presents while the main thread is stalled past the span's last tick are counted: that is the case
 *    this metric exists for. Interior gaps as above; rawFrames / droppedMalformed come from the payload.
 * Thresholds are strictly greater than 50 / 100 ms (matches perf-soak-lib).
 */
export function tunnelCadence(records: StateRecord[], tunnel?: NormalizedTunnelFrames | null): { main: TunnelCadence; portalTunnel: TunnelCadence | null } {
  const sorted = [...records].sort((a, b) => a.t - b.t);
  const idx = spanIndexes(sorted);
  const main = cadenceOf(idx.map(({ i, j }) => ({ times: sorted.slice(i, j + 1).map((r) => r.t) })), 'main-raf');
  const spanEdges = idx.map(({ i, j }) => ({
    start: sorted[i].t, end: sorted[j].t,
    entryGapMs: i > 0 ? Math.round((sorted[i].t - sorted[i - 1].t) * 10) / 10 : null,
    exitGapMs: j < sorted.length - 1 ? Math.round((sorted[j + 1].t - sorted[j].t) * 10) / 10 : null,
  }));
  const worst = (vals: Array<number | null>): number | null => { const v = vals.filter((x): x is number => x !== null); return v.length ? Math.max(...v) : null; };
  main.spanEdges = spanEdges;
  main.maxEntryGapMs = worst(spanEdges.map((e) => e.entryGapMs));
  main.maxExitGapMs = worst(spanEdges.map((e) => e.exitGapMs));
  if (!tunnel) return { main, portalTunnel: null };
  const fs = [...tunnel.frames].sort((a, b) => a.t - b.t);
  const inSpans = idx.map(({ i, j }) => {
    const lo = sorted[i].t, hi = j < sorted.length - 1 ? sorted[j + 1].t : Infinity;
    return fs.filter((f) => f.t >= lo && f.t < hi);
  });
  const kinds = new Set(inSpans.flat().map((f) => f.source));
  const source = kinds.size === 0 ? 'portalTunnel:none' : kinds.size === 1 ? `portalTunnel:${[...kinds][0]}` : 'portalTunnel:mixed';
  const pt = cadenceOf(inSpans.map((a) => ({ times: a.map((f) => f.t) })), source);
  pt.rawFrames = tunnel.rawFrames;
  pt.droppedMalformed = tunnel.droppedMalformed;
  return { main, portalTunnel: pt };
}

/**
 * tunnelCadence over covered-only spans: the same shape as tunnelCadence, but a span is a run of records whose
 * world is hidden (isWorldCovered), not the whole teleport animation. Records must carry `state`
 * (stateRecordOf); one without it counts as not covered.
 */
export function coveredCadence(records: StateRecord[], tunnel?: NormalizedTunnelFrames | null): ReturnType<typeof tunnelCadence> {
  return tunnelCadence(records.map(coveredRecordOf), tunnel);
}

/** A CDP sample bracketed by the page's rAF counter read before and after the metrics call. */
export interface BracketedSample { frameBefore: number; frameAfter: number; layout: number; style: number }

/**
 * Keep only samples whose rAF counter did not move across the CDP round trip, so the metrics belong to
 * the frame the counter names. Pure. Kept samples get frame = frameAfter (== frameBefore).
 */
export function keepConsistentSamples<T extends BracketedSample>(samples: T[]): { kept: Array<T & CounterSample>; discarded: number } {
  const kept: Array<T & CounterSample> = [];
  for (const s of samples) if (s.frameBefore === s.frameAfter) kept.push({ ...s, frame: s.frameAfter });
  return { kept, discarded: samples.length - kept.length };
}

/** One CDP sample taken right after an animation frame: the page's rAF counter and the cumulative counters. */
export interface CounterSample { frame: number; layout: number; style: number }
export interface PerFrameDeltas { samples: number; frames: number; layoutTotal: number; styleTotal: number; layoutMaxPerFrame: number; styleMaxPerFrame: number; layoutMeanPerFrame: number; styleMeanPerFrame: number; maxFramesSpanned: number }

/**
 * Per-animation-frame deltas of cumulative counters. Consecutive samples are normally one frame apart;
 * when a CDP round trip skipped frames (frame counter jumped by k), that interval's delta is spread over
 * its k frames, so max-per-frame is delta/k for the worst interval and mean = total delta / total frames.
 * Samples whose frame counter did not advance are ignored. maxFramesSpanned shows how often that happened.
 */
export function perFrameDeltas(samples: CounterSample[]): PerFrameDeltas {
  let frames = 0, layoutTotal = 0, styleTotal = 0, lMax = 0, sMax = 0, used = 0, span = 0;
  for (let i = 1; i < samples.length; i++) {
    const k = samples[i].frame - samples[i - 1].frame;
    if (k <= 0) continue;
    const dl = samples[i].layout - samples[i - 1].layout, ds = samples[i].style - samples[i - 1].style;
    frames += k; layoutTotal += dl; styleTotal += ds; used++; span = Math.max(span, k);
    lMax = Math.max(lMax, dl / k); sMax = Math.max(sMax, ds / k);
  }
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return { samples: used, frames, layoutTotal, styleTotal, layoutMaxPerFrame: r2(lMax), styleMaxPerFrame: r2(sMax),
    layoutMeanPerFrame: r2(frames ? layoutTotal / frames : 0), styleMeanPerFrame: r2(frames ? styleTotal / frames : 0), maxFramesSpanned: span };
}

/**
 * Did a chat burst produce chat lines? Pure. `added` = element nodes added under #hud-chat during the burst
 * (a MutationObserver sum, descendants of added subtrees included), NOT net growth: the log trims on append
 * (lines mode 300 -> 200, glyph mode 10000 -> 7500), so a correct run against a near-full log can show net growth
 * of zero or less while every line was added. Text length is no evidence either: chat lines are drawn into
 * canvases (GameUI.renderACText -> renderChatText), so textContent barely moves. The Windows baseline run on branch
 * origin/perf/p1-baseline-results (verification/perf/chat-layout-2026-11-30T17-43-44-045Z-p1-chat.json) shows
 * chatElementsBefore 77 -> After 197 and chatTextBefore 68 -> After 68 for 60 lines, i.e. 2 elements per line.
 * Required: added >= ceil(minFraction * lines), default half of one element per line. One element per line is the
 * floor of what a line adds, so half tolerates echoes the server dropped, while a no-op burst (0) or a lone stray
 * node still fails.
 */
export function chatBurstProduced(present: boolean, added: number, lines: number, minFraction = 0.5): { ok: boolean; added: number; required: number } {
  const required = Math.ceil(minFraction * lines);
  return { ok: present && added >= required && added > 0, added, required };
}

/** A phase change on the PAGE clock (performance.now()), recorded by the tool in the same evaluate that sets window.__phase. */
export interface PhaseChange { name: string; t: number }

/**
 * The phase in force at page time `t`: the name of the latest change with change.t <= t (a change exactly at t counts).
 * null before the first change or for an empty list. Pure; does not assume the list is sorted. Use a long frame's or long
 * task's START time, not the time its entry was delivered to the observer (a frame that began in one phase is often
 * delivered after the next phase has begun).
 */
export function phaseAt(changes: PhaseChange[], t: number): string | null {
  let best: PhaseChange | null = null;
  for (const c of changes) if (c.t <= t && (best === null || c.t >= best.t)) best = c;
  return best ? best.name : null;
}

/** Page-clock bracket (performance.now() read immediately before and immediately after the Profiler.stop CDP call). */
export interface StopBracket { before: number; after: number }

/** How profile timestamps map to the page clock. page ms of a profile timestamp u (microseconds) = u / 1000 - offsetMs. */
export interface ProfileClock {
  mapping: 'navstart' | 'stop-before';
  /** The offset actually used (ms). 'navstart': NavigationStart * 1000. 'stop-before': endTime / 1000 - stop.before. */
  offsetMs: number;
  /** Is the offset-derived page time of endTime within [before - tolMs, after + tolMs]? false when no NavigationStart was read. */
  endTimeInBracket: boolean;
}

/**
 * Pick the profile-to-page clock. Primary: the exact offset from CDP Performance.getMetrics `NavigationStart` (monotonic seconds, the
 * same clock as the profile's microsecond timestamps; performance.now() = monotonic time - NavigationStart). The profile's endTime is
 * stamped at the START of the Profiler.stop call (measured: 1-2 ms after `stop.before`), while the rest of the bracket is the
 * profile's serialization, which grows with its size, so the bracket MIDPOINT is not an anchor (about 24 ms off on a 100 s profile).
 * The bracket is only a check: when the derived page time of endTime is outside [before - tolMs, after + tolMs] (or NavigationStart
 * was not read), fall back to anchoring endTime at `stop.before`. Pure.
 */
export function chooseProfileClock(profile: { endTime: number }, stop: StopBracket, navStartSec: number | null | undefined, tolMs = 5): ProfileClock {
  if (![profile.endTime, stop.before, stop.after].every(Number.isFinite)) throw new Error('chooseProfileClock: non-finite input');
  if (typeof navStartSec === 'number' && Number.isFinite(navStartSec)) {
    const offsetMs = navStartSec * 1000;
    const endPage = profile.endTime / 1000 - offsetMs;
    if (endPage >= stop.before - tolMs && endPage <= stop.after + tolMs) return { mapping: 'navstart', offsetMs, endTimeInBracket: true };
    return { mapping: 'stop-before', offsetMs: profile.endTime / 1000 - stop.before, endTimeInBracket: false };
  }
  return { mapping: 'stop-before', offsetMs: profile.endTime / 1000 - stop.before, endTimeInBracket: false };
}

/**
 * Page time (ms) of a CPU-profile timestamp `tUs` (microseconds, the profile's clock: startTime, endTime, startTime + cumulative
 * timeDeltas). A timestamp outside [startTime, endTime] is clamped to it and reported (`clamped`) - never thrown, because this
 * runs after the browser is closed and a throw would lose the whole run. Throws only on non-finite input.
 */
export function profileTimeToPage(profile: { startTime: number; endTime: number }, clock: { offsetMs: number }, tUs: number): { pageMs: number; clamped: boolean } {
  if (![profile.startTime, profile.endTime, clock.offsetMs, tUs].every(Number.isFinite)) throw new Error('profileTimeToPage: non-finite input');
  const u = Math.min(profile.endTime, Math.max(profile.startTime, tUs));
  return { pageMs: u / 1000 - clock.offsetMs, clamped: u !== tUs };
}

/** Page time of every sample (startTime + cumulative timeDeltas) and how many had to be clamped into the profile. Pure. */
export function mapProfileSamples(profile: { startTime: number; endTime: number; timeDeltas: number[] }, clock: { offsetMs: number }): { times: number[]; clamped: number } {
  const times: number[] = []; let acc = 0; let clamped = 0;
  for (const d of profile.timeDeltas) { acc += d; const r = profileTimeToPage(profile, clock, profile.startTime + acc); times.push(r.pageMs); if (r.clamped) clamped++; }
  return { times, clamped };
}

/** The basis a hitch-probe result file was analysed on. Files from before the basis fields existed: delivery-time phases, start-bracket mapping. */
export function analysisBasis(j: { phaseAttribution?: string; profileMapping?: string }): { phaseAttribution: string; profileMapping: string } {
  return { phaseAttribution: j.phaseAttribution ?? 'delivery', profileMapping: j.profileMapping ?? 'start' };
}

/** Human-readable differences between the bases of the compared files (empty when they all agree). Pure. */
export function basisMismatch(files: Array<{ name: string; basis: { phaseAttribution: string; profileMapping: string } }>): string[] {
  const out: string[] = [];
  for (const k of ['phaseAttribution', 'profileMapping'] as const) {
    const vals = new Set(files.map((f) => f.basis[k]));
    if (vals.size > 1) out.push(`${k} differs: ${files.map((f) => `${f.name}=${f.basis[k]}`).join(', ')}`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Arrive-phase warm-up data (hitch-probe): portal state durations, renderer warm-up stats and the compile trace per stop.
// ---------------------------------------------------------------------------------------------------------------------

/** A per-rAF portal-state record (the fields of RafRecord the duration maths reads). */
export interface StateRow { t: number; st: unknown; cover?: boolean | null; hid?: boolean | null }
/** One run of identical portal state inside a window: it holds from `t` for `durMs`. `t` is clamped to the window start for the carried-in state. */
export interface StateSpanRow { t: number; st: unknown; cover: boolean | null; hid: boolean | null; durMs: number }
export interface StateDurations {
  /** Window length in ms (end - start). */
  windowMs: number;
  /** The state changes inside the window, with how long each run lasted (a state that is revisited appears once per visit). */
  sequence: StateSpanRow[];
  /** ms spent in each numeric teleport state, keys '1'..'6' always present (TeleportAnimState: 1 WorldFadeOut ... 4 TunnelContinue ... 6 WorldFadeIn). */
  stateDurationsMs: Record<'1' | '2' | '3' | '4' | '5' | '6', number>;
  /** ms in state 0 / 'off' / 'Off'. */
  offMs: number;
  /** ms with no record (before the first record of the run, or no records at all) or a null state (page not ready). */
  unknownMs: number;
  /** ms in any other state value (not 0, 1-6, off, or null). */
  otherMs: number;
  /**
   * The numeric teleport state (1-6) still in force at the END of the window, else null. Non-null means the window closed with the tunnel
   * state still open: that state's duration in `stateDurationsMs` is TRUNCATED at the window end and is not the real duration.
   */
  endState: number | null;
}
const isOffState = (st: unknown): boolean => st === 0 || st === 'off' || st === 'Off';
const stateKeyOf = (st: unknown): '1' | '2' | '3' | '4' | '5' | '6' | null => (typeof st === 'number' && Number.isInteger(st) && st >= 1 && st <= 6 ? String(st) as '1' : null);

/**
 * How long the page spent in each portal state inside [start, end] (page ms). A record at tick t holds the state AFTER that
 * tick's frame (see PORTAL_RECORDER_JS), so record i's state is taken to hold from t_i until t_(i+1); the last record's state
 * holds to `end`. The state in force at `start` is the last record at or before it (carried in); time before the first record
 * is `unknownMs`. A window that ends mid-state is cut at `end`. Pure; records need not be sorted. Only records of this window
 * and earlier ones are read, so pass the whole run's records.
 */
export function stateDurations(rows: StateRow[], start: number, end: number): StateDurations {
  const recs = [...rows].sort((a, b) => a.t - b.t);
  const windowMs = Math.max(0, end - start);
  const out: StateDurations = { windowMs, sequence: [], stateDurationsMs: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0, '6': 0 }, offMs: 0, unknownMs: 0, otherMs: 0, endState: null };
  if (windowMs === 0) return out;
  let atEnd: StateRow | undefined; // last record at or before end
  for (const r of recs) if (r.t <= end) atEnd = r;
  out.endState = atEnd && stateKeyOf(atEnd.st) ? (atEnd.st as number) : null;
  let idx0 = -1; // last record at or before start
  for (let i = 0; i < recs.length; i++) if (recs[i].t <= start) idx0 = i;
  const add = (st: unknown, ms: number): void => {
    if (ms <= 0) return;
    const k = stateKeyOf(st);
    if (k) out.stateDurationsMs[k] += ms;
    else if (isOffState(st)) out.offMs += ms;
    else if (st === null || st === undefined) out.unknownMs += ms;
    else out.otherMs += ms;
  };
  if (idx0 < 0) { // nothing known before the first record
    out.unknownMs += Math.min(recs.length ? recs[0].t : end, end) - start;
    if (!recs.length) return out;
  }
  const from = Math.max(idx0, 0);
  for (let i = from; i < recs.length; i++) {
    const r = recs[i];
    const s = Math.max(r.t, start);
    const e = Math.min(i + 1 < recs.length ? recs[i + 1].t : end, end);
    const durMs = e - s;
    if (durMs <= 0) continue;
    add(r.st, durMs);
    const cover = r.cover ?? null, hid = r.hid ?? null;
    const last = out.sequence[out.sequence.length - 1];
    if (last && last.st === r.st && last.cover === cover && last.hid === hid) last.durMs += durMs;
    else out.sequence.push({ t: s, st: r.st, cover, hid, durMs });
  }
  return out;
}

/** Page-clock window of the `index`th phase called `name`: from its change to the next change (or `fallbackEnd` for the last). null when absent. */
export function phaseWindow(changes: PhaseChange[], name: string, fallbackEnd: number, index = 0): { start: number; end: number } | null {
  const sorted = [...changes].sort((a, b) => a.t - b.t);
  let seen = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].name !== name) continue;
    if (seen++ !== index) continue;
    return { start: sorted[i].t, end: i + 1 < sorted.length ? sorted[i + 1].t : fallbackEnd };
  }
  return null;
}

/** Page expression: the renderer warm-up's phase and a copy of its stats (every field), or null before the page has one. */
export const RENDERER_WARMUP_JS = `(() => { const w = window.__ac && window.__ac.rendererWarmup; return w ? { phase: w.phaseName, stats: { ...w.stats } } : null; })()`;
/** Page expression: compile trace frames (JSON copy), warm-up stats and phase, and whether KHR_parallel_shader_compile exists. perf-login-hitch and hitch-probe both read this. */
export const STALL_PROBE_JS = `(() => {
  const a = window.__ac; if (!a) return null;
  const ct = a.compileTrace, w = a.rendererWarmup;
  let ext = null;
  try { const gl = a.sceneManager.renderer.getContext(); ext = gl.getSupportedExtensions().includes('KHR_parallel_shader_compile'); } catch (e) { /* no renderer */ }
  return { compileTrace: ct ? JSON.parse(JSON.stringify(ct.frames)) : null, warmupStats: w ? { ...w.stats } : null, warmupPhase: w ? w.phaseName : null, parallelShaderCompile: ext };
})()`;
export interface WarmupSample { phase: string | null; stats: Record<string, number> | null }
/** Numeric fields only, copied generically: a stat the page adds later (catchUpMsTotal, variantQueueMax, ...) is carried without editing this tool. */
export function numericStats(stats: Record<string, unknown> | null | undefined): Record<string, number> | null {
  if (!stats || typeof stats !== 'object') return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(stats)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  return out;
}
/**
 * after - before for every numeric field in either (a field missing on one side counts as 0 there). null when either side has no stats.
 * A max-type stat (key matches /max/i, e.g. variantQueueMax) is a high-water mark, not a counter: a difference means nothing, so the delta is
 * `after` when the mark rose during the window and null when it did not.
 */
export function warmupDelta(before: Record<string, number> | null, after: Record<string, number> | null): Record<string, number | null> | null {
  if (!before || !after) return null;
  const out: Record<string, number | null> = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    out[k] = /max/i.test(k) ? ((after[k] ?? 0) > (before[k] ?? 0) ? after[k] : null) : +((after[k] ?? 0) - (before[k] ?? 0)).toFixed(6);
  }
  return out;
}

/** Window-limited compile trace frames. The page keeps only the last `keep` (80) frames, so `mayBeTruncated` says whether older frames of this window could be gone. */
export function compileTraceInWindow<F extends { at: number }>(frames: F[] | null, start: number, end: number, keep = 80): { frames: F[]; mayBeTruncated: boolean } | null {
  if (!frames) return null;
  const inWin = frames.filter((f) => f.at >= start && f.at <= end);
  const mayBeTruncated = frames.length >= keep && frames[0].at > start;
  return { frames: inWin, mayBeTruncated };
}

/**
 * Session mode never applies the CPU throttle (only run mode does), so `--throttle N` there would produce unthrottled numbers labelled Nx.
 * Returns the usage error to print, or null when the flags are consistent.
 */
export function throttleUsageError(throttle: number, runSecs: number, throttleArrive: boolean): string | null {
  if (!Number.isFinite(throttle) || throttle < 1) return `--throttle must be a number >= 1 (got ${throttle}).`;
  if (runSecs > 0) return null;
  if (throttle > 1 || throttleArrive) return `--throttle${throttleArrive ? ' / --throttle-arrive' : ''} only works in run mode: the CPU throttle is applied only there, so session mode would record unthrottled numbers labelled ${throttle}x. Add --run SECS (run-mode flags: --run SECS --steady SECS --yaw DEG --throttle N --throttle-arrive).`;
  return null;
}
// ---------------------------------------------------------------------------------------------------------------------------
// PERF.p1-warm-timeline - the renderer warm-up timeline (window.__ac.rendererWarmup.timeline(), debug pages) and the content size
// (window.__ac.contentSize). Pure slicing and summary helpers; the page expressions only copy data out.
// ---------------------------------------------------------------------------------------------------------------------------

/**
 * Page expression: { records (oldest first), committed, capacity, faults } from the warm-up timeline, or null when the page has
 * none (an older build, or debug globals off). committed - capacity records were dropped by the page's ring.
 */
export const WARM_TIMELINE_JS = `(() => { const w = window.__ac && window.__ac.rendererWarmup; try {
  if (!w || typeof w.timeline !== 'function') return null; const records = w.timeline(); if (!records) return null;
  const st = typeof w.timelineStats === 'function' ? w.timelineStats() : null;
  return { records, committed: st ? st.committed : null, capacity: st ? st.capacity : null, faults: st ? st.faults : null };
} catch (e) { return null; } })()`;
/** Page expression: window.__ac.contentSize (one scene walk per read) with the read's own time, or null when the page does not expose it. */
export const CONTENT_SIZE_JS = `(() => { try { const a = window.__ac; if (!a) return null; const r0 = performance.now(); const c = a.contentSize; const readMs = performance.now() - r0; return c ? { ...c, readMs } : null; } catch (e) { return null; } })()`;
/** Page expression: window.__ac.firstDrawUploads copied out, or null. */
export const FIRST_DRAW_UPLOADS_JS = `(() => { const u = window.__ac && window.__ac.firstDrawUploads; return u ? { totals: { ...u.totals }, frames: u.frames.map((f) => ({ ...f })) } : null; })()`;
/**
 * How long after state 0 begins the 'settled' content sample is taken, ms. Fixed (not "when quiet"), so both sides of a comparison
 * sample the same moment. 3 s is chosen to sit past the tail of the server's object arrival after the tunnel and inside
 * perf-login-hitch's 8 s post-login wait [?: the A/A run is what confirms serverObjects@settled is flat run to run].
 */
export const SETTLED_OFFSET_MS = 3000;
/** How long perf-login-hitch waits at most, past its fixed post-login wait, for the settled sample to fire (it waits only when the sample is missing). */
export const SETTLED_WAIT_MS = 8000;

/**
 * Init script: samples window.__ac.contentSize (a full scene walk) into window.__cs as { t, st, which, readStart, readMs, size }:
 *  - 'state4-first': the first frame of each portal state 4 (TunnelContinue: covered, the warm's window);
 *  - 'state0-second': the SECOND frame of state 0 after a tunnel. State 5 is still covered but already draws the world, state 6
 *    (the fade-in) is the first state the player sees, and state 0 is its end; the last covered frame (state 5's) cannot be known
 *    ahead, so the walk waits until state 0 has started and runs on its second frame, never on the world's first plain frame.
 *    That frame is visible and pays the walk: each sample keeps readStart / readMs (page clock), the tools flag a long frame that
 *    overlaps a read (`contentRead`), and perf-login-hitch also reports worstVisibleLoafMsExcludingReadFrames.
 *  - 'state5-first' (the arrival gate): the first frame of state 5 (the fade-out, the first state that draws the world), with the
 *    warm-up's phase name at that moment (`warmPhase`). The frame is covered (the tunnel is still on screen) and pays the walk.
 *  - 'settled' (the arrival gate): the first frame at least SETTLED_OFFSET_MS after state 0 began. A tunnel that runs longer or shorter
 *    changes how many server objects have arrived by state 0; a fixed offset after it compares like with like.
 */
export const CONTENT_SIZE_RECORDER_JS = `(() => {
  if (window.__csRec) return; window.__csRec = true; window.__cs = window.__cs || [];
  let prev = null; let zeroFrames = -1; let state0At = -1; let settledDone = false;
  const sample = (t, st, which) => {
    const a = window.__ac; const r0 = performance.now(); let size = null; let warmPhase = null;
    try { const c = a && a.contentSize; size = c ? { ...c } : null; } catch (e) { size = null; }
    try { const w = a && a.rendererWarmup; warmPhase = w && typeof w.phaseName === 'string' ? w.phaseName : null; } catch (e) { warmPhase = null; }
    let arrival = null;
    try { const r = a && a.arrival; arrival = r && typeof r === 'object' ? { ...r } : null; } catch (e) { arrival = null; }
    let hudBuild = null;
    try { const h = a && a.hudBuild; hudBuild = h && typeof h === 'object' ? { ...h } : null; } catch (e) { hudBuild = null; }
    let drain = null;
    try { const d = a && a.drain; drain = d && typeof d === 'object' ? { ...d } : null; } catch (e) { drain = null; }
    window.__cs.push({ t, st, which, readStart: r0, readMs: performance.now() - r0, size, warmPhase, arrival, hudBuild, drain });
  };
  requestAnimationFrame(function tick(t) {
    const a = window.__ac; const ui = a && a.gameUI; const st = ui ? ui.portalSpaceState : null;
    if (st === 4 && prev !== 4) sample(t, 4, 'state4-first');
    if (st === 5 && prev !== 5) sample(t, 5, 'state5-first');
    if (st === 0 && prev !== null && prev !== 0) { zeroFrames = 0; state0At = t; settledDone = false; }
    if (st === 0 && zeroFrames >= 0 && ++zeroFrames === 2) { sample(t, 0, 'state0-second'); zeroFrames = -1; }
    if (st === 0 && state0At >= 0 && !settledDone && t - state0At >= ${SETTLED_OFFSET_MS}) { settledDone = true; sample(t, 0, 'settled'); }
    if (st !== 0) { zeroFrames = -1; state0At = -1; }
    prev = st; requestAnimationFrame(tick);
  });
})()`;

export type ContentSize = Record<string, number | null>;
export interface ContentSizeSample { t: number; st: number; which?: string; readStart?: number; readMs?: number; size: ContentSize | null; /** RendererWarmup.phaseName when sampled (state5-first / settled samples; absent on older files). */ warmPhase?: string | null; /** window.__ac.arrival (ArrivalRing readings) when sampled; null on a build without it. */ arrival?: Record<string, unknown> | null; /** window.__ac.hudBuild (the HUD build's readings) when sampled; null on a build without it. */ hudBuild?: Record<string, unknown> | null; /** window.__ac.drain (the gate-drain readings) when sampled; null on a build without it. */ drain?: Record<string, unknown> | null }

/** The warm-up timeline record (packages/renderer/src/scene/WarmupTimeline.ts TimelineRecord), as the tools read it. */
export interface WarmTimelineRecord {
  t: number; covered: boolean; phaseBefore: string; phaseAfter: string; why: string[]; tickMs?: number; ms: Record<string, number>;
  compileAsyncCalls?: number; compileAsyncObjects?: number; programSignatureCalls?: number; variantForCalls?: number; textureUploads?: number;
  queues?: Record<string, number>;
  warmStart: ({ drawables: number; materials: number; serverObjects: number; textures: number; sinceCoverMs: number | null; sinceVersionMs: number }) | null;
}
export interface WarmTimelineDump { records: WarmTimelineRecord[]; committed: number | null; capacity: number | null; faults: number | null }

/** A breakdown of other steps (timed inside queueVariants, and inside variantBatch on a re-queue): never summed into totals. */
export const BREAKDOWN_WARM_STEPS: ReadonlySet<string> = new Set(['programSignature', 'variantFor']);

/** Records with start <= t <= end. */
export function timelineInWindow<R extends { t: number }>(records: R[] | null, start: number, end: number): R[] | null {
  if (!records) return null;
  return records.filter((r) => r.t >= start && r.t <= end);
}

/** Records the page's ring dropped (committed beyond its capacity), or null when the page did not say. */
export function timelineDropped(dump: WarmTimelineDump | null): number | null {
  if (!dump || dump.committed === null || dump.capacity === null) return null;
  return Math.max(0, dump.committed - dump.capacity);
}

/** Content-size samples in a window: the first state-4 sample, and the first state-0 sample at or after it (never an earlier tunnel's). */
export function contentSizeInWindow(samples: ContentSizeSample[] | null, start: number, end: number): { atState4: ContentSizeSample | null; atState0: ContentSizeSample | null; atState5: ContentSizeSample | null; settled: ContentSizeSample | null } | null {
  if (!samples) return null;
  const inWin = samples.filter((s) => s.t >= start && s.t <= end).sort((a, b) => a.t - b.t);
  const atState4 = inWin.find((s) => s.st === 4) ?? null;
  const after4 = (s: ContentSizeSample) => !atState4 || s.t >= atState4.t;
  // The 'settled' sample is also state 0, but it is its own row: atState0 stays the second frame of state 0, as before.
  const atState0 = inWin.find((s) => s.st === 0 && s.which !== 'settled' && after4(s)) ?? null;
  const atState5 = inWin.find((s) => s.st === 5 && after4(s)) ?? null;
  const settled = inWin.find((s) => s.which === 'settled' && after4(s)) ?? null;
  return { atState4, atState0, atState5, settled };
}

/** Whether [start, end] overlaps any sample's read (readStart .. readStart + readMs); samples without a read time never overlap. */
export function overlapsContentRead(samples: ContentSizeSample[] | null, start: number, end: number): boolean {
  if (!samples) return false;
  return samples.some((s) => typeof s.readStart === 'number' && typeof s.readMs === 'number' && s.readStart <= end && s.readStart + s.readMs >= start);
}

/** First time the portal state became `state` at or after `from` (state rows as the per-rAF recorder writes them), or null. */
export function firstStateStart(rows: Array<{ t: number; st: unknown }>, state: number, from = -Infinity): number | null {
  const sorted = [...rows].sort((a, b) => a.t - b.t);
  let prev: unknown = undefined;
  for (const r of sorted) {
    if (r.st === state && prev !== state && r.t >= from) return r.t;
    prev = r.st;
  }
  return null;
}

export interface WarmStartSummary { t: number; delayAfterState4Ms: number | null; why: string[]; sinceCoverMs: number | null; sinceVersionMs: number; scene: { drawables: number; materials: number; serverObjects: number; textures: number } }
export interface WarmTimelineSummary {
  records: number;
  /** Sum of each top-level step's ms over covered records (breakdown steps reported separately). */
  coveredMsByStep: Record<string, number>;
  coveredMs: number;
  /** Covered tick time no step accounts for: sum of tickMs - top-level steps (null for records from before tickMs existed). */
  coveredUnattributedMs: number | null;
  /** The same over uncovered records: warm work the player could see (should be about 0). */
  uncoveredMsByStep: Record<string, number>;
  uncoveredMs: number;
  uncoveredUnattributedMs: number | null;
  /** programSignature / variantFor ms, a breakdown of queueVariants (and variantBatch), covered and uncovered together. */
  breakdownMs: Record<string, number>;
  warmStarts: number;
  /** The first warm start at or after state 4 began (else the first one): its delay after state 4, why, and the scene it traversed. */
  firstWarmStart: WarmStartSummary | null;
  /** The earliest warm start in the window, even one before state 4 (negative delay). */
  earliestWarmStart: WarmStartSummary | null;
  /** Records the page's ring had dropped when it was read (null: the page did not say). */
  dropped: number | null;
  /** true: the ring dropped records and this window may have lost some (or all: zero records). null: unknown (no committed count). */
  mayBeTruncated: boolean | null;
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/**
 * Summarize a window's timeline records. `state4Start` = when state 4 began (firstStateStart), or null. `dropped` = timelineDropped of
 * the dump the records came from; `windowStart` = the window's start (a full ring whose oldest record is after it may have lost some).
 */
export function warmTimelineSummary(records: WarmTimelineRecord[], state4Start: number | null, opts: { dropped?: number | null; windowStart?: number } = {}): WarmTimelineSummary {
  const coveredMsByStep: Record<string, number> = {};
  const uncoveredMsByStep: Record<string, number> = {};
  const breakdownMs: Record<string, number> = {};
  let coveredMs = 0, uncoveredMs = 0;
  let coveredUn: number | null = 0, uncoveredUn: number | null = 0;
  for (const r of records) {
    let top = 0;
    for (const [k, v] of Object.entries(r.ms)) {
      if (!(v > 0)) continue;
      if (BREAKDOWN_WARM_STEPS.has(k)) { breakdownMs[k] = (breakdownMs[k] ?? 0) + v; continue; }
      const bucket = r.covered ? coveredMsByStep : uncoveredMsByStep;
      bucket[k] = (bucket[k] ?? 0) + v;
      top += v;
    }
    if (r.covered) coveredMs += top; else uncoveredMs += top;
    const un = typeof r.tickMs === 'number' ? Math.max(0, r.tickMs - top) : null;
    if (r.covered) coveredUn = un === null || coveredUn === null ? null : coveredUn + un;
    else uncoveredUn = un === null || uncoveredUn === null ? null : uncoveredUn + un;
  }
  const starts = records.filter((r) => r.warmStart).sort((a, b) => a.t - b.t);
  const describe = (r: WarmTimelineRecord | null): WarmStartSummary | null => (r && r.warmStart ? {
    t: Math.round(r.t), delayAfterState4Ms: state4Start === null ? null : Math.round(r.t - state4Start), why: r.why,
    sinceCoverMs: r.warmStart.sinceCoverMs === null ? null : Math.round(r.warmStart.sinceCoverMs), sinceVersionMs: Math.round(r.warmStart.sinceVersionMs),
    scene: { drawables: r.warmStart.drawables, materials: r.warmStart.materials, serverObjects: r.warmStart.serverObjects, textures: r.warmStart.textures },
  } : null);
  const first = (state4Start !== null ? starts.find((r) => r.t >= state4Start) : undefined) ?? starts[0] ?? null;
  const roundAll = (m: Record<string, number>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, round1(v)]));
  const dropped = opts.dropped ?? null;
  let mayBeTruncated: boolean | null;
  if (dropped === null) mayBeTruncated = null;
  else if (dropped === 0) mayBeTruncated = false;
  else mayBeTruncated = records.length === 0 || opts.windowStart === undefined || records[0].t > opts.windowStart;
  return {
    records: records.length,
    coveredMsByStep: roundAll(coveredMsByStep), coveredMs: round1(coveredMs), coveredUnattributedMs: coveredUn === null ? null : round1(coveredUn),
    uncoveredMsByStep: roundAll(uncoveredMsByStep), uncoveredMs: round1(uncoveredMs), uncoveredUnattributedMs: uncoveredUn === null ? null : round1(uncoveredUn),
    breakdownMs: roundAll(breakdownMs),
    warmStarts: starts.length,
    firstWarmStart: describe(first),
    earliestWarmStart: describe(starts[0] ?? null),
    dropped, mayBeTruncated,
  };
}

// --- comparison of two builds (tools/perf-compare.ts) ---

/**
 * One run's measures, flattened. `content.*` keys are what was in the world (the comparability gate), `outcome.*` keys are what
 * the warm-up produced from it (textures / geometries / programs alive at state 0: never part of the gate), everything else a cost.
 * null = not measured.
 */
export type RunMeasures = Record<string, number | null>;

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Content rows only the arrival gate reads: what is SHOWN at state 5's first frame, and everything at the settled sample. `prefix` is '' or '<stop>.'. */
function arrivalContentRows(prefix: string, at5: ContentSize | null, settled: ContentSize | null): RunMeasures {
  const out: RunMeasures = {};
  for (const k of ['shownBlocks', 'shownModels', 'serverObjects', 'terrainMeshes', 'collisionKeys', 'ringCollisionKeys', 'ringBlocksLoaded']) out[`content.${prefix}${k}@state5`] = num(at5?.[k]);
  for (const k of ['serverObjects', 'sceneObjects', 'landblockModelsPlaced', 'shownBlocks', 'shownModels']) out[`content.${prefix}${k}@settled`] = num(settled?.[k]);
  return out;
}

/**
 * The `arrival.*` measures: the names of ArrivalRing's debug readings (packages/renderer/src/dreamweave/world/ArrivalRing.ts
 * ArrivalReadings, window.__ac.arrival). Booleans become 1 / 0; null on a build, and on a result file, that has none.
 * holdMs counts from the arrival call; continueDelayMs is the arrival to CONTINUE's start (state 4), so the hold's
 * share of CONTINUE is holdMs - continueDelayMs.
 * collisionFirst, visualJobs (collision-first), terrainDeferred, terrainSlices, terrainFlushFired (deferred terrain) and firstPumpSkipped
 * (no budgeted pump in the arrival frame) are published by later release-frame PRs; a build without them gives null, never 0.
 */
export const ARRIVAL_FIELDS = ['active', 'ringCount', 'syncCount', 'pendingCount', 'flushFired', 'flushCount', 'holdMs', 'continueDelayMs', 'collisionFirst', 'visualJobs', 'terrainDeferred', 'terrainSlices', 'terrainFlushFired', 'firstPumpSkipped'] as const;

/**
 * state3Ms, tunnelTotalMs, warm.activeAtState5 (1 when the warm-up's phase was not 'idle' at state 5's first frame), arrival.*.
 * tunnelTotalMs runs from the FIRST tunnel state seen to the end of state 4: state 3 + state 4 when the run had a state 3 (HUD-first
 * holds the login CreateObject), state 4 alone when it did not (HUD-first off: the tunnel starts at state 4). Null when state 4 was
 * never completed, and null for a state 3 with no state 4 after it (an aborted login). It used to be null for every run without a state 3.
 */
function arrivalTunnelMeasures(prefix: string, state3Ms: number | null, state4Ms: number | null, warmPhaseAt5: string | null, arrival: unknown): RunMeasures {
  const out: RunMeasures = {};
  out[`${prefix}state3Ms`] = state3Ms;
  out[`${prefix}tunnelTotalMs`] = state4Ms !== null ? (state3Ms ?? 0) + state4Ms : null;
  out[`${prefix}warm.activeAtState5`] = warmPhaseAt5 === null ? null : warmPhaseAt5 === 'idle' ? 0 : 1;
  const a = (arrival && typeof arrival === 'object' ? arrival : {}) as Record<string, unknown>;
  for (const k of ARRIVAL_FIELDS) out[`${prefix}arrival.${k}`] = typeof a[k] === 'boolean' ? (a[k] ? 1 : 0) : num(a[k]);
  return out;
}

/** The `hud.*` measures: window.__ac.hudBuild as read at state 5's first frame. mode is 0 off, 1 unsliced, 2 sliced (an unknown name gives null); booleans become 1 / 0; every row is null when the build or the file has none. */
const HUD_MODE = { off: 0, unsliced: 1, sliced: 2 } as const;
/** hud.endedBeforeState5 is derived from endedAt and is not in this list. */
export const HUD_FIELDS = ['mode', 'steps', 'slices', 'maxSliceMs', 'buildMs', 'deadlineFired'] as const;
function hudMeasures(hud: unknown): RunMeasures {
  const out: RunMeasures = {};
  const h = (hud && typeof hud === 'object' ? hud : {}) as Record<string, unknown>;
  for (const k of HUD_FIELDS) {
    const v = h[k];
    out[`hud.${k}`] = k === 'mode' ? (typeof v === 'string' && Object.hasOwn(HUD_MODE, v) ? HUD_MODE[v as keyof typeof HUD_MODE] : null) : typeof v === 'boolean' ? (v ? 1 : 0) : num(v);
  }
  // 1 when the build had ended by the snapshot (endedAt a finite number), 0 when hudBuild is present but endedAt is not (still running), null when hudBuild is absent.
  out['hud.endedBeforeState5'] = hud && typeof hud === 'object' ? (Number.isFinite(h.endedAt) ? 1 : 0) : null;
  return out;
}

/**
 * The `drain.*` measures: window.__ac.drain (the gate drain after a release; shape { mode, events, slices, maxSliceMs, totalMs, deadlineFired, startedAt, endedAt })
 * as read at state 5's first frame. Same rules as hud.*: booleans become 1 / 0, every row is null when the build or the file has none.
 * mode is mapped through HUD_MODE's table: off = 0, sliced = 2; 1 (unsliced) is unused for the drain. Unknown names give null.
 * events 0 with endedAt set is an empty backlog (a release with nothing queued gives events 0, slices 0, startedAt and endedAt both the release time),
 * so drain.endedBeforeState5 reads 1 there: read it together with drain.events. startedAt null means no release has happened. Zeros are real
 * readings, not missing ones; only an absent or non-object drain gives null.
 */
export const DRAIN_FIELDS = ['mode', 'events', 'slices', 'maxSliceMs', 'totalMs', 'deadlineFired'] as const;
/** drain.endedBeforeState5 is derived from endedAt (as hud.endedBeforeState5 is) and is not in DRAIN_FIELDS. */
function drainMeasures(drain: unknown): RunMeasures {
  const out: RunMeasures = {};
  const d = (drain && typeof drain === 'object' && !Array.isArray(drain) ? drain : {}) as Record<string, unknown>;
  for (const k of DRAIN_FIELDS) {
    const v = d[k];
    out[`drain.${k}`] = k === 'mode' ? (typeof v === 'string' && Object.hasOwn(HUD_MODE, v) ? HUD_MODE[v as keyof typeof HUD_MODE] : null) : typeof v === 'boolean' ? (v ? 1 : 0) : num(v);
  }
  out['drain.endedBeforeState5'] = drain && typeof drain === 'object' && !Array.isArray(drain) ? (Number.isFinite(d.endedAt) ? 1 : 0) : null;
  return out;
}

/** hudPrewarm.state names (HudPrewarmState in packages/renderer/src/dreamweave/perf/HudPrewarm.ts) as numbers for the row; an unknown name gives null. */
const HUD_PREWARM_STATE = { idle: 0, running: 1, done: 2, stopped: 3, skipped: 4, failed: 5 } as const;
/** The numeric readings of window.__ac.hudPrewarm, in order; `state` is the name mapped by HUD_PREWARM_STATE. */
export const HUD_PREWARM_FIELDS = ['layouts', 'textures', 'fontSheets', 'workMs', 'slices'] as const;

/** The `hudPrewarm.*` measures (window.__ac.hudPrewarm read after login). Every row is null when the build or the file has none. */
function hudPrewarmMeasures(hp: unknown): RunMeasures {
  const out: RunMeasures = {};
  const h = (hp && typeof hp === 'object' && !Array.isArray(hp) ? hp : {}) as Record<string, unknown>;
  out['hudPrewarm.state'] = typeof h.state === 'string' && Object.hasOwn(HUD_PREWARM_STATE, h.state) ? HUD_PREWARM_STATE[h.state as keyof typeof HUD_PREWARM_STATE] : null;
  for (const k of HUD_PREWARM_FIELDS) out[`hudPrewarm.${k}`] = num(h[k]);
  return out;
}

/**
 * The HUD panels whose existence is checked after login (element ids in GameUI.ts: chat-messages, hud-chat, hud-vitals, hud-radar,
 * hud-toolbar, hud-indicators). NOT hud-power-bar: it is built on demand, so it is absent in every arm by design.
 */
export const HUD_PANEL_IDS: readonly string[] = ['chat-messages', 'hud-chat', 'hud-vitals', 'hud-radar', 'hud-toolbar', 'hud-indicators'];

/** Page script: { <id>: exists } for HUD_PANEL_IDS; existence only, not size or visibility. */
export const HUD_PRESENCE_JS = `(() => { const ids = ${JSON.stringify(HUD_PANEL_IDS)}; const o = {}; for (const id of ids) o[id] = !!document.getElementById(id); return o; })()`;

/**
 * Which of HUD_PANEL_IDS a { id: boolean } presence reading shows present and missing. An id counts present only when its value is
 * exactly true (absent or any other value = missing); keys outside HUD_PANEL_IDS (the power bar) are ignored. Null when the reading
 * is not a plain object (absent, null, an array, a scalar).
 */
export function hudPanels(presence: unknown): { present: string[]; missing: string[] } | null {
  if (!presence || typeof presence !== 'object' || Array.isArray(presence)) return null;
  const p = presence as Record<string, unknown>;
  const present = HUD_PANEL_IDS.filter((id) => Object.hasOwn(p, id) && p[id] === true);
  return { present, missing: HUD_PANEL_IDS.filter((id) => !present.includes(id)) };
}

/** hud.panelsPresent and hud.panelsMissing (counts; the ids are in the result file as hudPanelsMissing). Null when there is no reading. */
function hudPanelMeasures(presence: unknown): RunMeasures {
  const p = hudPanels(presence);
  return { 'hud.panelsPresent': p ? p.present.length : null, 'hud.panelsMissing': p ? p.missing.length : null };
}

/** Measures from a login-hitch JSON (tools/perf-login-hitch.ts). */
export function loginHitchMeasures(j: Record<string, unknown>): RunMeasures {
  const out: RunMeasures = {};
  const cs = j.contentSize as { atState4?: { size?: ContentSize | null } | null; atState0?: { size?: ContentSize | null } | null; atState5?: { size?: ContentSize | null; warmPhase?: string | null; arrival?: unknown; hudBuild?: unknown; drain?: unknown } | null; settled?: { size?: ContentSize | null } | null } | null | undefined;
  const at0 = cs?.atState0?.size ?? null, at4 = cs?.atState4?.size ?? null;
  for (const k of ['serverObjects', 'sceneObjects', 'landblockModelsPlaced']) out[`content.${k}@state0`] = num(at0?.[k]);
  for (const k of ['serverObjects', 'sceneObjects', 'landblockModelsPlaced', 'collisionKeys']) out[`content.${k}@state4`] = num(at4?.[k]);
  Object.assign(out, arrivalContentRows('', cs?.atState5?.size ?? null, cs?.settled?.size ?? null));
  const ws = (j.warmTimelineSummary ?? null) as WarmTimelineSummary | null;
  const scene = ws?.firstWarmStart?.scene;
  out['content.warmStart.drawables'] = scene ? scene.drawables : null;
  out['content.warmStart.materials'] = scene ? scene.materials : null;
  out['content.warmStart.textures'] = scene ? scene.textures : null;
  for (const k of ['textures', 'geometries', 'programs']) out[`outcome.${k}@state0`] = num(at0?.[k]);
  const seq = (j.stateSequence ?? []) as Array<{ t: number; st: unknown }>;
  out.state4Ms = firstStateDurationMs(seq, 4);
  Object.assign(out, arrivalTunnelMeasures('', firstStateDurationMs(seq, 3), out.state4Ms, cs?.atState5 ? (cs.atState5.warmPhase ?? null) : null, j.arrival ?? cs?.atState5?.arrival));
  Object.assign(out, hudMeasures(j.hudBuild ?? cs?.atState5?.hudBuild));
  Object.assign(out, drainMeasures(j.drain ?? cs?.atState5?.drain));
  Object.assign(out, hudPrewarmMeasures(j.hudPrewarm));
  Object.assign(out, hudPanelMeasures(j.hudPresence));
  out.worstLoafMs = num(j.worstLoafMs);
  out.worstRafMs = num(j.worstRafMs);
  const split = (j.coverSplit as { loaf?: Record<string, { n?: number; worstMs?: number }> } | undefined)?.loaf;
  out['loaf.visible.n'] = num(split?.visible?.n);
  out['loaf.visible.worstMs'] = num(split?.visible?.worstMs);
  out['loaf.visible.worstMsExcludingReadFrames'] = num(j.worstVisibleLoafMsExcludingReadFrames);
  out['loaf.covered.n'] = num(split?.covered?.n);
  out['loaf.covered.worstMs'] = num(split?.covered?.worstMs);
  out['loaf.edge.worstMs'] = num(split?.edge?.worstMs);
  // Cost row, derived from longLoaf + stateSequence so result files written before it existed still give it. See arrivalWorstMs.
  const ll = j.longLoaf, sq = j.stateSequence;
  const aw = Array.isArray(sq) ? arrivalWindows(sq as Array<{ t: number; st: unknown }>) : [];
  // null = no state-4/5 window in the run (nothing to measure); 0 = a window existed and no frame qualified.
  out['loaf.arrivalWorstMs'] = Array.isArray(ll) && aw.length > 0 ? arrivalWorstMs(ll as Array<{ start: number; dur: number; shows: { before: ShownPlane; after: ShownPlane } }>, aw) : null;
  // Cost row: the same rule over states 3-5, so a frame moved into state 3 (the tunnel before CONTINUE) still counts. null when the run has no such window.
  const lw = Array.isArray(sq) ? loginCoverWindows(sq as Array<{ t: number; st: unknown }>) : [];
  out['loaf.loginCoverWorstMs'] = Array.isArray(ll) && lw.length > 0 ? arrivalWorstMs(ll as Array<{ start: number; dur: number; shows: { before: ShownPlane; after: ShownPlane } }>, lw) : null;
  // Cost row: the worst covered frame inside state 3 alone (the same rule and lag allowance). null when the run never entered state 3 (HUD-first off).
  const s3w = Array.isArray(sq) ? state3Windows(sq as Array<{ t: number; st: unknown }>) : [];
  out['loaf.state3WorstMs'] = Array.isArray(ll) && s3w.length > 0 ? arrivalWorstMs(ll as Array<{ start: number; dur: number; shows: { before: ShownPlane; after: ShownPlane } }>, s3w) : null;
  out['longFrames.overlappingContentRead'] = num(j.longFramesOverlappingContentRead);
  out['warm.coveredMs'] = ws ? ws.coveredMs : null;
  out['warm.coveredUnattributedMs'] = ws ? ws.coveredUnattributedMs : null;
  out['warm.uncoveredMs'] = ws ? ws.uncoveredMs : null;
  out['warm.uncoveredUnattributedMs'] = ws ? ws.uncoveredUnattributedMs : null;
  out['warm.startDelayAfterState4Ms'] = ws?.firstWarmStart?.delayAfterState4Ms ?? null;
  out['warm.earliestStartDelayAfterState4Ms'] = ws?.earliestWarmStart?.delayAfterState4Ms ?? null;
  for (const [k, v] of Object.entries(ws?.coveredMsByStep ?? {})) out[`warm.covered.${k}`] = v;
  for (const k of BREAKDOWN_WARM_STEPS) out[`warm.breakdown.${k}`] = ws ? (ws.breakdownMs[k] ?? 0) : null;
  const fd = (j.firstDrawUploads as { totals?: Record<string, number> } | null | undefined)?.totals;
  out['firstDraw.frames'] = num(fd?.frames);
  out['firstDraw.textures'] = num(fd?.textures);
  out['firstDraw.geometries'] = num(fd?.geometries);
  out['firstDraw.netTextures'] = num(fd?.netTextures);
  out['firstDraw.netGeometries'] = num(fd?.netGeometries);
  out['firstDraw.renderMs'] = num(fd?.renderMs);
  out['firstDraw.renderMsPerFrame'] = num(fd?.renderMs) !== null && num(fd?.frames) ? +(fd!.renderMs / fd!.frames).toFixed(2) : null;
  return out;
}

/**
 * Measures from a hitch-probe JSON (tools/hitch-probe.ts): per arrive stop, keyed `<stop>.`; content as `content.<stop>.<k>@<source>`,
 * where source is `state0` (the arrival's state-0 sample) or `after` (the post-settle read, used only when there is no state-0
 * sample). The source is in the key, so one side's state-0 is never compared with the other side's post-settle read.
 */
export function hitchArriveMeasures(j: Record<string, unknown>): RunMeasures {
  const out: RunMeasures = {};
  const arrive = (j.arrive ?? []) as Array<{ stop: string; stateDurationsMs?: Record<string, number>; contentSize?: { atState4?: { size?: ContentSize | null } | null; atState0?: { size?: ContentSize | null } | null; atState5?: { size?: ContentSize | null; warmPhase?: string | null; arrival?: unknown } | null; settled?: { size?: ContentSize | null } | null; after?: ContentSize | null }; arrival?: unknown; warmTimelineSummary?: WarmTimelineSummary | null; firstDrawUploads?: FirstDrawWindow | null; longFramesOverlappingContentRead?: number | null }>;
  const seen = new Map<string, number>();
  for (const a of arrive) {
    const n = seen.get(a.stop) ?? 0; seen.set(a.stop, n + 1);
    const key = n ? `${a.stop}#${n + 1}` : a.stop;
    const at4 = a.contentSize?.atState4?.size ?? null;
    for (const k of ['serverObjects', 'sceneObjects', 'landblockModelsPlaced', 'collisionKeys']) out[`content.${key}.${k}@state4`] = num(at4?.[k]);
    const at0 = a.contentSize?.atState0?.size ?? null;
    const src = at0 ? 'state0' : 'after';
    const size = at0 ?? a.contentSize?.after ?? null;
    for (const k of ['serverObjects', 'sceneObjects', 'landblockModelsPlaced']) out[`content.${key}.${k}@${src}`] = num(size?.[k]);
    out[`${key}.state4Ms`] = num(a.stateDurationsMs?.['4']);
    Object.assign(out, arrivalContentRows(`${key}.`, a.contentSize?.atState5?.size ?? null, a.contentSize?.settled?.size ?? null));
    Object.assign(out, arrivalTunnelMeasures(`${key}.`, num(a.stateDurationsMs?.['3']), num(a.stateDurationsMs?.['4']), a.contentSize?.atState5 ? (a.contentSize.atState5.warmPhase ?? null) : null, a.arrival ?? a.contentSize?.atState5?.arrival));
    const ws = a.warmTimelineSummary ?? null;
    out[`${key}.warm.coveredMs`] = ws ? ws.coveredMs : null;
    out[`${key}.warm.coveredUnattributedMs`] = ws ? ws.coveredUnattributedMs : null;
    out[`${key}.warm.uncoveredMs`] = ws ? ws.uncoveredMs : null;
    out[`${key}.warm.startDelayAfterState4Ms`] = ws?.firstWarmStart?.delayAfterState4Ms ?? null;
    out[`${key}.warm.earliestStartDelayAfterState4Ms`] = ws?.earliestWarmStart?.delayAfterState4Ms ?? null;
    out[`${key}.warm.covered.queueVariants`] = ws ? (ws.coveredMsByStep.queueVariants ?? 0) : null;
    out[`${key}.firstDraw.frames`] = num(a.firstDrawUploads?.frames);
    out[`${key}.firstDraw.textures`] = num(a.firstDrawUploads?.textures);
    out[`${key}.firstDraw.geometries`] = num(a.firstDrawUploads?.geometries);
    out[`${key}.firstDraw.renderMs`] = num(a.firstDrawUploads?.renderMs);
    out[`${key}.longFrames.overlappingContentRead`] = num(a.longFramesOverlappingContentRead);
  }
  return out;
}

/** The measures of any supported result file: login-hitch (`tool` names it), hitch-probe (`arrive`), else null. */
export function resultMeasures(j: Record<string, unknown>): { kind: 'login-hitch' | 'hitch'; measures: RunMeasures } | null {
  if (j.tool === 'tools/perf-login-hitch.ts') return { kind: 'login-hitch', measures: loginHitchMeasures(j) };
  if (Array.isArray(j.arrive)) return { kind: 'hitch', measures: hitchArriveMeasures(j) };
  return null;
}

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export type MeasureKind = 'content' | 'outcome' | 'cost';
/** Rows that are states or counts of things present, not durations or costs: reported in the outcomes section (never gated, never read as a time). */
const OUTCOME_ROW = /^(?:hudPrewarm\.state|hud\.panels(?:Present|Missing)|drain\.(?:mode|deadlineFired|endedBeforeState5)|(?:.+\.)?arrival\.(?:collisionFirst|terrainDeferred|terrainFlushFired|firstPumpSkipped))$/;
/**
 * The exact rows: `content.[<stop>.]ringCollisionKeys@state5` and `content.[<stop>.]terrainMeshes@state5`. Both are read at state 5's first frame: the ring hold keeps
 * the tunnel until every ring block is shown, so the ring is complete there. ringCollisionKeys counts the collision keys of the 3x3 ARRIVAL RING's blocks only
 * (window.__ac.contentSize.ringCollisionKeys; null with no active ring, and absent on an older build: either way the row is skipped on that side).
 * collisionKeys@state5 (every loaded block) and collisionKeys@state4 are plain outcome rows (NOT_GATED_ROW), never checked: prefetch blocks outside the ring
 * load in timing-dependent order (at L4 one arm alone ranged 1592-1974 over 5 runs), and collision-first's guarantee is about the ring.
 * ringCollisionKeys is exact only when no ring block was rebuilt or flushed unbuilt: a world that streams its DATs can rebuild a block on a miss, or the
 * deadline flush can run on a block that is not ready (DreamWeave does not stream DATs, so the measurement build is unaffected). content.ringBlocksLoaded@state5
 * (ring blocks present in the streamer; a plain outcome row, never checked) attributes a difference. Sealed-interior arrivals have no hold, so the row is not exact there.
 * They are named content.* (what was in
 * the world) but are NOT part of the 10% content gate under any gate: a 10% band accepts a 760 vs 800 collision-key shortfall, which is
 * exactly the regression collision-first must not cause. They are reported as outcomes and checked for exact equality instead
 * (CompareResult.exactMismatch; perf-compare exits EXACT_MISMATCH_EXIT). collisionKeys is a COUNT, so equal counts do not prove identical
 * key sets: the P4 golden test (key list equal to origin/main's loadNow) is the real proof, this row only catches a count that moved.
 */
export const EXACT_ROW = /^content\.(?:.+\.)?(?:ringCollisionKeys|terrainMeshes)@state5$/;
/** content.collisionKeys@state4 and @state5, content.ringBlocksLoaded@state5: reported, never gated and never exact-checked (see EXACT_ROW). */
const NOT_GATED_ROW = /^content\.(?:.+\.)?(?:collisionKeys@state[45]|ringBlocksLoaded@state5)$/;
/** perf-compare's exit code when the files are comparable but an exact row differs (3 is "not comparable"; if both, 3 wins and the exact block is still printed). */
export const EXACT_MISMATCH_EXIT = 4;
/** content: the 10% gate; outcome: reported, never gated (state-like rows, counts of things present, the exact rows); cost: everything else. */
export const measureKind = (k: string): MeasureKind => (EXACT_ROW.test(k) || NOT_GATED_ROW.test(k) ? 'outcome' : k.startsWith('content.') ? 'content' : k.startsWith('outcome.') || OUTCOME_ROW.test(k) ? 'outcome' : 'cost');

/** `default`: the state-4 rows gate (unchanged). `arrival`: the state-5 shown rows and the settled rows gate; every other content row is reported as an outcome. */
export type CompareGate = 'default' | 'arrival';
/** The content rows the arrival gate looks at: what is shown at state 5's first frame, and every row of the settled sample. */
export const ARRIVAL_GATE_ROW = /^content\.(?:.+\.)?(?:(?:shownBlocks|shownModels)@state5|[A-Za-z]+@settled)$/;
/** The arrival rows that must be measured on both sides in every run (else not comparable). */
const ARRIVAL_REQUIRED = ['shownBlocks@state5', 'shownModels@state5', 'serverObjects@settled', 'sceneObjects@settled', 'landblockModelsPlaced@settled'] as const;
const requiredArrivalOf = (k: string): string | null => {
  const m = /^content\.(?:.+\.)?([A-Za-z]+@(?:state5|settled))$/.exec(k);
  return m && (ARRIVAL_REQUIRED as readonly string[]).includes(m[1]) ? m[1] : null;
};

export interface CompareRow {
  measure: string; kind: MeasureKind; a: number | null; b: number | null; aValues: number[]; bValues: number[]; delta: number | null; relDelta: number | null;
  /** Content rows: (max - min) / max over EVERY run of both sides, and whether a run lacks it. */
  spread?: number | null; missing?: boolean;
  /** Content rows: the side whose build does not measure it at all (absent from every one of its runs): excluded from the gate. */
  excludedBy?: string;
}
export interface CompareResult { comparable: boolean; reason: string | null; warnings: string[]; excluded: string[]; problemRows: string[]; /** Each EXACT_ROW with more than one distinct value over all runs of both sides, or missing in some run (a row measured by neither side, or by only one whole side, is skipped). Independent of `comparable`. */ exactMismatch: string[]; rows: CompareRow[] }

/** Worst visible long frame (world on screen before and after, as coverSplit's `visible`) that overlaps no content-size read; 0 if none. */
export function worstVisibleExcludingReads(rows: Array<{ dur: number; shows: { before: ShownPlane; after: ShownPlane }; contentRead?: boolean }>): number {
  let worst = 0;
  for (const r of rows) if (r.shows.before === 'world' && r.shows.after === 'world' && !r.contentRead) worst = Math.max(worst, r.dur);
  return worst;
}

/** Content rows a build can lack by design (the warm-start scene comes from the warm-up timeline, absent on a build without it). */
export const EXCLUDABLE_CONTENT = /^content\.(?:.+\.)?warmStart\./;
/**
 * The server-message drain AFTER startGame, over long frames (tools/hitch-causes.ts, perf-login-hitch files). Frames are walked in start
 * order: in the frame that holds startGame, onSessionEvent minus startGame (startGame is nested in it); in every LATER frame, the whole
 * onSessionEvent (the queued drain carrying on). `unknown` is set when an onSessionEvent frame comes before any startGame frame: its
 * share cannot be placed, so the row prints `?`. An estimate: each input is the top-14 inclusive entry of its frame.
 */
export function afterStartGame(frames: Array<{ start: number; onSessionEventMs: number; startGameMs: number }>): { sum: number; worst: number; unknown: boolean } {
  let seen = false, sum = 0, worst = 0, unknown = false;
  for (const f of [...frames].sort((a, b) => a.start - b.start)) {
    let ms = 0;
    if (f.startGameMs > 0) { seen = true; ms = f.onSessionEventMs >= f.startGameMs ? f.onSessionEventMs - f.startGameMs : 0; }
    else if (f.onSessionEventMs > 0) { if (seen) ms = f.onSessionEventMs; else unknown = true; }
    sum += ms; worst = Math.max(worst, ms);
  }
  return { sum, worst, unknown };
}

/** A content difference smaller than this many objects is snapshot noise (one object spawning a frame earlier), never a difference. */
export const CONTENT_ABS_FLOOR = 5;
/** A block COUNT is not snapshot noise: one block short of the 9-block ring is a real difference, so the shown-block rows use a floor of 1. */
export const BLOCK_COUNT_ABS_FLOOR = 1;
export const absFloorOf = (measure: string): number => (/shownBlocks@(?:state5|settled)$/.test(measure) ? BLOCK_COUNT_ABS_FLOOR : CONTENT_ABS_FLOOR);

/** The content-size rows the gate always needs, on both sides in every run: these three at state 4 (login-hitch, or per hitch stop). */
export const REQUIRED_CONTENT = ['serverObjects', 'sceneObjects', 'landblockModelsPlaced'] as const;
const requiredContentOf = (k: string): string | null => {
  const m = /^content\.(?:.+\.)?(serverObjects|sceneObjects|landblockModelsPlaced)@state4$/.exec(k);
  return m ? m[1] : null;
};

/**
 * Each measure's median for side A and side B, content first, then outcomes, then costs. The content gate looks at every run, not
 * the medians. A content row:
 *  - in EXCLUDABLE_CONTENT (content.*warmStart.*: only a build with the warm-up timeline produces it) and absent from EVERY run of
 *    one side: excluded from the gate and listed in `excluded` as `not measured by <side> (excluded from the content gate)`;
 *  - any other row missing from any run (one side or some runs; e.g. a state-0 sample that never fired, or a hitch stop whose end
 *    sample is `@state0` on one side and `@after` on the other) -> not comparable;
 *  - otherwise: not comparable when its largest and smallest value over all runs of both sides differ by more than
 *    `contentTolerance` of the largest AND by at least CONTENT_ABS_FLOOR (5) objects.
 * Zero runs on either side is not comparable.
 * The state-4 contentSize rows (serverObjects, sceneObjects, landblockModelsPlaced) are never excluded: each must be measured on
 * both sides in every run, or the comparison is not comparable. Unequal run counts are a warning.
 */
export function compareRuns(a: RunMeasures[], b: RunMeasures[], contentTolerance = 0.10, names: [string, string] = ['A', 'B'], gate: CompareGate = 'default'): CompareResult {
  // The state-5 / settled rows are measured on every result file now, but the default gate must stay exactly as it was: there they are only reported.
  const kindOf = (k: string): MeasureKind => {
    const kind = measureKind(k);
    if (kind !== 'content') return kind;
    if (gate === 'arrival') return ARRIVAL_GATE_ROW.test(k) ? 'content' : 'outcome';
    return /@(?:state5|settled)$/.test(k) ? 'outcome' : 'content';
  };
  const keys: string[] = [];
  for (const m of [...a, ...b]) for (const k of Object.keys(m)) if (!keys.includes(k)) keys.push(k);
  const order: MeasureKind[] = ['content', 'outcome', 'cost'];
  const ordered = order.flatMap((kind) => keys.filter((k) => kindOf(k) === kind));
  const vals = (runs: RunMeasures[], k: string) => runs.map((r) => r[k]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const rows: CompareRow[] = ordered.map((k) => {
    const av = vals(a, k), bv = vals(b, k);
    const ma = median(av), mb = median(bv);
    const delta = ma !== null && mb !== null ? ma - mb : null;
    const big = ma !== null && mb !== null ? Math.max(Math.abs(ma), Math.abs(mb)) : 0;
    const row: CompareRow = { measure: k, kind: kindOf(k), a: ma, b: mb, aValues: av, bValues: bv, delta, relDelta: delta === null ? null : big === 0 ? 0 : delta / big };
    if (row.kind === 'content') {
      const all = [...av, ...bv];
      row.missing = all.length > 0 && all.length < a.length + b.length;
      const hi = all.length ? Math.max(...all.map(Math.abs)) : 0;
      row.spread = all.length === 0 ? null : hi === 0 ? 0 : (Math.max(...all) - Math.min(...all)) / hi;
      if (all.length > 0 && EXCLUDABLE_CONTENT.test(k)) {
        if (av.length === 0) row.excludedBy = names[0];
        else if (bv.length === 0) row.excludedBy = names[1];
      }
    }
    return row;
  });
  const problems: string[] = [];
  const problemRows: string[] = [];
  const excluded: string[] = [];
  for (const r of rows) {
    if (r.kind !== 'content' || r.spread === null) continue;
    if (r.excludedBy) { excluded.push(`${r.measure}: not measured by ${r.excludedBy} (excluded from the content gate)`); continue; }
    if (r.missing || ((r.spread ?? 0) > contentTolerance && Math.max(...r.aValues, ...r.bValues) - Math.min(...r.aValues, ...r.bValues) >= absFloorOf(r.measure))) problemRows.push(r.measure);
    if (r.missing) problems.push(`${r.measure} measured in ${r.aValues.length}/${a.length} vs ${r.bValues.length}/${b.length} runs`);
    else if ((r.spread ?? 0) > contentTolerance && Math.max(...r.aValues, ...r.bValues) - Math.min(...r.aValues, ...r.bValues) >= absFloorOf(r.measure)) problems.push(`${r.measure} ranges ${Math.min(...r.aValues, ...r.bValues)}..${Math.max(...r.aValues, ...r.bValues)} over all runs (${names[0]} [${r.aValues.join(' ')}], ${names[1]} [${r.bValues.join(' ')}])`);
  }
  const fullyMeasured = (k: string) => { const r = rows.find((x) => x.measure === k)!; return r.aValues.length === a.length && r.bValues.length === b.length; };
  const missingRequired: string[] = gate === 'arrival'
    ? ARRIVAL_REQUIRED.filter((n) => !rows.some((r) => requiredArrivalOf(r.measure) === n && fullyMeasured(r.measure)))
    : REQUIRED_CONTENT.filter((n) => !rows.some((r) => requiredContentOf(r.measure) === n && fullyMeasured(r.measure)));
  let reason: string | null = null;
  if (a.length === 0 || b.length === 0) reason = `content differs, not comparable (no runs on ${a.length === 0 ? names[0] : names[1]})`;
  else if (gate === 'arrival' && missingRequired.length) reason = `content differs, not comparable (arrival gate: ${missingRequired.join(', ')} not measured on both sides in every run: an older build, debug globals off, or a run that missed state 5 or the settled sample${problems.length ? `; ${problems.join('; ')}` : ''})`;
  else if (missingRequired.length) reason = `content differs, not comparable (contentSize ${missingRequired.map((n) => `${n}@state4`).join(', ')} not measured on both sides in every run: an older build, debug globals off, or a run that missed state 4${problems.length ? `; ${problems.join('; ')}` : ''})`;
  else if (problems.length) reason = `content differs, not comparable (${problems.join('; ')})`;
  const warnings: string[] = [];
  if (a.length !== b.length) warnings.push(`unequal run counts: n=${a.length} vs n=${b.length}`);
  const exactMismatch: string[] = [];
  for (const r of rows) {
    if (!EXACT_ROW.test(r.measure)) continue;
    if (r.aValues.length === 0 || r.bValues.length === 0) continue; // not measured by a whole side (an older build) or by neither: excluded, not a mismatch
    const distinct = new Set([...r.aValues, ...r.bValues]);
    const missing = r.aValues.length < a.length || r.bValues.length < b.length;
    if (distinct.size > 1 || missing) exactMismatch.push(`${r.measure}: ${names[0]} [${r.aValues.join(' ')}] ${names[1]} [${r.bValues.join(' ')}]${missing ? ` (measured in ${r.aValues.length}/${a.length} vs ${r.bValues.length}/${b.length} runs)` : ''}`);
  }
  return { comparable: reason === null, reason, warnings, excluded, problemRows, exactMismatch, rows };
}

/** A minimal glob for one path: `*` and `?` in the LAST path segment only (directory parts are literal). Sorted matches. */
export function expandGlob(pattern: string, readdir: (dir: string) => string[]): string[] {
  if (!/[*?]/.test(pattern)) return [pattern];
  const slash = Math.max(pattern.lastIndexOf('/'), pattern.lastIndexOf('\\'));
  const dir = slash >= 0 ? pattern.slice(0, slash) || '/' : '.';
  const base = slash >= 0 ? pattern.slice(slash + 1) : pattern;
  if (/[*?]/.test(dir)) throw new Error(`glob wildcards are supported in the file name only: ${pattern}`);
  const re = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  const sep = slash >= 0 ? pattern[slash] : '/';
  return readdir(dir).filter((f) => re.test(f)).sort().map((f) => (slash >= 0 ? `${dir === '/' ? '' : dir}${sep}${f}` : f));
}

/** `NAME=file file ...` groups (hitch-ab's convention: a side takes every file up to the next `NAME=`). */
export function parseSides(args: string[]): Array<{ name: string; files: string[] }> {
  const sides: Array<{ name: string; files: string[] }> = [];
  for (const a of args) {
    const m = /^([A-Za-z][A-Za-z0-9_-]*)=(.*)$/.exec(a);
    if (m) { sides.push({ name: m[1], files: m[2] ? [m[2]] : [] }); continue; }
    if (sides.length) sides[sides.length - 1].files.push(a);
  }
  return sides;
}

/** The tag a result file may carry in its name (measure-perf / perf-login-hitch / hitch-probe --tag): letters, digits, dot, dash, underscore. */
export function tagError(tag: string | undefined): string | null {
  if (tag === undefined) return null;
  return /^[A-Za-z0-9._-]{1,64}$/.test(tag) ? null : `--tag must be 1-64 of [A-Za-z0-9._-] (got ${JSON.stringify(tag)}).`;
}

/** `--tag NAME` from argv: { tag } or { error } (a missing value, or a value that is another flag such as `--secs`). */
export function tagArg(args: string[]): { tag?: string; error?: string } {
  const i = args.indexOf('--tag');
  if (i < 0) return {};
  const v = args[i + 1];
  if (v === undefined || v.startsWith('--')) return { error: `--tag needs a name (got ${v === undefined ? 'nothing' : JSON.stringify(v)}).` };
  const e = tagError(v);
  return e ? { error: e } : { tag: v };
}

// --- page script assembly (PERF.p1-warm-timeline verify3: a missing `;` between two IIFEs made the second one call the first's
// result, so the content-size recorder never installed and every login JSON had contentSize null) ---

/** Long Animation Frame and long-task observers into window.__loaf / window.__lt (perf-login-hitch). */
export const LONG_FRAME_OBSERVERS_JS = `(() => {
  window.__loaf = []; window.__fr = []; window.__lt = [];
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__loaf.push({ start: e.startTime, dur: e.duration, block: e.blockingDuration,
    scripts: (e.scripts || []).map((s) => ({ inv: s.invoker, type: s.invokerType, fn: s.sourceFunctionName, url: (s.sourceURL || '').replace(/^.*\\/(src|deps)\\//, '$1/').replace(/\\?.*$/, ''), dur: s.duration })) }); })
    .observe({ type: 'long-animation-frame', buffered: true });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push({ start: e.startTime, dur: e.duration }); }).observe({ type: 'longtask', buffered: true });
})();`;

/** Join page scripts into one: each is terminated by `;`, so an IIFE never calls the previous one's result. */
export function joinScripts(...scripts: string[]): string {
  return scripts.map((s) => `${s.trim().replace(/;+$/, '')};`).join('\n');
}

/** perf-login-hitch's init script (addInitScript): long-frame observers, the per-rAF portal state, the content-size samples. */
export function loginHitchInitScript(): string {
  return joinScripts(LONG_FRAME_OBSERVERS_JS, PORTAL_RECORDER_JS, CONTENT_SIZE_RECORDER_JS);
}

/** hitch-probe's page scripts, evaluated one by one on the running page (each its own evaluate: no concatenation). */
export const HITCH_PROBE_PAGE_SCRIPTS: readonly string[] = [PORTAL_RECORDER_JS, CONTENT_SIZE_RECORDER_JS];

/** How long the first run of portal state `state` lasted in a state sequence ({ t, st } changes, page ms), or null (never entered, or still open). */
export function firstStateDurationMs(seq: Array<{ t: number; st: unknown }>, state: number): number | null {
  const s = [...seq].sort((x, y) => x.t - y.t);
  const i = s.findIndex((r) => r.st === state);
  if (i < 0) return null;
  const j = s.findIndex((r, k) => k > i && r.st !== state);
  return j < 0 ? null : Math.round(s[j].t - s[i].t);
}

/** First-draw uploads inside a window (FIRST_DRAW_UPLOADS_JS frames, page clock): totals over the frames whose t falls in it. */
export interface FirstDrawWindow { frames: number; textures: number; geometries: number; netTextures: number; netGeometries: number; renderMs: number }
export function firstDrawInWindow(dump: { frames: Array<{ t: number; textures: number; geometries: number; netTextures?: number; netGeometries?: number; renderMs: number }> } | null, start: number, end: number): FirstDrawWindow | null {
  if (!dump) return null;
  const out: FirstDrawWindow = { frames: 0, textures: 0, geometries: 0, netTextures: 0, netGeometries: 0, renderMs: 0 };
  for (const f of dump.frames) {
    if (f.t < start || f.t > end) continue;
    out.frames++; out.textures += f.textures; out.geometries += f.geometries;
    out.netTextures += f.netTextures ?? f.textures; out.netGeometries += f.netGeometries ?? f.geometries; out.renderMs += f.renderMs;
  }
  out.renderMs = Math.round(out.renderMs * 10) / 10;
  return out;
}

/** The state-4 duration row that goes with a content row: `<stop>.state4Ms` for a hitch stop, `state4Ms` for a login. */
export function state4RowFor(contentMeasure: string): string {
  const m = /^content\.(.+)\.(?:serverObjects|sceneObjects|landblockModelsPlaced)@/.exec(contentMeasure);
  return m && !m[1].startsWith('warmStart') ? `${m[1]}.state4Ms` : 'state4Ms';
}

/**
 * When the gate refused on state-0 rows ONLY (the state-4 rows agree), a note saying so with the state-4 durations: content at
 * state 0 grows with how long the tunnel ran, so a run whose state 4 lasted much longer ends with more objects. The gate is not
 * loosened; this only says where to look. null when the refusal involves any other row, or when it did not refuse.
 */
export function state0OnlyNote(cmp: CompareResult, names: [string, string] = ['A', 'B']): string | null {
  if (cmp.comparable || cmp.problemRows.length === 0 || !cmp.problemRows.every((r) => r.endsWith('@state0'))) return null;
  const rows = [...new Set(cmp.problemRows.map(state4RowFor))].map((k) => cmp.rows.find((r) => r.measure === k)).filter((r): r is CompareRow => !!r);
  const durations = rows.map((r) => `${r.measure} ${names[0]} [${r.aValues.join(' ')}] ${names[1]} [${r.bValues.join(' ')}]`).join('; ');
  return `refused on state-0 rows only (the state-4 rows agree): content at state 0 follows how long the tunnel ran; state-4 durations ms: ${durations || 'not recorded'}`;
}

/**
 * The --tag a result file's name carries (`<tool>-<utc>[-<tag>].json`, the names perf-login-hitch / hitch-probe / measure-perf write):
 * the tag, '' for an untagged file, or null when the name is not in that form.
 */
export function fileTag(path: string): string | null {
  const base = path.split(/[\\/]/).pop() ?? path;
  const m = /^(?:login-hitch|hitch|perf)-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(?:-(.+))?\.json$/.exec(base);
  return m ? (m[1] ?? '') : null;
}

/** A side whose files carry more than one tag (e.g. a glob that also caught `discard-` runs): the tags and a file of each, else null. */
export function mixedTags(files: string[]): Array<{ tag: string; file: string }> | null {
  const seen = new Map<string, string>();
  for (const f of files) { const t = fileTag(f); if (t !== null && !seen.has(t)) seen.set(t, f); }
  return seen.size > 1 ? [...seen].map(([tag, file]) => ({ tag, file })) : null;
}

/** How long perf-login-hitch waits after `--restore-loc`'s teleport before closing (the arrival, then the server's position save on logout). */
export const RESTORE_SETTLE_MS = 6000;

/** `--restore-loc '<cell> [x y z] qw qx qy qz'` (the @teleloc argument form): { loc } or { error }; {} when absent. */
export function restoreLocArg(args: string[]): { loc?: string; error?: string } {
  const i = args.indexOf('--restore-loc');
  if (i < 0) return {};
  const v = args[i + 1];
  if (v === undefined || v.startsWith('--')) return { error: `--restore-loc needs '<cell> [x y z] qw qx qy qz' (got ${v === undefined ? 'nothing' : JSON.stringify(v)}).` };
  const n = '-?\\d+(?:\\.\\d+)?';
  const re = new RegExp(`^0x[0-9A-Fa-f]{8} \\[${n} ${n} ${n}\\] ${n} ${n} ${n} ${n}$`);
  return re.test(v.trim()) ? { loc: v.trim() } : { error: `--restore-loc must look like '0xA9B3001D [84 100.6 103] 0 0 0 1' (got ${JSON.stringify(v)}).` };
}

// --- session events (PERF.p1-tools-session-end): a run whose session ended under it is not a measurement ---

/**
 * What a page console line says about the session, from the exact strings the client logs
 * (packages/renderer/src/main.ts): 'login-complete' = `[AC] Sent LoginComplete (teleport animation finished)`
 * (the teleport or login tunnel finished); 'world-torn-down' = `[AC] World state torn down` (teardownWorldState: every
 * logout, drop or takeover that ends the world); 'session-ended' = `[AC:NET] Session ended (<cause>)` (a silent, suspended
 * or closed session); 'account-boot' = `[AC] AccountBoot: <text>` (the server booted the account); 'no-server-data' =
 * `[AC:NET] No server data for N s` (the link check giving up; a teardown follows).
 */
export type SessionEventKind = 'login-complete' | 'world-torn-down' | 'session-ended' | 'account-boot' | 'no-server-data';

export const SESSION_EVENT_PATTERNS: ReadonlyArray<readonly [SessionEventKind, RegExp]> = [
  ['login-complete', /^\[AC\] Sent LoginComplete\b/],
  ['world-torn-down', /^\[AC\] World state torn down\b/],
  ['session-ended', /^\[AC:NET\] Session ended \(/],
  ['account-boot', /^\[AC\] AccountBoot: /],
  ['no-server-data', /^\[AC:NET\] No server data for /],
];

/** The kind of a page console line, or null when it says nothing about the session. */
export function sessionEventKind(text: string): SessionEventKind | null {
  for (const [kind, re] of SESSION_EVENT_PATTERNS) if (re.test(text)) return kind;
  return null;
}

/** One session event: wall-clock ms (node's Date.now() when the line arrived), page ms (the final document's clock), the line (cut to 300). */
export interface SessionEvent { wallMs: number; t: number | null; kind: SessionEventKind; text: string }

/** The kinds that end the world under a measurement. */
const SESSION_FATAL: ReadonlySet<SessionEventKind> = new Set(['world-torn-down', 'session-ended', 'account-boot']);

/** Why a run is not a measurement (written to its JSON as `invalid`). */
export interface RunInvalid { reason: string }

/**
 * Classify a run: invalid when a world teardown, session end or account boot arrived inside the measurement window
 * [startWallMs, endWallMs] (inclusive), or when a LoginComplete wait timed out (`loginCompleteTimeouts`: the commands
 * whose wait ran out). Events before the window (a login retry) or after it (the browser closing, a --restore-loc
 * teleport) do not count. Null means valid.
 */
export function classifySession(events: readonly SessionEvent[], window: { startWallMs: number; endWallMs: number }, loginCompleteTimeouts: readonly string[] = []): RunInvalid | null {
  const fatal = events.filter((e) => SESSION_FATAL.has(e.kind) && e.wallMs >= window.startWallMs && e.wallMs <= window.endWallMs)
    .sort((a, b) => a.wallMs - b.wallMs)[0];
  if (fatal) {
    const at = ((fatal.wallMs - window.startWallMs) / 1000).toFixed(1);
    return { reason: `${fatal.kind} at +${at} s into the measurement (${fatal.text.slice(0, 120)})` };
  }
  if (loginCompleteTimeouts.length > 0) return { reason: `LoginComplete wait timed out after ${loginCompleteTimeouts.join(', ')}` };
  return null;
}

/**
 * A result file's `invalid.reason`, or null when the file is not marked invalid (perf-compare refuses a marked file).
 * Only absent, null and false are unmarked: any other value (true, a string, a number, an object without a reason) is
 * a mark, reported as 'invalid (no reason given)' when it carries no reason string.
 */
export function invalidReasonOf(j: Record<string, unknown>): string | null {
  const inv = j.invalid;
  if (inv === undefined || inv === null || inv === false) return null;
  const reason = typeof inv === 'object' ? (inv as { reason?: unknown }).reason : undefined;
  return typeof reason === 'string' && reason ? reason : 'invalid (no reason given)';
}

/**
 * The window session events are judged in: from the measurement start to the moment the CPU profile stopped (the
 * last sample). The page reads that follow (dumps, probes) are not part of it, so a teardown during them cannot
 * invalidate a run whose samples were all taken.
 */
export function measureWindowOf(marks: { startWall: number; profilerStopWall: number; readsDoneWall?: number }): { startWallMs: number; endWallMs: number } {
  return { startWallMs: marks.startWall, endWallMs: marks.profilerStopWall };
}

/**
 * Where a teleport's LoginComplete wait stands, from the session events that arrived since the command was sent
 * (`sinceWallMs`): 'fatal' as soon as a teardown, session end or boot arrived (stop waiting: the session is gone),
 * else 'done' once LoginComplete arrived, else 'waiting'.
 */
export function teleportWaitState(events: readonly SessionEvent[], sinceWallMs: number): 'fatal' | 'done' | 'waiting' {
  const recent = events.filter((e) => e.wallMs >= sinceWallMs);
  if (recent.some((e) => SESSION_FATAL.has(e.kind))) return 'fatal';
  return recent.some((e) => e.kind === 'login-complete') ? 'done' : 'waiting';
}

/** The first fatal session event (teardown, session end, boot) at or after `sinceWallMs`, or null. */
export function firstFatalSince(events: readonly SessionEvent[], sinceWallMs: number): SessionEvent | null {
  return events.find((e) => e.wallMs >= sinceWallMs && SESSION_FATAL.has(e.kind)) ?? null;
}

/** An event's page time on the final document's clock, or null when it would be negative (it came from an earlier document). */
export function pageTimeOf(wallMs: number, timeOrigin: number | null): number | null {
  if (timeOrigin === null) return null;
  const t = Math.round(wallMs - timeOrigin);
  return t < 0 ? null : t;
}

/**
 * `--expect-models <n>`: the landblockModelsPlaced a run must settle at (the parked character's spot). { n } or { error }; {} when absent.
 * Takes a non-negative integer only.
 */
export function expectModelsArg(args: string[]): { n?: number; error?: string } {
  const i = args.indexOf('--expect-models');
  if (i < 0) return {};
  const v = args[i + 1];
  if (v === undefined || !/^\d+$/.test(v)) return { error: `--expect-models needs a non-negative whole number (got ${v === undefined ? 'nothing' : JSON.stringify(v)}).` };
  return { n: Number(v) };
}

/**
 * The park guard: a run is invalid when content.landblockModelsPlaced@settled is not exactly `expected` (another session moved the
 * parked character, so the run measures a different spot). A missing or malformed settled reading is invalid too: the guard cannot
 * pass on nothing. Null means the park is as expected (or no expectation was given).
 */
export function parkMismatch(expected: number | undefined, settled: unknown): RunInvalid | null {
  if (expected === undefined) return null;
  const got = num(settled);
  if (got === null) return { reason: `--expect-models ${expected}: landblockModelsPlaced@settled was not measured (no settled sample), so the park cannot be confirmed` };
  return got === expected ? null : { reason: `--expect-models ${expected}: landblockModelsPlaced@settled was ${got}, so the character was not parked where the run expects (re-park with @exitinstance, then the teleloc, before every cycle)` };
}

/** The exit code perf-login-hitch and hitch-probe use for a run marked invalid (its JSON is still written). perf-compare is a different tool and uses exit 4 for an exact mismatch (EXACT_MISMATCH_EXIT). */
export const INVALID_RUN_EXIT: number = 4;
