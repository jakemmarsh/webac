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
 *   the page exposes it, from window.__ac.portalTunnel.frames (a later phase moves the tunnel to a worker).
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
