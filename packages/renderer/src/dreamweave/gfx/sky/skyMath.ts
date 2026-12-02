/** Vector helpers for the sky code, REF frame (x east, y north, z up). Ported verbatim from the reference renderer. */
export type Vec3 = [number, number, number];

export const D2R = Math.PI / 180;

export const norm = (v: readonly number[]): Vec3 => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
export const dot = (a: readonly number[], b: readonly number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: readonly number[], b: readonly number[]): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** x = east, y = north, z = up; az clockwise from north, degrees. */
export const dirAzAlt = (az: number, alt: number): Vec3 => [Math.sin(az * D2R) * Math.cos(alt * D2R), Math.cos(az * D2R) * Math.cos(alt * D2R), Math.sin(alt * D2R)];
export const altOf = (d: readonly number[]): number => Math.asin(Math.max(-1, Math.min(1, d[2]))) / D2R;
export const azOf = (d: readonly number[]): number => ((Math.atan2(d[0], d[1]) / D2R) + 360) % 360;

/** Offset (dx east, dy up) degrees in the tangent plane at (az, alt), rotated by rot degrees. */
export function tangentDir(az: number, alt: number, dx: number, dy: number, rot = 0): Vec3 {
  const c = dirAzAlt(az, alt);
  let e = norm(cross([0, 0, 1], c)); if (!isFinite(e[0])) e = [1, 0, 0];
  e = [-e[0], -e[1], -e[2]]; // east-ish when facing the point
  const u = cross(c, e);
  const r = rot * D2R, X = (dx * Math.cos(r) - dy * Math.sin(r)) * D2R, Y = (dx * Math.sin(r) + dy * Math.cos(r)) * D2R;
  return norm([c[0] + X * e[0] + Y * u[0], c[1] + X * e[1] + Y * u[1], c[2] + X * e[2] + Y * u[2]]);
}
