/**
 * gfx-ab expectation tables (Enhanced Graphics Wave B): which captures must match, which must differ.
 * Each phase owns one table file (look.ts, post.ts, lights.ts); base.ts holds the rows every scene gets;
 * index.ts combines them. Pure data, no browser: tools/gfx-ab.ts consumes it.
 */
import type { GfxEffects, GfxPreset } from '../../../packages/renderer/src/dreamweave/gfx/contract.ts';
import type { SceneDef } from '../gfx-ab-lib.ts';

export type GfxEffectName = keyof GfxEffects;

/**
 * What one capture renders. A preset sets the preset and exactly its effects; `fx:<effect>` sets the 'high'
 * preset with only that effect on; `fx:none` sets 'high' with every effect off. Every variant sets the full
 * flag vector (overrides cannot be cleared) with persist: false. `fx:raw` is `fx:none` with the shader scaffold's raw-light
 * branch forced on (debug handle `__ac.gfxDebug`): the raw path with no step contributing must still equal Classic.
 * `fx:lights-static` is `fx:lights` with weapon lights off (`__ac.gfxDebug.weaponLights`): the outdoor static lamps alone.
 * Debug switches go through `__ac.gfxDebug.set(name, on)`. `fx:direct` is `fx:none` with `forceDirect`: the direct-light share compiled
 * and on, no step contributing (it must equal Classic). `fx:shadows-opaque` is `fx:shadows` with `shadowAlphaCasters` off.
 * `fx:sky-probe` is `fx:sky` with `veilProbe` on: the Veil's sky sphere draws flat magenta, so a row against `fx:sky` proves the
 * Veil's own output reaches the frame (a hidden retail dome alone changes the frame too, and fools a row against Classic).
 * `fx:sky-probe-stars` is `fx:sky` with `veilProbeStars` on: every star fragment draws flat magenta (the stars reach the frame).
 * `fx:foliage+foliageAA=0` is `fx:foliage` with the cut-out edges' switch off (it must equal Classic); `+foliageAABlend=1` keeps the
 * retail blend under alpha-to-coverage; `+foliageAACentered=0` uses three's ramp (it starts at the ref) instead of the centred one;
 * `+foliageAAMips=0` keeps the box-filtered mips instead of the coverage-preserving ones.
 * `fx:clouds-probe` is `fx:clouds` with `cloudsProbe` on: every fragment of a patched cloud layer draws flat magenta (the patch reaches the frame).
 * `fx:skydetail-probe` is `fx:skydetail` with `skydetailProbe` on: every fragment of the patched day dome and moon discs draws flat magenta.
 * `fx:water-probe` is `fx:water` with `waterProbe` on: every fragment of a patched water material draws flat magenta.
 * `fx:high-shed` is High chosen and then shed one step: the ACTIVE preset is Medium while High's programs are compiled (chosen effects stay High's).
 */
export type GfxVariant = GfxPreset | `fx:${GfxEffectName}` | 'fx:none' | 'fx:raw' | 'fx:direct' | 'fx:lights-static' | 'fx:shadows-opaque' | 'fx:sky-probe' | 'fx:sky-probe-stars' | 'fx:clouds-probe' | 'fx:skydetail-probe' | 'fx:water-probe' | 'fx:high-shed';

/**
 * A capture: a variant, a variant with debug switches moved (`high+bloomInputCap=0`; the names are
 * DEBUG_DEFAULTS keys in tools/lib/gfx-ab-lib.ts), or Classic captured again after every other variant of the scene ran.
 */
export type GfxCapture = GfxVariant | `${GfxVariant}+${string}` | 'classic@end';

export type GfxExpectation = 'identical' | 'differs' | 'any';

/** All scenes ('*') or one scene by name. */
export type GfxSceneSel = '*' | string;

export interface GfxExpectRow {
  scene: GfxSceneSel;
  /** Default 'classic'. */
  a?: GfxCapture;
  b: GfxCapture;
  expect: GfxExpectation;
  /** For 'differs': the least percent of pixels over the tolerance that counts as different. */
  minPctOver?: number;
  /** Why the row holds (shown in the report). */
  note?: string;
}

export interface GfxExpectTable {
  /** The table's owner, for reports: 'base', 'look', 'post', 'lights'. */
  id: string;
  rows: readonly GfxExpectRow[];
  /** Scenes this table adds to the run (beyond gfx-ab-lib's SCENES). */
  scenes?: readonly SceneDef[];
}
