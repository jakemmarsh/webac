/**
 * DreamWeave Enhanced Graphics: DynamicResolution's frame-time shed (scene/DynamicResolution.ts
 * header). Drives the real controller with a fake clock and a vsync-paced machine model, as
 * verify-dynamic-resolution-cpu-bound.ts does, plus a fake graphics level that `shed` lowers and
 * `restore` raises. Checks: no hook (or a hook that always declines) changes nothing; the shed goes
 * before the ratio; a shed that bought nothing is undone; restore comes last and waits out the
 * back-off, which doubles while shed and restore flap.
 */
import { describe, it, expect } from 'vitest';
import {
  DynamicResolution, BACKOFF_START_MS, EVAL_MS, NO_GAIN_MS, SETTLE_MS, VSYNC_MS,
} from '../packages/renderer/src/scene/DynamicResolution.js';

interface Sim {
  ctrl: DynamicResolution; t: number; level: number;
  changes: Array<[number, number, number]>;
  events: Array<[number, 'shed' | 'restore']>;
}

function sim(opts: { level?: number; maxLevel?: number; hooks?: 'none' | 'decline' | 'live'; start?: number; distanceSteps?: number }): Sim {
  const s: Sim = { ctrl: null as unknown as DynamicResolution, t: 0, level: opts.level ?? 0, changes: [], events: [] };
  const maxLevel = opts.maxLevel ?? s.level;
  const hooks = opts.hooks ?? 'live';
  s.ctrl = new DynamicResolution({
    max: 1, min: 0.5, start: opts.start, maxDistanceSteps: opts.distanceSteps ?? 0,
    onChange: (r, d) => s.changes.push([s.t, r, d]),
    ...(hooks === 'none' ? {} : hooks === 'decline' ? { shed: () => false, restore: () => false } : {
      shed: () => { if (s.level <= 0) return false; s.level--; s.events.push([s.t, 'shed']); return true; },
      restore: () => { if (s.level >= maxLevel) return false; s.level++; s.events.push([s.t, 'restore']); return true; },
    }),
  });
  return s;
}

type Model = (ratio: number, steps: number, level: number, t: number) => { cpu: number; gpu: number };

function runPaced(s: Sim, ms: number, model: Model): void {
  const end = s.t + ms;
  while (s.t < end) {
    const { cpu, gpu } = model(s.ctrl.ratio, s.ctrl.distanceSteps, s.level, s.t);
    s.t += Math.ceil(Math.max(cpu, gpu) / VSYNC_MS - 1e-9) * VSYNC_MS;
    s.ctrl.frame(s.t, true, cpu);
  }
}

describe('DynamicResolution gfx shed: no hook, no change', () => {
  /**
   * Golden traces [t ms, ratio, distance steps] (3 decimals) from origin/main's DynamicResolution.ts before the
   * shed hook existed (b050384, unchanged on origin/main 09cce32), same models, same sim: no hooks and hooks that
   * always decline must both reproduce them exactly.
   */
  const GOLDEN: Array<[string, Model, Array<[number, number, number]>]> = [
    ['fill-bound', (r) => ({ cpu: 5, gpu: 20 + 40 * r * r }), [[2066.667, 0.7, 0], [5016.667, 0.55, 0]]],
    ['CPU-bound', () => ({ cpu: 40, gpu: 8 }), [[2050, 1, 1], [5000, 1, 2], [7950, 0.8, 2], [10900, 1, 2], [71850, 0.8, 2], [74800, 1, 2], [135750, 0.8, 2], [138700, 1, 2]]],
    ['load then fast', (_r, _d, _l, t) => (t < 3000 ? { cpu: 3, gpu: 120 } : { cpu: 3, gpu: 6 }), [[2266.667, 0.5, 0], [7266.667, 0.65, 0], [10266.667, 0.85, 0], [13283.333, 1, 0]]],
  ];
  const round3 = (ch: Array<[number, number, number]>) => ch.map(([t, r, d]) => [Math.round(t * 1000) / 1000, Math.round(r * 1000) / 1000, d]);
  for (const [name, model, golden] of GOLDEN) {
    it(`${name}: no hooks, and hooks that always decline, reproduce the pre-hook trace`, () => {
      for (const hooks of ['none', 'decline'] as const) {
        const s = sim({ hooks, distanceSteps: 2 });
        runPaced(s, 3 * 60_000, model);
        expect(round3(s.changes)).toEqual(golden);
      }
    });
  }
});

describe('DynamicResolution gfx shed: graphics go before pixels', () => {
  it('a fill-bound machine sheds every graphics step before the ratio moves, each shed under the settle window', () => {
    const s = sim({ level: 3 });
    // The effects cost 20 ms of GPU each (enough to clear the vsync quantum); pixels the rest.
    const model: Model = (r, _d, l) => ({ cpu: 5, gpu: 40 * r * r + 20 * l });
    runPaced(s, 60_000, model);
    const sheds = s.events.filter(([, e]) => e === 'shed');
    expect(sheds.length).toBe(3);
    expect(s.level).toBe(0);
    // No ratio change before the last shed.
    expect(s.changes.length === 0 || s.changes[0][0] > sheds[2][0]).toBe(true);
    // One shed per evaluation: at least the settle and a fresh window apart.
    for (let i = 1; i < sheds.length; i++) expect(sheds[i][0] - sheds[i - 1][0]).toBeGreaterThanOrEqual(SETTLE_MS + EVAL_MS - 100); // the window may start one frame inside the settle
    expect(s.ctrl.changes).toBe(s.changes.length);
    expect(s.ctrl.sheds).toBe(3);
  });

  it('a CPU-set window still takes its draw-distance step before any shed', () => {
    const s = sim({ level: 2, distanceSteps: 2 });
    runPaced(s, 20_000, () => ({ cpu: 45, gpu: 10 }));
    expect(s.ctrl.distanceSteps).toBe(2);
    const firstShed = s.events.find(([, e]) => e === 'shed');
    const distanceDone = s.changes.find(([, , d]) => d === 2)!;
    expect(distanceDone).toBeDefined();
    expect(firstShed === undefined || firstShed[0] > distanceDone[0]).toBe(true);
  });

  it('a shed that bought nothing is undone through restore, and the ratio steps take over', () => {
    const s = sim({ level: 2 });
    // Effects cost nothing: pixels are the whole cost.
    runPaced(s, 30_000, (r) => ({ cpu: 5, gpu: 60 * r * r }));
    expect(s.events.slice(0, 2).map(([, e]) => e)).toEqual(['shed', 'restore']);
    expect(s.level).toBe(2);
    // After the undo the ratio moved, and no further shed was asked within NO_GAIN_MS.
    const undoAt = s.events[1][0];
    expect(s.changes.some(([t, r]) => t > undoAt && r < 1)).toBe(true);
    expect(s.events.filter(([t, e]) => e === 'shed' && t > undoAt && t < undoAt + NO_GAIN_MS)).toEqual([]);
  });
});

describe('DynamicResolution gfx shed: restore comes last, under the back-off', () => {
  it('after a heavy spell ends, the ratio and draw distance come back first; restore follows, after the back-off', () => {
    const s = sim({ level: 1, distanceSteps: 2 });
    // 20 s of heavy fill load: the shed happens, then the ratio steps down.
    const model: Model = (r, d, l, t) => (t < 20_000 ? { cpu: 5, gpu: 90 * r * r + 30 * l } : { cpu: 3, gpu: 4 + 4 * r * r + 2 * l - d });
    runPaced(s, 90_000, model);
    const shed = s.events.find(([, e]) => e === 'shed')!;
    const restore = s.events.find(([, e]) => e === 'restore')!;
    expect(shed).toBeDefined();
    expect(restore).toBeDefined();
    expect(s.changes.some(([t, r]) => t < 20_000 && r < 1)).toBe(true);
    // Full ratio and no distance step at the restore.
    const lastChange = s.changes.filter(([t]) => t < restore[0]).at(-1)!;
    expect(lastChange[1]).toBe(1);
    expect(lastChange[2]).toBe(0);
    expect(restore[0]).toBeGreaterThan(lastChange[0]);
    expect(restore[0] - shed[0]).toBeGreaterThanOrEqual(BACKOFF_START_MS);
    expect(s.level).toBe(1);
    expect(s.ctrl.ratio).toBe(1);
  });

  it('shed / restore flapping doubles the hold before each restore', () => {
    const s = sim({ level: 1 });
    // Graphics on: 50 ms frames; off: 10 ms. Pixels free.
    runPaced(s, 6 * 60_000, (_r, _d, l) => ({ cpu: 3, gpu: l > 0 ? 50 : 10 }));
    const ev = s.events;
    const holds: number[] = [];
    for (let i = 1; i < ev.length; i++) if (ev[i][1] === 'restore' && ev[i - 1][1] === 'shed') holds.push(ev[i][0] - ev[i - 1][0]);
    expect(holds.length).toBeGreaterThanOrEqual(3);
    // Doubling until BACKOFF_MAX_MS caps it.
    expect(holds.length).toBeGreaterThanOrEqual(5);
    for (let i = 1; i < 5; i++) expect(holds[i]).toBeGreaterThan(holds[i - 1] * 1.5);
    expect(holds[0]).toBeGreaterThanOrEqual(BACKOFF_START_MS);
    // The ratio never moved: the graphics were the cost.
    expect(s.changes).toEqual([]);
  });
});
