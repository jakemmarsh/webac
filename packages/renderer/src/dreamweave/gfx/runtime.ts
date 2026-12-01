/**
 * Enhanced Graphics (Wave B seam): what a phase's installer gets. Each phase registers its shader steps,
 * post passes, composite stages and frame hooks through this, and follows the effects in force through
 * `onEffects`; it never touches install.ts, the controller or main.ts.
 */
import { NO_EFFECTS, type GfxEffects } from './contract.js';
import type { GfxWorldEnv } from './env.js';
import type { GfxPipeline } from './GfxPipeline.js';
import type { RetailShaderRegistry } from './shaderRegistry.js';

export interface GfxRuntime {
  readonly pipeline: Pick<GfxPipeline, 'addPass' | 'addFrameHook' | 'addCompositeStage'>;
  readonly shader: Pick<RetailShaderRegistry, 'add'>;
  readonly env: () => GfxWorldEnv;
  /**
   * Called synchronously whenever the effects in force change: the active preset's effects while Enhanced
   * is attached, NO_EFFECTS on the way back to Classic and on uninstall. Undo every side effect on
   * NO_EFFECTS. A listener added during install hears the initial state. Returns the unsubscribe.
   */
  onEffects(fn: (e: Readonly<GfxEffects>, env: GfxWorldEnv) => void): () => void;
}

export type GfxFeatureInstaller = (rt: GfxRuntime) => void;

const EFFECT_KEYS = Object.keys(NO_EFFECTS) as Array<keyof GfxEffects>;

/** Same flags (the controller hands out a fresh object per change). */
export function sameEffects(a: Readonly<GfxEffects>, b: Readonly<GfxEffects>): boolean {
  return EFFECT_KEYS.every((k) => a[k] === b[k]);
}

/**
 * One controller subscription fanned out to every feature: emits only when the flags actually change,
 * starting from NO_EFFECTS (so Classic at install emits nothing). Every listener runs even if one throws;
 * the first error is rethrown afterwards.
 */
export class GfxEffectsFanout {
  private readonly listeners = new Set<(e: Readonly<GfxEffects>, env: GfxWorldEnv) => void>();
  private last: Readonly<GfxEffects> = NO_EFFECTS;

  constructor(private readonly env: () => GfxWorldEnv) {}

  /** The effects last emitted. */
  get current(): Readonly<GfxEffects> { return this.last; }

  subscribe(fn: (e: Readonly<GfxEffects>, env: GfxWorldEnv) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  emit(e: Readonly<GfxEffects>): void {
    if (sameEffects(e, this.last)) return;
    this.last = Object.freeze({ ...e });
    const env = this.env();
    let first: unknown = null;
    for (const fn of [...this.listeners]) {
      try { fn(this.last, env); } catch (err) { console.error('[gfx] effects listener failed', err); first ??= err; }
    }
    if (first !== null) throw first;
  }
}
