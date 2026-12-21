/**
 * GPU surfaces held by a tool's own browser (TOOL.gpu-surface-soak, 2026-12-21).
 *
 * BUG.text-canvas-backing-churn (2026-12-20): on Chrome for macOS every drawn
 * 2D canvas holds a GPU shared image, an IOSurface in the browser's GPU
 * process. That process dies at 16,384 of them and every tab loses WebGL. No
 * sweep saw it because nothing counted them: three.js textures, DOM nodes and
 * the JS heap were all flat while the surfaces climbed.
 *
 * The count comes from `vmmap --summary <pid>` of the GPU process: its
 * "IOSurface" row's last column is the region count. The GPU process is the
 * child of the browser this tool launched whose command line has
 * `--type=gpu-process`, found by parent pid (other Chromes run on the machine;
 * never by a name pattern). macOS only: everything here returns null elsewhere
 * or when vmmap fails, and the callers then skip the surface budgets.
 *
 * The decisions (budgets, recovery after a graphics loss) are pure and tested
 * in tests/verify-gpu-surface-soak.ts.
 */
import { execFileSync } from 'node:child_process';

/** The IOSurface region count in `vmmap --summary` output; 0 when the summary has no such row; null when it is not a summary. */
export function parseVmmapIOSurfaces(text: string): number | null {
  if (!/REGION TYPE/.test(text)) return null;
  let total = 0;
  for (const line of text.split('\n')) {
    if (!/^IOSurface\b/.test(line)) continue;
    // "IOSurface   19.6M   19.6M   0K   0K   0K   0K   0K   26": the last whole-number column is the count.
    const cols = line.trim().split(/\s+/);
    for (let i = cols.length - 1; i > 0; i--) {
      if (/^\d+$/.test(cols[i])) { total += Number(cols[i]); break; }
    }
  }
  return total;
}

/**
 * The GPU process of the browser with pid `browserPid`, from `ps -axo pid=,ppid=,command=` output: the direct
 * child whose command line has --type=gpu-process. Null when there is none (between a GPU crash and the relaunch).
 */
export function findGpuProcessPid(psText: string, browserPid: number): number | null {
  for (const line of psText.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[2]) !== browserPid) continue;
    if (/(^|\s)--type=gpu-process(\s|$)/.test(m[3])) return Number(m[1]);
  }
  return null;
}

/** The live GPU process of our browser, or null (not found, or ps failed). */
export function gpuProcessPid(browserPid: number | undefined): number | null {
  if (!browserPid) return null;
  try {
    return findGpuProcessPid(execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }), browserPid);
  } catch { return null; }
}

/** IOSurfaces mapped in process `pid` (macOS `vmmap --summary`); null off macOS, for a dead pid, or when vmmap fails. */
export function ioSurfaceCount(pid: number | null | undefined, platform: NodeJS.Platform = process.platform): number | null {
  if (!pid || platform !== 'darwin') return null;
  try {
    return parseVmmapIOSurfaces(execFileSync('/usr/bin/vmmap', ['--summary', String(pid)], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 }));
  } catch { return null; }
}

export interface SurfaceReading { gpuPid: number; surfaces: number }

/** One reading for the browser this tool launched: its GPU process and that process's IOSurface count. Null when either is unknown. */
export function readGpuSurfaces(browserPid: number | undefined): SurfaceReading | null {
  const gpuPid = gpuProcessPid(browserPid);
  const surfaces = ioSurfaceCount(gpuPid);
  return gpuPid !== null && surfaces !== null ? { gpuPid, surfaces } : null;
}

// ── Budgets ──────────────────────────────────────────────────────────────────

/** A run fails when the GPU process ever holds more than this (the limit is 16,384; a HUD with every panel open holds a few hundred). */
export const SURFACE_CEILING = 1500;
/** The end of a workload must be back within baseline × this + SURFACE_RETURN_SLACK. */
export const SURFACE_RETURN_FACTOR = 1.25;
export const SURFACE_RETURN_SLACK = 100;

export interface SurfaceSummary {
  /** Readings taken (null readings left out). */
  samples: number;
  /** The first reading: the settled page before any workload. */
  baseline: number;
  min: number;
  max: number;
  /** The last reading: after the workload, the sweep and a GC. */
  final: number;
  ceiling: number;
  /** final may be at most this. */
  returnBound: number;
}

export const surfaceReturnBound = (baseline: number): number => Math.floor(baseline * SURFACE_RETURN_FACTOR) + SURFACE_RETURN_SLACK;

/** min / max / final of a run's readings in order (nulls = the probe had no answer then); null when there were none. */
export function summarizeSurfaces(readings: ReadonlyArray<number | null | undefined>, ceiling = SURFACE_CEILING): SurfaceSummary | null {
  const v = readings.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  if (!v.length) return null;
  return { samples: v.length, baseline: v[0], min: Math.min(...v), max: Math.max(...v), final: v[v.length - 1], ceiling, returnBound: surfaceReturnBound(v[0]) };
}

/** Budget breaches of a run's surface readings, each a one-line reason. */
export function surfaceBudgetBreaches(s: SurfaceSummary): string[] {
  const out: string[] = [];
  if (s.max > s.ceiling) out.push(`GPU surfaces peaked at ${s.max} (> ceiling ${s.ceiling}; baseline ${s.baseline})`);
  if (s.final > s.returnBound) out.push(`GPU surfaces ${s.baseline} → ${s.final} after the workload (> ${s.returnBound} = baseline +25% +${SURFACE_RETURN_SLACK})`);
  return out;
}

// ── After a graphics loss ────────────────────────────────────────────────────

export type LossMode = 'webgl' | 'gpu-process';

/** The window after a loss in which the surface count must be back at its baseline. */
export const LOSS_RECOVERY_MS = 60_000;
/** Over the last LOSS_CLIMB_WINDOW_MS of that window the count may rise at most this (the 2026-12-20 loop rose ~100 a second). */
export const LOSS_CLIMB_WINDOW_MS = 20_000;
export const LOSS_CLIMB_MAX = 50;

/** Visible 2D canvases in the page: those with any ink, and those wholly blank. */
export interface TextInk { inked: number; blank: number }

export interface LossEvidence {
  mode: LossMode;
  /** The GPU process's surface count just before the loss; null when the probe had no answer. */
  baseline: number | null;
  /** Readings after the loss, oldest first (ms since the loss). */
  after: ReadonlyArray<{ ms: number; surfaces: number | null }>;
  /** The GPU process before the loss and at the end (gpu-process mode: a crash gives a new pid). */
  gpuPidBefore: number | null;
  gpuPidAfter: number | null;
  /** Context events the page counted across the step (ContextHealth `__acHealth` deltas). */
  webglLost: number;
  canvas2dLost: number;
  /** At the end: the game canvas has a live context / the lost-graphics notice is showing. */
  gameContextLive: boolean;
  noticeShown: boolean;
  /** Visible text before the loss and at the end. */
  inkBefore: TextInk;
  inkAfter: TextInk;
  /** False when the surface probe cannot work here (not macOS): the surface checks are skipped, the rest still run. */
  surfacesExpected: boolean;
}

/**
 * Failures of a graphics-loss step, each a one-line reason (empty = pass).
 *  (a) surfaces: every reading in the last LOSS_CLIMB_WINDOW_MS of the window is within the return bound of the
 *      pre-loss baseline, and the count does not rise by more than LOSS_CLIMB_MAX across that window;
 *  (b) the game canvas has its context back, or the lost-graphics notice is up;
 *  (c) text is drawn: no more blank visible canvases than before, and nearly as many inked ones.
 * gpu-process mode is the strict one (it is the loss that reproduces the 2026-12-20 loop): the GPU process must
 * really have been replaced and the page must have seen the loss, no added blank canvas is allowed, and a missing
 * surface reading on macOS is a failure instead of a skip.
 */
export function lossStepFailures(e: LossEvidence): string[] {
  const out: string[] = [];
  const strict = e.mode === 'gpu-process';
  if (strict) {
    if (e.gpuPidBefore !== null && e.gpuPidAfter !== null && e.gpuPidBefore === e.gpuPidAfter) out.push(`the GPU process did not crash (still pid ${e.gpuPidAfter}): the step tested nothing`);
    if (e.webglLost + e.canvas2dLost === 0) out.push('the page saw no context loss after the GPU-process crash: the step tested nothing');
  } else if (e.webglLost === 0) {
    out.push('the game canvas never reported webglcontextlost: the step tested nothing');
  }

  // (a) surfaces
  const readings = e.after.filter((r): r is { ms: number; surfaces: number } => typeof r.surfaces === 'number');
  if (e.surfacesExpected) {
    if (e.baseline === null || !readings.length) {
      if (strict) out.push('no GPU surface reading (vmmap of the GPU process failed): the surface check could not run');
    } else {
      const bound = surfaceReturnBound(e.baseline);
      const lastMs = readings[readings.length - 1].ms;
      const tail = readings.filter((r) => r.ms >= lastMs - LOSS_CLIMB_WINDOW_MS);
      if (lastMs < LOSS_RECOVERY_MS - 5000) out.push(`the surface readings stop ${Math.round(lastMs / 1000)} s after the loss (need ${LOSS_RECOVERY_MS / 1000} s)`);
      const over = tail.filter((r) => r.surfaces > bound);
      if (over.length) out.push(`GPU surfaces not back to baseline ${Math.round(LOSS_RECOVERY_MS / 1000)} s after the loss: ${over[over.length - 1].surfaces} at ${Math.round(over[over.length - 1].ms / 1000)} s (baseline ${e.baseline}, bound ${bound})`);
      const rise = tail[tail.length - 1].surfaces - tail[0].surfaces;
      if (rise > LOSS_CLIMB_MAX) out.push(`GPU surfaces still climbing after the loss: +${rise} over the last ${Math.round((lastMs - tail[0].ms) / 1000)} s (${tail[0].surfaces} → ${tail[tail.length - 1].surfaces})`);
      const peak = Math.max(...readings.map((r) => r.surfaces));
      if (peak > SURFACE_CEILING) out.push(`GPU surfaces peaked at ${peak} after the loss (> ceiling ${SURFACE_CEILING})`);
    }
  }

  // (b) the world, or the notice
  if (!e.gameContextLive && !e.noticeShown) out.push('the game canvas is still lost and the lost-graphics notice is not showing');

  // (c) text
  const blankSlack = strict ? 0 : 2;
  if (e.inkAfter.blank > e.inkBefore.blank + blankSlack) out.push(`blank labels after the loss: ${e.inkAfter.blank} visible 2D canvases with nothing drawn (${e.inkBefore.blank} before)`);
  const need = Math.floor(e.inkBefore.inked * (strict ? 0.9 : 0.75));
  if (e.inkBefore.inked === 0) out.push('no drawn text canvas was visible before the loss: the text check had nothing to compare');
  else if (e.inkAfter.inked < need) out.push(`text not drawn again after the loss: ${e.inkAfter.inked} visible canvases with ink (${e.inkBefore.inked} before, need ${need})`);
  return out;
}

/**
 * Page-side source (an expression): the visible blank 2D canvases TEXT_INK_JS counts, each described (id, class,
 * size, its text run, whether its context is lost, and its nearest ancestor with an id), at most 20.
 */
export const BLANK_CANVASES_JS = `(() => {
  const out = [];
  for (const c of document.querySelectorAll('canvas')) {
    if (!c.width || !c.height || c.id === 'game-canvas') continue;
    const r = c.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const cs = getComputedStyle(c);
    if (cs.visibility === 'hidden' || cs.display === 'none' || !c.offsetParent && cs.position !== 'fixed') continue;
    let ctx = null;
    try { ctx = c.getContext('2d'); } catch (e) { ctx = null; }
    if (!ctx) continue;
    let ink = false;
    try {
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      for (let i = 3; i < d.length; i += 4) if (d[i] !== 0) { ink = true; break; }
    } catch (e) { ink = false; }
    if (ink || out.length >= 20) continue;
    const host = c.closest('[id]:not(canvas)');
    out.push({ id: c.id || undefined, cls: String(c.className || '') || undefined, size: c.width + 'x' + c.height, text: c.dataset.acRunText, lost: !!(ctx.isContextLost && ctx.isContextLost()), in: host ? host.id : undefined });
  }
  return out;
})()`;

/**
 * Page-side source: count the document's visible 2D canvases by whether anything is drawn in them. The game canvas
 * and other WebGL canvases are skipped (getContext('2d') is null on them), as are released (0 x 0) and hidden ones.
 * Returns JSON of TextInk. A canvas whose pixels cannot be read counts as blank.
 */
export const TEXT_INK_JS = `(() => {
  let inked = 0, blank = 0;
  for (const c of document.querySelectorAll('canvas')) {
    if (!c.width || !c.height || c.id === 'game-canvas') continue;
    const r = c.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const cs = getComputedStyle(c);
    if (cs.visibility === 'hidden' || cs.display === 'none' || !c.offsetParent && cs.position !== 'fixed') continue;
    let ctx = null;
    try { ctx = c.getContext('2d'); } catch (e) { ctx = null; }
    if (!ctx) continue;
    let ink = false;
    try {
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      for (let i = 3; i < d.length; i += 4) if (d[i] !== 0) { ink = true; break; }
    } catch (e) { ink = false; }
    if (ink) inked++; else blank++;
  }
  return JSON.stringify({ inked, blank });
})()`;
