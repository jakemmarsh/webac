/**
 * DreamWeave front door preview: what the paper doll shows, and when. No
 * WebGL here (the kit hands `show` a built group); tests drive it directly.
 *
 *  - Every setAppearance / setLook is a request: its files are fetched first,
 *    then the figure is built synchronously over the resident DAT and handed
 *    to `show`. The last complete figure stays up while a request is in
 *    flight. Only the latest request is ever shown (an older one finishing
 *    late is dropped).
 *  - Status: 'loading' once a request has been in flight SPINNER_DELAY_MS
 *    (so a warm click never flashes a spinner), 'ready' when its figure is up,
 *    'partial' when a look's pieces were not all in the set (the base figure
 *    shows through), 'unavailable' when the request failed (the previous
 *    figure stays).
 *  - A build that still read a non-resident file the index names (a set
 *    coverage hole) fetches those files and builds once more; a second miss
 *    is 'unavailable' for an appearance.
 */
import type * as THREE from 'three';
import type { AppearanceInfo } from '@ac/shared';
import { IntentRest, intentPrefetchAllowed, type IntentTimers } from './intent.js';
import { appearanceSetupId, defaultAppearanceFor, sexObjScale, type BuiltFigure, type CharacterLook, type LookOwner, type PreviewFigures } from './figure.js';

export const SPINNER_DELAY_MS = 150;

export type PreviewStatus =
  | { state: 'loading' }
  | { state: 'ready' }
  | { state: 'partial'; dropped: number }
  | { state: 'unavailable'; reason: string };

export type StatusListener = (s: PreviewStatus) => void;

/** One option the pointer / keyboard rests on: a heritage + sex switch and/or appearance fields. */
export type AppearanceDelta = Partial<AppearanceInfo> & { heritage?: number; gender?: number };

/** A built figure for the view; `setupId` = the Setup it was built on (its DefaultScript plays: effects.ts). */
export interface ShownFigure {
  group: THREE.Group;
  heritage: number;
  kind: 'appearance' | 'look';
  setupId?: number;
  /** The world's ObjScale for this heritage + sex (figure.ts sexObjScale); absent = 1. */
  objScale?: number;
}

/** How one look is drawn. */
export interface LookOptions {
  /** Read the pieces the hosted set lacks from the player's own portal.dat (the select doll, files ready). */
  useLocal?: boolean;
}

export interface ControllerEnv extends IntentTimers {
  intentAllowed(): boolean;
}

const defaultEnv: ControllerEnv = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  intentAllowed: () => intentPrefetchAllowed(),
};

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class PreviewController {
  private gen = 0;
  private readonly listeners = new Set<StatusListener>();
  private readonly intent: IntentRest;
  private current: { heritage: number; gender: number; appearance: AppearanceInfo } | null = null;
  private spinner: unknown = null;
  /** The latest look's local-read give-up (setLook aborts the previous one). */
  private lookAbort: AbortController | null = null;
  /** Set by dispose(): nothing is fetched, built, shown or emitted after it. */
  private disposed = false;
  /** The figure on screen (null before the first complete one). */
  shown: ShownFigure | null = null;
  /** Probe counters. */
  readonly stats = { requests: 0, shown: 0, superseded: 0, rebuilds: 0, intents: 0, released: 0 };

  constructor(
    readonly figures: PreviewFigures,
    private readonly show: (f: ShownFigure) => void,
    private readonly env: ControllerEnv = defaultEnv,
    /** What else the view draws besides the figure (its DefaultScript's emitters: effects.ts liveRoots). */
    private readonly liveExtras: () => Iterable<THREE.Object3D> = () => [],
  ) {
    this.intent = new IntentRest(() => env.intentAllowed(), env);
  }

  onStatus(cb: StatusListener): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  /** The appearance last asked for (the intent delta's base). */
  get appearance(): { heritage: number; gender: number; appearance: AppearanceInfo } | null { return this.current; }

  /** Show the creator's choices. Resolves once the request settled (shown, superseded or failed). */
  async setAppearance(heritage: number, gender: number, appearance: AppearanceInfo): Promise<void> {
    if (this.disposed) return;
    const app = { ...appearance };
    this.current = { heritage, gender, appearance: app };
    const gen = this.begin();
    try {
      await this.figures.prepareAppearance(heritage, gender, app);
      await this.showAppearance(gen, heritage, gender, app, 'appearance');
    } catch (e) {
      this.end(gen, { state: 'unavailable', reason: errText(e) });
    }
  }

  /** Build `app` (its files already resident) and present it, unless a newer request came in. */
  private async showAppearance(gen: number, heritage: number, gender: number, app: AppearanceInfo, kind: ShownFigure['kind']): Promise<void> {
    if (!this.live(gen)) return;
    const built = await this.buildWithRepair(gen, () => this.figures.buildAppearance(heritage, gender, app), heritage, gender);
    if (!this.live(gen) || !built) return;
    if (!built.group) { this.end(gen, { state: 'unavailable', reason: 'no figure for that heritage + sex' }); return; }
    if (built.misses.length) { this.end(gen, { state: 'unavailable', reason: `missing ${built.misses.length} file(s)` }); return; }
    const sex = this.figures.sex(heritage, gender);
    // The setup the figure was built on (an Undead hair style's alternate): its DefaultScript is the one the world plays.
    this.present(gen, { group: built.group, heritage, kind, setupId: sex ? appearanceSetupId(sex, app) : undefined, objScale: sexObjScale(sex) }, { state: 'ready' });
  }

  /**
   * Show a character's summary `look` (contract v1) for its heritage + sex;
   * pieces the set lacks fall back to the base figure ('partial'). A null
   * look (no snapshot recorded yet) draws that heritage + sex's default figure.
   */
  async setLook(look: CharacterLook | null, owner: LookOwner, opts: LookOptions = {}): Promise<void> {
    if (this.disposed) return;
    // A newer request gives up the previous look's local read (a queued one is then skipped).
    this.lookAbort?.abort();
    this.lookAbort = null;
    if (!look) {
      this.current = null;
      // The default figure is the set's own: nothing it reads may come from the player's files.
      this.figures.setShownLocal?.(false);
      const gen = this.begin();
      try {
        await this.figures.fetcher.pack(owner.heritage, owner.gender);
        if (!this.live(gen)) return;
        const sex = this.figures.sex(owner.heritage, owner.gender);
        if (!sex) { this.end(gen, { state: 'unavailable', reason: 'no figure for that heritage + sex' }); return; }
        const app = defaultAppearanceFor(sex);
        await this.figures.prepareAppearance(owner.heritage, owner.gender, app);
        await this.showAppearance(gen, owner.heritage, owner.gender, app, 'look');
      } catch (e) {
        this.end(gen, { state: 'unavailable', reason: errText(e) });
      }
      return;
    }
    this.current = null;
    const gen = this.begin();
    const abort = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this.lookAbort = abort;
    try {
      let prepared = await this.figures.prepareLook(look, owner, opts.useLocal === true, abort?.signal);
      if (!this.live(gen)) return;
      // The held items stand apart from the body (figure.ts attachHeld).
      let held = prepared.held ?? [];
      let built: BuiltFigure | null;
      try {
        const local = !!prepared.local?.length;
        built = await this.buildWithRepair(gen, () => this.figures.buildLook(prepared.look, { local }), owner.heritage, owner.gender);
        if (built && !built.group && local) throw new Error('the look has no buildable setup');
      } catch (e) {
        // A local piece that decodes but does not build (a damaged or other-version file): the hosted figure.
        if (!prepared.local?.length) throw e;
        // A local failure means the hosted figure, held items included (they come only from the player's files).
        held = [];
        prepared = await this.figures.prepareLook(look, owner, false);
        if (!this.live(gen)) return;
        built = await this.buildWithRepair(gen, () => this.figures.buildLook(prepared.look), owner.heritage, owner.gender);
      }
      if (!this.live(gen) || !built) return;
      if (!built.group) { this.end(gen, { state: 'unavailable', reason: 'the look has no buildable setup' }); return; }
      const dropped = prepared.dropped + built.misses.length;
      const objScale = sexObjScale(this.figures.sex(owner.heritage, owner.gender));
      // Best effort, item by item, never a throw and never in `dropped`: an item that does not hang is simply not drawn.
      const attached = held.length && this.figures.attachHeld ? this.figures.attachHeld(built.group, prepared.look.setup, held, objScale).filter((o) => o === 'attached').length : 0;
      // Live (checked above, nothing awaited since): the shown figure's later reads (its DefaultScript) follow its source.
      this.figures.setShownLocal?.(!!prepared.local?.length || attached > 0);
      this.present(gen, { group: built.group, heritage: owner.heritage, kind: 'look', setupId: prepared.look.setup, objScale }, dropped ? { state: 'partial', dropped } : { state: 'ready' });
    } catch (e) {
      this.end(gen, { state: 'unavailable', reason: errText(e) });
    }
  }

  /**
   * The pointer / keyboard rests on an option: after INTENT_REST_MS, fetch
   * that option's pieces (nothing else). `null` = it left. No-op on
   * Save-Data or a slow connection.
   */
  prefetchIntent(delta: AppearanceDelta | null): void {
    if (this.disposed) return;
    if (!delta) { this.intent.leave(); return; }
    this.intent.rest(JSON.stringify(delta), () => {
      if (this.disposed) return;
      this.stats.intents++;
      void this.runIntent(delta).catch(() => undefined);
    });
  }

  private async runIntent(delta: AppearanceDelta): Promise<void> {
    const { heritage: dh, gender: dg, ...fields } = delta;
    const cur = this.current;
    const heritage = dh ?? cur?.heritage;
    const gender = dg ?? cur?.gender;
    if (heritage === undefined || gender === undefined) return;
    const switching = !cur || heritage !== cur.heritage || gender !== cur.gender;
    await this.figures.fetcher.pack(heritage, gender);
    if (this.disposed) return;
    const sex = this.figures.sex(heritage, gender);
    if (!sex) return;
    if (switching) {
      // Another heritage / sex: its pack and its default figure (the creator decides the real choices).
      const app = { ...defaultAppearanceFor(sex), ...fields } as AppearanceInfo;
      await this.figures.fetcher.ensure(heritage, gender, this.figures.appearanceRoots(heritage, gender, app));
      return;
    }
    const app = { ...cur.appearance, ...fields } as AppearanceInfo;
    await this.figures.fetcher.ensure(heritage, gender, this.figures.optionRoots(heritage, gender, app));
  }

  /** Stop timers and listeners; a request still in flight is dropped when it settles. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.gen++;
    this.lookAbort?.abort();
    this.lookAbort = null;
    this.intent.leave();
    this.clearSpinner();
    this.listeners.clear();
  }

  // -- internals ----------------------------------------------------------

  /** This request is still the latest, and the controller is not disposed. */
  private live(gen: number): boolean {
    return !this.disposed && gen === this.gen;
  }

  private begin(): number {
    const gen = ++this.gen;
    this.stats.requests++;
    this.clearSpinner();
    this.spinner = this.env.setTimer(() => { this.spinner = null; if (this.live(gen)) this.emit({ state: 'loading' }); }, SPINNER_DELAY_MS);
    return gen;
  }

  /** Build; on a miss of an indexed file, fetch what was missed and build once more. */
  private async buildWithRepair(gen: number, build: () => BuiltFigure, heritage: number, gender: number): Promise<BuiltFigure | null> {
    if (!this.live(gen)) return null;
    let built = build();
    if (!built.misses.length) return built;
    this.stats.rebuilds++;
    await this.figures.fetcher.ensure(heritage, gender, built.misses.map((m) => m.id));
    if (!this.live(gen)) return null;
    built = build();
    return built;
  }

  private present(gen: number, f: ShownFigure, status: PreviewStatus): void {
    if (!this.live(gen)) { this.stats.superseded++; return; }
    this.shown = f;
    this.stats.shown++;
    this.show(f);
    // The replaced figure (and any superseded build) is not drawn any more: free its materials and
    // textures, and take the textures out of the global sampler registry, or a long-lived page grows
    // by every figure it ever built. The figure's emitters are live too (show just started them).
    this.stats.released += this.figures.releaseExcept([f.group, ...this.liveExtras()]);
    this.end(gen, status);
  }

  private end(gen: number, status: PreviewStatus): void {
    if (!this.live(gen)) { this.stats.superseded++; return; }
    this.clearSpinner();
    this.emit(status);
  }

  private clearSpinner(): void {
    if (this.spinner !== null) this.env.clearTimer(this.spinner);
    this.spinner = null;
  }

  private emit(s: PreviewStatus): void {
    for (const l of [...this.listeners]) { try { l(s); } catch { /* a listener's failure is its own */ } }
  }
}
