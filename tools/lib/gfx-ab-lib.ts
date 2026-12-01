/**
 * gfx-ab-lib - the pure parts of tools/gfx-ab.ts (Enhanced Graphics measurement): argument parsing, pixel-diff statistics, percentiles,
 * the "identical to Classic" verdict, report shaping and the markdown table. No browser, no I/O: tools/gfx-ab-lib.selftest.ts covers it.
 */
import type { GfxPreset } from '../../packages/renderer/src/dreamweave/gfx/contract.ts';

export const ALL_PRESETS: readonly GfxPreset[] = ['classic', 'low', 'medium', 'high'];

export interface SceneDef {
  name: string;
  /** Full admin command, sent through acDebug.sendChat. */
  teleport: string;
  /** Fraction of the day the clock is frozen at (0.5 noon, 0.02 night). */
  timeOfDay: number;
}

const HOLTBURG = '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785';
const DUNGEON = '@teleloc 0x86020115 [190 -240 -11.5] 1 0 0 0';
export const SCENES: readonly SceneDef[] = [
  { name: 'holtburg-noon', teleport: HOLTBURG, timeOfDay: 0.5 },
  { name: 'holtburg-midnight', teleport: HOLTBURG, timeOfDay: 0.02 },
  { name: 'dungeon', teleport: DUNGEON, timeOfDay: 0.5 },
];

export interface Options {
  label: string;
  frames: number;
  rounds: number;
  presets: GfxPreset[];
  scenes: string[];
  expectIdentical: boolean;
  /** Largest tolerated per-pixel channel difference (0-255). */
  identicalMaxDiff: number;
  /** Percent of pixels that must be within identicalMaxDiff. */
  identicalPct: number;
  throttle: number | null;
  scale: number | null;
  viewport: { width: number; height: number } | null;
  settleMs: number;
  keepHud: boolean;
  skipAb: boolean;
  skipCost: boolean;
  gpu: boolean;
  help: boolean;
}

export const USAGE = `gfx-ab - Enhanced Graphics A/B: same-frame pixel diff against Classic, and frame cost, per scene and preset.

Usage: npx tsx tools/gfx-ab.ts [options]
Env:   AC_URL (full game URL) or AC_BASE + AC_BRIDGE (+ AC_ACCOUNT / AC_PASSWORD), as tools/lib/game-session.ts.
       The account must be an admin (the scenes use @teleloc). Needs window.__ac.gfx (the GfxController).

Options:
  --label <name>            report name: verification/gfx-ab/<name>.json (default gfx-ab-<utc>)
  --expect-identical        Phase 0 acceptance: exit 3 when any non-classic preset differs from Classic beyond the threshold
  --identical-max-diff <n>  per-pixel channel tolerance, 0-255 (default 2)
  --identical-pct <p>       percent of pixels that must be within the tolerance (default 99.9)
  --frames <n>              frames measured per scene and preset, pooled over the rounds (default 300)
  --rounds <n>              interleaved rounds per scene (default 3)
  --presets <a,b,...>       subset of classic,low,medium,high (classic is always included; default all)
  --scenes <a,b,...>        subset of ${SCENES.map((s) => s.name).join(',')} (default all)
  --throttle <n>            CDP CPU throttle rate for the frame-cost phase (e.g. 4)
  --scale <r>               pin the render pixel ratio to <r> x devicePixelRatio (0.25-1) for the frame-cost phase
  --viewport <WxH>          browser viewport (default the repo's 1568x775)
  --settle <ms>             wait after a teleport before measuring (default 8000)
  --keep-hud                do not hide the HUD (default: only the world canvas is visible)
  --skip-ab | --skip-cost   run only one of the two phases
  --no-gpu                  SwiftShader instead of the real GPU (no GPU timer, frame times are not comparable)
  --attach [endpoint]       attach to a running Chrome over CDP (game-session)
  -h, --help                this text

Exit: 0 ok; 1 error; 2 usage; 3 --expect-identical failed.`;

export class UsageError extends Error {}

const num = (flag: string, v: string | undefined, min: number, max: number, int = false): number => {
  const n = Number(v);
  if (v === undefined || v === '' || !Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
    throw new UsageError(`${flag} needs ${int ? 'an integer' : 'a number'} in ${min}..${max}, got '${v ?? ''}'`);
  }
  return n;
};

export function parseArgs(argv: string[], nowIso: string = new Date().toISOString()): Options {
  const o: Options = {
    label: `gfx-ab-${nowIso.replace(/[:.]/g, '-').replace(/Z$/, 'Z')}`,
    frames: 300, rounds: 3, presets: [...ALL_PRESETS], scenes: SCENES.map((s) => s.name),
    expectIdentical: false, identicalMaxDiff: 2, identicalPct: 99.9,
    throttle: null, scale: null, viewport: null, settleMs: 8000,
    keepHud: false, skipAb: false, skipCost: false, gpu: true, help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = (): string => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`); return v; };
    switch (a) {
      case '-h': case '--help': o.help = true; break;
      case '--label': {
        o.label = val();
        if (!/^[A-Za-z0-9._-]+$/.test(o.label)) throw new UsageError(`--label may hold only letters, digits, . _ - (got '${o.label}')`);
        break;
      }
      case '--expect-identical': o.expectIdentical = true; break;
      case '--identical-max-diff': o.identicalMaxDiff = num(a, val(), 0, 255); break;
      case '--identical-pct': o.identicalPct = num(a, val(), 0, 100); break;
      case '--frames': o.frames = num(a, val(), 10, 100000, true); break;
      case '--rounds': o.rounds = num(a, val(), 1, 20, true); break;
      case '--throttle': o.throttle = num(a, val(), 1, 50); break;
      case '--scale': o.scale = num(a, val(), 0.25, 1); break;
      case '--settle': o.settleMs = num(a, val(), 0, 120000, true); break;
      case '--viewport': {
        const m = /^(\d+)x(\d+)$/.exec(val());
        if (!m) throw new UsageError('--viewport needs WIDTHxHEIGHT, e.g. 1600x900');
        o.viewport = { width: Number(m[1]), height: Number(m[2]) };
        break;
      }
      case '--presets': {
        const list = val().split(',').map((s) => s.trim()).filter(Boolean);
        const bad = list.filter((p) => !(ALL_PRESETS as readonly string[]).includes(p));
        if (bad.length || !list.length) throw new UsageError(`--presets: unknown preset '${bad.join(',')}' (known: ${ALL_PRESETS.join(',')})`);
        o.presets = ALL_PRESETS.filter((p) => p === 'classic' || list.includes(p));
        break;
      }
      case '--scenes': {
        const list = val().split(',').map((s) => s.trim()).filter(Boolean);
        const known = SCENES.map((s) => s.name);
        const bad = list.filter((s) => !known.includes(s));
        if (bad.length || !list.length) throw new UsageError(`--scenes: unknown scene '${bad.join(',')}' (known: ${known.join(',')})`);
        o.scenes = known.filter((s) => list.includes(s));
        break;
      }
      case '--keep-hud': o.keepHud = true; break;
      case '--skip-ab': o.skipAb = true; break;
      case '--skip-cost': o.skipCost = true; break;
      case '--no-gpu': o.gpu = false; break;
      case '--gpu': break;
      case '--attach': if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i++; break; // read by game-session's sessionArgs
      default: throw new UsageError(`unknown option '${a}'`);
    }
  }
  if (o.skipAb && o.skipCost) throw new UsageError('--skip-ab and --skip-cost together leave nothing to run');
  if (o.expectIdentical && o.skipAb) throw new UsageError('--expect-identical needs the pixel A/B (drop --skip-ab)');
  return o;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Pixel diff

export interface PixelDiffStats {
  /** Pixels compared. */
  pixels: number;
  /** Largest per-channel absolute difference (RGB), 0-255. */
  maxDiff: number;
  /** Mean absolute difference over all RGB channel values, in 0-255 units. */
  meanAbsDiff: number;
  /** hist[d] = number of pixels whose largest RGB channel difference is d. Length 256. */
  hist: number[];
}

/**
 * RGBA byte buffers of the same size -> difference statistics (alpha ignored). SELF-CONTAINED ON PURPOSE: tools/gfx-ab.ts ships this
 * function's source into the page (so the two 5 MB buffers never cross the CDP pipe), which means it may touch no import and no outer
 * name. The selftest runs it in a bare vm context to hold that line.
 */
export function pixelDiffStats(a: ArrayLike<number>, b: ArrayLike<number>): PixelDiffStats {
  if (a.length !== b.length) throw new Error('pixel buffers differ in length: ' + a.length + ' vs ' + b.length);
  const hist = new Array(256).fill(0);
  let maxDiff = 0;
  let sum = 0;
  for (let i = 0; i + 3 < a.length; i += 4) {
    let d = 0;
    for (let k = 0; k < 3; k++) {
      let c = a[i + k] - b[i + k];
      if (c < 0) c = -c;
      sum += c;
      if (c > d) d = c;
    }
    hist[d]++;
    if (d > maxDiff) maxDiff = d;
  }
  const pixels = Math.floor(a.length / 4);
  return { pixels, maxDiff, meanAbsDiff: pixels ? sum / (pixels * 3) : 0, hist };
}

/** Percent of pixels whose largest channel difference is MORE than `tol`. */
export function pctOver(s: PixelDiffStats, tol: number): number {
  if (!s.pixels) return 0;
  let over = 0;
  for (let d = Math.floor(tol) + 1; d < s.hist.length; d++) over += s.hist[d];
  return (over / s.pixels) * 100;
}

export interface IdenticalCriteria { maxDiff: number; pctWithin: number }

export interface Verdict { pass: boolean; pctOver: number; reason: string }

/** "Identical to Classic": at least `pctWithin` percent of pixels within `maxDiff` per channel. */
export function identicalVerdict(s: PixelDiffStats, c: IdenticalCriteria): Verdict {
  const over = pctOver(s, c.maxDiff);
  const within = 100 - over;
  // Compare with a tiny epsilon: 100 - 0.1 is 99.9 only up to float noise.
  const pass = s.pixels > 0 && within + 1e-9 >= c.pctWithin;
  return {
    pass,
    pctOver: over,
    reason: s.pixels === 0
      ? 'no pixels compared'
      : `${within.toFixed(3)}% of pixels within ${c.maxDiff}/255 (need ${c.pctWithin}%), max diff ${s.maxDiff}/255`,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Frame-cost statistics

/** Nearest-rank percentile (p in 0..100) of unsorted values; null for none. Same rank rule as perf-measure-lib's p95. */
export function percentile(values: readonly number[], p: number): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * v.length));
  return v[Math.min(v.length, rank) - 1];
}

/** Median that averages the middle pair (what a reader means by "median"), null for none. */
export function median(values: readonly number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

export interface Summary { n: number; median: number; p95: number; mean: number }

export function summarize(values: readonly number[]): Summary | null {
  const v = values.filter((x) => Number.isFinite(x));
  if (!v.length) return null;
  return { n: v.length, median: median(v)!, p95: percentile(v, 95)!, mean: v.reduce((s, x) => s + x, 0) / v.length };
}

export interface CostSample {
  /** requestAnimationFrame interval, ms (vsync-bound: a floor, not the cost). */
  frameMs: number[];
  /** Sum of the SceneManager.render() CPU time (world draw plus every pipeline pass) in each frame, ms. */
  renderCpuMs: number[];
  /** GPU time of the world renders per frame, ms (empty when the timer extension is missing). */
  gpuMs: number[];
}

export interface CostSummary {
  frames: number;
  gpuTimer: boolean;
  frameMs: Summary | null;
  renderCpuMs: Summary | null;
  gpuMs: Summary | null;
}

export function costSummary(rounds: readonly CostSample[]): CostSummary {
  const cat = (pick: (r: CostSample) => number[]) => rounds.flatMap(pick);
  const frameMs = cat((r) => r.frameMs);
  const gpu = cat((r) => r.gpuMs);
  return {
    frames: frameMs.length,
    gpuTimer: gpu.length > 0,
    frameMs: summarize(frameMs),
    renderCpuMs: summarize(cat((r) => r.renderCpuMs)),
    gpuMs: summarize(gpu),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Report

export interface AbRow {
  maxDiff: number;
  meanAbsDiff: number;
  /** Percent of pixels differing by more than `tol`. */
  pctOver: number;
  tol: number;
  pixels: number;
  /** Present for non-classic presets when --expect-identical (or always: computed with the criteria in force). */
  pass: boolean;
  reason: string;
}

export interface SceneReport {
  name: string;
  teleport: string;
  timeOfDay: number;
  /** classic vs classic, the harness noise floor. Absent with --skip-ab. */
  control?: AbRow;
  ab: Record<string, AbRow>;
  cost: Record<string, CostSummary>;
}

export interface Report {
  tool: 'gfx-ab';
  /** Bump when the shape changes. */
  schema: 1;
  label: string;
  utc: string;
  /** Page origin only: AC_URL carries the account password, which never goes into a report. */
  origin: string;
  renderer: string;
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  options: {
    frames: number; rounds: number; presets: string[]; throttle: number | null; scale: number | null;
    expectIdentical: boolean; identicalMaxDiff: number; identicalPct: number; hudHidden: boolean;
  };
  /** Pixel ratio actually in force during the frame-cost phase (null when not pinned). */
  pinnedPixelRatio: number | null;
  scenes: SceneReport[];
  verdict: { expectIdentical: boolean; pass: boolean; failures: string[] };
}

export function abRow(s: PixelDiffStats, c: IdenticalCriteria): AbRow {
  const v = identicalVerdict(s, c);
  return { maxDiff: s.maxDiff, meanAbsDiff: s.meanAbsDiff, pctOver: v.pctOver, tol: c.maxDiff, pixels: s.pixels, pass: v.pass, reason: v.reason };
}

/**
 * The overall verdict. Failures are the non-classic presets that do not match Classic. A control (classic vs classic) that itself fails
 * is reported as a failure too: the threshold then cannot discriminate, so a "pass" elsewhere would mean nothing.
 */
export function overallVerdict(scenes: readonly SceneReport[], expectIdentical: boolean): Report['verdict'] {
  const failures: string[] = [];
  for (const s of scenes) {
    if (s.control && !s.control.pass) failures.push(`${s.name}: control (classic vs classic) differs: ${s.control.reason}; the harness is not stable enough to judge presets`);
    for (const [preset, row] of Object.entries(s.ab)) {
      if (!row.pass) failures.push(`${s.name}: ${preset} differs from classic: ${row.reason}`);
    }
  }
  return { expectIdentical, pass: failures.length === 0, failures };
}

const f = (v: number | null | undefined, d = 2): string => (v === null || v === undefined ? '-' : v.toFixed(d));

export function renderMarkdown(r: Report): string {
  const out: string[] = [];
  out.push(`# gfx-ab ${r.label}`, '');
  out.push(`- renderer: ${r.renderer}; viewport ${r.viewport.width}x${r.viewport.height} @ dpr ${r.devicePixelRatio}`);
  out.push(`- frames ${r.options.frames} over ${r.options.rounds} rounds; throttle ${r.options.throttle ?? 'none'}; scale ${r.options.scale ?? 'none'}${r.pinnedPixelRatio !== null ? ` (pixel ratio ${f(r.pinnedPixelRatio, 3)})` : ''}`);
  const ab = r.scenes.some((s) => Object.keys(s.ab).length > 0);
  if (ab) {
    out.push('', `## Pixel A/B against classic (tolerance ${r.options.identicalMaxDiff}/255, need ${r.options.identicalPct}% of pixels within)`, '');
    out.push('| scene | preset | max diff | mean abs diff | % over tol | verdict |', '|---|---|---:|---:|---:|---|');
    for (const s of r.scenes) {
      if (s.control) out.push(`| ${s.name} | classic (control) | ${s.control.maxDiff} | ${f(s.control.meanAbsDiff, 4)} | ${f(s.control.pctOver, 4)} | ${s.control.pass ? 'ok' : 'FAIL'} |`);
      for (const [p, row] of Object.entries(s.ab)) out.push(`| ${s.name} | ${p} | ${row.maxDiff} | ${f(row.meanAbsDiff, 4)} | ${f(row.pctOver, 4)} | ${row.pass ? 'identical' : 'DIFFERS'} |`);
    }
  }
  const cost = r.scenes.some((s) => Object.keys(s.cost).length > 0);
  if (cost) {
    out.push('', '## Frame cost (median / p95, ms)', '');
    out.push('| scene | preset | frames | GPU | render CPU | frame interval |', '|---|---|---:|---:|---:|---:|');
    const pair = (s: Summary | null) => (s ? `${f(s.median)} / ${f(s.p95)}` : '-');
    for (const s of r.scenes) for (const [p, c] of Object.entries(s.cost)) out.push(`| ${s.name} | ${p} | ${c.frames} | ${c.gpuTimer ? pair(c.gpuMs) : 'n/a'} | ${pair(c.renderCpuMs)} | ${pair(c.frameMs)} |`);
  }
  out.push('', `Verdict: ${r.verdict.pass ? 'PASS' : 'FAIL'}${r.verdict.expectIdentical ? ' (--expect-identical)' : ' (informational: --expect-identical not set)'}`);
  for (const x of r.verdict.failures) out.push(`- ${x}`);
  return out.join('\n');
}
