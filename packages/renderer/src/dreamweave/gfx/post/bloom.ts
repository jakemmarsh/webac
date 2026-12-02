/**
 * Enhanced Graphics, Phase 2: bloom (Medium preset), ported from the approved spike. Outdoors only:
 * enabled while `effects.bloom && !env.sealedInterior()`.
 *
 * The pass copies its input into the pipeline's output and runs three's UnrealBloomPass additively over
 * that output (read and write buffer the same, as the spike did). The picture itself is not clipped here:
 * the seam composite's light-source restore puts the scene's own colour back where the scene was brighter
 * than any lit surface, so flame cores read exactly Classic and only the halo around them comes from here.
 *
 * What the halo is made of IS capped: the high-pass filter scales each texel down so its LUMINANCE (Rec. 709, the
 * weights three's high pass itself thresholds on) is at most BLOOM_INPUT_CAP (DW_LIGHT_CEILING_HDR, 1.3: the
 * luminance of a white outdoor lit surface at its ceiling; bloom never runs in a sealed interior, where cells keep
 * 1.0). Scaled, not clamped per channel, so a capped orange stays orange. Capping luminance rather than the
 * brightest channel keeps a saturated source above the 0.92 threshold: orange (4, 1.5, 0.2) scales to about
 * (2.68, 1.01, 0.13), luminance 1.3, and keeps a soft halo, where a brightest-channel cap gave (1.3, 0.49, 0.07),
 * luminance 0.63, and no halo at all (GPU, 2026-12-01). Stacked blended layers (a portal's swirl, a flame's
 * particles) sum far above 1 in the HalfFloat target, and three's high pass passes a texel above the threshold
 * through at its full value, so the halo's strength and reach grew with how many layers overlapped. Capped, a
 * light source blooms no harder than a white lit surface at the ceiling; its halo comes from its area. A single
 * channel can still exceed 1.3 (a saturated source's dominant channel). Debug switch `bloomInputCap` (on by
 * default) lifts the cap for gfx-ab A/B captures.
 *
 * `hdr: true` (wave B invariant). Uniform names start with `dwB`.
 *
 * UnrealBloomPass state (three 0.186, examples/jsm/postprocessing/UnrealBloomPass.js, `render`): it saves the
 * renderer's clear colour, clear alpha and autoClear on entry and restores them on its last lines, but NOT
 * if it throws, and it leaves the render target on its read buffer. `render` here restores both in a
 * `finally`; the pipeline restores the target.
 */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import type { GfxPass } from '../GfxPipeline.js';
import { DW_LIGHT_CEILING_HDR, PASS_ORDER } from '../uniforms.js';

export const BLOOM_STRENGTH = 0.22;
export const BLOOM_RADIUS = 0.3;
export const BLOOM_THRESHOLD = 0.92;
/** The high-pass filter's input cap on a texel's luminance: the outdoor lit-surface HDR ceiling (see the header). */
export const BLOOM_INPUT_CAP = DW_LIGHT_CEILING_HDR;
/** The cap while the debug switch is off: the largest half float, i.e. none. */
const NO_CAP = 65504;

/** Anchors in three's LuminosityHighPassShader (three 0.186); if either moves, the filter is left as three ships it. */
export const HIGH_PASS_TEXEL = 'vec4 texel = texture2D( tDiffuse, vUv );';
export const HIGH_PASS_PARS = 'uniform sampler2D tDiffuse;';
/**
 * The capped read. The first min clamps an infinite channel to the largest half float: otherwise its luminance is
 * infinite, the scale 0, and inf * 0 a NaN that the blur would spread.
 */
export const HIGH_PASS_TEXEL_CAPPED = 'vec4 texel = texture2D( tDiffuse, vUv ); texel.rgb = min( texel.rgb, vec3( 65504.0 ) ); texel.rgb *= min( 1.0, dwBCap / max( dot( texel.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ), 0.0001 ) );';

/** Rec. 709 luminance weights: the high-pass shader's own `luminance()` (three's common chunk) and the cap's. */
export const BLOOM_LUMA = [0.2126, 0.7152, 0.0722] as const;

/**
 * The capped texel's colour, as HIGH_PASS_TEXEL_CAPPED computes it (a CPU model for tests and tools): scaled so its
 * luminance is at most `cap`, which keeps the ratios between channels (the hue). An infinite channel is first
 * clamped to the largest half float, as the shader does.
 */
export function capTexel(rgb: readonly [number, number, number], cap: number): [number, number, number] {
  const c = rgb.map((v) => Math.min(v, NO_CAP)) as [number, number, number];
  const luma = c[0] * BLOOM_LUMA[0] + c[1] * BLOOM_LUMA[1] + c[2] * BLOOM_LUMA[2];
  const k = Math.min(1, cap / Math.max(luma, 0.0001));
  return [c[0] * k, c[1] * k, c[2] * k];
}

const COPY_FRAG = `
precision highp float;
uniform sampler2D dwBTex;
varying vec2 vUv;
void main() { gl_FragColor = texture2D( dwBTex, vUv ); }`;

export interface BloomPass extends GfxPass {
  /** The UnrealBloomPass, or null while none is allocated. */
  readonly bloom: UnrealBloomPass | null;
  /** The `bloomInputCap` debug switch: false lifts the high-pass input cap (the look before the portal-glow fix). */
  setDebugCap(on: boolean): void;
}

/**
 * Caps the high-pass filter's input at `cap` (uniform `dwBCap`). Returns false, changing nothing, when the shader
 * is already capped (the capped line still contains three's anchor, so a second pass would stack a second scale
 * and redeclare `dwBCap`), or when three's shader no longer has the anchors (each must appear exactly once).
 */
export function capHighPass(m: THREE.ShaderMaterial, cap: THREE.IUniform<number>): boolean {
  const fs = m.fragmentShader;
  if (fs.includes('uniform float dwBCap;')) {
    console.warn('[gfx] bloom high pass is already capped, the input cap is not applied twice');
    return false;
  }
  const once = (a: string): boolean => fs.indexOf(a) >= 0 && fs.indexOf(a) === fs.lastIndexOf(a);
  if (!once(HIGH_PASS_TEXEL) || !once(HIGH_PASS_PARS)) {
    console.warn('[gfx] bloom high-pass anchor not found once, the input cap is skipped');
    return false;
  }
  m.uniforms.dwBCap = cap;
  m.fragmentShader = fs
    .replace(HIGH_PASS_PARS, () => `${HIGH_PASS_PARS}\nuniform float dwBCap;`)
    .replace(HIGH_PASS_TEXEL, () => HIGH_PASS_TEXEL_CAPPED);
  m.needsUpdate = true;
  return true;
}

export function createBloomPass(): BloomPass {
  const copyUniforms: Record<string, THREE.IUniform> = { dwBTex: { value: null } };
  const copy = new FullScreenQuad(new THREE.ShaderMaterial({
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }',
    fragmentShader: COPY_FRAG, uniforms: copyUniforms, depthTest: false, depthWrite: false,
  }));
  let bloom: UnrealBloomPass | null = null;
  // Whether the pass was enabled the last time the pipeline asked (it asks every frame, before it calls `resize`).
  let wanted = false;
  const capUniform: THREE.IUniform<number> = { value: BLOOM_INPUT_CAP };

  const alloc = (width: number, height: number): UnrealBloomPass => {
    if (!bloom) {
      bloom = new UnrealBloomPass(new THREE.Vector2(width, height), BLOOM_STRENGTH, BLOOM_RADIUS, BLOOM_THRESHOLD);
      capHighPass(bloom.materialHighPassFilter, capUniform);
    } else bloom.setSize(width, height);
    return bloom;
  };

  return {
    id: 'bloom',
    order: PASS_ORDER.bloom,
    hdr: true,
    enabled: (effects, env) => (wanted = effects.bloom && !env.sealedInterior()),
    get bloom() { return bloom; },
    setDebugCap(on: boolean) { capUniform.value = on ? BLOOM_INPUT_CAP : NO_CAP; },
    // The bloom's mip chain is the costly allocation, so Low (and a sealed interior) never pays for it until
    // the pass first renders; one that holds a bloom follows the size.
    resize(width, height) { if (wanted || bloom) alloc(width, height); },
    render(ctx, input, output) {
      const { renderer } = ctx;
      // Lazy: a frame can arrive before any resize (the pass registered or re-enabled mid-run).
      const b = bloom ?? alloc(ctx.width, ctx.height);
      b.strength = BLOOM_STRENGTH;
      b.radius = BLOOM_RADIUS;
      b.threshold = BLOOM_THRESHOLD;
      copyUniforms.dwBTex.value = input;
      renderer.setRenderTarget(output);
      copy.render(renderer);
      const clear = new THREE.Color();
      renderer.getClearColor(clear);
      const alpha = renderer.getClearAlpha();
      const autoClear = renderer.autoClear;
      try {
        b.render(renderer, output, output, 0, false);
      } finally {
        renderer.setClearColor(clear, alpha);
        renderer.autoClear = autoClear;
      }
    },
    dispose() {
      bloom?.dispose();
      bloom = null;
    },
  };
}
