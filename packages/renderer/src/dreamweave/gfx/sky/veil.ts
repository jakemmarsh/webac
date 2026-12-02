/**
 * The Veil's GPU objects: a sky sphere (base gradient plus the baked cloud cube) and the stars as THREE.Points.
 *
 * Both draw with a rotation-only view (the camera's rotation, never its position), at clip z = 0 with depth test
 * and depth write off, like the retail dome they stand in for. Their output is DISPLAY-encoded (the reference's
 * tone map T applied in the shader, no colorspace or tonemapping chunk): the Enhanced scene target stores what the
 * canvas would receive (GfxPipeline.ts header), so a linear output would turn the sky lavender.
 *
 * Directions: the star attribute and the cube are indexed by REF direction at T_REF. `veilMatrix` is the one
 * matrix that takes a REF direction to three.js world axes at a time of day: celestialMatrix, then refToThree on
 * each column (rotation.ts owns both). The sphere looks up the cube with its transpose.
 *
 * - Sphere: CustomBlending SrcAlpha / OneMinusSrcAlpha, alpha = the dome's opacity, colour T(baseSky + glow).
 * - Points: One / One, renderOrder = dome + 0.5; the cloud glow at each star is fetched in the vertex shader;
 *   each fragment adds min(T(g + s) - T(g), VEIL_STAR_PEAK) * opacity, so a star core never reaches the bloom
 *   threshold and its brightness is what it adds over the sky beneath it.
 */
import * as THREE from 'three';
import {
  BASE_SKY_ALT_SPAN, BASE_SKY_HORIZON, BASE_SKY_POWER, BASE_SKY_ZENITH, GLOW_ENCODE_GAMMA, GLOW_ENCODE_MAX, POINT_SIZE_FALLBACK_MAX,
  SPLAT_CORE_RADIUS_MUL, SPLAT_DISCARD_BELOW, SPLAT_HALO_MUL, SPLAT_HALO_WEIGHT, SPLAT_MIN_SIGMA_DEV, SPLAT_RADIUS_MUL, TONE_GAIN,
  TONE_GAMMA, VEIL_CULL_ALT_DEG, VEIL_STAR_PEAK,
} from './constants.js';
import { celestialMatrix, refToThree } from './rotation.js';
import type { VeilStars } from './stars.js';

export { prepareStars, splatSigma, starFlux, type VeilStars } from './stars.js';

export const VEIL_ROOT_NAME = 'dw_veil';

/** REF direction -> three.js world direction at timeOfDay (row-major 3x3, applied to column vectors). */
export function veilMatrixElements(timeOfDay: number): Float64Array {
  const r = celestialMatrix(timeOfDay);
  const m = new Float64Array(9);
  for (let c = 0; c < 3; c++) {
    const col = refToThree([r[c], r[3 + c], r[6 + c]]);
    for (let row = 0; row < 3; row++) m[row * 3 + c] = col[row];
  }
  return m;
}

/** veilMatrixElements as a THREE.Matrix3 (for the shader uniform). */
export function veilMatrix(timeOfDay: number, out: THREE.Matrix3 = new THREE.Matrix3()): THREE.Matrix3 {
  const m = veilMatrixElements(timeOfDay);
  return out.set(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8]);
}

/**
 * The GPU splat for one star at a pixel ratio. A JS MIRROR of the points vertex shader below (keep the two in step; the tests
 * exercise this one). sigmaDev = max(SPLAT_MIN_SIGMA_DEV, sigma * pixelRatio); amp = (sigma * pixelRatio / sigmaDev)^2 (1 unless
 * floored); the window reaches SPLAT_RADIUS_MUL halo widths for a halo star and SPLAT_CORE_RADIUS_MUL core sigmas otherwise;
 * size = 2 * radius + 1 device pixels, cut to the GPU's largest point size (the window is cut with it).
 */
export function splatParams(sigmaCss: number, pixelRatio: number, hasHalo = true, maxPointSize = Infinity): { sigmaDev: number; amp: number; halo: number; radius: number; size: number } {
  const ref = sigmaCss * pixelRatio;
  const sigmaDev = Math.max(SPLAT_MIN_SIGMA_DEV, ref);
  const amp = (ref / sigmaDev) * (ref / sigmaDev);
  const halo = SPLAT_HALO_MUL * sigmaDev;
  const radius = hasHalo ? Math.ceil(halo * SPLAT_RADIUS_MUL) : Math.ceil(sigmaDev * SPLAT_CORE_RADIUS_MUL);
  return { sigmaDev, amp, halo, radius, size: Math.min(2 * radius + 1, maxPointSize) };
}

/** The reference tone map T, per channel (JS mirror of dwVeilTone). */
export function veilTone(v: number): number {
  return Math.pow(Math.min(1, 1 - Math.exp(-v * TONE_GAIN)), 1 / TONE_GAMMA);
}

/**
 * What one star fragment adds over the sky beneath it, per channel (JS mirror of the points fragment shader): the TOTAL
 * T(g + s) is capped at VEIL_STAR_PEAK, so sky plus star never passes it (the bloom threshold is above it), and the add is
 * never negative. `g` is the linear sky at the star, `s` the star's linear contribution at this fragment. Returns null where
 * the fragment is discarded (every channel adds under SPLAT_DISCARD_BELOW).
 */
export function veilStarAdd(g: readonly number[], s: readonly number[]): [number, number, number] | null {
  const out: [number, number, number] = [0, 0, 0];
  let keep = false;
  for (let k = 0; k < 3; k++) {
    const base = veilTone(g[k]);
    out[k] = Math.max(Math.min(veilTone(g[k] + s[k]), VEIL_STAR_PEAK) - base, 0);
    if (out[k] >= SPLAT_DISCARD_BELOW) keep = true;
  }
  return keep ? out : null;
}

/** A GLSL float literal (exported so tests can build the shader lines they pin from the same constants). */
export const glslFloat = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);
const f = glslFloat;
const v3 = (v: readonly number[]): string => `vec3(${f(v[0])}, ${f(v[1])}, ${f(v[2])})`;

/** The shared GLSL: tone map, base gradient, glow decode. All values linear until T. */
export const VEIL_GLSL_COMMON = `
vec3 dwVeilTone(vec3 v) { return pow(min(vec3(1.0), 1.0 - exp(-v * ${f(TONE_GAIN)})), vec3(1.0 / ${f(TONE_GAMMA)})); }
vec3 dwVeilBase(float altDeg) {
  float t = clamp(altDeg / ${f(BASE_SKY_ALT_SPAN)}, 0.0, 1.0);
  vec3 hor = ${v3(BASE_SKY_HORIZON)};
  return hor + (${v3(BASE_SKY_ZENITH)} - hor) * pow(t, ${f(BASE_SKY_POWER)});
}
vec3 dwVeilDecode(vec3 e) { return pow(e, vec3(${f(GLOW_ENCODE_GAMMA)})) * ${f(GLOW_ENCODE_MAX)}; }
float dwVeilAltDeg(vec3 worldDir) { return degrees(asin(clamp(worldDir.y, -1.0, 1.0))); }
`;

const SPHERE_VERT = `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 clip = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
  gl_Position = vec4(clip.xy, 0.0, clip.w);
}`;

const SPHERE_FRAG = `
precision highp float;
uniform samplerCube uVeilCube;
uniform mat3 uVeilRot;
uniform float uVeilOpacity;
uniform float uVeilProbe;
varying vec3 vDir;
${VEIL_GLSL_COMMON}
void main() {
  if (uVeilProbe > 0.5) { gl_FragColor = vec4(1.0, 0.0, 1.0, 1.0); return; } // gfx-ab fx:sky-probe (debug switch veilProbe)
  vec3 w = normalize(vDir);
  vec3 ref = w * uVeilRot;
  vec3 c = dwVeilBase(dwVeilAltDeg(w)) + dwVeilDecode(texture(uVeilCube, ref).rgb);
  gl_FragColor = vec4(dwVeilTone(c), uVeilOpacity);
}`;

const POINTS_VERT = `
precision highp float;
uniform samplerCube uVeilCube;
uniform mat3 uVeilRot;
uniform float uVeilPixelRatio;
uniform float uVeilMaxPointSize;
attribute vec3 aColor;
attribute float aSigma;
attribute float aHalo;
varying vec3 vColor;
varying vec3 vG;
varying vec3 vBase;
varying float vSize;
varying float vSig2;
varying float vHalo2;
varying float vHaloOn;
${VEIL_GLSL_COMMON}
void main() {
  vec3 w = uVeilRot * position;
  float alt = dwVeilAltDeg(w);
  float ref = aSigma * uVeilPixelRatio;
  float sig = max(${f(SPLAT_MIN_SIGMA_DEV)}, ref);
  float amp = (ref / sig) * (ref / sig);
  float halo = ${f(SPLAT_HALO_MUL)} * sig;
  float radius = aHalo > 0.5 ? ceil(halo * ${f(SPLAT_RADIUS_MUL)}) : ceil(sig * ${f(SPLAT_CORE_RADIUS_MUL)});
  vSize = min(2.0 * radius + 1.0, uVeilMaxPointSize);
  vSig2 = 2.0 * sig * sig;
  vHalo2 = 2.0 * halo * halo;
  vHaloOn = aHalo;
  vColor = aColor * amp;
  vG = dwVeilBase(alt) + dwVeilDecode(textureLod(uVeilCube, position, 0.0).rgb);
  vBase = dwVeilTone(vG);
  vec4 clip = projectionMatrix * vec4(mat3(viewMatrix) * w, 1.0);
  gl_Position = alt < ${f(VEIL_CULL_ALT_DEG)} ? vec4(2.0, 2.0, 2.0, 1.0) : vec4(clip.xy, 0.0, clip.w);
  gl_PointSize = alt < ${f(VEIL_CULL_ALT_DEG)} ? 0.0 : vSize;
}`;

const POINTS_FRAG = `
precision highp float;
uniform float uVeilOpacity;
uniform float uVeilProbeStars;
varying vec3 vColor;
varying vec3 vG;
varying vec3 vBase;
varying float vSize;
varying float vSig2;
varying float vHalo2;
varying float vHaloOn;
${VEIL_GLSL_COMMON}
void main() {
  if (uVeilProbeStars > 0.5) { gl_FragColor = vec4(1.0, 0.0, 1.0, 0.0); return; } // gfx-ab fx:sky-probe-stars (veilProbeStars)
  vec2 off = (gl_PointCoord - 0.5) * vSize;
  float r2 = dot(off, off);
  float v = exp(-r2 / vSig2) + vHaloOn * ${f(SPLAT_HALO_WEIGHT)} * exp(-r2 / vHalo2);
  // Cap the TOTAL (sky + star) at the peak, then add only what the star brings: a core never reaches the bloom threshold.
  vec3 d = max(min(dwVeilTone(vG + vColor * v), vec3(${f(VEIL_STAR_PEAK)})) - vBase, vec3(0.0));
  if (max(d.r, max(d.g, d.b)) < ${f(SPLAT_DISCARD_BELOW)}) discard;
  gl_FragColor = vec4(d * uVeilOpacity, 0.0);
}`;

/** Upload the six baked faces (CubeFace order, row 0 = t 0) as an RGBA8 cube indexed by REF direction. */
export function createVeilCube(faces: readonly Uint8Array[], size: number): THREE.CubeTexture {
  if (faces.length !== 6) throw new Error(`veil: expected 6 cube faces, got ${faces.length}`);
  const images = faces.map((px) => {
    if (px.length !== size * size * 4) throw new Error('veil: cube face size mismatch');
    const t = new THREE.DataTexture(px, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    t.flipY = false;
    return t;
  });
  const cube = new THREE.CubeTexture(images as unknown as HTMLImageElement[]);
  cube.format = THREE.RGBAFormat;
  cube.type = THREE.UnsignedByteType;
  cube.colorSpace = THREE.NoColorSpace;
  cube.flipY = false;
  cube.generateMipmaps = false;
  cube.minFilter = THREE.LinearFilter;
  cube.magFilter = THREE.LinearFilter;
  cube.needsUpdate = true;
  return cube;
}

export interface VeilObjects {
  /**
   * A plain Object3D, NOT a THREE.Group: three takes a Group's renderOrder as the group order of everything under it.
   * The retail sky meshes sit under an inner gfxobj Group whose renderOrder is 0, so they sort with group order 0 and
   * their own mesh renderOrder; a Group root here would sort the Veil before the retail base sky box, which then
   * covers it (measured live 2026-12-01: the Veil drew every frame and never showed).
   */
  readonly root: THREE.Object3D;
  readonly sphere: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  readonly points: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>;
  readonly cube: THREE.CubeTexture;
  readonly starCount: number;
  /** Set the per-frame state: time of day, the dome's opacity and draw order, the pixel ratio. */
  update(p: { timeOfDay: number; opacity: number; renderOrder: number; pixelRatio: number; probe?: boolean; probeStars?: boolean; maxPointSize?: number }): void;
  /** Free the GPU resources (the caller removes root from its parent first). */
  dispose(): void;
}

/** Build the Veil's objects (root invisible; the frame hook shows it). */
export function createVeilObjects(stars: VeilStars, faces: readonly Uint8Array[], size: number): VeilObjects {
  const cube = createVeilCube(faces, size);
  const rot = { value: new THREE.Matrix3() };
  const opacity = { value: 1 };
  const pixelRatio = { value: 1 };
  const probe = { value: 0 };
  const probeStars = { value: 0 };
  const maxPointSize = { value: POINT_SIZE_FALLBACK_MAX };
  const cubeU = { value: cube };

  const sphereMat = new THREE.ShaderMaterial({
    name: 'dw_veil_sky',
    vertexShader: SPHERE_VERT, fragmentShader: SPHERE_FRAG,
    uniforms: { uVeilCube: cubeU, uVeilRot: rot, uVeilOpacity: opacity, uVeilProbe: probe },
    transparent: false, depthTest: false, depthWrite: false, fog: false, lights: false, toneMapped: false,
    side: THREE.BackSide,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
  });
  const sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 96, 48), sphereMat);
  sphere.name = 'dw_veil_sky';
  sphere.frustumCulled = false;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(stars.dir, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(stars.color, 3));
  geo.setAttribute('aSigma', new THREE.BufferAttribute(stars.sigma, 1));
  geo.setAttribute('aHalo', new THREE.BufferAttribute(stars.halo, 1));
  const pointsMat = new THREE.ShaderMaterial({
    name: 'dw_veil_stars',
    vertexShader: POINTS_VERT, fragmentShader: POINTS_FRAG,
    uniforms: { uVeilCube: cubeU, uVeilRot: rot, uVeilOpacity: opacity, uVeilPixelRatio: pixelRatio, uVeilMaxPointSize: maxPointSize, uVeilProbeStars: probeStars },
    transparent: false, depthTest: false, depthWrite: false, fog: false, lights: false, toneMapped: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
  });
  const points = new THREE.Points(geo, pointsMat);
  points.name = 'dw_veil_stars';
  points.frustumCulled = false;

  const root = new THREE.Object3D();
  root.name = VEIL_ROOT_NAME;
  root.visible = false;
  root.add(sphere, points);

  return {
    root, sphere, points, cube, starCount: stars.count,
    update(p) {
      veilMatrix(p.timeOfDay, rot.value);
      opacity.value = p.opacity;
      pixelRatio.value = p.pixelRatio;
      probe.value = p.probe ? 1 : 0;
      probeStars.value = p.probeStars ? 1 : 0;
      if (p.maxPointSize !== undefined) maxPointSize.value = p.maxPointSize;
      sphere.renderOrder = p.renderOrder;
      points.renderOrder = p.renderOrder + 0.5;
    },
    dispose() {
      sphere.geometry.dispose();
      sphereMat.dispose();
      geo.dispose();
      pointsMat.dispose();
      for (const img of cube.images as unknown as THREE.DataTexture[]) img.dispose();
      cube.dispose();
    },
  };
}
