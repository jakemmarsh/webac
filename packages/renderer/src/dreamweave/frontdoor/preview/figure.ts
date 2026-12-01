/**
 * DreamWeave front door preview: the figure path with no WebGL in it. The
 * fetcher fills a resident store; this module owns the DatDatabase over it
 * and the renderer stack (TextureManager / MaterialFactory / ModelRenderer /
 * SetupModelRenderer / ClothingRenderer / AppearanceManager /
 * CharacterModelBuilder), computes what a build reads with the SAME id
 * functions the set tool uses (models/ChargenPrefetch.ts chargenAppearanceIds
 * / chargenBaseIds, over the same sources: palette sets, clothing tables,
 * setup parts and the chargen view's animations), makes those files resident,
 * and builds.
 *
 * Two inputs: a creator appearance (heritage, gender, AppearanceInfo) and a
 * server look snapshot (setup, palette, sub_palettes, texture_changes,
 * anim_parts). A look may name worn gear the chargen set does not carry: those
 * pieces are dropped (the base figure shows through) and reported.
 */
import type * as THREE from 'three';
import { Vector3 } from 'three';
import { DatDatabase, type DatResidentSource } from '@ac/dat-parser/DatDatabase.js';
import type { SexCG } from '@ac/dat-parser/file-types/CharacterGenerator.js';
import type { LocationType } from '@ac/dat-parser/file-types/SetupModel.js';
import type { AppearanceInfo, Gender, Heritage } from '@ac/shared';
import { TextureManager } from '../../../models/TextureManager.js';
import { MaterialFactory } from '../../../models/MaterialFactory.js';
import { ModelRenderer } from '../../../models/ModelRenderer.js';
import { SetupModelRenderer } from '../../../models/SetupModelRenderer.js';
import { DegradeLod } from '../../../models/DegradeLod.js';
import { ClothingRenderer } from '../../../models/ClothingRenderer.js';
import { AppearanceManager } from '../../../models/AppearanceManager.js';
import { CharacterModelBuilder } from '../../../models/CharacterModelBuilder.js';
import { buildAppearanceOverrides, type AppearanceData } from '../../../models/AppearanceOverrides.js';
import { PLACEMENT_RESTING } from '../../../models/SetupModelGroup.js';
import { collectLiveResources } from '../../../models/ResourceSweep.js';
import { chargenAppearanceIds, chargenBaseIds, type ChargenPrefetchSources } from '../../../models/ChargenPrefetch.js';
import { loadChargenDidMapper, resolveChargenAnimationDids } from '../../../ui/ChargenViewAnimation.js';
import { chargenSetupId } from '../../../ui/BarberModel.js';
import type { ChargenPack } from '../../chargenSet/format.js';
import type { ChargenSetFetcher, ResidentMiss } from './fetcher.js';
import type { LocalPortalLike } from './localPortal.js';
import { buildWieldedItemMesh } from '../../../models/WieldedItemVisual.js';
import { disposeObjectTree } from '../../../models/MaterialOwnership.js';
import { attachHeldItems, heldRoots, heldVisual, type HeldItemLook, type HeldOutcome } from './held.js';

/**
 * A character's `look`, exactly as the server's character summaries carry it
 * (contract v1: ACE Docs/WebClient/character-summaries-v1.md). `sub_palettes[]`
 * `offset` / `length` are WIRE bytes (0-255): webAC's parsed ranges are the
 * bytes x 8 (Subpalette::UnPack; models/AppearanceOverrides.ts), and this
 * module does that conversion. `motion` is carried but not read (the preview
 * poses with the chargen view's own animations).
 */
export interface CharacterLook {
  setup: number;
  motion: number;
  palette: number;
  sub_palettes: ReadonlyArray<{ id: number; offset: number; length: number }>;
  texture_changes: ReadonlyArray<{ part: number; old: number; new: number }>;
  anim_parts: ReadonlyArray<{ part: number; model: number }>;
  /** The items in the character's hands (additive to v1; held.ts). Read only from the player's own portal.dat. */
  held?: ReadonlyArray<HeldItemLook>;
}

/** Which heritage + sex a look belongs to (the summary's character fields): it picks the set's pack. */
export interface LookOwner { heritage: number; gender: number }

/** Wire sub-palette bytes -> webAC's parsed colour units. */
export const SUBPALETTE_WIRE_SCALE = 8;

/** A built figure, and every null read the build made. */
export interface BuiltFigure {
  group: THREE.Group | null;
  /** Reads of files an index names but that were not resident (a coverage hole). */
  misses: ResidentMiss[];
  /** Null reads of ids no loaded index names (absent from the set, or not in the DAT at all). */
  unknownReads: number[];
}

const ORIGIN = new Vector3();

function settle(group: THREE.Group | null, reads: ResidentMiss[]): BuiltFigure {
  return { group, misses: reads.filter((m) => m.known), unknownReads: reads.filter((m) => !m.known).map((m) => m.id) };
}

/**
 * The figure's ObjScale in the world: ACE's PlayerFactory.Create sets PropertyFloat.DefaultScale to
 * `sex.Scale / 100` when Scale is not 100 (Empyrean male 120, female 115; Lugian, Gear Knight, Tumerok
 * male, Olthoi), and the world draws the player's model at that scale (world/LocalPlayerObject.ts,
 * ServerObjectManager: `mesh.scale.setScalar(objScale)`). A Setup DefaultScript's emitter offsets are
 * NOT scaled with it (ParticleSystem applies the hook offset in the part's unscaled frame), so they are
 * authored for the scaled body: the Empyrean eye glow (0x320009E3 at z 0.138 on the head part) sits on
 * the eyes of a 1.2 head. 1 for no sex, or a non-positive scale.
 */
export function sexObjScale(sex: Pick<SexCG, 'scale'> | null | undefined): number {
  const s = sex?.scale ?? 100;
  return s > 0 ? s / 100 : 1;
}

/**
 * The Setup a creator appearance is drawn with: the hair style's AlternateSetup when it has one, else the sex's
 * (CharGenState::GetSetupID, ui/BarberModel.ts chargenSetupId). ACE gives the created character the same one
 * (PlayerFactory.Create: `if (hairstyle.AlternateSetup > 0) Setup = hairstyle.AlternateSetup`), so the world draws
 * it and plays ITS DefaultScript. Every Undead hair style has one (male 0x02001A9C / 0x02001A9D, female 0x02001AA0 /
 * 0x02001AA1, each with its own DefaultScript); a Tumerok's names its own base setup.
 */
export function appearanceSetupId(sex: SexCG, appearance: Pick<AppearanceInfo, 'hairStyle'>): number {
  return chargenSetupId(sex, appearance.hairStyle ?? -1);
}

/** The default figure: the first choice of every list (headgear none), every shade 0. */
export function defaultAppearanceFor(sex: SexCG): AppearanceInfo {
  return {
    hairStyle: sex.hairStyleList.length ? 0 : -1, hairColor: 0, eyesStrip: 0, eyeColor: 0, skinColor: 0, noseStyle: 0, mouthStyle: 0,
    headgearStyle: -1, headgearColor: 0, shirtStyle: 0, shirtColor: 0, pantsStyle: 0, pantsColor: 0, footwearStyle: 0, footwearColor: 0,
    skinHue: 0, hairHue: 0, headgearHue: 0, shirtHue: 0, pantsHue: 0, footwearHue: 0,
  } as AppearanceInfo;
}

/** The look's pieces as root ids (what a build of it reads), the setup and its parts included. */
export function lookRoots(look: CharacterLook, setupParts: (id: number) => readonly number[] | null): number[] {
  const out = new Set<number>();
  const add = (id: number): void => { if (id) out.add(id >>> 0); };
  // The setup itself too: its index entry carries its DefaultScript's big files (the emitters' sprites, effects.ts).
  add(look.setup);
  const parts = setupParts(look.setup);
  if (parts) for (const p of parts) add(p);
  add(look.palette);
  for (const s of look.sub_palettes) add(s.id);
  for (const t of look.texture_changes) add(t.new);
  for (const a of look.anim_parts) add(a.model);
  return [...out];
}

/**
 * Drop every piece of `look` whose file `available` refuses: a setup the set
 * does not carry (a non-starter form) is replaced by `baseSetup` (the heritage +
 * sex's own; kept as it is when none is given), a missing replacement part keeps
 * the setup's own part, a missing texture keeps the part's own surface, a
 * missing sub-palette leaves its range on the base palette. Returns the kept
 * look and how many pieces were dropped (a replaced setup counts as one).
 */
export function filterLook(look: CharacterLook, available: (id: number) => boolean, baseSetup = 0): { look: CharacterLook; dropped: number } {
  const setupDropped = !available(look.setup) && baseSetup !== 0 && baseSetup !== look.setup ? 1 : 0;
  const setup = setupDropped ? baseSetup : look.setup;
  const anim_parts = look.anim_parts.filter((a) => available(a.model));
  const texture_changes = look.texture_changes.filter((t) => available(t.new));
  const basePalette = available(look.palette);
  const sub_palettes = basePalette ? look.sub_palettes.filter((s) => available(s.id)) : [];
  const dropped = setupDropped + (look.anim_parts.length - anim_parts.length) + (look.texture_changes.length - texture_changes.length)
    + (look.sub_palettes.length - sub_palettes.length) + (look.palette && !basePalette ? 1 : 0);
  return { look: { ...look, setup, palette: basePalette ? look.palette : 0, anim_parts, texture_changes, sub_palettes }, dropped };
}

/** A look as webAC's parsed AppearanceData (sub-palette ranges scaled from wire bytes). */
export function lookAppearanceData(look: CharacterLook): AppearanceData {
  return {
    basePalette: look.palette,
    subPalettes: look.sub_palettes.map((s) => ({ paletteId: s.id, offset: s.offset * SUBPALETTE_WIRE_SCALE, length: s.length * SUBPALETTE_WIRE_SCALE })),
    textureChanges: look.texture_changes.map((t) => ({ partIndex: t.part, oldTexture: t.old, newTexture: t.new })),
    animPartChanges: look.anim_parts.map((a) => ({ partIndex: a.part, partId: a.model })),
  };
}

export interface PreparedLook {
  /** The look with unavailable pieces dropped. */
  look: CharacterLook;
  /** Pieces dropped (0: the whole look is in the set). */
  dropped: number;
  /** Big files fetched for it. */
  fetched: number[];
  /** Roots the player's own portal.dat supplied for the body (empty without a local source). */
  local?: number[];
  /**
   * The held items whose every root the player's own portal.dat supplied (held.ts); the rest are left out silently and
   * never count in `dropped`. Empty without a local source: the hosted set never carries held items.
   */
  held?: HeldItemLook[];
}

/** How long a look waits for the local source before drawing without it (on top of its own timeout). */
export const LOCAL_LOOK_WAIT_MS = 6_000;
/** The held items' own local wait cap (their read only ever drops held items). */
export const LOCAL_HELD_WAIT_MS = 3_000;

/** The figure stack's options beyond the fetcher. */
export interface PreviewFiguresOptions {
  /** The player's own portal.dat (localPortal.ts): the select doll only. Absent = hosted set only. */
  local?: LocalPortalLike | null;
  /** The local wait cap (default LOCAL_LOOK_WAIT_MS) and its timers (tests). */
  localWaitMs?: number;
  /** The held items' local wait cap (default LOCAL_HELD_WAIT_MS). */
  heldWaitMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

const NO_ROOTS: ReadonlySet<number> = new Set();

/**
 * The hosted resident source with the local overlay under it: a read takes the hosted file when it is resident,
 * else the local one, else goes to the hosted source (which records the miss, as before). Existence and listing are
 * the union. Hosted never holds a local file. While `enabled()` is false the overlay is not there at all (a look
 * drawn hosted-only, e.g. the retry after a local build failed).
 */
export function layeredSource(hosted: DatResidentSource, isHostedResident: (id: number) => boolean, local: LocalPortalLike, enabled: () => boolean = () => true): DatResidentSource {
  const all = (): Set<number> => { const s = new Set<number>(hosted.listIds()); if (enabled()) for (const id of local.ids()) s.add(id >>> 0); return s; };
  return {
    kind: 'resident',
    header: hosted.header,
    get(fileId: number): ArrayBuffer | null {
      const id = fileId >>> 0;
      if (enabled() && !isHostedResident(id)) {
        const b = local.peek(id);
        if (b) return b.slice().buffer as ArrayBuffer;
      }
      return hosted.get(id);
    },
    has: (fileId: number) => hosted.has(fileId) || (enabled() && local.has(fileId)),
    listIds(typePrefix?: number): number[] {
      const ids = [...all()];
      return typePrefix === undefined ? ids : ids.filter((id) => ((id >>> 24) & 0xff) === typePrefix);
    },
    get count(): number { return all().size; },
    sizeOf(fileId: number): number {
      const s = hosted.sizeOf(fileId);
      return s >= 0 || !enabled() ? s : local.peek(fileId)?.byteLength ?? -1;
    },
  };
}

/** The renderer stack over one resident DAT, and the fetch-then-build steps. */
export class PreviewFigures {
  readonly db: DatDatabase;
  readonly textures: TextureManager;
  readonly materials: MaterialFactory;
  readonly models: ModelRenderer;
  readonly setups: SetupModelRenderer;
  /** The degrade system the doll's parts register with (pinned at level 0). */
  readonly lod: DegradeLod;
  readonly clothing: ClothingRenderer;
  readonly appearance: AppearanceManager;
  readonly builder: CharacterModelBuilder;
  /** The sources the id functions read (the builder's, plus the chargen view's animations, as the set tool's chargenSources). */
  readonly sources: ChargenPrefetchSources;

  /** The player's own portal.dat (select doll only), or null. */
  readonly local: LocalPortalLike | null;
  private readonly localWaitMs: number;
  private readonly heldWaitMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;
  /**
   * The overlay is read only (a) inside one synchronous step of a look that took local pieces (its setup's parts in
   * prepare, its build), and (b) for the figure on screen when that is such a look (its DefaultScript plays later).
   * Never a flag a slower, superseded request can flip under a newer one.
   */
  private buildLocal = false;
  private shownLocal = false;

  constructor(readonly fetcher: ChargenSetFetcher, opts: PreviewFiguresOptions = {}) {
    this.local = opts.local ?? null;
    this.localWaitMs = opts.localWaitMs ?? LOCAL_LOOK_WAIT_MS;
    this.heldWaitMs = opts.heldWaitMs ?? LOCAL_HELD_WAIT_MS;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    const hosted = fetcher.resident.source();
    this.db = new DatDatabase(this.local ? layeredSource(hosted, (id) => fetcher.resident.has(id), this.local, () => this.buildLocal || this.shownLocal) : hosted);
    this.textures = new TextureManager(this.db);
    this.materials = new MaterialFactory(this.db, this.textures);
    this.models = new ModelRenderer(this.db, this.materials);
    this.setups = new SetupModelRenderer(this.db, this.models);
    // Every part draws its degrades[0] GfxObj, as retail's character creator and paperdoll do (the player's own
    // parts are never degraded: DegradeLod.ts). Without it the doll drew each part's base GfxObj, the low-detail
    // mesh retail swaps out up close: boxy bodies, no waist, flared hems. Pinned at level 0, so the doll never
    // needs a per-frame distance update; releaseExcept prunes the figures that left the screen.
    this.lod = new DegradeLod(this.db);
    this.lod.forceLevel = 0;
    this.setups.setDegradeLod(this.lod);
    this.clothing = new ClothingRenderer(this.db, this.setups, this.models, this.materials);
    this.appearance = new AppearanceManager(this.db);
    this.builder = new CharacterModelBuilder(this.db, this.setups, this.clothing, this.appearance);
    const base = this.builder.prefetchSources;
    this.sources = {
      ...base,
      chargenAnimations: (h) => {
        const d = resolveChargenAnimationDids(h, loadChargenDidMapper(this.db));
        return [d.animation, d.rest, ...d.gestures];
      },
    };
  }

  sex(heritage: number, gender: number): SexCG | null {
    return this.builder.getSexCG(heritage as Heritage, gender as Gender);
  }

  /** The root ids one build of `appearance` reads, the heritage + sex's base figure (animations and setup included) with it. */
  appearanceRoots(heritage: number, gender: number, appearance: AppearanceInfo): number[] {
    const sex = this.sex(heritage, gender);
    if (!sex) return [];
    // The setup itself too (chargenBaseIds roots only its parts): its index entry carries its DefaultScript's big
    // files, the emitters' sprite textures (effects.ts). Without them the Umbraen smoke drew as solid squares.
    // The appearance's own setup (an Undead hair style's alternate) the same way: its parts and its DefaultScript.
    const setup = appearanceSetupId(sex, appearance) >>> 0;
    return [...new Set([...chargenAppearanceIds(sex, appearance, this.sources, setup), ...chargenBaseIds(sex, this.sources, heritage), sex.setupId >>> 0, setup])];
  }

  /** Only the appearance's own roots (what a click on an option changes; the base figure is already resident). */
  optionRoots(heritage: number, gender: number, appearance: AppearanceInfo): number[] {
    const sex = this.sex(heritage, gender);
    if (!sex) return [];
    const setup = appearanceSetupId(sex, appearance) >>> 0;
    return [...new Set([...chargenAppearanceIds(sex, appearance, this.sources, setup), setup])];
  }

  /** Fetch everything a build of `appearance` reads. */
  async prepareAppearance(heritage: number, gender: number, appearance: AppearanceInfo): Promise<number[]> {
    await this.fetcher.pack(heritage, gender);
    const roots = this.appearanceRoots(heritage, gender, appearance);
    return (await this.fetcher.ensure(heritage, gender, roots)).fetched;
  }

  /** Build `appearance` now (synchronous, over whatever is resident). */
  buildAppearance(heritage: number, gender: number, appearance: AppearanceInfo): BuiltFigure {
    this.fetcher.resident.takeMisses();
    const sex = this.sex(heritage, gender);
    const group = this.builder.buildCharacterModel(heritage as Heritage, gender as Gender, appearance, sex ? appearanceSetupId(sex, appearance) : 0);
    this.ownFigure(group);
    return settle(group, this.fetcher.resident.takeMisses());
  }

  /**
   * Fetch the look's pieces the set carries, and drop the ones it does not. With `useLocal` (the select doll, once the
   * player's game files are ready) the pieces the set lacks are first read from the player's own portal.dat; any
   * failure there only means fewer local pieces (the hosted figure), never a failed look: a local piece that does
   * not even decode here (a damaged or other-version file) prepares the look again hosted-only. `signal`: the caller
   * gave up (a newer look), so a local read still queued is skipped.
   */
  async prepareLook(look: CharacterLook, owner: LookOwner, useLocal = false, signal?: AbortSignal): Promise<PreparedLook> {
    const pack: ChargenPack = await this.fetcher.pack(owner.heritage, owner.gender);
    const inSet = (id: number): boolean => !!pack.index.files[String(id >>> 0)] || this.fetcher.resident.has(id);
    // The held items are not part of the body: they come from the player's files or not at all (held.ts).
    const { held: heldIn, ...body } = look;
    const heldItems = useLocal && this.local ? (heldIn ?? []) : [];
    let localOk: ReadonlySet<number> = NO_ROOTS;
    if (useLocal && this.local) {
      // A locally supplied setup's parts are in its own closure, so the look's own ids are the roots.
      const missing = lookRoots(body, () => null).filter((id) => !inSet(id));
      if (missing.length) localOk = await this.localRoots(missing, signal);
    }
    // The held items' own local read, after the body's and with its own cap, while the body's set files are fetched:
    // it can only drop held items, never the body's local pieces. Held roots go to the local source whether or not
    // the set happens to name them: they are never fetched.
    const heldIds = [...new Set(heldItems.flatMap(heldRoots))];
    const heldAsk = heldIds.length && !signal?.aborted ? this.localRoots(heldIds, signal, this.heldWaitMs) : Promise.resolve(NO_ROOTS);
    const bodyAsk = localOk.size === 0
      ? this.prepareKept(body, owner, pack, inSet, NO_ROOTS)
      : this.prepareKept(body, owner, pack, inSet, localOk).catch(() => this.prepareKept(body, owner, pack, inSet, NO_ROOTS));
    const [prepared, heldOk] = await Promise.all([bodyAsk, heldAsk]);
    const held = heldItems.filter((it) => { const r = heldRoots(it); return r.length > 0 && r.every((id) => heldOk.has(id)); }).map((it) => ({ ...it }));
    return { ...prepared, held };
  }

  /**
   * Hang the prepared held items on a built look figure (held.ts attachHeldItems), reading the player's own files.
   * Each item stands alone: one that does not resolve, has no holding location on this figure, reads a missing file
   * or throws is skipped and freed. Never throws; the figure's misses are untouched (taken before and after).
   */
  attachHeld(group: THREE.Group, figureSetup: number, items: readonly HeldItemLook[], objScale = 1): HeldOutcome[] {
    if (!items.length) return [];
    const resident = this.fetcher.resident;
    try {
      resident.takeMisses();
      return this.withLocalReads(true, () => attachHeldItems(group, figureSetup, items, {
        holdingLocation: (setup, loc) => this.heldHoldingLocation(setup, loc),
        build: (item) => { resident.takeMisses(); return this.buildHeldMesh(item); },
        buildMissed: () => resident.takeMisses().length > 0,
        discard: (mesh) => disposeObjectTree(mesh),
      }, objScale));
    } catch {
      return items.map(() => 'threw' as const);
    } finally {
      resident.takeMisses();
    }
  }

  /** The figure Setup's holding location for a ParentLocation (tests override it). */
  protected heldHoldingLocation(figureSetup: number, loc: number): LocationType | null {
    return this.setups.loadSetupModel(figureSetup)?.holdingLocations?.get(loc) ?? null;
  }

  /** One held item's mesh (tests override it): the world's wielded-item builder over this stack. */
  protected buildHeldMesh(item: HeldItemLook): THREE.Object3D | null {
    const mesh = buildWieldedItemMesh(this.setups, heldVisual(item), item.placement, (id) => this.appearance.loadPaletteColors(id));
    this.lod.fallBackToBase();
    return mesh;
  }

  /**
   * A doll figure is the player's own: its parts are never degraded (retail's player_iid rule, DegradeLod), so no
   * distance pass ever re-picks or re-orients them. A part whose level-0 GfxObj missed draws its base instead of nothing.
   */
  private ownFigure(group: THREE.Object3D | null): void {
    if (group) group.userData[DegradeLod.NO_DEGRADE_KEY] = true;
    this.lod.fallBackToBase();
  }

  /** prepareLook's second half: drop what neither source has, fetch the rest from the set. */
  private async prepareKept(look: CharacterLook, owner: LookOwner, pack: ChargenPack, inSet: (id: number) => boolean, localOk: ReadonlySet<number>): Promise<PreparedLook> {
    const local = this.local;
    const available = (id: number): boolean => inSet(id) || (localOk.has(id >>> 0) && !!local?.has(id));
    // A setup neither source carries (a non-starter form) gives way to the heritage + sex's own base setup.
    const kept = filterLook(look, available, this.sex(owner.heritage, owner.gender)?.setupId ?? 0);
    // Through the layered DAT, so a local setup's parts are expanded too (local ids are skipped by the fetch).
    const parts = (id: number) => this.setups.loadSetupModel(id)?.parts ?? null;
    const roots = this.withLocalReads(localOk.size > 0, () => lookRoots(kept.look, parts));
    const { fetched } = await this.fetcher.ensureIn(pack, roots);
    // The base figure's animations, so the view can pose it.
    const anims = this.sources.chargenAnimations?.(owner.heritage) ?? [];
    const more = (await this.fetcher.ensureIn(pack, anims)).fetched;
    return { look: kept.look, dropped: kept.dropped, fetched: [...fetched, ...more], local: [...localOk] };
  }

  /** The local source's answer for `roots`, or none: a rejection, a throw or no answer within `waitMs` all mean none. */
  private async localRoots(roots: number[], signal?: AbortSignal, waitMs = this.localWaitMs): Promise<ReadonlySet<number>> {
    const local = this.local;
    if (!local || signal?.aborted) return NO_ROOTS;
    let timer: unknown = null;
    // Our own give-up (the wait cap) or the caller's: the local source skips or stops the read.
    const ask = new AbortController();
    const onAbort = (): void => ask.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const waited = new Promise<ReadonlySet<number>>((res) => {
        timer = this.setTimer(() => { ask.abort(); res(NO_ROOTS); }, waitMs);
        ask.signal.addEventListener('abort', () => res(NO_ROOTS), { once: true });
      });
      const asked = Promise.resolve().then(() => local.ensureRoots(roots, { signal: ask.signal }));
      asked.catch(() => undefined);
      const got = await Promise.race([asked, waited]);
      return got instanceof Set ? got : NO_ROOTS;
    } catch {
      return NO_ROOTS;
    } finally {
      if (timer !== null) this.clearTimer(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Whether the figure now on screen took pieces from the player's own portal.dat (the controller says, on show). */
  setShownLocal(on: boolean): void { this.shownLocal = on; }

  /** Whether a read now may come from the overlay (tests, probes). */
  get readsLocal(): boolean { return this.buildLocal || this.shownLocal; }

  /** Build a (filtered) look now. */
  buildLook(look: CharacterLook, opts: { local?: boolean } = {}): BuiltFigure {
    this.fetcher.resident.takeMisses();
    // `local`: this look took pieces from the player's portal.dat, so this build (and only it) reads the overlay.
    return this.withLocalReads(opts.local === true, () => {
      const o = buildAppearanceOverrides(lookAppearanceData(look), (id) => this.appearance.loadPaletteColors(id));
      const group = this.setups.createSetupMeshWithOverrides(look.setup, PLACEMENT_RESTING, o.partChanges, o.perPartTextureOverrides, o.paletteColors);
      if (group) group.name = 'player_character';
      this.ownFigure(group);
      return settle(group, this.fetcher.resident.takeMisses());
    });
  }

  /** Run one synchronous step with the overlay readable (`on`) or not; the overlay is closed again after it. */
  protected withLocalReads<T>(on: boolean, step: () => T): T {
    this.buildLocal = on;
    try { return step(); } finally { this.buildLocal = false; }
  }

  /**
   * Release every material and texture this stack created that `live` (the
   * figure on screen) does not draw: MaterialFactory.sweep, then
   * TextureManager.sweep, which also unregisters each released texture from
   * the global textureSamplerPrefs registry (it would otherwise keep every
   * figure ever built: ~0.65 MB per build). Returns the textures released.
   */
  releaseExcept(live: Iterable<THREE.Object3D>): number {
    // Retire the degrade entries of every figure that is no longer in a scene (the one on screen stays registered).
    this.lod.updateParts(ORIGIN);
    const res = collectLiveResources(live);
    this.materials.sweep(res.materials);
    return this.textures.sweep(res.textures);
  }

  /** Free the GPU-side caches this stack created (materials, textures; textures leave the sampler registry) and the local files held. */
  dispose(): void {
    try { this.local?.clear(); } catch { /* already gone */ }
    this.materials.clear();
    this.textures.clear();
    this.models.clear();
    this.setups.clear();
    this.clothing.clear();
    this.appearance.clear();
    this.lod.dispose();
  }
}
