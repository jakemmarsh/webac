/**
 * DreamWeave perf (HUD build split, PR 5): the character-select prewarm (dreamweave/perf/HudPrewarm.ts).
 *
 * (a) The `?hudprewarm=` switch: off everywhere with 0, on with 1 only where URL overrides are honoured,
 *     DreamWeave default on, upstream default off.
 * (b) Slices: each stays under the 8 ms budget with a fake clock; a step longer than the budget runs alone.
 * (c) It stops at once on leaving select, and never runs again on the same page (stopped, done or skipped).
 * (d) Missing dats (no layout source, or the first layout absent) end in `skipped`, quietly.
 * (e) The caches renderHUD hits are the ones it fills: the REAL LayoutRenderer, UITextureLoader and
 *     ACFontRenderer run on a hand-built layout (happy-dom, a fake 2D context, a counting texture manager);
 *     after the prewarm, applying the layout's media and painting its labels reads cache only.
 * (f) ACFontRenderer.prewarmTint never grows a cache past its limit.
 * (g) The readings object has exactly the documented fields.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import {
  HudPrewarm, hudPrewarmOn, installHudPrewarm, HUD_PREWARM_DREAMWEAVE_DEFAULT, HUD_PREWARM_SLICE_MS, HUD_PREWARM_TARGETS,
  type HudPrewarmLayouts, type HudPrewarmScreens, type HudPrewarmDeps,
} from '../packages/renderer/src/dreamweave/perf/HudPrewarm.js';
import { ACFont } from '../packages/dat-parser/src/file-types/ACFont.ts';
import { ACFontRenderer } from '../packages/renderer/src/ui/ACFontRenderer.ts';
import { UITextureLoader } from '../packages/renderer/src/ui/UITextureLoader.ts';
import { LayoutRenderer, restingStateOf, type LayoutPrewarmStep } from '../packages/renderer/src/ui/LayoutRenderer.ts';
import { TeleportAnimState } from '../packages/renderer/src/effects/PortalSpaceModel.js';
import { MediaType, type LayoutDescData, type ElementDesc, type StateDesc, type BaseProperty } from '@ac/dat-parser/file-types/LayoutDesc.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow();
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'requestAnimationFrame', 'cancelAnimationFrame'] as const;

// ---------------------------------------------------------------------------------------------------------
// Controller rig: fake clock, fake idle scheduler, fake screens, fake layouts.
// ---------------------------------------------------------------------------------------------------------

class FakeScreens implements HudPrewarmScreens {
  currentScreen: string | undefined;
  private listeners = new Set<(s: string | undefined) => void>();
  constructor(initial?: string) { this.currentScreen = initial; }
  on(_e: string, cb: (s: string | undefined) => void): void { this.listeners.add(cb); }
  off(_e: string, cb: (s: string | undefined) => void): void { this.listeners.delete(cb); }
  go(screen: string): void { this.currentScreen = screen; for (const l of [...this.listeners]) l(screen); }
  get listenerCount(): number { return this.listeners.size; }
}

interface Rig {
  clock: { t: number };
  screens: FakeScreens;
  queue: Array<{ run: () => void; cancelled: boolean }>;
  scheduled: number;
  resolveCalls: number[];
  intl: number;
  prewarm: HudPrewarm;
  /** Run the next scheduled slice; false when none is pending. */
  flushOne(): boolean;
  flushAll(max?: number): number;
}

/** Each layout yields `textures` texture steps and `sheets` sheet steps, `stepMs` of fake time apiece. */
function rig(o: {
  on?: boolean; screen?: string; layouts?: 'none' | 'missing-first' | 'ok';
  targets?: number; textures?: number; sheets?: number; stepMs?: number; resolveMs?: number; sliceMs?: number;
  inputPendingAfter?: number; intlMs?: number; idleMs?: number; blocked?: () => boolean;
  throwIn?: 'intl' | 'layout' | 'resolve';
  /** Cost (ms) of the i-th texture step of a layout, and of a sheet step; default `stepMs`. */
  textureMs?: (i: number) => number; sheetMs?: number;
} = {}): Rig {
  const clock = { t: 0 };
  const screens = new FakeScreens(o.screen ?? 'character-select');
  const queue: Rig['queue'] = [];
  const r = { resolveCalls: [] as number[], intl: 0, scheduled: 0 };
  const stepMs = o.stepMs ?? 1;
  const layouts: HudPrewarmLayouts | null = o.layouts === 'none' ? null : {
    getResolvedLayout(id) {
      r.resolveCalls.push(id);
      if (o.throwIn === 'resolve') throw new Error('resolve boom');
      clock.t += o.resolveMs ?? 0;
      if (o.layouts === 'missing-first') return null;
      return { id, displayWidth: 800, displayHeight: 600, elements: new Map() } as LayoutDescData;
    },
    prewarmLayout(layout) {
      if (o.throwIn === 'layout') throw new Error('walk boom');
      let i = 0;
      const nTex = o.textures ?? 3;
      const total = nTex + (o.sheets ?? 1);
      const base = layout.id * 1000;
      return {
        next(): IteratorResult<LayoutPrewarmStep> {
          if (i >= total) return { done: true, value: undefined };
          const n = i++;
          const step: LayoutPrewarmStep = n < nTex
            ? { kind: 'texture', id: base + n, run: () => { clock.t += o.textureMs ? o.textureMs(n) : stepMs; return true; } }
            : { kind: 'sheet', run: () => { clock.t += o.sheetMs ?? stepMs; return 1; } };
          return { done: false, value: step };
        },
      };
    },
  };
  const targets = Array.from({ length: o.targets ?? 2 }, (_, i) => ({ layoutId: 0x21000000 + i }));
  const deps: HudPrewarmDeps = {
    layouts, screens, on: o.on ?? true, targets, sliceMs: o.sliceMs,
    now: () => clock.t,
    schedule: (run) => { const e = { run: () => run(o.idleMs === undefined ? undefined : { timeRemaining: () => o.idleMs as number }), cancelled: false }; queue.push(e); r.scheduled++; return () => { e.cancelled = true; }; },
    blocked: o.blocked,
    inputPending: o.inputPendingAfter === undefined ? undefined : (() => clock.t >= (o.inputPendingAfter as number)),
    warmIntl: () => { if (o.throwIn === 'intl') throw new Error('intl boom'); r.intl++; clock.t += o.intlMs ?? 0; },
  };
  const prewarm = new HudPrewarm(deps);
  prewarm.attach();
  const flushOne = (): boolean => {
    const e = queue.shift();
    if (!e) return false;
    if (!e.cancelled) e.run();
    return true;
  };
  return Object.assign(r, {
    clock, screens, queue, prewarm, flushOne,
    flushAll(max = 1000) { let n = 0; while (n < max && flushOne()) n++; return n; },
  }) as unknown as Rig;
}

describe('hudPrewarmOn - the ?hudprewarm= switch', () => {
  const base = { dreamWeave: true, urlOverrides: false };
  it('?hudprewarm=0 (and false/off/no, any case) turns it off on every build', () => {
    for (const v of ['0', 'false', 'off', 'no', 'OFF', 'False']) {
      expect(hudPrewarmOn({ ...base, search: `?hudprewarm=${v}` })).toBe(false);
      expect(hudPrewarmOn({ ...base, urlOverrides: true, search: `?hudprewarm=${v}` })).toBe(false);
    }
  });
  it('?hudprewarm=1 (and true/on/yes) turns it on only where URL overrides are honoured', () => {
    for (const v of ['1', 'true', 'on', 'yes', 'ON']) {
      expect(hudPrewarmOn({ dreamWeave: false, urlOverrides: true, search: `?hudprewarm=${v}` })).toBe(true);
      expect(hudPrewarmOn({ dreamWeave: false, urlOverrides: false, search: `?hudprewarm=${v}` })).toBe(false);
    }
  });
  it('defaults: on in the DreamWeave edition, off upstream; an unknown value changes nothing', () => {
    expect(HUD_PREWARM_DREAMWEAVE_DEFAULT).toBe(true);
    expect(hudPrewarmOn({ ...base, search: '' })).toBe(true);
    expect(hudPrewarmOn({ ...base, search: '?hudprewarm=maybe' })).toBe(true);
    expect(hudPrewarmOn({ dreamWeave: false, urlOverrides: true, search: '' })).toBe(false);
    expect(hudPrewarmOn({ ...base, search: '', dreamWeaveDefault: false })).toBe(false);
  });
});

describe('HudPrewarm - slices', () => {
  it('every slice stays within the 8 ms budget (fake clock, 3 ms steps) and the work finishes', () => {
    const r = rig({ stepMs: 3, targets: 3, textures: 4, sheets: 2 });
    let slices = 0;
    let worst = 0;
    while (r.queue.length > 0) {
      const t0 = r.clock.t;
      r.flushOne();
      worst = Math.max(worst, r.clock.t - t0);
      slices++;
    }
    expect(HUD_PREWARM_SLICE_MS).toBe(8);
    expect(worst).toBeLessThanOrEqual(8);
    expect(r.prewarm.readings.state).toBe('done');
    expect(r.prewarm.readings.slices).toBe(slices);
    expect(slices).toBeGreaterThan(5);
    expect(r.prewarm.maxSliceMs).toBeLessThanOrEqual(8);
    expect(r.prewarm.readings.workMs).toBe(r.clock.t);
  });

  it('a step longer than the budget runs alone in its slice and the run still finishes', () => {
    const r = rig({ stepMs: 12, targets: 1, textures: 2, sheets: 0 });
    r.flushAll();
    expect(r.prewarm.readings.state).toBe('done');
    expect(r.prewarm.maxSliceMs).toBe(12);
  });

  it('ends a slice early while input is pending', () => {
    const r = rig({ stepMs: 1, targets: 1, textures: 6, sheets: 0, inputPendingAfter: 3 });
    r.flushOne();
    expect(r.clock.t).toBeLessThanOrEqual(4);
    expect(r.prewarm.readings.state).toBe('running');
  });

  it('never works outside a scheduled slice: attach schedules and does no work itself', () => {
    const r = rig();
    expect(r.clock.t).toBe(0);
    expect(r.resolveCalls).toEqual([]);
    expect(r.queue).toHaveLength(1);
    expect(r.prewarm.readings.state).toBe('running');
  });

  it('counts layouts, distinct textures and built sheets; warms Intl first, once', () => {
    const r = rig({ targets: 3, textures: 4, sheets: 2 });
    r.flushAll();
    expect(r.intl).toBe(1);
    expect(r.prewarm.readings).toMatchObject({ state: 'done', layouts: 3, textures: 12, fontSheets: 6 });
  });

  it('the readings object has exactly the documented fields', () => {
    const r = rig();
    expect(Object.keys(r.prewarm.readings).sort()).toEqual(['fontSheets', 'layouts', 'slices', 'state', 'textures', 'workMs']);
  });
});

describe('HudPrewarm - slice sizing, failure, Play', () => {
  it('one slow first step does not pin every later slice to one step (11 ms Intl, then 200 steps of 0.5 ms)', () => {
    const r = rig({ intlMs: 11, targets: 1, textures: 200, sheets: 0, stepMs: 0.5 });
    let worst = 0;
    while (r.queue.length > 0) { const t0 = r.clock.t; r.flushOne(); worst = Math.max(worst, r.clock.t - t0); }
    expect(r.prewarm.readings.state).toBe('done');
    expect(r.prewarm.readings.slices).toBeLessThanOrEqual(20);
    expect(r.prewarm.maxSliceMs).toBeCloseTo(11, 5);          // the Intl slice, alone
    // every slice but the Intl one is at or under 8 ms plus one cheap step
    expect(worst).toBe(11);
    const r2 = rig({ intlMs: 11, targets: 1, textures: 200, sheets: 0, stepMs: 0.5 });
    r2.flushOne();
    let worstAfter = 0;
    while (r2.queue.length > 0) { const t0 = r2.clock.t; r2.flushOne(); worstAfter = Math.max(worstAfter, r2.clock.t - t0); }
    expect(worstAfter).toBeLessThanOrEqual(8.5);
  });

  it('R1: the step is announced before its work: 0.5 ms textures then a 30 ms sheet keep the worst slice at about 30 ms', () => {
    const r = rig({ targets: 1, textures: 24, sheets: 1, stepMs: 0.5, sheetMs: 30 });
    r.flushAll();
    expect(r.prewarm.readings.state).toBe('done');
    expect(r.prewarm.readings.fontSheets).toBe(1);
    expect(r.prewarm.maxSliceMs).toBeLessThanOrEqual(30.5);
  });

  it('R2: the estimate decays: a class whose first sample is 11 ms and next 50 are 0.5 ms finishes in 20 slices or fewer', () => {
    const r = rig({ targets: 1, textures: 51, sheets: 0, stepMs: 0.5, textureMs: (i) => (i === 0 ? 11 : 0.5) });
    r.flushAll();
    expect(r.prewarm.readings.state).toBe('done');
    expect(r.prewarm.readings.slices).toBeLessThanOrEqual(20);
  });

  it('R3: installHudPrewarm wires the portal-space state: a Tunnel state stops it at the next slice', () => {
    const screens = new FakeScreens('character-select');
    const game = { ui: screens, portalSpaceState: TeleportAnimState.Off };
    let t = 0;
    const queue: Array<() => void> = [];
    const layouts: HudPrewarmLayouts = {
      getResolvedLayout: (id) => ({ id, displayWidth: 1, displayHeight: 1, elements: new Map() } as LayoutDescData),
      prewarmLayout: () => ({ next: () => ({ done: true, value: undefined }) }),
    };
    const p = installHudPrewarm(layouts, game, { on: true, now: () => (t += 1), schedule: (run) => { queue.push(() => run()); return () => {}; }, warmIntl: () => {} });
    queue.shift()!();
    expect(p.readings.state).toBe('running');
    game.portalSpaceState = TeleportAnimState.Tunnel;
    expect(screens.currentScreen).toBe('character-select');
    queue.shift()?.();
    expect(p.readings.state).toBe('stopped');
    expect(queue).toHaveLength(0);
  });

  it('R3: with the tunnel never opening the same install runs to done', () => {
    const screens = new FakeScreens('character-select');
    let t = 0;
    const queue: Array<() => void> = [];
    const layouts: HudPrewarmLayouts = {
      getResolvedLayout: (id) => ({ id, displayWidth: 1, displayHeight: 1, elements: new Map() } as LayoutDescData),
      prewarmLayout: () => ({ next: () => ({ done: true, value: undefined }) }),
    };
    const p = installHudPrewarm(layouts, { ui: screens, portalSpaceState: TeleportAnimState.Off }, { on: true, now: () => (t += 0.1), schedule: (run) => { queue.push(() => run()); return () => {}; }, warmIntl: () => {} });
    while (queue.length > 0) queue.shift()!();
    expect(p.readings.state).toBe('done');
  });

  it('honours the idle deadline: a 2 ms deadline ends the slice after about 2 ms', () => {
    const r = rig({ targets: 1, textures: 40, sheets: 0, stepMs: 0.5, idleMs: 2 });
    r.flushOne();
    expect(r.clock.t).toBeLessThanOrEqual(2.5);
    expect(r.prewarm.readings.state).toBe('running');
  });

  it.each(['intl', 'layout', 'resolve'] as const)('a throw inside a step (%s) is caught: warned, state failed, nothing rescheduled', (where) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = rig({ throwIn: where });
      expect(() => r.flushAll()).not.toThrow();
      expect(r.prewarm.readings.state).toBe('failed');
      expect(r.queue).toHaveLength(0);
      expect(warn).toHaveBeenCalledTimes(1);
      r.screens.go('game');
      r.screens.go('character-select');
      expect(r.queue).toHaveLength(0);
      expect(r.prewarm.readings.state).toBe('failed');
    } finally { warn.mockRestore(); }
  });

  it('the tunnel opening (blocked) stops it: no step runs after, nothing rescheduled', () => {
    let open = false;
    const r = rig({ stepMs: 3, targets: 3, blocked: () => open });
    r.flushOne();
    expect(r.prewarm.readings.state).toBe('running');
    open = true;                                   // Play pressed: the screen is still character-select
    expect(r.screens.currentScreen).toBe('character-select');
    const t = r.clock.t;
    r.flushAll();
    expect(r.clock.t).toBe(t);
    expect(r.prewarm.readings.state).toBe('stopped');
    expect(r.queue).toHaveLength(0);
  });

  it('the tunnel opening mid-slice ends that slice before the next step', () => {
    let open = false;
    const r = rig({ stepMs: 1, targets: 1, textures: 30, sheets: 0, blocked: () => open });
    const orig = r.clock;
    let steps = 0;
    // flip the switch after a few steps by watching the clock
    const blockedAt = 3;
    Object.defineProperty(orig, 't', { get() { return this._t ?? 0; }, set(v) { this._t = v; if (v >= blockedAt) open = true; }, configurable: true });
    r.flushOne();
    steps = orig.t;
    expect(steps).toBeLessThanOrEqual(blockedAt + 1);
    expect(r.prewarm.readings.state).toBe('stopped');
  });

  it('an explicit stop() (the Play path) stops it at once', () => {
    const r = rig({ stepMs: 3, targets: 3 });
    r.flushOne();
    r.prewarm.stop();
    const t = r.clock.t;
    r.flushAll();
    expect(r.clock.t).toBe(t);
    expect(r.prewarm.readings.state).toBe('stopped');
  });
});

describe('HudPrewarm - select screen only, once per page', () => {
  it('stops at once on leaving select: the pending slice is cancelled and no step runs afterwards', () => {
    const r = rig({ stepMs: 3, targets: 3 });
    r.flushOne();
    const before = r.prewarm.readings;
    expect(before.state).toBe('running');
    r.screens.go('game');
    expect(r.prewarm.readings.state).toBe('stopped');
    const t = r.clock.t;
    r.flushAll();
    expect(r.clock.t).toBe(t);
    expect(r.prewarm.readings).toMatchObject({ layouts: before.layouts, textures: before.textures, fontSheets: before.fontSheets, slices: before.slices });
  });

  it('does not start while another screen is up, and starts when select appears', () => {
    const r = rig({ screen: 'loading' });
    expect(r.queue).toHaveLength(0);
    expect(r.prewarm.readings.state).toBe('idle');
    r.screens.go('character-select');
    expect(r.prewarm.readings.state).toBe('running');
    expect(r.queue).toHaveLength(1);
  });

  it('runs once: returning to select after a stop, or after done, starts nothing', () => {
    const stopped = rig({ stepMs: 3 });
    stopped.flushOne();
    stopped.screens.go('game');
    const scheduled = stopped.scheduled;
    stopped.screens.go('character-select');
    stopped.flushAll();
    expect(stopped.scheduled).toBe(scheduled);
    expect(stopped.prewarm.readings.state).toBe('stopped');

    const done = rig();
    done.flushAll();
    expect(done.prewarm.readings.state).toBe('done');
    const calls = done.resolveCalls.length;
    done.screens.go('game');
    done.screens.go('character-select');
    done.flushAll();
    expect(done.resolveCalls.length).toBe(calls);
    expect(done.intl).toBe(1);
    expect(done.prewarm.readings.state).toBe('done');
  });

  it('with the switch off nothing is scheduled, nothing is watched and the state stays idle', () => {
    const r = rig({ on: false });
    expect(r.queue).toHaveLength(0);
    expect(r.screens.listenerCount).toBe(0);
    r.screens.go('character-select');
    expect(r.queue).toHaveLength(0);
    expect(r.prewarm.readings.state).toBe('idle');
    expect(r.intl).toBe(0);
  });

  it('detach stops a running prewarm and stops watching', () => {
    const r = rig({ stepMs: 3 });
    r.flushOne();
    r.prewarm.detach();
    expect(r.prewarm.readings.state).toBe('stopped');
    expect(r.screens.listenerCount).toBe(0);
  });
});

describe('HudPrewarm - dats not available', () => {
  it('no layout source (first-run import): skipped, nothing scheduled', () => {
    const r = rig({ layouts: 'none' });
    expect(r.prewarm.readings.state).toBe('skipped');
    expect(r.queue).toHaveLength(0);
    expect(r.intl).toBe(0);
  });

  it('the first layout missing: skipped at its slice, no further layout asked for, no throw', () => {
    const r = rig({ layouts: 'missing-first', targets: 4 });
    r.flushAll();
    expect(r.prewarm.readings.state).toBe('skipped');
    expect(r.resolveCalls).toHaveLength(1);
    expect(r.queue).toHaveLength(0);
  });

  it('a skipped prewarm does not retry when select comes back', () => {
    const r = rig({ layouts: 'none' });
    r.screens.go('game');
    r.screens.go('character-select');
    expect(r.prewarm.readings.state).toBe('skipped');
    expect(r.queue).toHaveLength(0);
  });
});

describe('HUD_PREWARM_TARGETS - the layouts renderHUD renders', () => {
  it('covers the vitals clusters, indicator strip, main chat, toolbar, four floating chats, spell bar and combat bar', () => {
    const key = (t: { layoutId: number; rootElementId?: number }): string => `${t.layoutId.toString(16)}:${(t.rootElementId ?? 0).toString(16)}`;
    const keys = HUD_PREWARM_TARGETS.map(key);
    for (const want of [
      '2100006c:100005f9', '21000075:100006d4', '21000071:0', '2100006f:10000600', '21000070:10000602',
      '21000010:1000009f', '21000007:1000004b',
    ]) expect(keys).toContain(want);
    expect(HUD_PREWARM_TARGETS.filter((t) => t.layoutId === 0x21000005)).toHaveLength(4);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The caches: real LayoutRenderer + UITextureLoader + ACFontRenderer on a hand-built layout.
// ---------------------------------------------------------------------------------------------------------

const ctxOf = new WeakMap<object, FakeCtx>();
class FakeCtx {
  px: Uint8ClampedArray | null = null;
  globalCompositeOperation = 'source-over';
  fillStyle = '#000';
  constructor(readonly canvas: { width: number; height: number }) {}
  buf(): Uint8ClampedArray {
    const n = this.canvas.width * this.canvas.height * 4;
    if (!this.px || this.px.length !== n) this.px = new Uint8ClampedArray(n);
    return this.px;
  }
  createImageData(w: number, h: number) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; }
  putImageData(img: { data: Uint8ClampedArray }): void { this.buf().set(img.data); }
  getImageData(x: number, y: number) { const i = (y * this.canvas.width + x) * 4; return { data: this.buf().slice(i, i + 4) }; }
  drawImage(src: object, ...a: number[]): void { const s = ctxOf.get(src); if (s && a.length === 2) this.buf().set(s.buf()); }
  fillRect(): void {}
  scale(): void {}
  isContextLost(): boolean { return false; }
}

function testFont(withBackground: boolean): ACFont {
  const f = new ACFont();
  f.maxCharHeight = 12;
  f.numHorizontalBorderPixels = 1;
  f.numVerticalBorderPixels = 1;
  const glyph = (ch: string, x: number) => ({ unicode: ch.charCodeAt(0), offsetX: x, offsetY: 0, width: 6, height: 10, horizontalOffsetBefore: 0, horizontalOffsetAfter: 0, verticalOffsetBefore: 0 });
  f.charDescs = [glyph('A', 0), glyph('B', 8)];
  f.numCharacters = 2;
  f.foregroundSurfaceDataId = 0x06005ee5;
  f.backgroundSurfaceDataId = withBackground ? 0x06005ee6 : 0;
  return f;
}
function sheetPixels(): Uint8Array {
  const d = new Uint8Array(32 * 16 * 4);
  for (const x0 of [0, 8]) for (let y = 2; y < 8; y++) for (let x = x0 + 1; x < x0 + 5; x++) { const i = (y * 32 + x) * 4; d[i] = d[i + 1] = d[i + 2] = d[i + 3] = 255; }
  return d;
}
function fontRenderer(withBackground: boolean): ACFontRenderer {
  const r = new ACFontRenderer(testFont(withBackground));
  r.initSpritesheet(32, 16, sheetPixels());
  if (withBackground) r.initBackgroundSpritesheet(32, 16, sheetPixels());
  return r;
}

const prop = (id: number, v: Partial<BaseProperty>): [number, BaseProperty] => [id, { id, propertyType: 0, ...v } as BaseProperty];
const state = (stateId: number, media: StateDesc['media'], props: Array<[number, BaseProperty]> = []): StateDesc => ({
  stateId, passToChildren: false, incorporationFlags: 0, properties: new Map(props), media,
});
const image = (file: number): StateDesc['media'][number] => ({ type: MediaType.Image, file });

const LAYOUT_ID = 0x21000999;
const ROOT = 0x10000100;
const COLOR_A = 0xffd0c080;   // resting text colour
const COLOR_B = 0xff336699;   // the hover state's own colour
const OUTLINE = 0xff101010;

function element(id: number, over: Partial<ElementDesc>): ElementDesc {
  return {
    ...state(0, []), uiReadOrder: 0, elementId: id, type: 0, baseElement: 0, baseLayout: 0, defaultState: 0,
    x: 0, y: 0, width: 40, height: 16, zLevel: 0, leftEdge: 1, topEdge: 1, rightEdge: 1, bottomEdge: 1,
    states: new Map(), children: new Map(), ...over,
  } as ElementDesc;
}

/** One window: a labelled button (art, a Normal state with its own art, a hover state with art and a recolour) and an animated child. */
function handBuiltLayout(): LayoutDescData {
  const label = element(ROOT + 1, {
    defaultState: 1,
    media: [image(0x06000101)],
    properties: new Map([
      prop(23, { valueString: { tableId: 0x23000001, stringId: 1 } as never }),
      prop(27, { valueColor: COLOR_A }),
      prop(33, { valueBool: true }),
      prop(34, { valueColor: OUTLINE }),
    ]),
    states: new Map([
      [1, state(1, [image(0x06000102)])],
      [2, state(2, [image(0x06000103)], [prop(27, { valueColor: COLOR_B })])],
    ]),
  });
  const anim = element(ROOT + 2, {
    media: [{ type: MediaType.Animation, frames: [0x06000104, 0x06000105] }, { type: MediaType.Cursor, file: 0x06000106 }],
  });
  const root = element(ROOT, { children: new Map([[ROOT + 1, label], [ROOT + 2, anim]]) });
  return { id: LAYOUT_ID, displayWidth: 800, displayHeight: 600, elements: new Map([[ROOT, root]]) };
}

describe('the caches the prewarm fills are the ones renderHUD hits', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  let savedGetContext: unknown;
  beforeAll(() => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const g = globalThis as Record<string, unknown>;
    if (typeof g.requestAnimationFrame !== 'function') { g.requestAnimationFrame = () => 0; g.cancelAnimationFrame = () => {}; }
    const proto = domWindow.HTMLCanvasElement.prototype;
    savedGetContext = proto.getContext;
    proto.getContext = function (this: object, id: string) {
      if (id !== '2d') return null;
      let c = ctxOf.get(this);
      if (!c) { c = new FakeCtx(this as never); ctxOf.set(this, c); }
      return c;
    };
  });
  afterAll(() => {
    domWindow.HTMLCanvasElement.prototype.getContext = savedGetContext;
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  let decodes: Array<[number, number | undefined]> = [];
  let lr: LayoutRenderer;
  let font: ACFontRenderer;
  let layout: LayoutDescData;
  let canvasesMade = 0;
  let restoreCreate: (() => void) | null = null;

  beforeEach(() => {
    decodes = [];
    layout = handBuiltLayout();
    const textureManager = {
      getJPEGDataURL: () => null,
      getIconDataURL: (id: number, pal?: number) => { decodes.push([id, pal]); return `data:image/png;id=${id.toString(16)}`; },
    };
    font = fontRenderer(true);
    lr = new LayoutRenderer({ getFileData: () => null } as never, new UITextureLoader(textureManager as never), font);
    // The language DAT is not here: seed the parsed layout the DAT read would have produced.
    (lr as unknown as { layoutCache: Map<number, LayoutDescData> }).layoutCache.set(LAYOUT_ID, layout);
    restoreCreate?.();
    canvasesMade = 0;
    const orig = document.createElement.bind(document);
    (document as { createElement: unknown }).createElement = (t: string) => { if (t === 'canvas') canvasesMade++; return orig(t); };
    restoreCreate = () => { (document as { createElement: unknown }).createElement = orig; restoreCreate = null; };
  });
  afterAll(() => { restoreCreate?.(); });

  const resolvedCached = (): boolean => (lr as unknown as { resolvedLayoutCache: Map<number, unknown> }).resolvedLayoutCache.has(LAYOUT_ID);

  function runPrewarm(): HudPrewarm {
    let t = 0;
    const queue: Array<() => void> = [];
    const p = new HudPrewarm({
      layouts: lr, screens: new FakeScreens('character-select'), on: true,
      targets: [{ layoutId: LAYOUT_ID, rootElementId: ROOT }],
      now: () => (t += 0.01), schedule: (run) => { queue.push(run); return () => {}; }, warmIntl: () => {},
    });
    p.attach();
    while (queue.length > 0) queue.shift()!();
    return p;
  }

  /** What the login paints: a real render() of the target's subtree (the call renderHUD makes). */
  function renderTarget(): HTMLElement {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const handle = lr.render(LAYOUT_ID, parent, { subtreeElementId: ROOT });
    expect(handle).not.toBeNull();
    return parent;
  }

  function paintLabels(): number {
    const resolved = lr.getResolvedLayout(LAYOUT_ID)!;
    const label = resolved.elements.get(ROOT)!.children.get(ROOT + 1)!;
    const paint = (stateId: number): void => {
      const el = document.createElement('div');
      (lr as unknown as { renderTextInto(el: HTMLElement, text: string, color: undefined, desc: ElementDesc, stateId: number): void })
        .renderTextInto(el, 'AB', undefined, label, stateId);
    };
    canvasesMade = 0;
    paint(restingStateOf(label));
    paint(2);
    return canvasesMade;
  }

  it('layout: the resolved layout is cached by the prewarm, before any render asks for it', () => {
    expect(resolvedCached()).toBe(false);
    const p = runPrewarm();
    expect(resolvedCached()).toBe(true);
    expect(p.readings.layouts).toBe(1);
    expect(lr.getResolvedLayout(LAYOUT_ID)).toBe(lr.getResolvedLayout(LAYOUT_ID));
  });

  it('textures: a real render() after the prewarm decodes nothing new; the prewarm decoded exactly what login paints', () => {
    const p = runPrewarm();
    const warmed = [...new Set(decodes.map(([id]) => id))].sort();
    // The resting look only: element media, the default state's media, the animation's first frame, the cursor.
    // The hover state's art (0x06000103) is left for when it is shown.
    expect(warmed).toEqual([0x06000101, 0x06000102, 0x06000104, 0x06000106]);
    for (const [, pal] of decodes) expect(pal).toBeUndefined();   // the same (id, no palette) key render reads
    expect(p.readings.textures).toBe(4);
    const decoded = decodes.length;
    const parent = renderTarget();
    expect(decodes.length).toBe(decoded);
    expect(parent.innerHTML).toContain('id=6000102');   // the render really drew the cached art
  });

  it('textures: without the prewarm the same render decodes (the control that shows the check can fail)', () => {
    lr.getResolvedLayout(LAYOUT_ID);
    const before = decodes.length;
    renderTarget();
    expect(decodes.length).toBeGreaterThan(before);
    expect(new Set(decodes.map(([id]) => id))).not.toContain(0x06000103);   // render itself never asks for the hover art
  });

  it('fonts: the tinted sheets a resting label and the hover recolour draw from are built; painting makes only the label canvas', () => {
    const p = runPrewarm();
    // fill A (foreground sheet), the outline (background sheet) and the hover state's fill B.
    expect(p.readings.fontSheets).toBe(3);
    expect(paintLabels()).toBe(2);   // one label canvas per paint, no tint canvas
  });

  it('fonts: without the prewarm the same labels also tint (the control)', () => {
    lr.getResolvedLayout(LAYOUT_ID);
    expect(paintLabels()).toBe(5);   // resting: fill + outline tint + label; hover: fill tint + label
  });

  it('a second run over a warm cache builds nothing new', () => {
    runPrewarm();
    const again = runPrewarm();
    expect(again.readings.fontSheets).toBe(0);
    const decoded = decodes.length;
    runPrewarm();
    expect(decodes.length).toBe(decoded);
  });

  describe('several fonts', () => {
    const L2 = 0x21000998;
    const ROOT2 = 0x10000200;
    const SAME = 0xffaabbcc;
    const OTHER = 0xff445566;
    const fontEl = (id: number, did: number, color: number): ElementDesc => element(id, {
      defaultState: 0,
      properties: new Map([prop(23, { valueString: { tableId: 0x23000001, stringId: 1 } as never }), prop(26, { valueDataFile: did }), prop(27, { valueColor: color })]),
    });
    let ready1: ACFontRenderer; let ready2: ACFontRenderer; let notReady: ACFontRenderer;
    let uiCalls: string[];
    let two: LayoutDescData;
    beforeEach(() => {
      ready1 = fontRenderer(false); ready2 = fontRenderer(false); notReady = new ACFontRenderer(testFont(false));
      const root = element(ROOT2, { children: new Map([
        [ROOT2 + 1, fontEl(ROOT2 + 1, 0x40000001, SAME)],     // two fonts, one colour, no outline
        [ROOT2 + 2, fontEl(ROOT2 + 2, 0x40000002, SAME)],
        [ROOT2 + 3, fontEl(ROOT2 + 3, 0x40000003, OTHER)],    // a font that is not ready: draws with the UI font
      ]) });
      two = { id: L2, displayWidth: 800, displayHeight: 600, elements: new Map([[ROOT2, root]]) };
      (lr as unknown as { layoutCache: Map<number, LayoutDescData> }).layoutCache.set(L2, two);
      const byDid = new Map<number, ACFontRenderer>([[0x40000001, ready1], [0x40000002, ready2], [0x40000003, notReady]]);
      lr.setFontResolver((did: number) => byDid.get(did) ?? null);
      uiCalls = [];
      const orig = font.prewarmTint.bind(font);
      font.prewarmTint = (c, o, l) => { uiCalls.push(c); return orig(c, o, l); };
    });

    const drain = (): number => {
      let built = 0;
      for (let s2 = lr.prewarmLayout(lr.getResolvedLayout(L2)!, ROOT2); ; ) {
        const r = s2.next();
        if (r.done) break;
        if (r.value.kind === 'sheet') built += r.value.run(); else r.value.run();
      }
      return built;
    };

    it('two fonts sharing a colour and outline are each tinted (the font is part of the dedup key)', () => {
      expect(drain()).toBe(2);
      canvasesMade = 0;
      const resolved = lr.getResolvedLayout(L2)!;
      for (const id of [ROOT2 + 1, ROOT2 + 2]) {
        const desc = resolved.elements.get(ROOT2)!.children.get(id)!;
        (lr as unknown as { renderTextInto(el: HTMLElement, t: string, c: undefined, d: ElementDesc, s: number): void })
          .renderTextInto(document.createElement('div'), 'AB', undefined, desc, restingStateOf(desc));
      }
      expect(canvasesMade).toBe(2);   // two label canvases, no tint canvas for either font
    });

    it('a font that is not ready is skipped, not warmed as the UI font in that font\'s colour', () => {
      drain();
      expect(uiCalls).toEqual([]);
    });

    it('the dedup spans every target layout: a second target with the same fonts and colours tints nothing again', () => {
      let tints = 0;
      const orig = ready1.prewarmTint.bind(ready1);
      ready1.prewarmTint = (c, o, l) => { tints++; return orig(c, o, l); };
      let t = 0;
      const queue: Array<() => void> = [];
      new HudPrewarm({
        layouts: lr, screens: new FakeScreens('character-select'), on: true,
        targets: [{ layoutId: L2, rootElementId: ROOT2 }, { layoutId: L2, rootElementId: ROOT2 }],
        now: () => (t += 0.01), schedule: (run) => { queue.push(() => run()); return () => {}; }, warmIntl: () => {},
      }).attach();
      while (queue.length > 0) queue.shift()!();
      expect(tints).toBe(1);
    });
  });

  it('prewarmLayout draws no DOM: no element is created while it runs', () => {
    const resolved = lr.getResolvedLayout(LAYOUT_ID)!;
    const created: string[] = [];
    const orig = document.createElement.bind(document);
    (document as { createElement: unknown }).createElement = (t: string) => { created.push(t); return orig(t); };
    try {
      const steps = lr.prewarmLayout(resolved, ROOT);
      for (let s = steps.next(); !s.done; s = steps.next()) s.value.run();
    } finally {
      (document as { createElement: unknown }).createElement = orig;
    }
    // The only canvases are the tinted sheets themselves (3), never a div or a label.
    expect(created.filter((t) => t !== 'canvas')).toEqual([]);
  });

  it('the subtree root limits the walk: a root with no art of its own warms only its subtree', () => {
    const resolved = lr.getResolvedLayout(LAYOUT_ID)!;
    const steps = [...(function* () { yield* lr.prewarmLayout(resolved, ROOT + 2); })()];
    expect(steps.filter((s) => s.kind === 'texture')).toHaveLength(2);   // frame 0 and the cursor, not the label's art
    expect(steps.filter((s) => s.kind === 'sheet')).toHaveLength(0);
  });
});

describe('ACFontRenderer.prewarmTint', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  let savedGetContext: unknown;
  beforeAll(() => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const proto = domWindow.HTMLCanvasElement.prototype;
    savedGetContext = proto.getContext;
    proto.getContext = function (this: object, id: string) {
      if (id !== '2d') return null;
      let c = ctxOf.get(this);
      if (!c) { c = new FakeCtx(this as never); ctxOf.set(this, c); }
      return c;
    };
  });
  afterAll(() => {
    domWindow.HTMLCanvasElement.prototype.getContext = savedGetContext;
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  it('never grows a cache past `limit`, and counts only sheets it built', () => {
    const r = fontRenderer(false);
    let built = 0;
    for (let i = 0; i < 10; i++) built += r.prewarmTint(`#0000${(10 + i).toString(16)}`, undefined, 4);
    expect(built).toBe(4);
    expect(r.prewarmTint('#000010', undefined, 4)).toBe(0);   // already cached
  });

  it('is capped by the LRU size even when asked for more', () => {
    const r = fontRenderer(false);
    let built = 0;
    for (let i = 0; i < 80; i++) built += r.prewarmTint(`#${(0x100000 + i).toString(16)}`, undefined, 1000);
    expect(built).toBe(48);
  });

  it('an outline colour goes to the background sheet cache when the font has one, else to the foreground cache', () => {
    const withBg = fontRenderer(true);
    expect(withBg.prewarmTint('#ffffff', '#000000', 8)).toBe(2);
    const noBg = fontRenderer(false);
    expect(noBg.prewarmTint('#ffffff', '#000000', 8)).toBe(2);
    expect(noBg.prewarmTint('#ffffff', '#ffffff', 8)).toBe(0);   // outline and fill share one foreground cache entry
  });

  it('does nothing for a renderer with no sheet', () => {
    const r = new ACFontRenderer(testFont(false));
    expect(r.prewarmTint('#ffffff', undefined, 8)).toBe(0);
  });
});
