/**
 * BUG.jump-charge-frame-dependent — jump power bar must fill by elapsed
 * wall-clock time, not by update() call count, so charge speed is the same
 * at any framerate.
 *
 * ACE ground truth (client-side only — ACE server has no charge timer):
 *  - acclient-decompiled.c:353426-353467 ClientCombatSystem::GetPowerBarLevel
 *    — fill = (now - buildStartTime) / duration, clamped [0,1].
 *  - acclient-decompiled.c:353595-353613 GetJumpPowerLevel — calls
 *    GetPowerBarLevel directly (jump shares the attack power-bar timer).
 *  - duration is ATTACK_POWERUP_TIME (1.0s) normally, or
 *    DUAL_WIELD_POWERUP_TIME (0.8s) when current_style is dual-wield —
 *    both extracted as IEEE-754 doubles from acclient.exe's .rdata section
 *    (.rdata+0x3cfc8 / +0x3cfd0) via the retail PDB's global symbol records.
 */
import { describe, it, expect } from 'vitest';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { MotionStance } from '../packages/renderer/src/animation/MotionCommands.js';

function makeController() {
  const mm = {
    queueAction: () => {},
    setStanceFromId: () => {},
    changeStyle: () => true,
    requestMotion: () => {},
    removeLinkAnimations: () => {},
    setForwardMotion: () => {},
    isPlayingAction: false,
    styleKey: 0,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new CharacterAnimController(mm as any);
}

function noInput(overrides: Partial<Record<string, boolean>> = {}) {
  return {
    isJumpHeld: false,
    isMovingForward: false,
    isMovingBackward: false,
    isStrafingLeft: false,
    isStrafingRight: false,
    isTurningLeft: false,
    isTurningRight: false,
    isRunning: false,
    ...overrides,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe('BUG.jump-charge-frame-dependent — elapsed-time jump charge', () => {
  it('reaches the same power after the same elapsed real time at different framerates', () => {
    // 30 fps: 15 frames of dt=1/30 = 0.5s elapsed
    const cac30 = makeController();
    cac30.update(0, noInput({ isJumpHeld: true })); // edge-detect start (dt=0 so no charge yet)
    for (let i = 0; i < 15; i++) cac30.update(1 / 30, noInput({ isJumpHeld: true }));

    // 144 fps: 72 frames of dt=1/144 = 0.5s elapsed
    const cac144 = makeController();
    cac144.update(0, noInput({ isJumpHeld: true }));
    for (let i = 0; i < 72; i++) cac144.update(1 / 144, noInput({ isJumpHeld: true }));

    expect(cac30.jumpPower).toBeCloseTo(0.5, 6);
    expect(cac144.jumpPower).toBeCloseTo(0.5, 6);
  });

  it('caps at full power after ATTACK_POWERUP_TIME (1.0s) and does not overshoot', () => {
    const cac = makeController();
    cac.update(0, noInput({ isJumpHeld: true }));
    for (let i = 0; i < 200; i++) cac.update(1 / 144, noInput({ isJumpHeld: true }));
    expect(cac.jumpPower).toBe(1.0);
  });

  it('uses the shorter DUAL_WIELD_POWERUP_TIME (0.8s) duration in dual-wield stance', () => {
    const cac = makeController();
    cac.setStance(MotionStance.DualWieldCombat);
    cac.update(0, noInput({ isJumpHeld: true }));
    for (let i = 0; i < 12; i++) cac.update(1 / 30, noInput({ isJumpHeld: true })); // 0.4s elapsed
    // 0.4s / 0.8s duration == 0.5 power (would be 0.4 under the 1.0s single-weapon duration)
    expect(cac.jumpPower).toBeCloseTo(0.5, 6);
  });

  it('does not charge while jump is not held', () => {
    const cac = makeController();
    for (let i = 0; i < 30; i++) cac.update(1 / 30, noInput());
    expect(cac.jumpPower).toBe(0);
    expect(cac.jumpCharging).toBe(false);
  });
});

/**
 * BUG.jump-charge-float-level — retail's level is elapsed time since the
 * press over the duration, as a float (GetPowerBarLevel @ 0x0056ade0; the
 * 1999 client's 0x004f90c0). Ours sums the frame clock's deltas, which is
 * that same elapsed time, but in double precision a full hold's sum can end
 * a few 1e-14 under the duration: the bar and the release then read
 * 0.99999999999998 where retail reads 1.0.
 */
describe("jump charge level against retail's (cur_time - buildStartTime) / duration", () => {
  /** main.ts's frame loop: dt is this frame's time less the last frame's, in seconds. */
  function frames(startMs: number, periodMs: () => number) {
    let now = startMs;
    return () => { const last = now; now += periodMs(); return { now, dt: Math.max(0, now - last) / 1000 }; };
  }
  /** GetPowerBarLevel: a float, clamped to [0, 1]. */
  const retailLevel = (nowMs: number, pressMs: number, duration: number) =>
    Math.max(0, Math.min(1, Math.fround((nowMs - pressMs) / 1000 / duration)));
  /** A frame with the key up, then the press; returns that frame's time (the press is no older). */
  function press(cac: ReturnType<typeof makeController>, next: () => { now: number; dt: number }): number {
    const before = next();
    cac.update(before.dt, noInput());
    return before.now;
  }

  for (const fps of [30, 60, 75, 144, 165, 240]) {
    it(`a hold of exactly the charge time at ${fps} fps is full power, at every frame phase`, () => {
      for (let phase = 0; phase < 200; phase++) {
        const cac = makeController();
        const next = frames(1234.5678 + phase * (1000 / fps), () => 1000 / fps);
        press(cac, next);
        for (let i = 0; i < fps; i++) cac.update(next().dt, noInput({ isJumpHeld: true }));
        expect(cac.jumpPower).toBe(1);
        // The release (main.ts: triggerJump on the first frame the key is up) launches at full extent.
        expect(cac.triggerJump(noInput())).toBe(1);
      }
    });
  }

  it('dual wield: 0.8 s at 60 fps is full power', () => {
    const cac = makeController();
    cac.setStance(MotionStance.DualWieldCombat);
    const next = frames(987.654, () => 1000 / 60);
    press(cac, next);
    for (let i = 0; i < 48; i++) cac.update(next().dt, noInput({ isJumpHeld: true }));
    expect(cac.jumpPower).toBe(1);
  });

  it('one frame short of the charge time is not full power (nothing rounds up)', () => {
    const cac = makeController();
    const next = frames(1234.5678, () => 1000 / 60);
    press(cac, next);
    for (let i = 0; i < 59; i++) cac.update(next().dt, noInput({ isJumpHeld: true }));
    expect(cac.jumpPower).toBeLessThan(1);
    expect(cac.jumpPower).toBeCloseTo(59 / 60, 6);
  });

  it("every frame's level is retail's for the same elapsed time, over uneven frames", () => {
    // A seeded generator: frame times between 2 and 45 ms, with the odd long hitch.
    let seed = 0x2545f491;
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
    for (let run = 0; run < 300; run++) {
      const dual = run % 3 === 0;
      const duration = dual ? 0.8 : 1.0;
      const cac = makeController();
      if (dual) cac.setStance(MotionStance.DualWieldCombat);
      const next = frames(rand() * 1e6, () => (rand() < 0.03 ? 120 + rand() * 300 : 2 + rand() * 43));
      const pressedAfter = press(cac, next);
      for (let i = 0; i < 80; i++) {
        const f = next();
        cac.update(f.dt, noInput({ isJumpHeld: true }));
        const want = retailLevel(f.now, pressedAfter, duration);
        // The same float, or its neighbour when the double sum and the one subtraction round apart.
        expect(Math.abs(cac.jumpPower - want)).toBeLessThanOrEqual(2 ** -23);
        if (f.now - pressedAfter >= duration * 1000 + 1) expect(cac.jumpPower).toBe(1);
      }
    }
  });
});
