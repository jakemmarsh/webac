/**
 * The walk's movement probe (AgentHost.navProbe): the body run from one point toward another, one 60 Hz frame of the
 * run per sub-step, through the same step the keys move it by (OutdoorMovement.stepPlayerMovement).
 *
 * BUG.planner-live-jump-gap — a collision step-up depends on the step's length, so a sub-step is a frame's length, and
 * BUG.step-up-needs-long-frame — a held sub-step is followed by the rest of retail's 1/30 s update (RetailQuantum), so
 * the probe climbs what the body climbs. It ends at a drop, or where a whole update got nowhere.
 */
import type { NavPoint, NavProbe } from './navPlanner.js';
import { newQuantum, type QuantumState } from '../player/RetailQuantum.js';

export interface ProbeWalkBody {
  /** One frame's transition from (x, z) with feet at floorY; `dt` is the frame's seconds. */
  step(x: number, z: number, floorY: number, dx: number, dz: number, dt: number, quantum: QuantumState): { x: number; z: number };
  /** The frame's ground (bodyGroundY) where the step ended; null = none. */
  ground(fromX: number, fromZ: number, x: number, z: number, floorY: number): number | null;
  /** Deeper than this below the feet is a drop (m). */
  stepDown: number;
}

export type ProbeEnd = { x: number; z: number; floorY: number };

export function probeWalk(...args: Parameters<typeof probeWalkSteps>): ProbeEnd {
  const steps = probeWalkSteps(...args);
  for (;;) { const s = steps.next(); if (s.done) return s.value; }
}

/** probeWalk, yielding after every sub-step (NavProbe.steps). */
export function* probeWalkSteps(
  body: ProbeWalkBody, a: { x: number; z: number }, b: { x: number; z: number }, feet: number, stepLen: number, speed: number,
): Generator<void, ProbeEnd, void> {
  const quantum = newQuantum();
  const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / stepLen));
  const ex = (b.x - a.x) / n, ez = (b.z - a.z) / n;
  const dt = Math.hypot(ex, ez) / speed;
  let x = a.x, z = a.z, floorY = feet, held = false;
  for (let i = 1; i <= n; i++) {
    // Toward the line again after a slide; after a held frame just the frame's own length, as the keys ask it.
    const s = body.step(x, z, floorY, held ? ex : a.x + ex * i - x, held ? ez : a.z + ez * i - z, dt, quantum);
    const ground = body.ground(x, z, s.x, s.z, floorY);
    if (ground === null || floorY - ground > body.stepDown) break;
    held = Math.hypot(s.x - x, s.z - z) < stepLen * 0.07;
    x = s.x; z = s.z; floorY = ground;
    if (held && !quantum.open) break; // a whole update got nowhere: blocked
    yield;
  }
  return { x, z, floorY };
}

/** Probes one press goes on for: about a second and a half of running. */
const PRESS_PROBES = 40;

/**
 * Keys held toward `aim` (asked again from wherever the body is) until `there`: the body creeps along the walls it is
 * pressed against, a little a frame, where one probe ends at the first held update. Where it was then, on the same
 * floor; null when it stops creeping, or never gets there.
 */
export function pressOn(probe: NavProbe, from: NavPoint, aim: (at: NavPoint) => { x: number; y: number }, there: (at: NavPoint) => boolean): NavPoint | null {
  let at = from;
  for (let k = 0; k < PRESS_PROBES; k++) {
    const got = probe(at, aim(at));
    if (!got || Math.abs(got.z - from.z) >= 1) return null;
    if (there(got)) return got;
    if (Math.hypot(got.x - at.x, got.y - at.y) < 0.002) return null;
    at = got;
  }
  return null;
}
