/**
 * Enhanced Graphics (Wave B seam): what a phase's installer gets. Each phase registers its shader steps,
 * post passes, composite stages and frame hooks through this, and follows the effects in force through
 * `onEffects`; it never touches install.ts, the controller or main.ts.
 */
import { NO_EFFECTS, type GfxEffects } from './contract.js';
import type { GfxWorldEnv } from './env.js';
import type { GfxPipeline } from './GfxPipeline.js';
import type { RetailShaderRegistry } from './shaderRegistry.js';

/** What a phase may do with the retail shader scaffold. */
export interface GfxRuntimeShader extends Pick<RetailShaderRegistry, 'add'> {
  /**
   * Run `fn` with the scaffold uniforms at SCAFFOLD_DEFAULTS (the retail light line: no raw branch, retail's
   * ceiling, no direct share), then put back exactly the values they had, also when `fn` throws. For an extra
   * render inside a frame hook (the water mirror) that must not inherit the main camera's lighting state.
   * Returns what `fn` returns.
   */
  retailOnly<T>(fn: () => T): T;
}

/** An effects listener: the effects in force, the world env, and the CHOSEN preset's effects (GfxState.chosenEffects). */
export type GfxEffectsListener = (e: Readonly<GfxEffects>, env: GfxWorldEnv, chosen: Readonly<GfxEffects>) => void;

export interface GfxRuntime {
  readonly pipeline: Pick<GfxPipeline, 'addPass' | 'addFrameHook' | 'addCompositeStage'>;
  readonly shader: GfxRuntimeShader;
  readonly env: () => GfxWorldEnv;
  /**
   * Called synchronously whenever the effects in force OR the chosen effects change: `e` is the active preset's
   * effects while Enhanced is attached and NO_EFFECTS on the way back to Classic and on uninstall; `chosen` is the
   * chosen preset's effects (GfxState.chosenEffects; a shed leaves it as it is), NO_EFFECTS whenever `e` is.
   * A feature that compiles by the chosen preset (water) patches by `chosen` and drives uniforms by `e`, so a shed
   * never recompiles. Undo every side effect on NO_EFFECTS. A listener added during install hears the initial
   * state. Listeners that ignore the third argument behave as before, except that they may now also hear a
   * repeat of the same `e` when only `chosen` changed. Returns the unsubscribe.
   */
  onEffects(fn: GfxEffectsListener): () => void;
  /**
   * A named debug switch (`__ac.gfxDebug.set(name, on)`, debug pages and gfx-ab only), so a phase exposes its
   * switches without editing install.ts. Throws on a bad or duplicate name. Returns the removal.
   */
  debugSwitch(name: string, fn: (on: boolean) => void): () => void;
  /** A named debug report (`__ac.gfxDebug.info()[name]`). Throws on a bad or duplicate name. Returns the removal. */
  debugInfo(name: string, fn: () => unknown): () => void;
}

export type GfxFeatureInstaller = (rt: GfxRuntime) => void;

const EFFECT_KEYS = Object.keys(NO_EFFECTS) as Array<keyof GfxEffects>;

/** Same flags (the controller hands out a fresh object per change). */
export function sameEffects(a: Readonly<GfxEffects>, b: Readonly<GfxEffects>): boolean {
  return EFFECT_KEYS.every((k) => a[k] === b[k]);
}

/**
 * One controller subscription fanned out to every feature: emits only when the flags in force or the chosen
 * flags actually change, starting from NO_EFFECTS for both (so Classic at install emits nothing). Every
 * listener runs even if one throws; the first error is rethrown afterwards.
 */
export class GfxEffectsFanout {
  private readonly listeners = new Set<GfxEffectsListener>();
  private last: Readonly<GfxEffects> = NO_EFFECTS;
  private lastChosen: Readonly<GfxEffects> = NO_EFFECTS;

  constructor(private readonly env: () => GfxWorldEnv) {}

  /** The effects in force last emitted. */
  get current(): Readonly<GfxEffects> { return this.last; }

  /** The chosen effects last emitted. */
  get currentChosen(): Readonly<GfxEffects> { return this.lastChosen; }

  subscribe(fn: GfxEffectsListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** `chosen` defaults to `e` (the detach path emits NO_EFFECTS for both). */
  emit(e: Readonly<GfxEffects>, chosen: Readonly<GfxEffects> = e): void {
    if (sameEffects(e, this.last) && sameEffects(chosen, this.lastChosen)) return;
    this.last = Object.freeze({ ...e });
    this.lastChosen = Object.freeze({ ...chosen });
    const env = this.env();
    let first: unknown = null;
    for (const fn of [...this.listeners]) {
      try { fn(this.last, env, this.lastChosen); } catch (err) { console.error('[gfx] effects listener failed', err); first ??= err; }
    }
    if (first !== null) throw first;
  }
}

/** Debug switch and report names: a lower-case letter, then letters or digits (camelCase), at most 32. */
export const GFX_DEBUG_NAME_PATTERN = /^[a-z][A-Za-z0-9]{0,31}$/;

/** The named debug switches and reports behind `__ac.gfxDebug.set` / `.info` (install.ts owns one). */
export class GfxDebugRegistry {
  private readonly switches = new Map<string, (on: boolean) => void>();
  private readonly infos = new Map<string, () => unknown>();

  private static check(kind: string, name: string, taken: Map<string, unknown>): void {
    if (!GFX_DEBUG_NAME_PATTERN.test(name)) throw new Error(`gfx debug: bad ${kind} name '${name}'`);
    if (taken.has(name)) throw new Error(`gfx debug: duplicate ${kind} '${name}'`);
  }

  addSwitch(name: string, fn: (on: boolean) => void): () => void {
    GfxDebugRegistry.check('switch', name, this.switches);
    this.switches.set(name, fn);
    return () => { if (this.switches.get(name) === fn) this.switches.delete(name); };
  }

  addInfo(name: string, fn: () => unknown): () => void {
    GfxDebugRegistry.check('info', name, this.infos);
    this.infos.set(name, fn);
    return () => { if (this.infos.get(name) === fn) this.infos.delete(name); };
  }

  /** Registered switch names, sorted. */
  get switchNames(): string[] { return [...this.switches.keys()].sort(); }

  /** Apply a switch: true when `name` is registered (and was applied), false for an unknown name (never throws for one). */
  set(name: string, on: boolean): boolean {
    const fn = this.switches.get(name);
    if (!fn) return false;
    fn(on === true);
    return true;
  }

  /** Every report by name; a throwing report reads as `{ error: message }`. */
  info(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [name, fn] of this.infos) {
      try { out[name] = fn(); } catch (err) { out[name] = { error: err instanceof Error ? err.message : String(err) }; }
    }
    return out;
  }
}
