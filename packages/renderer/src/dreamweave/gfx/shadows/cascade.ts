/**
 * Enhanced Graphics Phase 4: the cascade fit, pure math (gfx-wave-c-plan.md 3.1, "Cascade fit").
 *
 * - Each cascade bounds a slice of the view frustum with a sphere. The sphere's radius depends only on the
 *   field of view, the aspect and the slice depths, so the map's world extent never changes as the camera turns.
 * - The light basis depends only on the (quantized) sun direction. The sphere centre is projected into it and
 *   snapped to whole texels, so a fixed world point keeps its fractional texel position as the camera moves:
 *   shadow edges do not shimmer.
 */
import * as THREE from 'three';
import { SH_FULL_INTENSITY, SH_STRENGTH, SH_STRENGTH_FLOOR, SH_SUN_Y_FADE } from './constants.js';

/** A frustum slice's bounding sphere: its centre lies on the view axis `centerDepth` ahead of the camera. */
export interface SliceSphere { readonly centerDepth: number; readonly radius: number }

/**
 * The smallest sphere holding the frustum slice between view depths `near` and `far` (a symmetric perspective
 * frustum, vertical field of view `fovDeg`). A corner at depth z lies z*k from the view axis, k^2 =
 * tan^2(fov/2) * (1 + aspect^2). The centre equidistant from both caps' corners is c = (n + f)(1 + k^2) / 2;
 * past the far cap it clamps to the far cap's centre, whose corner circle then holds the near cap too.
 */
export function sliceSphere(fovDeg: number, aspect: number, near: number, far: number): SliceSphere {
  const t = Math.tan((fovDeg * Math.PI) / 360);
  const k2 = t * t * (1 + aspect * aspect);
  let c = ((near + far) * (1 + k2)) / 2;
  if (c > far) c = far;
  const df = far - c;
  return { centerDepth: c, radius: Math.sqrt(df * df + far * far * k2) };
}

/**
 * The sun direction (unit, toward the sun) snapped to `stepDeg` in azimuth and elevation. Written to `out`.
 * Returns the step pair as one number (the cascade re-renders when it changes; no string per frame).
 */
export function quantizeSunDir(dir: THREE.Vector3, stepDeg: number, out: THREE.Vector3): number {
  const len = dir.length();
  if (!(len > 0)) { out.set(0, 1, 0); return -1; }
  const y = Math.max(-1, Math.min(1, dir.y / len));
  const step = (stepDeg * Math.PI) / 180;
  const ei = Math.round(Math.asin(y) / step);
  const ai = Math.round(Math.atan2(dir.x, dir.z) / step);
  const el = ei * step, az = ai * step;
  const c = Math.cos(el);
  out.set(Math.sin(az) * c, Math.sin(el), Math.cos(az) * c);
  // |ai| and |ei| stay far below 2^20 for any step >= 0.001 degrees: the pair packs into one exact integer.
  return (ai + 0x100000) * 0x200000 + (ei + 0x100000);
}

/** The orthonormal light basis: `z` toward the sun, `u` the shadow camera's up, `r` = u x z (Matrix4.lookAt's x axis). */
export interface LightBasis { readonly r: THREE.Vector3; readonly u: THREE.Vector3; readonly z: THREE.Vector3 }

/** The basis for a unit sun direction. Up is world +Y made perpendicular, or world +Z when the sun is near the zenith. */
export function lightBasis(sun: THREE.Vector3, out: LightBasis = { r: new THREE.Vector3(), u: new THREE.Vector3(), z: new THREE.Vector3() }): LightBasis {
  out.z.copy(sun).normalize();
  if (Math.abs(out.z.y) < 0.9) out.u.set(0, 1, 0);
  else out.u.set(0, 0, 1);
  out.u.addScaledVector(out.z, -out.u.dot(out.z)).normalize();
  out.r.crossVectors(out.u, out.z).normalize();
  return out;
}

/** One cascade's placement this frame. */
export interface CascadeFit {
  /** The snapped sphere centre (world). */
  readonly center: THREE.Vector3;
  /** Where the shadow camera sits: `center` moved toward the sun by radius + pullback. */
  readonly eye: THREE.Vector3;
  radius: number;
  /** World size of one texel (2 * radius / mapSize). */
  texel: number;
  /** The shadow camera's depth range (near 0): 2 * radius + pullback. */
  depthRange: number;
}

export function newCascadeFit(): CascadeFit {
  return { center: new THREE.Vector3(), eye: new THREE.Vector3(), radius: 0, texel: 0, depthRange: 0 };
}

const _pos = new THREE.Vector3();
const _fwd = new THREE.Vector3();

/**
 * Place a cascade: the slice sphere's centre in front of the camera (`cameraWorld`, three's camera looks down
 * its -Z), projected into the light basis, snapped to whole texels across the map, and rebuilt. Written to `out`.
 */
export function fitCascade(cameraWorld: THREE.Matrix4, sphere: SliceSphere, basis: LightBasis, mapSize: number, pullback: number, out: CascadeFit): CascadeFit {
  const e = cameraWorld.elements;
  _pos.set(e[12], e[13], e[14]);
  _fwd.set(-e[8], -e[9], -e[10]).normalize();
  const c = _pos.addScaledVector(_fwd, sphere.centerDepth);
  const texel = (2 * sphere.radius) / mapSize;
  const x = Math.round(c.dot(basis.r) / texel) * texel;
  const y = Math.round(c.dot(basis.u) / texel) * texel;
  const z = c.dot(basis.z);
  out.center.set(0, 0, 0).addScaledVector(basis.r, x).addScaledVector(basis.u, y).addScaledVector(basis.z, z);
  out.eye.copy(out.center).addScaledVector(basis.z, sphere.radius + pullback);
  out.radius = sphere.radius;
  out.texel = texel;
  out.depthRange = 2 * sphere.radius + pullback;
  return out;
}

const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * The shadow strength (gfx-wave-c-plan.md 3.1, "Gating and the dusk fade"): SH_STRENGTH, faded in with the
 * sun's elevation (`sunY`, the y of its unit direction) and its intensity. 0 at night, and 0 below
 * SH_STRENGTH_FLOOR (the gate is then off: no caster pass for an invisible shadow).
 */
export function shadowStrength(sunY: number, intensity: number): number {
  if (!(intensity > 0)) return 0;
  const s = SH_STRENGTH * smoothstep(SH_SUN_Y_FADE[0], SH_SUN_Y_FADE[1], sunY) * Math.min(1, intensity / SH_FULL_INTENSITY);
  return s < SH_STRENGTH_FLOOR ? 0 : s;
}

/** Whether shadows run this frame: the effect is on, the viewer is outdoors, and the strength is above 0. */
export function shadowsActive(effectOn: boolean, sealedInterior: boolean, strength: number): boolean {
  return effectOn && !sealedInterior && strength > 0;
}
