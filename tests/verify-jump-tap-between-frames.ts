/**
 * BUG.jump-tap-between-frames — a Jump key pressed and let go between two frames jumps.
 * Retail acts on each end of the press as it comes: ClientCombatSystem::CommenceJump @ 0056af90 (down),
 * DoJump @ 0056b110 (up), power = the time held (GetPowerBarLevel @ 0056ade0). Found by the live gate 2026-12-31.
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { noTakeoffDetail } from '../tools/lib/playthrough-regressions.js';
import { approachAnimInput } from '../packages/renderer/src/controllers/MoveToManager.js';

function setup() {
  const mm = {
    queueAction: () => {}, setStanceFromId: () => {}, changeStyle: () => true, requestMotion: () => {},
    removeLinkAnimations: () => {}, setForwardMotion: () => {}, isPlayingAction: false, styleKey: 0,
  };
  let now = 10;
  const cam = new CameraController(new THREE.PerspectiveCamera());
  cam.clock = () => now;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anim = new CharacterAnimController(mm as any);
  vi.spyOn(anim, 'leaveGround').mockImplementation(() => {});
  /** The frame loop's order: act on a release due, then the quantum's update(0), then the frame's update(dt). */
  const frame = (dt: number, input: CameraController = cam): number | null => {
    now += dt;
    const due = anim.jumpCharging && (!cam.isJumpHeld || anim.jumpReleased);
    const power = due ? anim.triggerJump(null) : null;
    anim.update(0, input);
    anim.update(dt, input);
    return power;
  };
  const tap = (s: number): void => { cam.simulateKeyDown('Space'); now += s; cam.simulateKeyUp('Space'); };
  return { cam, anim, frame, tap, pass: (s: number) => { now += s; } };
}

describe('BUG.jump-tap-between-frames', () => {
  it('a 250 ms press inside one long frame jumps once, at 250 ms of charge', () => {
    const { frame, tap } = setup();
    frame(0.016);
    tap(0.25);
    const powers = [frame(0.05), frame(0.05), frame(0.05), frame(0.05)].filter((p) => p !== null);
    expect(powers).toHaveLength(1);
    expect(powers[0]).toBeCloseTo(0.25, 3);
  });

  it('a press seen held charges by the frames as before, and jumps once', () => {
    const { cam, frame } = setup();
    frame(0.016);
    cam.simulateKeyDown('Space');
    expect(frame(0.1)).toBeNull();
    expect(frame(0.1)).toBeNull();
    cam.simulateKeyUp('Space');
    const powers = [frame(0.1), frame(0.1), frame(0.1)].filter((p) => p !== null);
    expect(powers).toHaveLength(1);
    expect(powers[0]).toBeCloseTo(0.2, 3);
  });

  it('let go and pressed again between two frames: the first jumps, the second charges anew', () => {
    const { cam, anim, frame, pass } = setup();
    cam.simulateKeyDown('Space');
    frame(0.1);
    cam.simulateKeyUp('Space');
    pass(0.01);
    cam.simulateKeyDown('Space');
    const a = [frame(0.1), frame(0.1)].filter((p) => p !== null);
    expect(a).toHaveLength(1);
    expect(anim.jumpCharging).toBe(true);
    cam.simulateKeyUp('Space');
    expect([frame(0.1), frame(0.1), frame(0.1)].filter((p) => p !== null)).toHaveLength(1);
  });

  it('while the server walks the character (the copied input) a tap still counts once', () => {
    const { cam, frame, tap } = setup();
    const walked = approachAnimInput(cam, { forward: true, running: true, turn: null });
    tap(0.1);
    expect([1, 2, 3, 4, 5].map(() => frame(0.05, walked)).filter((p) => p !== null)).toHaveLength(1);
  });

  it('no stray jump: a tap before focus is lost, or before the server takes the body, is dropped', () => {
    for (const drop of ['releaseAllKeys', 'loseControlToServer'] as const) {
      const { cam, frame, tap } = setup();
      tap(0.1);
      cam[drop]();
      expect([frame(0.05), frame(0.05), frame(0.05)]).toEqual([null, null, null]);
    }
  });

  it('a frozen page hands over both ends at once: the time held is the key events\' own', () => {
    const { cam, frame } = setup();
    const on: Record<string, (e: unknown) => void> = {};
    vi.stubGlobal('document', { activeElement: null, addEventListener: () => {} });
    vi.stubGlobal('window', { addEventListener: () => {} });
    cam.bind({ addEventListener: (t: string, f: (e: unknown) => void) => { on[t] ??= f; }, removeEventListener: () => {} } as unknown as HTMLElement);
    frame(0.016);
    const key = (t: string, timeStamp: number): void => on[t]({ code: 'Space', timeStamp, isTrusted: true, repeat: false, altKey: false, preventDefault: () => {}, target: null });
    key('keydown', 5000);
    key('keyup', 5250);
    const powers = [frame(0.05), frame(0.05), frame(0.05)].filter((p) => p !== null);
    expect(powers).toHaveLength(1);
    expect(powers[0]).toBeCloseTo(0.25, 3);
  });

  it('the live gate step: a jump flown inside one slow frame is run again, no jump at all fails', () => {
    expect(noTakeoffDetail(true)).toMatch(/: run it again$/);
    expect(noTakeoffDetail(false)).not.toMatch(/run it again/);
  });
});
