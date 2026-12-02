/**
 * The sky-detail fragment patch (effect `skydetail`), applied on top of the retail sky material's own patch
 * (RetailLighting 'sky' plus the sampler bias):
 *
 * - dome (the base sky box): while `dwSkyOn` is 1 the map is sampled through a cubic B-spline filter (the same
 *   four-tap sampler cloud detail uses, clouds/shader.ts bicubicGlsl) instead of plain bilinear, which shows the
 *   magnified 64 / 128 px gradient texels as steps. The textures, and so the colours, stay retail. At 0 the shader
 *   takes the retail sampling line unchanged. (The output dither is three's own `material.dithering`, set by the
 *   installer, not this patch.)
 * - disc (a moon disc): no sampling change; the baked texture is swapped in as the material's map.
 *
 * `dwSkyProbe` (gfx-ab `fx:skydetail-probe`) paints every fragment this patch shades flat magenta, keeping its alpha,
 * so a capture proves the patched programs reach the frame.
 */
import { bicubicGlsl } from '../clouds/shader.js';

export const SKY_PATCH_MARK = 'uniform float dwSkyOn;';

const SAMPLE_RE = /vec4 sampledDiffuseColor = texture2D\( map, vMapUv(, acMipBias)? \);/;
const OPAQUE = '#include <opaque_fragment>';
const MAIN = 'void main() {';

export type SkyPatchKind = 'dome' | 'disc';

/**
 * Patch a retail sky Lambert fragment shader (after RetailLighting's onBeforeCompile). Throws when an anchor is
 * missing, so a three.js upgrade that moves them fails loudly instead of silently drawing retail.
 */
export function patchSkyFragment(fs: string, kind: SkyPatchKind): string {
  if (fs.includes(SKY_PATCH_MARK)) return fs;
  if (!fs.includes(OPAQUE)) throw new Error('skydetail: no opaque_fragment anchor');
  const mainAt = fs.indexOf(MAIN);
  if (mainAt < 0) throw new Error('skydetail: no main()');
  let out = fs;
  let helpers = '';
  if (kind === 'dome') {
    const m = SAMPLE_RE.exec(fs);
    if (!m) throw new Error('skydetail: no map sample anchor in the fragment shader');
    helpers = `uniform vec4 dwSkyTexel;\n${bicubicGlsl('dwSkyBicubic', 'dwSkyTexel', m[1] !== undefined)}`;
    const retail = m[0].replace('vec4 sampledDiffuseColor = ', '').replace(/;$/, '');
    out = out.replace(SAMPLE_RE, `vec4 sampledDiffuseColor;
	if ( dwSkyOn > 0.5 ) {
		sampledDiffuseColor = dwSkyBicubic( map, vMapUv );
	} else {
		sampledDiffuseColor = ${retail};
	}`);
  }
  out = out.replace(OPAQUE, `${OPAQUE}
	if ( dwSkyOn > 0.5 && dwSkyProbe > 0.5 ) gl_FragColor.rgb = vec3( 1.0, 0.0, 1.0 );`);
  const at = out.indexOf(MAIN);
  return `${out.slice(0, at)}${SKY_PATCH_MARK}\nuniform float dwSkyProbe;\n${helpers}${out.slice(at)}`;
}
