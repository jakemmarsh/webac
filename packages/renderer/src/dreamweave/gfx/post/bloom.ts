/**
 * Enhanced Graphics, Phase 2: bloom (Medium preset), ported from the approved spike. Outdoors only:
 * enabled while `effects.bloom && !env.sealedInterior()`.
 *
 * The pass copies its input into the pipeline's output and runs three's UnrealBloomPass additively over
 * that output (read and write buffer the same, as the spike did). It adds no clip of its own: the seam
 * composite's light-source restore puts the scene's own colour back where the scene was brighter than any
 * lit surface, so flame cores read exactly Classic and only the halo around them comes from here.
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
import { PASS_ORDER } from '../uniforms.js';

export const BLOOM_STRENGTH = 0.22;
export const BLOOM_RADIUS = 0.3;
export const BLOOM_THRESHOLD = 0.92;

const COPY_FRAG = `
precision highp float;
uniform sampler2D dwBTex;
varying vec2 vUv;
void main() { gl_FragColor = texture2D( dwBTex, vUv ); }`;

export interface BloomPass extends GfxPass {
  /** The UnrealBloomPass, or null while none is allocated. */
  readonly bloom: UnrealBloomPass | null;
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

  const alloc = (width: number, height: number): UnrealBloomPass => {
    if (!bloom) bloom = new UnrealBloomPass(new THREE.Vector2(width, height), BLOOM_STRENGTH, BLOOM_RADIUS, BLOOM_THRESHOLD);
    else bloom.setSize(width, height);
    return bloom;
  };

  return {
    id: 'bloom',
    order: PASS_ORDER.bloom,
    hdr: true,
    enabled: (effects, env) => (wanted = effects.bloom && !env.sealedInterior()),
    get bloom() { return bloom; },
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
