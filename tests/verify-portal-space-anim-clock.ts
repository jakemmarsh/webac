/**
 * PERF.portal-tunnel-worker groundwork: the tunnel animation's clock moved
 * out of PortalSpaceRenderer into PortalAnimClock (so a main-thread proxy can
 * run the sound hooks without a renderer), and PortalSpaceRenderer gained
 * options (canvas, pixelRatio, updateStyle) and setters (setGameFov,
 * setAmbientScale) a worker needs. With none of them it must behave as before.
 *
 * Expected values are GOLDEN, printed by tools/capture-portal-space-golden.ts
 * from origin/main acb8a78's PortalSpaceRenderer
 * (tests/fixtures/portal-space-tunnel-golden.json, "clock"): the frame and the hooks fired at each render over a scripted
 * clock (a 12-frame synthetic animation with hooks on frames 0, 2, 7, 11 and
 * a backward-only one on 5; late ticks that trigger the one-loop catch-up;
 * stop, restart, hooks detached, the clock running backwards), the clock's
 * guards (no animation, a 0-frame animation, a clock before the start), and the
 * WebGLRenderer calls, camera FOV and ambient intensity of a default renderer.
 * THREE's WebGLRenderer is swapped for a recorder (node has no WebGL).
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AnimationHook } from '../packages/dat-parser/src/file-types/AnimationHook.js';

const log: unknown[][] = [];

vi.mock('three', async (importOriginal) => {
  const THREE = await importOriginal<typeof import('three')>();
  class RecordingRenderer {
    domElement: HTMLCanvasElement;
    constructor(params: { canvas?: HTMLCanvasElement }) {
      log.push(['ctor', params]);
      this.domElement = params?.canvas ?? ({ style: {}, dataset: {} as Record<string, string> } as unknown as HTMLCanvasElement);
    }
    setSize(...a: unknown[]): void { log.push(['setSize', ...a]); }
    setPixelRatio(...a: unknown[]): void { log.push(['setPixelRatio', ...a]); }
    setClearColor(...a: unknown[]): void { log.push(['setClearColor', ...a]); }
    render(): void { log.push(['render']); }
    dispose(): void { log.push(['dispose']); }
    forceContextLoss(): void { log.push(['forceContextLoss']); }
  }
  return { ...THREE, WebGLRenderer: RecordingRenderer };
});

type ClockOp = [string, number?];
type ClockRow =
  | { op: 'render'; now: number; frameBefore: number; fired: number[]; frameAfter: number }
  | { op: 'start'; v?: number } | { op: 'stop' } | { op: 'hooks'; v: number };
type GuardScript = { frames: number | null; ops: ClockOp[]; rows: Array<{ now: number; frame: number; fired: number[] }> };
interface ClockGolden {
  clockOps: ClockOp[]; clock: ClockRow[]; guards: Record<'nullAnimation' | 'zeroFrames' | 'backwardClock', GuardScript>;
  ctorCalls: unknown[][]; resizeCalls: unknown[][]; disposeCalls: unknown[][];
  fovDefault: number; fovRatio4: number; fov75: number; ambDefault: number; scale: number; ambScaled: number;
}
const G = (JSON.parse(readFileSync(resolve(__dirname, 'fixtures/portal-space-tunnel-golden.json'), 'utf-8')) as { clock: ClockGolden }).clock;

const ANIM_ID = 0x030005ac;
/** The capture's animation: 12 frames, 0 parts; a Sound hook (wave 0x0A000000 + frame) on frames 0, 2, 11 (Both), 7 (Forward) and 5 (Backward). */
function syntheticAnimation(frames: number): ArrayBuffer {
  const words: Array<['u' | 'i', number]> = [['u', ANIM_ID], ['u', 0], ['u', 0], ['u', frames]];
  for (let f = 0; f < frames; f++) {
    const dir = f === 5 ? -1 : f === 7 ? 1 : f === 0 || f === 2 || f === 11 ? 0 : null;
    if (dir === null) { words.push(['u', 0]); continue; }
    words.push(['u', 1], ['u', 1 /* AnimationHookType.Sound */], ['i', dir], ['u', 0x0a000000 + f]);
  }
  const dv = new DataView(new ArrayBuffer(words.length * 4));
  words.forEach(([t, v], i) => { if (t === 'u') dv.setUint32(i * 4, v >>> 0, true); else dv.setInt32(i * 4, v, true); });
  return dv.buffer;
}
const hookFrame = (h: AnimationHook): number => ((h as { soundId?: number }).soundId ?? 0) - 0x0a000000;

/** Drive one clock implementation through the golden script; returns rows shaped like the fixture. */
function replay(api: {
  setNow(ms: number): void; start(ms?: number): void; stop(): void; setHooks(on: boolean): void;
  frame(): number; render(): void; fired: number[];
}): ClockRow[] {
  const rows: ClockRow[] = [];
  for (const [op, v] of G.clockOps) {
    if (op === 'now') { api.setNow(v!); continue; }
    if (op === 'start') { api.start(v); rows.push(v === undefined ? { op } : { op, v }); continue; }
    if (op === 'stop') { api.stop(); rows.push({ op }); continue; }
    if (op === 'hooks') { api.setHooks(!!v); rows.push({ op, v: v! }); continue; }
    const frameBefore = api.frame();
    api.fired.length = 0;
    api.render();
    rows.push({ op: 'render', now: nowRef.v, frameBefore, fired: [...api.fired], frameAfter: api.frame() });
  }
  return rows;
}
const nowRef = { v: 500 };

beforeAll(() => {
  (globalThis as unknown as { window: unknown }).window ??= { devicePixelRatio: 1 };
});

describe('PortalAnimClock: golden hook sequence from the original renderer clock', () => {
  it('the script covers the catch-up, a restart, detached hooks and a backward-only hook', () => {
    const renders = G.clock.filter((r): r is Extract<ClockRow, { op: 'render' }> => r.op === 'render');
    expect(renders.some((r) => r.fired.length === 4)).toBe(true); // a late tick: one loop's hooks, not the backlog
    expect(renders.flatMap((r) => r.fired)).not.toContain(5);
    expect(G.clock.some((r) => r.op === 'hooks' && r.v === 0)).toBe(true);
  });

  it('a bare PortalAnimClock (no renderer) fires the same hooks at the same frames', async () => {
    const { PortalAnimClock } = await import('../packages/renderer/src/effects/PortalSpaceRenderer.js');
    const { Animation } = await import('../packages/dat-parser/src/file-types/Animation.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const c = new PortalAnimClock(new Animation(new DatReader(syntheticAnimation(12))));
    nowRef.v = 500;
    c.clock = () => nowRef.v;
    const fired: number[] = [];
    const onHook = (h: AnimationHook): void => { fired.push(hookFrame(h)); };
    c.onHook = onHook;
    expect(c.running).toBe(false);
    const rows = replay({
      setNow: (ms) => { nowRef.v = ms; }, start: (ms) => (ms === undefined ? c.start() : c.start(ms)), stop: () => c.stop(),
      setHooks: (on) => { c.onHook = on ? onHook : null; }, frame: () => c.frame, render: () => c.runHooks(), fired,
    });
    expect(rows).toEqual(G.clock);
    expect(c.running).toBe(true);
  });

  it('PortalSpaceRenderer.render() runs the same clock (clock / onHook / startAnimation / animFrame unchanged)', async () => {
    const { PortalSpaceRenderer } = await import('../packages/renderer/src/effects/PortalSpaceRenderer.js');
    const buf = syntheticAnimation(12);
    const r = new PortalSpaceRenderer(800, 600, null, { getFileData: (id: number) => (id === ANIM_ID ? buf : null) } as never);
    nowRef.v = 500;
    r.clock = () => nowRef.v;
    const fired: number[] = [];
    const onHook = (h: AnimationHook): void => { fired.push(hookFrame(h)); };
    r.onHook = onHook;
    expect(r.onHook).toBe(onHook);
    const rows = replay({
      setNow: (ms) => { nowRef.v = ms; }, start: (ms) => (ms === undefined ? r.startAnimation() : r.startAnimation(ms)),
      stop: () => r.stopAnimation(), setHooks: (on) => { r.onHook = on ? onHook : null; },
      frame: () => r.animFrame, render: () => r.render(), fired,
    });
    expect(rows).toEqual(G.clock);
  });
});

describe('PortalAnimClock guards: golden values from the original renderer clock', () => {
  /**
   * Replay one guard script: ['now', ms] / ['start', ms] / ['hooks', 0|1] /
   * ['anim', frames] (swap the animation in place, as rebuildIfIncomplete
   * does) / ['run'] (the frame, then runHooks).
   */
  async function replayGuard(g: GuardScript, target: 'clock' | 'renderer'): Promise<GuardScript['rows']> {
    const { PortalAnimClock, PortalSpaceRenderer } = await import('../packages/renderer/src/effects/PortalSpaceRenderer.js');
    const { Animation } = await import('../packages/dat-parser/src/file-types/Animation.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const animOf = (frames: number) => new Animation(new DatReader(syntheticAnimation(frames)));
    let now = 0;
    const fired: number[] = [];
    const onHook = (h: AnimationHook): void => { fired.push(hookFrame(h)); };
    let api: { start(ms?: number): void; setHooks(on: boolean): void; setAnim(frames: number): void; frame(): number; run(): void };
    if (target === 'clock') {
      const c = new PortalAnimClock(g.frames === null ? null : animOf(g.frames));
      c.clock = () => now;
      c.onHook = onHook;
      api = { start: (ms) => c.start(ms), setHooks: (on) => { c.onHook = on ? onHook : null; }, setAnim: (f) => { c.anim = animOf(f); }, frame: () => c.frame, run: () => c.runHooks() };
    } else {
      const buf = g.frames === null ? null : syntheticAnimation(g.frames);
      const r = new PortalSpaceRenderer(800, 600, null, buf ? ({ getFileData: (id: number) => (id === ANIM_ID ? buf : null) } as never) : null);
      r.clock = () => now;
      r.onHook = onHook;
      api = { start: (ms) => r.startAnimation(ms), setHooks: (on) => { r.onHook = on ? onHook : null; }, setAnim: () => { throw new Error('clock only'); }, frame: () => r.animFrame, run: () => r.runHooks() };
    }
    const rows: GuardScript['rows'] = [];
    for (const [op, v] of g.ops) {
      if (op === 'now') now = v!;
      else if (op === 'start') api.start(v);
      else if (op === 'hooks') api.setHooks(!!v);
      else if (op === 'anim') api.setAnim(v!);
      else { const frame = api.frame(); fired.length = 0; api.run(); rows.push({ now, frame, fired: [...fired] }); }
    }
    return rows;
  }

  it('no animation: frame 0 and no hooks, nothing thrown', async () => {
    expect(await replayGuard(G.guards.nullAnimation, 'clock')).toEqual(G.guards.nullAnimation.rows);
    expect(await replayGuard(G.guards.nullAnimation, 'renderer')).toEqual(G.guards.nullAnimation.rows);
  });

  it('a 0-frame animation runs nothing; when the real one lands the catch-up runs one loop from frame 0', async () => {
    expect(await replayGuard(G.guards.zeroFrames, 'clock')).toEqual(G.guards.zeroFrames.rows);
  });

  it('a clock before the start, hooks detached then attached: the hook count clamps at 0', async () => {
    expect(await replayGuard(G.guards.backwardClock, 'clock')).toEqual(G.guards.backwardClock.rows);
    expect(await replayGuard(G.guards.backwardClock, 'renderer')).toEqual(G.guards.backwardClock.rows);
  });
});

describe('PortalSpaceRenderer: defaults unchanged, options and setters', () => {
  type Cam = { camera: { fov: number } };
  type Amb = { scene: { children: Array<{ isAmbientLight?: boolean; intensity: number }> } };
  const ambient = (r: unknown): number => (r as Amb).scene.children.find((c) => c.isAmbientLight)!.intensity;

  it('default construction, resize and dispose make the same WebGLRenderer calls as before', async () => {
    const { PortalSpaceRenderer } = await import('../packages/renderer/src/effects/PortalSpaceRenderer.js');
    log.length = 0;
    const r = new PortalSpaceRenderer(1568, 775);
    expect(log.splice(0)).toEqual(G.ctorCalls);
    r.resize(1024, 700);
    expect(log.splice(0)).toEqual(G.resizeCalls);
    r.render();
    expect((r as unknown as Cam).camera.fov).toBe(G.fovDefault);
    r.setView(33, 4);
    r.render();
    expect((r as unknown as Cam).camera.fov).toBe(G.fovRatio4);
    expect(ambient(r)).toBe(G.ambDefault);
    log.length = 0;
    r.dispose();
    expect(log.splice(0)).toEqual(G.disposeCalls);
  });

  it('setGameFov matches constructing with that FOV; setAmbientScale matches constructing under that scale', async () => {
    const { PortalSpaceRenderer } = await import('../packages/renderer/src/effects/PortalSpaceRenderer.js');
    const { setRetailLightLevels, currentObjectAmbientScale } = await import('../packages/renderer/src/models/RetailLighting.js');
    const r = new PortalSpaceRenderer(1568, 775);
    r.setGameFov(75);
    r.render();
    expect((r as unknown as Cam).camera.fov).toBe(G.fov75);
    r.setGameFov(undefined);
    r.resize(1024, 700); // the aspect fovDefault was captured at
    r.render();
    expect((r as unknown as Cam).camera.fov).toBe(G.fovDefault);
    r.setAmbientScale(G.scale);
    expect(ambient(r)).toBe(G.ambScaled);
    r.setAmbientScale(0); // a non-positive scale divides by 1, as at construction
    expect(ambient(r)).toBe(G.ambDefault);
    // The default still reads the shared scale at construction.
    setRetailLightLevels(0.8, 0.4);
    try {
      expect(currentObjectAmbientScale()).toBe(G.scale);
      expect(ambient(new PortalSpaceRenderer(1568, 775))).toBe(G.ambScaled);
    } finally {
      setRetailLightLevels(0, 0);
    }
    expect(currentObjectAmbientScale()).toBe(1);
    // A worker's copy of RetailLighting receives the value directly.
    const { setObjectAmbientScale } = await import('../packages/renderer/src/models/RetailLighting.js');
    setObjectAmbientScale(G.scale);
    try {
      expect(ambient(new PortalSpaceRenderer(1568, 775))).toBe(G.ambScaled);
    } finally {
      setObjectAmbientScale(1);
    }
  });

  it('canvas, pixelRatio and updateStyle pass through, and no window is read', async () => {
    const { PortalSpaceRenderer } = await import('../packages/renderer/src/effects/PortalSpaceRenderer.js');
    const { setRenderAdaptConfig, renderPixelRatio } = await import('../packages/renderer/src/scene/RenderScale.js');
    // An OffscreenCanvas stand-in: no style, no dataset.
    const canvas = { width: 0, height: 0 } as unknown as OffscreenCanvas;
    const g = globalThis as unknown as { window: unknown };
    const savedWindow = g.window;
    g.window = undefined;
    setRenderAdaptConfig({ dynamic: true, software: true });
    try {
      log.length = 0;
      const r = new PortalSpaceRenderer(1568, 775, null, null, undefined, { canvas, pixelRatio: 3, updateStyle: false });
      expect(log.splice(0)).toEqual([
        ['ctor', { antialias: false, alpha: false, canvas }],
        ['setSize', 1568, 775, false],
        ['setPixelRatio', renderPixelRatio(2, 1568, 775, true)],
        ['setClearColor', 0, 1],
      ]);
      expect(r.domElement).toBe(canvas);
      r.resize(640, 360);
      expect(log.splice(0)).toEqual([['setPixelRatio', renderPixelRatio(2, 640, 360, true)], ['setSize', 640, 360, false]]);
      r.render();
      r.dispose(); // no dataset to mark: the context is still released
      expect(log.splice(0)).toEqual([['render'], ['dispose'], ['forceContextLoss']]);
    } finally {
      setRenderAdaptConfig({ dynamic: false, software: false });
      g.window = savedWindow;
    }
  });

  it('updateStyle true is passed explicitly; omitted options keep the two-argument setSize', async () => {
    const { PortalSpaceRenderer } = await import('../packages/renderer/src/effects/PortalSpaceRenderer.js');
    log.length = 0;
    new PortalSpaceRenderer(800, 600, null, null, undefined, { updateStyle: true });
    expect(log.find((c) => c[0] === 'setSize')).toEqual(['setSize', 800, 600, true]);
    log.length = 0;
    new PortalSpaceRenderer(800, 600, null, null, undefined, {});
    expect(log.find((c) => c[0] === 'setSize')).toEqual(['setSize', 800, 600]);
    expect(log[0]).toEqual(['ctor', { antialias: true, alpha: false }]);
  });
});
