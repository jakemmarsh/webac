/**
 * Enhanced Graphics, Phase 2: screen-space ambient occlusion (Medium preset), ported from the approved spike
 * (gfx-spike EnhancedGraphics.ts, SSAO_FRAG / BLUR_FRAG / APPLY_AO_FRAG).
 *
 * Reads the scene target's depth texture only (no normal buffer): the normal is rebuilt from the depth
 * neighbours. AO and its blur are drawn at HALF resolution into two 8-bit targets this pass owns
 * (allocated in `resize` while the pass is enabled, else on first render; freed in `dispose`); the apply draw multiplies the input colour by the blurred
 * AO into the pipeline's output at full size. Occlusion fades out past AO_MAX_DIST metres.
 *
 * `hdr: true` (wave B invariant): the pass multiplies HDR colour, so the scene target must be HalfFloat.
 * Uniform names start with `dwAo`.
 */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import type { GfxPass } from '../GfxPipeline.js';
import { PASS_ORDER } from '../uniforms.js';

export const AO_STRENGTH = 0.9;
export const AO_RADIUS = 1.1;
/** Metres: no occlusion beyond this (it fades in over the last 40 percent). */
export const AO_MAX_DIST = 70;
/**
 * The range check, as fractions of the radius: an occluder whose depth differs from the shaded point's by more than
 * AO_RANGE_FADE[1] x radius counts for nothing, fading in below AO_RANGE_FADE[0] x radius. It used to be
 * `smoothstep( 0, 1, radius / |dz| )`, which still gave an occluder 1.5 m in front of the point a weight of about
 * 0.7: the player's body then darkened the ground and wall behind it on screen in a soft halo that moved with the
 * camera (the owner's "shadow following in front of the player", 2026-12-01, indoors and out). Contact occlusion
 * (feet on the floor, the floor-wall crease) is within the radius and keeps its full weight.
 */
export const AO_RANGE_FADE = [0.5, 1.0] as const;

/** TS reference of the range check (the GLSL `range`): the weight of an occluder `dz` metres in depth from the point. */
export function aoRangeWeight(radius: number, dz: number): number {
  const a = AO_RANGE_FADE[0] * radius, b = AO_RANGE_FADE[1] * radius;
  const t = Math.min(1, Math.max(0, (Math.abs(dz) - a) / (b - a)));
  return 1 - t * t * (3 - 2 * t);
}

/** A number as a GLSL float literal (always with a decimal point). */
export const glslFloat = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** The AO and blur targets' size for a frame of this size: half, never below one pixel. */
export function aoHalfSize(width: number, height: number): { width: number; height: number } {
  return { width: Math.max(1, width >> 1), height: Math.max(1, height >> 1) };
}

const VERT = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }';

export const SSAO_FRAG = `
precision highp float;
uniform sampler2D dwAoDepth;
uniform mat4 dwAoProjInv;
uniform mat4 dwAoProj;
uniform vec2 dwAoTexel;
uniform float dwAoRadius;
uniform float dwAoMaxDist;
varying vec2 vUv;
vec3 viewPos( vec2 uv ) {
	float d = texture2D( dwAoDepth, uv ).r;
	vec4 ndc = vec4( uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0 );
	vec4 v = dwAoProjInv * ndc;
	return v.xyz / v.w;
}
float hash( vec2 p ) { return fract( sin( dot( p, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 ); }
void main() {
	float d = texture2D( dwAoDepth, vUv ).r;
	if ( d >= 1.0 ) { gl_FragColor = vec4( 1.0 ); return; }
	vec3 p = viewPos( vUv );
	float dist = -p.z;
	if ( dist > dwAoMaxDist ) { gl_FragColor = vec4( 1.0 ); return; }
	vec3 px = viewPos( vUv + vec2( dwAoTexel.x, 0.0 ) ) - p;
	vec3 nx = p - viewPos( vUv - vec2( dwAoTexel.x, 0.0 ) );
	vec3 py = viewPos( vUv + vec2( 0.0, dwAoTexel.y ) ) - p;
	vec3 ny = p - viewPos( vUv - vec2( 0.0, dwAoTexel.y ) );
	vec3 dx = abs( px.z ) < abs( nx.z ) ? px : nx;
	vec3 dy = abs( py.z ) < abs( ny.z ) ? py : ny;
	vec3 n = normalize( cross( dx, dy ) );
	if ( dot( n, p ) > 0.0 ) n = -n; // face the camera
	float r = dwAoRadius;
	float occ = 0.0;
	float a0 = hash( vUv * 1000.0 ) * 6.2831853;
	const int N = 12;
	for ( int i = 0; i < N; i ++ ) {
		float fi = float( i ) + 0.5;
		float a = a0 + fi * 2.39996323;
		float rr = sqrt( fi / float( N ) );
		float h = sqrt( max( 0.0, 1.0 - rr * rr ) );
		vec3 t = normalize( abs( n.y ) < 0.99 ? cross( n, vec3( 0.0, 1.0, 0.0 ) ) : cross( n, vec3( 1.0, 0.0, 0.0 ) ) );
		vec3 b = cross( n, t );
		vec3 s = p + ( t * cos( a ) * rr + b * sin( a ) * rr + n * h ) * r;
		vec4 c = dwAoProj * vec4( s, 1.0 );
		vec2 suv = c.xy / c.w * 0.5 + 0.5;
		if ( suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0 ) continue;
		float sz = viewPos( suv ).z;
		float range = 1.0 - smoothstep( ${glslFloat(AO_RANGE_FADE[0])} * r, ${glslFloat(AO_RANGE_FADE[1])} * r, abs( p.z - sz ) );
		occ += ( sz >= s.z + 0.03 ? 1.0 : 0.0 ) * range;
	}
	float ao = 1.0 - occ / float( N );
	ao = mix( ao, 1.0, smoothstep( dwAoMaxDist * 0.6, dwAoMaxDist, dist ) );
	gl_FragColor = vec4( ao, ao, ao, 1.0 );
}`;

export const BLUR_FRAG = `
precision highp float;
uniform sampler2D dwAoTex;
uniform vec2 dwAoTexel;
varying vec2 vUv;
void main() {
	float s = 0.0;
	for ( int x = -2; x <= 2; x ++ ) for ( int y = -2; y <= 2; y ++ ) s += texture2D( dwAoTex, vUv + vec2( float( x ), float( y ) ) * dwAoTexel ).r;
	gl_FragColor = vec4( vec3( s / 25.0 ), 1.0 );
}`;

export const APPLY_AO_FRAG = `
precision highp float;
uniform sampler2D dwAoColor;
uniform sampler2D dwAoTex;
uniform float dwAoStrength;
varying vec2 vUv;
void main() {
	vec4 c = texture2D( dwAoColor, vUv );
	float ao = mix( 1.0, texture2D( dwAoTex, vUv ).r, dwAoStrength );
	gl_FragColor = vec4( c.rgb * ao, c.a );
}`;

interface Draw { readonly quad: FullScreenQuad; readonly uniforms: Record<string, THREE.IUniform> }

function draw(frag: string, uniforms: Record<string, THREE.IUniform>): Draw {
  const material = new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: frag, uniforms, depthTest: false, depthWrite: false });
  return { quad: new FullScreenQuad(material), uniforms };
}

export interface AoPass extends GfxPass {
  /** The AO and blur targets (half size), or null while none is allocated. */
  readonly targets: { readonly ao: THREE.WebGLRenderTarget; readonly blur: THREE.WebGLRenderTarget } | null;
}

export function createAoPass(): AoPass {
  const ssao = draw(SSAO_FRAG, {
    dwAoDepth: { value: null }, dwAoProjInv: { value: new THREE.Matrix4() }, dwAoProj: { value: new THREE.Matrix4() },
    dwAoTexel: { value: new THREE.Vector2() }, dwAoRadius: { value: AO_RADIUS }, dwAoMaxDist: { value: AO_MAX_DIST },
  });
  const blur = draw(BLUR_FRAG, { dwAoTex: { value: null }, dwAoTexel: { value: new THREE.Vector2() } });
  const apply = draw(APPLY_AO_FRAG, { dwAoColor: { value: null }, dwAoTex: { value: null }, dwAoStrength: { value: AO_STRENGTH } });
  let targets: { ao: THREE.WebGLRenderTarget; blur: THREE.WebGLRenderTarget } | null = null;
  // Whether the pass was enabled the last time the pipeline asked (it asks every frame, before it calls `resize`).
  let wanted = false;

  const free = (): void => {
    targets?.ao.dispose();
    targets?.blur.dispose();
    targets = null;
  };
  const alloc = (width: number, height: number): NonNullable<typeof targets> => {
    const half = aoHalfSize(width, height);
    if (targets && targets.ao.width === half.width && targets.ao.height === half.height) return targets;
    free();
    const make = () => new THREE.WebGLRenderTarget(half.width, half.height, { type: THREE.UnsignedByteType, depthBuffer: false });
    targets = { ao: make(), blur: make() };
    return targets;
  };

  return {
    id: 'ao',
    order: PASS_ORDER.ao,
    hdr: true,
    enabled: (effects) => (wanted = effects.ao),
    get targets() { return targets; },
    // Low never runs this pass, so it never pays for the targets: a pass that is off and holds none stays that way
    // (render allocates on first use); one that holds some follows the size.
    resize(width, height) { if (wanted || targets) alloc(width, height); },
    render(ctx, input, output) {
      const { renderer, sceneTarget, camera } = ctx;
      const t = alloc(ctx.width, ctx.height);
      const su = ssao.uniforms;
      su.dwAoDepth.value = sceneTarget.depthTexture;
      su.dwAoProj.value.copy(camera.projectionMatrix);
      su.dwAoProjInv.value.copy(camera.projectionMatrixInverse);
      su.dwAoTexel.value.set(1 / sceneTarget.width, 1 / sceneTarget.height);
      renderer.setRenderTarget(t.ao);
      ssao.quad.render(renderer);
      const bu = blur.uniforms;
      bu.dwAoTex.value = t.ao.texture;
      bu.dwAoTexel.value.set(1 / t.ao.width, 1 / t.ao.height);
      renderer.setRenderTarget(t.blur);
      blur.quad.render(renderer);
      const au = apply.uniforms;
      au.dwAoColor.value = input;
      au.dwAoTex.value = t.blur.texture;
      au.dwAoStrength.value = AO_STRENGTH;
      renderer.setRenderTarget(output);
      apply.quad.render(renderer);
    },
    dispose: free,
  };
}
