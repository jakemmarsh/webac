/**
 * Enhanced Graphics: antialiased cut-out edges (effect `foliage`), the coverage ramp centred on the cut-out ref.
 *
 * three's ALPHA_TO_COVERAGE alpha test is `a = smoothstep( ref, ref + fwidth( a ), a )`: the ramp STARTS at the ref,
 * so a texel exactly at the ref covers nothing and every edge moves inward by about half a pixel (a GPU capture of
 * Holtburg's trees: 37.7% tree coverage in Classic, 32.9% on High). The centred ramp is
 * `a = clamp( ( a - ref ) / max( fwidth( a ), 1e-4 ) + 0.5, 0.0, 1.0 )`: half coverage at the ref, so the antialiased
 * edge sits where the hard test puts it. The `discard` at a == 0 stays.
 *
 * How it is scoped: three's `alphatest_fragment` chunk is patched ONCE (installCenteredRamp) so that inside its own
 * `#ifdef ALPHA_TO_COVERAGE` branch the centred line replaces three's line only under `#ifdef DW_A2C_CENTERED`.
 * Every other program (no alpha-to-coverage, or alpha-to-coverage without the define) preprocesses to three's lines
 * (the source text differs; the live lines after the preprocessor do not), so Classic and the shadow depth
 * materials (three's own MeshDepthMaterial, which never carries the define or alphaToCoverage) keep the hard retail
 * cut-out. The define is a per-material `defines` entry that only the
 * foliage sync sets, only on a material it gave alpha-to-coverage (applyCutoutA2c), and it is part of three's
 * program cache key, so switching it (debug switch `foliageAACentered`) picks the other program variant.
 *
 * If three's chunk no longer carries the line this patches (a three.js upgrade), nothing is patched and the effect
 * keeps three's ramp; the foliage report says so (`centeredRamp: false`).
 */
import * as THREE from 'three';

/** The `defines` key that selects the centred ramp (on effect-owned materials only). */
export const A2C_CENTERED_DEFINE = 'DW_A2C_CENTERED';

/** three r186's ALPHA_TO_COVERAGE line in `alphatest_fragment`. */
export const THREE_A2C_RAMP = 'diffuseColor.a = smoothstep( alphaTest, alphaTest + fwidth( diffuseColor.a ), diffuseColor.a );';

/** The centred ramp. */
export const CENTERED_A2C_RAMP = 'diffuseColor.a = clamp( ( diffuseColor.a - alphaTest ) / max( fwidth( diffuseColor.a ), 1e-4 ) + 0.5, 0.0, 1.0 );';

const PATCHED_MARK = `#ifdef ${A2C_CENTERED_DEFINE}`;

/** The chunk with three's ramp line wrapped in the define switch; null when the line is not there (left unpatched). */
export function patchAlphaTestChunk(chunk: string): string | null {
  if (chunk.includes(PATCHED_MARK)) return chunk;
  const at = chunk.indexOf(THREE_A2C_RAMP);
  if (at < 0 || chunk.indexOf(THREE_A2C_RAMP, at + 1) >= 0) return null;
  return chunk.replace(THREE_A2C_RAMP, `${PATCHED_MARK}\n\t${CENTERED_A2C_RAMP}\n\t#else\n\t${THREE_A2C_RAMP}\n\t#endif`);
}

/** Patch three's alphatest chunk in place (idempotent). Returns whether the centred ramp is available. */
export function installCenteredRamp(chunks: Record<string, string> = THREE.ShaderChunk as unknown as Record<string, string>): boolean {
  const next = patchAlphaTestChunk(chunks.alphatest_fragment ?? '');
  if (next === null) return false;
  if (next !== chunks.alphatest_fragment) chunks.alphatest_fragment = next;
  return true;
}

/** Whether the live chunk carries the switch. */
export function centeredRampInstalled(chunks: Record<string, string> = THREE.ShaderChunk as unknown as Record<string, string>): boolean {
  return (chunks.alphatest_fragment ?? '').includes(PATCHED_MARK);
}

type WithDefines = THREE.Material & { defines?: Record<string, unknown> };

/** Whether `m` carries the centred-ramp define. */
export function hasCenteredDefine(m: THREE.Material): boolean {
  return (m as WithDefines).defines?.[A2C_CENTERED_DEFINE] !== undefined;
}

/**
 * Add or remove the define (copy-on-write: a `defines` object may be shared with a material this was copied from).
 * Bumps the version when it changes. Returns whether it changed.
 */
export function setCenteredDefine(m: THREE.Material, on: boolean): boolean {
  if (hasCenteredDefine(m) === on) return false;
  const w = m as WithDefines;
  if (on) {
    w.defines = { ...w.defines, [A2C_CENTERED_DEFINE]: '' };
  } else {
    const rest = { ...w.defines };
    delete rest[A2C_CENTERED_DEFINE];
    w.defines = Object.keys(rest).length > 0 ? rest : undefined;
  }
  m.needsUpdate = true;
  return true;
}
