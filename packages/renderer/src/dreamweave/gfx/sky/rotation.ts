/**
 * The sky's turn. Directions are REF-frame (x east, y north, z up) at T_REF; the whole star field and cloud
 * cube turn rigidly about The Anchor's axis, one full turn per in-game day (TURNS_PER_DAY). refToThree is the
 * ONLY place the REF frame becomes three.js axes (AC x, y, z -> three x, z, y).
 */
import { ANCHOR_ALT, ANCHOR_AZ, T_REF, TURNS_PER_DAY } from './constants.js';
import { cross, dirAzAlt, dot, type Vec3 } from './skyMath.js';

/** The rotation axis: The Anchor's pole star, REF frame. */
export const ANCHOR_AXIS: Vec3 = dirAzAlt(ANCHOR_AZ, ANCHOR_ALT);

/** Right-hand rotation angle (radians) about ANCHOR_AXIS at timeOfDay (0 = midnight, 1 = next midnight). */
export function celestialAngle(timeOfDay: number): number {
  return -2 * Math.PI * (timeOfDay - T_REF) * TURNS_PER_DAY;
}

/** Rotate a REF direction to where it is at timeOfDay (Rodrigues about ANCHOR_AXIS). */
export function rotateRef(v: readonly number[], timeOfDay: number, out: Vec3 = [0, 0, 0]): Vec3 {
  const a = celestialAngle(timeOfDay), c = Math.cos(a), s = Math.sin(a);
  const k = ANCHOR_AXIS, kxv = cross(k, v), kd = dot(k, v) * (1 - c);
  out[0] = v[0] * c + kxv[0] * s + k[0] * kd;
  out[1] = v[1] * c + kxv[1] * s + k[1] * kd;
  out[2] = v[2] * c + kxv[2] * s + k[2] * kd;
  return out;
}

/** The 3x3 rotation matrix (row-major, REF frame, applied to column vectors) for timeOfDay. */
export function celestialMatrix(timeOfDay: number): Float64Array {
  const m = new Float64Array(9);
  const cols = [rotateRef([1, 0, 0], timeOfDay), rotateRef([0, 1, 0], timeOfDay), rotateRef([0, 0, 1], timeOfDay)];
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) m[r * 3 + c] = cols[c][r];
  return m;
}

/** REF (x east, y north, z up) to three.js world axes (x, z, y). */
export function refToThree(v: readonly number[], out: Vec3 = [0, 0, 0]): Vec3 {
  const x = v[0], y = v[1], z = v[2];
  out[0] = x; out[1] = z; out[2] = y;
  return out;
}
