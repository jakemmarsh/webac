/**
 * PERF.portal-tunnel-worker groundwork: TeleportAnimation.snapshot() and the
 * pure tunnelViewAt(snapshot, now), which a renderer off the main thread uses
 * to carry the current roll segment and fade forward between UseTime passes.
 *
 * The expected values are GOLDEN: tests/fixtures/portal-space-tunnel-golden.json
 * is printed by tools/capture-portal-space-golden.ts run against origin/main
 * acb8a78's TeleportAnimation (before the roll and fade arithmetic moved into
 * the shared helpers), driven with seeded generators over whole teleports -
 * server teleports, logoffs (every fade state), and the warm hold both
 * dropping and running to its 30 s cap - with ticks on, just before and
 * between roll-segment boundaries. Some sequences draw full-precision values
 * (a 32-bit generator's angles leave the roll expression exact, hiding a
 * reassociated lerp); scripted ones tick EXACTLY on every state-boundary
 * elapsed time. Each tick also carries three probes: the original update()
 * run at a later time on a copy of the state after that tick. Comparing the
 * refactored update() with tunnelViewAt alone would compare one
 * implementation with itself.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  TeleportAnimation, TeleportAnimState, tunnelViewAt, type TeleportAnimFrame, type TunnelViewSnapshot,
  TELEPORT_ANIM_FADE_TIME, TELEPORT_ANIM_MIN_CONTINUE_TIME, TELEPORT_ANIM_MAX_CONTINUE_TIME, TELEPORT_ANIM_WARM_HOLD_MAX_TIME,
} from '../packages/renderer/src/effects/PortalSpaceModel.js';

type Fields = [number, number, number, number, number, number, number];
type Probe = [number, number, TeleportAnimState, number, number | null, boolean, boolean];
type Step =
  | { op: 'begin'; arg: TeleportAnimState.Tunnel | TeleportAnimState.WorldFadeOut; t: number; after: Fields }
  | { op: 'end'; t: number; after: Fields }
  | { op: 'tick'; t: number; animFrame: number; hold: boolean; before: Fields; out: TeleportAnimFrame; after: Fields; probes: Probe[] };
interface Sequence { name: string; seed: number; rng: 'mulberry' | 'fullPrecision'; steps: Step[] }

const golden = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/portal-space-tunnel-golden.json'), 'utf-8')) as { model: Sequence[] };

/** The snapshot's fields in the fixture's order (the fixed contract with the worker PR). */
const FIELDS = ['state', 'transitionStart', 'gameVDist', 'rotStart', 'rotDuration', 'rotStartAngle', 'rotEndAngle'] as const;
const fields = (s: TunnelViewSnapshot): number[] => FIELDS.map((f) => s[f]);
/** States in which the tunnel is drawn, so its roll is read. */
const TUNNEL_STATES: readonly number[] = [
  TeleportAnimState.TunnelFadeIn, TeleportAnimState.Tunnel, TeleportAnimState.TunnelContinue, TeleportAnimState.TunnelFadeOut,
];

/** GameUI.pinPortalSpace's seeded generator (mulberry32), the one the capture used. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** The capture's full-precision generator: two 32-bit draws per value. */
function fullPrecision(seed: number): () => number {
  const a = seeded(seed);
  return () => a() + a() / 2 ** 32;
}

describe('portal-space tunnel view: golden values from the original TeleportAnimation', () => {
  it('the fixture covers every state, boundary ticks, the warm hold both ways, and finishes', () => {
    const ticks = golden.model.flatMap((q) => q.steps.filter((s): s is Extract<Step, { op: 'tick' }> => s.op === 'tick'));
    const states = new Set(ticks.map((s) => s.before[0]));
    for (let st = TeleportAnimState.WorldFadeOut; st <= TeleportAnimState.WorldFadeIn; st++) expect(states.has(st)).toBe(true);
    expect(ticks.filter((s) => TUNNEL_STATES.includes(s.before[0]) && s.t === s.before[4] + s.before[3]).length).toBeGreaterThan(5);
    expect(ticks.some((s) => s.hold)).toBe(true);
    expect(ticks.some((s) => !s.hold && s.before[0] === TeleportAnimState.TunnelContinue)).toBe(true);
    expect(golden.model.every((q) => { const last = q.steps[q.steps.length - 1]; return last.op === 'tick' && last.out.finished; })).toBe(true);
    // Full-precision roll targets: RandDouble(0, 360) is not a 32-bit draw (k / 2^32) scaled by 360.
    const ends = golden.model.filter((q) => q.rng === 'fullPrecision').flatMap((q) => q.steps.map((s) => s.after[6])).filter((a) => a !== 0);
    const off32 = (a: number): number => { const k = (a / 360) * 2 ** 32; return Math.abs(k - Math.round(k)); };
    expect(ends.filter((a) => off32(a) > 0.01).length).toBeGreaterThan(50);
  });

  it('the fixture ticks exactly on every state boundary (the model\'s constants)', () => {
    const ticks = golden.model.flatMap((q) => q.steps.filter((s): s is Extract<Step, { op: 'tick' }> => s.op === 'tick'));
    const S = TeleportAnimState;
    const on = (state: TeleportAnimState, elapsed: number, pred: (s: Extract<Step, { op: 'tick' }>) => boolean = () => true): number =>
      ticks.filter((s) => s.before[0] === state && s.t - s.before[1] === elapsed && pred(s)).length;
    const windowOpen = (f: number): boolean => f >= 69 && f <= 75;
    for (const st of [S.WorldFadeOut, S.TunnelFadeIn, S.TunnelFadeOut, S.WorldFadeIn]) expect(on(st, TELEPORT_ANIM_FADE_TIME), `state ${st}`).toBeGreaterThan(0);
    expect(on(S.TunnelContinue, TELEPORT_ANIM_MIN_CONTINUE_TIME, (s) => !s.hold && windowOpen(s.animFrame))).toBeGreaterThan(0);
    expect(on(S.TunnelContinue, TELEPORT_ANIM_MAX_CONTINUE_TIME, (s) => !s.hold && !windowOpen(s.animFrame))).toBeGreaterThan(0);
    expect(on(S.TunnelContinue, TELEPORT_ANIM_MAX_CONTINUE_TIME, (s) => s.hold)).toBeGreaterThan(0);
    expect(on(S.TunnelContinue, TELEPORT_ANIM_WARM_HOLD_MAX_TIME, (s) => s.hold)).toBeGreaterThan(0);
  });

  for (const seq of golden.model) {
    it(`${seq.name}: update() reproduces every golden frame; tunnelViewAt agrees with it`, () => {
      const anim = new TeleportAnimation(seq.rng === 'fullPrecision' ? fullPrecision(seq.seed) : seeded(seq.seed));
      let checkedPredictions = 0;
      let checkedProbes = 0;
      for (const [i, step] of seq.steps.entries()) {
        const at = `${seq.name} step ${i} (${step.op} t=${step.t})`;
        if (step.op === 'begin') anim.begin(step.arg, step.t);
        else if (step.op === 'end') anim.end(step.t);
        else {
          const pre = anim.snapshot();
          expect(fields(pre), at).toEqual(step.before);
          // What a worker holding the last snapshot draws at the next tick's time.
          const predicted = tunnelViewAt(pre, step.t);
          const out = anim.update(step.t, step.animFrame, step.hold);
          // (a) the refactored update() is bit-identical to the original.
          expect(out, at).toEqual(step.out);
          if (TUNNEL_STATES.includes(step.before[0])) expect(predicted.rollDeg, at).toBe(step.out.rollDeg);
          // update() drops the override on the pass that finishes (WorldFadeIn -> Off); nothing draws the tunnel then.
          if (!step.out.finished) expect(predicted.viewDistanceRatio, at).toBe(step.out.viewDistanceRatio);
          checkedPredictions++;

          const post = anim.snapshot();
          // (b) the snapshot after tick k, read at t_k, gives tick k's frame - unless the tick changed state, which
          // tunnelViewAt never does (it then reads the new state, as the probes below pin).
          const now = tunnelViewAt(post, step.t);
          if (step.before[0] === step.after[0] && step.before[1] === step.after[1]) {
            if (TUNNEL_STATES.includes(step.after[0])) expect(now.rollDeg, at).toBe(step.out.rollDeg);
            expect(now.viewDistanceRatio, at).toBe(step.out.viewDistanceRatio);
          }
          // Times after tick k: the ORIGINAL update() on a copy of the state after tick k.
          for (const [tp, , , roll, ratio, finished] of step.probes) {
            const v = tunnelViewAt(post, tp);
            if (TUNNEL_STATES.includes(step.after[0])) expect(v.rollDeg, `${at} probe ${tp}`).toBe(roll);
            if (!finished) expect(v.viewDistanceRatio, `${at} probe ${tp}`).toBe(ratio);
            checkedProbes++;
          }
        }
        expect(fields(anim.snapshot()), at).toEqual(step.after);
      }
      expect(checkedPredictions).toBeGreaterThan(10);
      expect(checkedProbes).toBe(checkedPredictions * 3);
    });
  }
});

describe('TeleportAnimation.snapshot / tunnelViewAt contract', () => {
  it('snapshot is a fresh plain object with exactly the seven contract fields', () => {
    const anim = new TeleportAnimation(seeded(1));
    anim.begin(TeleportAnimState.Tunnel, 100);
    anim.update(100, 0);
    const a = anim.snapshot();
    expect(Object.keys(a).sort()).toEqual([...FIELDS].sort());
    expect(Object.getPrototypeOf(a)).toBe(Object.prototype);
    expect(anim.snapshot()).not.toBe(a);
    expect(structuredClone(a)).toEqual(a);
    (a as { rotEndAngle: number }).rotEndAngle = 12345;
    expect(anim.snapshot().rotEndAngle).not.toBe(12345);
  });

  it('tunnelViewAt neither mutates the snapshot nor changes state; past the segment it holds rotEndAngle', () => {
    const anim = new TeleportAnimation(seeded(7));
    anim.begin(TeleportAnimState.Tunnel, 100);
    anim.update(100, 0);
    const s = Object.freeze(anim.snapshot());
    const before = JSON.stringify(s);
    const end = s.rotStart + s.rotDuration;
    for (const t of [end, end + 0.5, end + 60]) expect(tunnelViewAt(s, t)).toEqual({ rollDeg: s.rotEndAngle, viewDistanceRatio: null });
    expect(JSON.stringify(s)).toBe(before);
    expect(JSON.stringify(anim.snapshot())).toBe(before);
  });
});
