/**
 * Enhanced water High (plan 3.4): the mirror's pure math. The reflected camera, the oblique near plane at the water
 * plane, the view-space-to-mirror-UV matrix (`dwWaMirrorMat`), the target size and the choice of the plane height H.
 * three.js math classes only: no renderer, no scene, no module state beyond scratch objects.
 */
import * as THREE from 'three';
import type { WaterBlockSummary } from './contract.js';

const _pos = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _up = new THREE.Vector3();
const _target = new THREE.Vector3();
const _plane = new THREE.Plane();
const _clip = new THREE.Vector4();
const _q = new THREE.Vector4();
const _n = new THREE.Vector3(0, 1, 0);
const _p0 = new THREE.Vector3();

/** Reflect a world point about the horizontal plane y = h, in place. */
export function reflectPointY(p: THREE.Vector3, h: number): THREE.Vector3 {
  p.y = 2 * h - p.y;
  return p;
}

/**
 * Place `out` (a camera) at the reflection of the camera whose world matrix is `mainWorld` about y = h, as three's
 * Reflector does: the position and look-at point are reflected and the up vector is reflected, so `out` stays a proper
 * rotation (no handedness flip, so face culling is unchanged). Copies nothing else (projection, layers): the caller
 * does. Updates `out`'s world matrix and its inverse.
 */
export function reflectCamera(mainWorld: THREE.Matrix4, h: number, out: THREE.Camera): void {
  const e = mainWorld.elements;
  _pos.set(e[12], e[13], e[14]);
  _fwd.set(-e[8], -e[9], -e[10]).normalize();
  _up.set(e[4], e[5], e[6]).normalize();
  _target.copy(_pos).add(_fwd);
  reflectPointY(_pos, h);
  reflectPointY(_target, h);
  _up.y = -_up.y;
  out.position.copy(_pos);
  out.up.copy(_up);
  out.lookAt(_target);
  out.updateMatrixWorld(true);
}

/**
 * Lengyel's oblique near plane (three's Reflector): rewrite the third row of `projection` so the near plane is the
 * world plane y = h, seen from a camera whose view matrix (world to view) is `view`. Points above the plane keep
 * their depth range; points below it fall in front of the near plane and are clipped. Mutates `projection`.
 * `clipBias` pushes the plane (Reflector's parameter); 0 puts it exactly on the water.
 */
export function applyObliqueNearPlane(projection: THREE.Matrix4, view: THREE.Matrix4, h: number, clipBias = 0): void {
  _p0.set(0, h, 0);
  _plane.setFromNormalAndCoplanarPoint(_n, _p0).applyMatrix4(view);
  _clip.set(_plane.normal.x, _plane.normal.y, _plane.normal.z, _plane.constant);
  const m = projection.elements;
  _q.x = (Math.sign(_clip.x) + m[8]) / m[0];
  _q.y = (Math.sign(_clip.y) + m[9]) / m[5];
  _q.z = -1.0;
  _q.w = (1.0 + m[10]) / m[14];
  _clip.multiplyScalar(2.0 / _clip.dot(_q));
  m[2] = _clip.x;
  m[6] = _clip.y;
  m[10] = _clip.z + 1.0 - clipBias;
  m[14] = _clip.w;
}

/** NDC (-1..1) to texture UV (0..1) on x, y and z. */
export const MIRROR_BIAS = Object.freeze(new THREE.Matrix4().set(
  0.5, 0.0, 0.0, 0.5,
  0.0, 0.5, 0.0, 0.5,
  0.0, 0.0, 0.5, 0.5,
  0.0, 0.0, 0.0, 1.0,
)) as THREE.Matrix4;

/** `mirrorVP` = P_mirror * V_mirror (world to mirror clip). */
export function mirrorViewProjection(projection: THREE.Matrix4, view: THREE.Matrix4, out: THREE.Matrix4): THREE.Matrix4 {
  return out.multiplyMatrices(projection, view);
}

/**
 * `dwWaMirrorMat` = bias * P_mirror * V_mirror * inverse(V_main): maps a MAIN-camera view-space position to mirror
 * texture coordinates (divide xy by w). `mainWorld` is the main camera's matrixWorld (= inverse(V_main)). With the
 * every-2nd-frame lever, `mirrorVP` is the one the image was rendered with and `mainWorld` this frame's.
 */
export function mirrorTextureMatrix(mirrorVP: THREE.Matrix4, mainWorld: THREE.Matrix4, out: THREE.Matrix4): THREE.Matrix4 {
  return out.multiplyMatrices(MIRROR_BIAS, mirrorVP).multiply(mainWorld);
}

/**
 * The mirror target's size for a drawing buffer of w x h: `scale` of each axis, then shrunk (aspect kept) to fit
 * within `max`, at least 1 x 1. Integers.
 */
export function mirrorTargetSize(w: number, h: number, scale: number, max: readonly [number, number]): [number, number] {
  const s = Math.min(scale, max[0] / Math.max(1, w), max[1] / Math.max(1, h));
  return [Math.max(1, Math.floor(w * s)), Math.max(1, Math.floor(h * s))];
}

// ------------------------------------------------------------------------------------------------ H choice

/** One candidate plane: a water surface height and its summed score this frame. */
export interface MirrorHeightScore {
  readonly height: number;
  readonly score: number;
}

/** Heights within 1 cm are the same plane (the summary's own grouping rule). */
export function heightKey(h: number): number {
  return Math.round(h * 100);
}

const _box = new THREE.Box3();

/**
 * Score every water height in view: the sum over visible water AABBs at that height of
 * cells / max(d, minD)^2, where d is the camera's distance to the AABB. `visible` is the frustum test. Sorted by
 * score, highest first (ties: lower height first, so the order is deterministic).
 */
export function scoreWaterHeights(
  summaries: Iterable<WaterBlockSummary>,
  camera: THREE.Vector3,
  visible: (box: THREE.Box3) => boolean,
  minD: number,
): MirrorHeightScore[] {
  const acc = new Map<number, { height: number; score: number }>();
  for (const block of summaries) {
    for (const e of block.heights) {
      if (e.cells <= 0) continue;
      _box.min.set(e.min.x, e.min.y, e.min.z);
      _box.max.set(e.max.x, e.max.y, e.max.z);
      if (!visible(_box)) continue;
      const d = Math.max(_box.distanceToPoint(camera), minD);
      const k = heightKey(e.height);
      const cur = acc.get(k);
      const add = e.cells / (d * d);
      if (cur) cur.score += add; else acc.set(k, { height: e.height, score: add });
    }
  }
  return [...acc.values()].sort((a, b) => b.score - a.score || a.height - b.height);
}

/**
 * Choose H from the scores: none below `minScore`. The current H (if still scored at or above `minScore`) is kept
 * unless the best other height beats it by `hysteresis` (strictly more than current * hysteresis). Returns the
 * height, or null for "render nothing".
 */
export function pickMirrorHeight(
  scores: readonly MirrorHeightScore[],
  current: number | null,
  minScore: number,
  hysteresis: number,
): number | null {
  const best = scores[0];
  if (!best || best.score < minScore) return null;
  if (current === null) return best.height;
  const ck = heightKey(current);
  const cur = scores.find((s) => heightKey(s.height) === ck);
  if (!cur || cur.score < minScore) return best.height;
  if (heightKey(best.height) === ck) return cur.height;
  return best.score > cur.score * hysteresis ? best.height : cur.height;
}
