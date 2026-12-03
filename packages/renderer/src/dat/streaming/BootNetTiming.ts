/**
 * OBS.cold-art-network — what the network did for a streamed set's boot downloads, read from the
 * browser's Resource Timing entries for our own object fetches (matched by exact URL; no URL or
 * hash leaves this module, only bounded counts and milliseconds).
 *
 * Why: a cold first visit (trace 2fde40b75afe58fb, end of retail) spent 32.6 s in the pre-world
 * art step on 36 small objects fired at once. A cold Cloudflare edge alone costs ~0.5 s from the
 * US, so the time went outside our code: an HTTP/1.1 connection (6 per host, the objects queue in
 * waves), a far edge, an inspecting proxy, or packet loss. These fields tell them apart.
 *
 * Cross-origin caveat: dats.playwebac.com sends no Timing-Allow-Origin (checked 2026-12-02), so a
 * browser zeroes requestStart / responseStart / connectStart / connectEnd and (per spec) empties
 * nextHopProtocol on our entries. What stays usable without it: `n`, `totMed` / `totMax`
 * (responseEnd − startTime: queueing + wire) and `overlap`. `timed` counts the entries that had
 * the detailed timing; `ttfb*`, `wireOverlap` and `reused` are over those only (0 when none), and
 * `unk` counts entries with no protocol named.
 */

/** The PerformanceResourceTiming fields read (a fake in tests). */
export interface ResourceTimingLike {
  name: string;
  startTime: number;
  requestStart: number;
  responseStart: number;
  responseEnd: number;
  connectStart: number;
  connectEnd: number;
  nextHopProtocol: string;
}

/** Collects resource entries from start() to take(); stop() releases it. */
export interface ResourceTimingSource {
  take(): ResourceTimingLike[];
  stop(): void;
}

/** One group's summary (manifest + boot packs, or the pre-world art). Non-negative integers only. */
export interface BootNetGroup {
  /** Objects our code sent to the network in this group (DatStore's own count). */
  objs: number;
  /** Resource Timing entries matched (retries included; fewer than objs: entries missing). */
  n: number;
  /** nextHopProtocol counts: HTTP/1.x, h2, h3, and none named (no Timing-Allow-Origin, or unknown). */
  h1: number;
  h2: number;
  h3: number;
  unk: number;
  /** Entries with detailed timing (requestStart > 0: Timing-Allow-Origin passed). */
  timed: number;
  /** responseStart − requestStart over `timed`, ms. */
  ttfbMed: number;
  ttfbMax: number;
  /** responseEnd − startTime (from our fetch() call to the last byte), ms. */
  totMed: number;
  totMax: number;
  /** Most requests in flight at once, by startTime..responseEnd (what the page had outstanding). */
  overlap: number;
  /** Most on the wire at once, by requestStart..responseEnd over `timed` (6 = an HTTP/1.1 host cap). */
  wireOverlap: number;
  /** `timed` entries on a reused connection (connectStart == connectEnd). */
  reused: number;
}

/** A set's boot network summary: each group present only when it went to the network. */
export interface BootNetSummary {
  packs?: BootNetGroup;
  art?: BootNetGroup;
}

export const BOOT_NET_GROUPS = ['packs', 'art'] as const;
export const BOOT_NET_KEYS = [
  'objs', 'n', 'h1', 'h2', 'h3', 'unk', 'timed', 'ttfbMed', 'ttfbMax', 'totMed', 'totMax', 'overlap', 'wireOverlap', 'reused',
] as const;
/** Every field's bound (counts and ms alike): one day of ms covers any boot. */
export const BOOT_NET_MAX = 24 * 3600_000;

const median = (xs: number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** The most intervals open at once (an end at the same instant as a start closes first). */
function maxOverlap(spans: Array<[number, number]>): number {
  const ev: Array<[number, number]> = [];
  for (const [a, b] of spans) { ev.push([a, 1], [Math.max(a, b), -1]); }
  ev.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let cur = 0, max = 0;
  for (const [, d] of ev) { cur += d; if (cur > max) max = cur; }
  return max;
}

const clamp = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(BOOT_NET_MAX, Math.round(v))) : 0);

/** One group's summary over its matched entries (`objs` from our own count). */
export function summarizeNetGroup(entries: readonly ResourceTimingLike[], objs: number): BootNetGroup {
  let h1 = 0, h2 = 0, h3 = 0, unk = 0, reused = 0;
  const ttfb: number[] = [];
  const tot: number[] = [];
  const page: Array<[number, number]> = [];
  const wire: Array<[number, number]> = [];
  for (const e of entries) {
    const p = (e.nextHopProtocol || '').toLowerCase();
    if (p.startsWith('http/1') || p.startsWith('http/0')) h1++;
    else if (p === 'h2' || p === 'h2c') h2++;
    else if (p.startsWith('h3') || p.startsWith('hq')) h3++;
    else unk++;
    if (e.responseEnd > 0) {
      tot.push(e.responseEnd - e.startTime);
      page.push([e.startTime, e.responseEnd]);
    }
    if (e.requestStart > 0) {
      if (e.responseStart >= e.requestStart) ttfb.push(e.responseStart - e.requestStart);
      if (e.responseEnd > 0) wire.push([e.requestStart, e.responseEnd]);
      if (e.connectStart === e.connectEnd) reused++;
    }
  }
  const timed = entries.filter((e) => e.requestStart > 0).length;
  return {
    objs: clamp(objs), n: clamp(entries.length), h1, h2, h3, unk, timed,
    ttfbMed: clamp(median(ttfb)), ttfbMax: clamp(ttfb.length ? Math.max(...ttfb) : 0),
    totMed: clamp(median(tot)), totMax: clamp(tot.length ? Math.max(...tot) : 0),
    overlap: maxOverlap(page), wireOverlap: maxOverlap(wire), reused,
  };
}

/**
 * The set's summary: each group's entries are those whose URL is one of its own and that started
 * at or after `since` (this set's open). A group our code sent nothing to the network for, and
 * that matched nothing, is left out, so a warm boot gets null (its report is unchanged).
 */
export function summarizeBootNet(
  entries: readonly ResourceTimingLike[],
  groups: Partial<Record<typeof BOOT_NET_GROUPS[number], { urls: ReadonlySet<string>; objs: number }>>,
  since: number,
): BootNetSummary | null {
  const out: BootNetSummary = {};
  for (const g of BOOT_NET_GROUPS) {
    const spec = groups[g];
    if (!spec) continue;
    const mine = entries.filter((e) => e.startTime >= since && spec.urls.has(e.name));
    if (spec.objs <= 0 && mine.length === 0) continue;
    out[g] = summarizeNetGroup(mine, spec.objs);
  }
  return Object.keys(out).length ? out : null;
}

type PerfLike = { getEntriesByType?: (t: string) => unknown[] };
type ObserverCtor = new (cb: (list: { getEntries(): unknown[] }) => void) => { observe(o: object): void; takeRecords(): unknown[]; disconnect(): void };

/**
 * The browser's resource entries under `prefix` (the DAT host's object root): a
 * PerformanceObserver (not bounded by the 250-entry timeline buffer; takeRecords flushes what is
 * queued) plus the timeline buffer, de-duplicated. Null where Resource Timing is missing.
 */
export function browserResourceTiming(
  prefix: string,
  perf: PerfLike | undefined = typeof performance !== 'undefined' ? performance as unknown as PerfLike : undefined,
  Observer: ObserverCtor | undefined = typeof PerformanceObserver !== 'undefined' ? PerformanceObserver as unknown as ObserverCtor : undefined,
): ResourceTimingSource | null {
  if (!perf || typeof perf.getEntriesByType !== 'function') return null;
  const seen = new Map<string, ResourceTimingLike>();
  const keep = (raw: unknown): void => {
    const e = raw as ResourceTimingLike;
    if (!e || typeof e.name !== 'string' || !e.name.startsWith(prefix)) return;
    seen.set(`${e.name}|${e.startTime}`, e);
  };
  let obs: InstanceType<ObserverCtor> | null = null;
  try {
    if (Observer) {
      obs = new Observer((list) => { for (const e of list.getEntries()) keep(e); });
      obs.observe({ type: 'resource', buffered: true });
    }
  } catch { obs = null; }
  return {
    take() {
      try { if (obs) for (const e of obs.takeRecords()) keep(e); } catch { /* telemetry only */ }
      try { for (const e of perf.getEntriesByType!('resource')) keep(e); } catch { /* telemetry only */ }
      return [...seen.values()];
    },
    stop() { try { obs?.disconnect(); } catch { /* telemetry only */ } obs = null; },
  };
}

/** A wire summary bounded: known groups, known keys, non-negative integers (null when none). */
export function boundBootNet(v: unknown): BootNetSummary | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const src = v as Record<string, unknown>;
  const out: BootNetSummary = {};
  for (const g of BOOT_NET_GROUPS) {
    const gv = src[g];
    if (!gv || typeof gv !== 'object' || Array.isArray(gv)) continue;
    const gs = gv as Record<string, unknown>;
    const grp = {} as Record<typeof BOOT_NET_KEYS[number], number>;
    let ok = true;
    for (const k of BOOT_NET_KEYS) {
      const n = gs[k];
      if (typeof n !== 'number' || !Number.isFinite(n)) { ok = false; break; }
      grp[k] = clamp(n);
    }
    if (ok) out[g] = grp;
  }
  return Object.keys(out).length ? out : null;
}
