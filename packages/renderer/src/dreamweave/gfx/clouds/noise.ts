/**
 * The cloud-detail noise (effect `clouds`): a small tiling value-noise texture, built deterministically from an
 * integer hash (the same hash3 the Veil's cloud bake uses), so every page and every run gets the same bytes.
 *
 * Tiling: the lattice wraps at the period of each octave, so the texture repeats seamlessly under RepeatWrapping.
 */
import * as THREE from 'three';
import { fade, hash3 } from '../sky/clouds.js';

/** Edge of the noise texture, texels. */
export const CLOUD_NOISE_SIZE = 128;
/** Lattice cells across the texture at the first octave (must divide into the size). */
export const CLOUD_NOISE_BASE_PERIOD = 8;
/** Octaves; each doubles the lattice frequency and halves the weight. */
export const CLOUD_NOISE_OCTAVES = 4;
/** Hash seed (the z argument of hash3), so this noise is not the Veil's. */
const SEED = 9173;

/** Periodic value noise at (x, y) in lattice units, wrapping every `period` cells. 0..1. */
export function periodicValueNoise(x: number, y: number, period: number, seed: number): number {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = fade(x - xi), yf = fade(y - yi);
  const w = (i: number): number => ((i % period) + period) % period;
  const c = (dx: number, dy: number): number => hash3(w(xi + dx), w(yi + dy), seed);
  const l = (a: number, b: number, t: number): number => a + (b - a) * t;
  return l(l(c(0, 0), c(1, 0), xf), l(c(0, 1), c(1, 1), xf), yf);
}

/** Tileable fbm at texel (px, py) of a size x size texture, 0..1. */
export function cloudNoiseAt(px: number, py: number, size = CLOUD_NOISE_SIZE): number {
  let sum = 0, amp = 0.5, norm = 0, period = CLOUD_NOISE_BASE_PERIOD;
  for (let o = 0; o < CLOUD_NOISE_OCTAVES; o++) {
    const scale = period / size;
    sum += amp * periodicValueNoise(px * scale, py * scale, period, SEED + o * 101);
    norm += amp;
    amp *= 0.5;
    period *= 2;
  }
  return sum / norm;
}

/** The noise as RGBA8 bytes (the value in r, g and b; a = 255), row-major from y = 0. */
export function buildCloudNoise(size = CLOUD_NOISE_SIZE): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Stretch the fbm's narrow middle band over 0..255 so the erosion sees the whole range.
      const n = Math.min(1, Math.max(0, (cloudNoiseAt(x, y, size) - 0.5) * 1.8 + 0.5));
      const b = Math.round(n * 255);
      const i = (y * size + x) * 4;
      out[i] = b; out[i + 1] = b; out[i + 2] = b; out[i + 3] = 255;
    }
  }
  return out;
}

/** The GPU texture: repeat-wrapped, mipmapped, no colour-space conversion (it is data, not a colour). */
export function createCloudNoiseTexture(size = CLOUD_NOISE_SIZE): THREE.DataTexture {
  const tex = new THREE.DataTexture(buildCloudNoise(size), size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = THREE.NoColorSpace;
  tex.name = 'dw-cloud-noise';
  tex.needsUpdate = true;
  return tex;
}
