/**
 * The cloud-detail fragment patch (effect `clouds`), applied on top of the retail sky material's own patch
 * (RetailLighting 'sky' plus the sampler bias). Only the cloud map's SAMPLING changes, and only while `dwCloudOn`
 * is 1; at 0 the shader takes the retail line unchanged:
 *
 * 1. Smooth sampling: a cubic B-spline filter built from four bilinear taps (the standard GPU-Gems-2 trick), instead
 *    of plain bilinear, which shows the 256 px cloud texels as diamonds when they are magnified across the sky.
 *    The taps use explicit gradients from the original uv (textureGrad), so the tap offsets never disturb the mip
 *    choice, and the retail mip bias is kept by scaling those gradients by 2^bias.
 * 2. Edge detail: noise sampled at CLOUD_NOISE_FREQ times the cloud uv (plus its own slow drift) erodes the texel
 *    alpha only inside the partial band: alpha' = clamp(a - CLOUD_EROSION * a * (1 - a) * (2 n - CLOUD_EROSION_BIAS)).
 *    a = 0 (clear sky) and a = 1 (dense cloud) are fixed points, so coverage, shapes and colour stay retail.
 * 3. Forward scatter: thin cloud (4 a (1 - a)) toward the sun is brightened by at most CLOUD_SCATTER_GAIN, a tight
 *    lobe (cos^CLOUD_SCATTER_POWER of the angle to the sun), faded out as the sun sets.
 *
 * `dwCloudProbe` (gfx-ab `fx:clouds-probe`) paints every fragment this patch shades flat magenta, keeping its alpha,
 * so a capture proves the patched program reaches the frame.
 */

/** Noise frequency relative to the cloud uv. */
export const CLOUD_NOISE_FREQ = 8;
/** Erosion strength (alpha units per unit of a (1 - a) (2 n - bias)). */
export const CLOUD_EROSION = 0.8;
/**
 * Noise level (of 2 n, 0..2) above which the partial band thins and below which it thickens. Twice the noise
 * texture's mean (0.487, measured from buildCloudNoise), so the erosion moves alpha both ways and the average
 * coverage stays retail; a lower bias thinned every cloud (live gfx-ab run clouds-1, 2026-12-02, bias 0.75).
 */
export const CLOUD_EROSION_BIAS = 0.97;
/** Largest forward-scatter brightening (fraction of the lit colour). */
export const CLOUD_SCATTER_GAIN = 0.12;
/** Exponent of the scatter lobe (cos of the angle between the view ray and the sun). */
export const CLOUD_SCATTER_POWER = 12;

/** JS mirror of the shader's erosion (tests pin the fixed points with it). */
export function erodeAlpha(a: number, n: number): number {
  const e = a - CLOUD_EROSION * a * (1 - a) * (2 * n - CLOUD_EROSION_BIAS);
  return Math.min(1, Math.max(0, e));
}

/** JS mirror of the cubic B-spline weights the shader uses (they sum to 1 for every f in [0, 1]). */
export function bsplineWeights(f: number): [number, number, number, number] {
  const f2 = f * f, f3 = f2 * f;
  return [
    (-f3 + 3 * f2 - 3 * f + 1) / 6,
    (3 * f3 - 6 * f2 + 4) / 6,
    (-3 * f3 + 3 * f2 + 3 * f + 1) / 6,
    f3 / 6,
  ];
}

export const CLOUD_PATCH_MARK = 'uniform float dwCloudOn;';

const glslFloat = (n: number): string => (Number.isInteger(n) ? `${n}.0` : String(n));

/**
 * GLSL of a cubic B-spline sampler, `vec4 <name>( sampler2D tex, vec2 uv )`, built from four bilinear taps (the standard
 * GPU-Gems-2 trick). `texel` names a vec4 uniform (1 / w, 1 / h, w, h). The taps use explicit gradients from the
 * original uv (textureGrad), so the offsets never disturb the mip choice; `biased` keeps the retail acMipBias by
 * scaling those gradients by 2^bias. Shared by cloud detail and the sky detail dome (skydetail/shader.ts).
 */
export function bicubicGlsl(name: string, texel: string, biased: boolean): string {
  return `vec4 ${name}( sampler2D tex, vec2 uv ) {
	vec2 gx = dFdx( uv ) * ${biased ? 'exp2( acMipBias )' : '1.0'};
	vec2 gy = dFdy( uv ) * ${biased ? 'exp2( acMipBias )' : '1.0'};
	vec2 st = uv * ${texel}.zw - 0.5;
	vec2 i = floor( st );
	vec2 f = st - i;
	vec2 f2 = f * f;
	vec2 f3 = f2 * f;
	vec2 w0 = ( -f3 + 3.0 * f2 - 3.0 * f + 1.0 ) / 6.0;
	vec2 w1 = ( 3.0 * f3 - 6.0 * f2 + 4.0 ) / 6.0;
	vec2 w2 = ( -3.0 * f3 + 3.0 * f2 + 3.0 * f + 1.0 ) / 6.0;
	vec2 w3 = f3 / 6.0;
	vec2 g0 = w0 + w1;
	vec2 g1 = w2 + w3;
	vec2 p0 = ( i - 0.5 + w1 / g0 ) * ${texel}.xy;
	vec2 p1 = ( i + 1.5 + w3 / g1 ) * ${texel}.xy;
	vec4 t00 = textureGrad( tex, vec2( p0.x, p0.y ), gx, gy );
	vec4 t10 = textureGrad( tex, vec2( p1.x, p0.y ), gx, gy );
	vec4 t01 = textureGrad( tex, vec2( p0.x, p1.y ), gx, gy );
	vec4 t11 = textureGrad( tex, vec2( p1.x, p1.y ), gx, gy );
	return g0.y * ( g0.x * t00 + g1.x * t10 ) + g1.y * ( g0.x * t01 + g1.x * t11 );
}
`;
}

/** The uniforms and helpers the patch adds before main(). `biased`: the retail acMipBias uniform is present. */
function header(biased: boolean): string {
  return `${CLOUD_PATCH_MARK}
uniform float dwCloudProbe;
uniform vec4 dwCloudTexel;
uniform sampler2D dwCloudNoise;
uniform vec2 dwCloudDrift;
uniform vec3 dwCloudSunDir;
uniform float dwCloudSun;
${bicubicGlsl('dwCloudBicubic', 'dwCloudTexel', biased)}float dwCloudErode( float a, float n ) {
	return clamp( a - ${glslFloat(CLOUD_EROSION)} * a * ( 1.0 - a ) * ( 2.0 * n - ${glslFloat(CLOUD_EROSION_BIAS)} ), 0.0, 1.0 );
}
`;
}

const SAMPLE_RE = /vec4 sampledDiffuseColor = texture2D\( map, vMapUv(, acMipBias)? \);/;
const MULTIPLY = 'diffuseColor *= sampledDiffuseColor;';
const OPAQUE = '#include <opaque_fragment>';
const MAIN = 'void main() {';

/**
 * Patch a retail sky Lambert fragment shader (after RetailLighting's onBeforeCompile). Throws when an anchor is
 * missing, so a three.js upgrade that moves them fails loudly instead of silently drawing retail.
 */
export function patchCloudFragment(fs: string): string {
  if (fs.includes(CLOUD_PATCH_MARK)) return fs;
  const m = SAMPLE_RE.exec(fs);
  if (!m) throw new Error('clouds: no map sample anchor in the fragment shader');
  if (!fs.includes(MULTIPLY)) throw new Error('clouds: no diffuse multiply anchor');
  if (!fs.includes(OPAQUE)) throw new Error('clouds: no opaque_fragment anchor');
  if (!fs.includes(MAIN)) throw new Error('clouds: no main()');
  const biased = m[1] !== undefined;
  const sample = `vec4 sampledDiffuseColor;
	float dwCloudThin = 0.0;
	if ( dwCloudOn > 0.5 ) {
		sampledDiffuseColor = dwCloudBicubic( map, vMapUv );
		float dwN = texture2D( dwCloudNoise, vMapUv * ${glslFloat(CLOUD_NOISE_FREQ)} + dwCloudDrift ).r;
		sampledDiffuseColor.a = dwCloudErode( sampledDiffuseColor.a, dwN );
		dwCloudThin = 4.0 * sampledDiffuseColor.a * ( 1.0 - sampledDiffuseColor.a );
	} else {
		sampledDiffuseColor = ${m[0].replace('vec4 sampledDiffuseColor = ', '').replace(/;$/, '')};
	}`;
  const scatter = `${MULTIPLY}
	if ( dwCloudOn > 0.5 ) {
		float dwMu = max( dot( normalize( - vViewPosition ), dwCloudSunDir ), 0.0 );
		diffuseColor.rgb *= 1.0 + ${glslFloat(CLOUD_SCATTER_GAIN)} * dwCloudSun * dwCloudThin * pow( dwMu, ${glslFloat(CLOUD_SCATTER_POWER)} );
	}`;
  const probe = `${OPAQUE}
	if ( dwCloudOn > 0.5 && dwCloudProbe > 0.5 ) gl_FragColor.rgb = vec3( 1.0, 0.0, 1.0 );`;
  const mainAt = fs.indexOf(MAIN);
  const withHeader = fs.slice(0, mainAt) + header(biased) + fs.slice(mainAt);
  return withHeader.replace(SAMPLE_RE, sample).replace(MULTIPLY, scatter).replace(OPAQUE, probe);
}
