/**
 * PERF.radeon-gfx1035-slow-first-minute (2026-12-29) — what a slow first minute's long frames were spent on. Four
 * Linux Chrome players on AMD Mesa averaged 110-210 ms a frame; in the last, frameStep's phases came to 10 ms a
 * frame while the browser counted 58 s of long tasks in the 60. The phases time only the inside of frameStep, so
 * nothing named the rest: another callback, a message handler, layout, or the browser's own work after our frame.
 *
 * Chromium (123+) reports each frame over 50 ms as a 'long-animation-frame' entry: when its rendering update and its
 * style and layout began, and every script entry point over 5 ms with the function it entered. LongFrameTally adds
 * those up in place; watchLongFrames observes them. WorldReporter runs both during the first minute only.
 *
 * Privacy: file names without path or query, function names and positions in our own bundle, DOM interface names.
 * An element's id or src never goes out.
 */

/** The parts of PerformanceLongAnimationFrameTiming read here (not in TypeScript's DOM library). */
export interface LongFrameScript {
  startTime: number;
  duration: number;
  forcedStyleAndLayoutDuration?: number;
  invoker?: string;
  invokerType?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
  sourceCharPosition?: number;
}
export interface LongFrameEntry {
  startTime: number;
  duration: number;
  /** 0 when the frame ended without a rendering update. */
  styleAndLayoutStart?: number;
  blockingDuration?: number;
  scripts?: readonly LongFrameScript[];
}

/** PerformanceScriptTiming.invokerType's values. */
export const SCRIPT_INVOKER_TYPES = ['user-callback', 'event-listener', 'resolve-promise', 'reject-promise', 'classic-script', 'module-script'] as const;
export type ScriptInvokerType = typeof SCRIPT_INVOKER_TYPES[number];

export interface LongFrameScriptRow {
  /** What called it: "FrameRequestCallback", "TimerHandler:setTimeout", "WebSocket.onmessage", or a script's file. */
  by: string;
  type: ScriptInvokerType | null;
  /** The function entered, as the bundle names it (minified in production). */
  fn: string | null;
  /** "<file>:<character offset>": tools/monitor/source-at.mjs reads it back to a source line. */
  at: string | null;
  ms: number;
  n: number;
  maxMs: number;
  forcedMs: number;
}

/** All whole ms. scriptMs + otherMs + renderMs = ms. */
export interface LongFrameSummary {
  n: number;
  ms: number;
  maxMs: number;
  /** The browser's own blocking time: the long tasks' time past 50 ms each. */
  blockMs: number;
  /** Script entry points before style and layout. */
  scriptMs: number;
  /** Before style and layout with no script over 5 ms running: the browser's own tasks, or waiting between tasks. */
  otherMs: number;
  /** From style and layout to the frame's end. */
  renderMs: number;
  /** Style and layout forced from inside scripts (part of scriptMs). */
  forcedMs: number;
  scripts: LongFrameScriptRow[];
}

export const LONG_FRAME_SCRIPTS_MAX = 4;
/** Distinct script entry points tallied; later ones count in scriptMs only. */
const SCRIPTS_TRACKED = 64;
const CAP_MS = 120_000;

const ms = (v: number): number => Math.min(CAP_MS, Math.max(0, Math.round(v)));
const pos = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** A script URL's bare file name; an extension's, a blob's or a data URL's kind only; null for none. */
export function scriptFile(url: string | null | undefined): string | null {
  if (!url) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1].toLowerCase();
  if (scheme?.endsWith('-extension')) return 'extension';
  if (scheme === 'blob' || scheme === 'data') return scheme;
  const path = url.replace(/[?#].*$/s, '').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/[^A-Za-z0-9_.-]/g, '_').slice(-48);
  return name || 'page';
}

/** An invoker without what the page put in it: "DIV#some-id.onclick" → "DIV.onclick", a script's URL → its file. */
export function invokerLabel(invoker: string | undefined, type: string | undefined): string {
  if (!invoker) return '?';
  if (type === 'classic-script' || type === 'module-script') return scriptFile(invoker) ?? '?';
  const bare = invoker.replace(/\[.*\]/s, '').replace(/#.*(?=\.[A-Za-z]+$)/s, '').replace(/#.*$/s, '');
  if (bare.includes('://')) return 'url';
  return bare.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 48) || '?';
}

export class LongFrameTally {
  private n = 0;
  private ms = 0;
  private maxMs = 0;
  private blockMs = 0;
  private scriptMs = 0;
  private otherMs = 0;
  private renderMs = 0;
  private forcedMs = 0;
  private readonly scripts = new Map<string, { s: LongFrameScript; ms: number; n: number; maxMs: number; forcedMs: number }>();

  reset(): void {
    this.n = this.ms = this.maxMs = this.blockMs = this.scriptMs = this.otherMs = this.renderMs = this.forcedMs = 0;
    this.scripts.clear();
  }

  add(e: LongFrameEntry): void {
    const dur = pos(e.duration);
    if (!dur) return;
    const end = e.startTime + dur;
    const layoutAt = pos(e.styleAndLayoutStart) ? Math.min(end, Math.max(e.startTime, e.styleAndLayoutStart!)) : end;
    let script = 0;
    for (const s of e.scripts ?? []) {
      const d = pos(s.duration);
      if (!d) continue;
      // A ResizeObserver callback runs after layout began: its time is in renderMs.
      script += Math.max(0, Math.min(layoutAt, s.startTime + d) - s.startTime);
      this.addScript(s, d);
    }
    script = Math.min(script, layoutAt - e.startTime);
    this.n++;
    this.ms += dur;
    if (dur > this.maxMs) this.maxMs = dur;
    this.blockMs += pos(e.blockingDuration);
    this.scriptMs += script;
    this.otherMs += layoutAt - e.startTime - script;
    this.renderMs += end - layoutAt;
  }

  private addScript(s: LongFrameScript, d: number): void {
    const forced = pos(s.forcedStyleAndLayoutDuration);
    this.forcedMs += forced;
    const key = `${s.invokerType}|${s.invoker}|${s.sourceFunctionName}|${s.sourceURL}|${s.sourceCharPosition}`;
    let row = this.scripts.get(key);
    if (!row) {
      if (this.scripts.size >= SCRIPTS_TRACKED) return;
      this.scripts.set(key, row = { s, ms: 0, n: 0, maxMs: 0, forcedMs: 0 });
    }
    row.ms += d;
    row.n++;
    if (d > row.maxMs) row.maxMs = d;
    row.forcedMs += forced;
  }

  summary(): LongFrameSummary {
    const top = [...this.scripts.values()].sort((a, b) => b.ms - a.ms).slice(0, LONG_FRAME_SCRIPTS_MAX);
    return {
      n: this.n, ms: ms(this.ms), maxMs: ms(this.maxMs), blockMs: ms(this.blockMs),
      scriptMs: ms(this.scriptMs), otherMs: ms(this.otherMs), renderMs: ms(this.renderMs), forcedMs: ms(this.forcedMs),
      scripts: top.map(({ s, ...t }) => {
        const file = scriptFile(s.sourceURL);
        const at = s.sourceCharPosition;
        return {
          by: invokerLabel(s.invoker, s.invokerType),
          type: SCRIPT_INVOKER_TYPES.find((x) => x === s.invokerType) ?? null,
          fn: s.sourceFunctionName ? s.sourceFunctionName.replace(/[^A-Za-z0-9_$.<>-]/g, '_').slice(0, 40) : null,
          at: file === null ? null : typeof at === 'number' && at >= 0 && at < 1e9 ? `${file}:${Math.floor(at)}` : file,
          ms: ms(t.ms), n: t.n, maxMs: ms(t.maxMs), forcedMs: ms(t.forcedMs),
        };
      }),
    };
  }
}

/** Observe long animation frames until stop(), which first hands over the entries still queued. Null where unsupported. */
export function watchLongFrames(onFrame: (e: LongFrameEntry) => void): { stop(): void } | null {
  try {
    const PO = (globalThis as { PerformanceObserver?: typeof PerformanceObserver }).PerformanceObserver;
    if (!PO || !(PO.supportedEntryTypes ?? []).includes('long-animation-frame')) return null;
    const take = (list: PerformanceEntryList): void => { for (const e of list) onFrame(e as unknown as LongFrameEntry); };
    const po = new PO((list) => take(list.getEntries()));
    po.observe({ type: 'long-animation-frame' });
    return { stop: () => { try { take(po.takeRecords()); } finally { po.disconnect(); } } };
  } catch { return null; }
}
