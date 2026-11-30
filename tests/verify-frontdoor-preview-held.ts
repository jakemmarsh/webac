/**
 * DreamWeave front door preview: held items (look.held) on the select doll, with no dats.
 *
 * The figure path is the real one (PreviewFigures.prepareLook / attachHeld over a real ChargenSetFetcher, a synthetic
 * hosted set served by a fake fetch, and the real PreviewController). Only the WebGL-side builds are stubbed: the
 * body (buildLook) is a group with part nodes, the item mesh (buildHeldMesh) is a group that reads its setup through
 * the figure's layered DAT, and the figure's holding locations are a fixed table. The local source is a fake
 * LocalPortalLike. The real-dat counterpart is verify-frontdoor-preview-held-real.ts (local only).
 *
 * Rules: held pieces come only from the player's own files (never a hosted request), an item that does not resolve
 * or does not build is skipped alone, and none of it changes the look's status.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { gzipSync } from 'node:zlib';
import type { LocationType } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { hashBytes, objectPath, packPath, pointerPath, writePack, writePointer, type ChargenPackIndex } from '../packages/renderer/src/dreamweave/chargenSet/format.js';
import { ChargenSetFetcher, type FetchFn } from '../packages/renderer/src/dreamweave/frontdoor/preview/fetcher.js';
import { PreviewController, type ControllerEnv, type PreviewStatus, type ShownFigure } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import { PreviewFigures, type BuiltFigure, type CharacterLook, type PreviewFiguresOptions } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';
import { attachHeldItems, heldRoots, heldVisual, type HeldItemLook } from '../packages/renderer/src/dreamweave/frontdoor/preview/held.js';
import type { LocalPortalLike } from '../packages/renderer/src/dreamweave/frontdoor/preview/localPortal.js';
import { heldCopiesUnder } from '../packages/renderer/src/models/WieldedItemVisual.js';

afterEach(() => { vi.restoreAllMocks(); });

const bytes = (n: number, seed: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

// -- the hosted set: the body piece A (with its big dep X) and the base palette P ----------------------------------
const A = 0x01000001, X = 0x06000001, P = 0x0400007e;
function hostedSet() {
  const payload = new Map<number, Uint8Array>([[A, bytes(100, 1)], [X, bytes(9000, 3)], [P, bytes(64, 4)]]);
  const e = (id: number) => ({ hash: hashBytes(payload.get(id)!), size: payload.get(id)!.byteLength });
  const index: ChargenPackIndex = { v: 1, heritage: 1, gender: 1, files: { [A]: { ...e(A), deps: [X] }, [X]: { ...e(X), big: true }, [P]: e(P) } };
  const raw = writePack(index, [{ id: A, data: payload.get(A)! }, { id: P, data: payload.get(P)! }]);
  const packHash = hashBytes(raw);
  const packStored = new Uint8Array(gzipSync(raw));
  const { bytes: pointerBytes } = writePointer({ portal: 'a'.repeat(64), chargen: 'b'.repeat(64), packs: [{ heritage: 1, gender: 1, hash: packHash, size: raw.byteLength, stored: packStored.byteLength }] });
  const tree = new Map<string, Uint8Array>([[pointerPath(), pointerBytes], [packPath(packHash), packStored], [objectPath(e(X).hash), new Uint8Array(gzipSync(payload.get(X)!))]]);
  const paths: string[] = [];
  const fetch: FetchFn = async (url) => {
    const path = url.replace(/^\//, '');
    paths.push(path);
    const b = tree.get(path);
    return b ? new Response(b.slice() as BlobPart) : new Response('', { status: 404 });
  };
  return { fetch, paths };
}

// -- the held items: a sword in the right hand (loc 1), a shield on its Shield location (loc 3, Placement Shield 6) ----------------------------
const SWORD_SETUP = 0x02000201, SWORD_PAL = 0x04000202, SHIELD_SETUP = 0x02000203;
const SWORD: HeldItemLook = { loc: 1, placement: 1, setup: SWORD_SETUP, scale: 1.5, palette: SWORD_PAL, sub_palettes: [{ id: P, offset: 0, length: 3 }], texture_changes: [], anim_parts: [] };
const SHIELD: HeldItemLook = { loc: 3, placement: 6, setup: SHIELD_SETUP, scale: 1, palette: 0, sub_palettes: [], texture_changes: [], anim_parts: [] };
/** A worn piece only the player's files have (the body's local armor). */
const BODY_LOCAL = 0x01000301;
const LOCAL_FILES = new Map<number, Uint8Array>([[SWORD_SETUP, bytes(40, 21)], [SWORD_PAL, bytes(40, 22)], [SHIELD_SETUP, bytes(40, 23)], [P, bytes(64, 4)], [BODY_LOCAL, bytes(50, 24)]]);
const HELD_IDS = new Set([SWORD_SETUP, SWORD_PAL, SHIELD_SETUP]);

/** A body the set carries whole (status ready), holding both items. */
const BODY: CharacterLook = { setup: 0, motion: 0, palette: P, sub_palettes: [], texture_changes: [], anim_parts: [{ part: 1, model: A }] };
const LOOK: CharacterLook = { ...BODY, held: [SWORD, SHIELD] };
const OWNER = { heritage: 1, gender: 1 };

/** The figure's holding locations: RightHand on part 1, Shield on part 2. */
const FRAME = (x: number, y: number, z: number) => ({ origin: { x, y, z }, orientation: { w: 1, x: 0, y: 0, z: 0 } });
const HOLDING = new Map<number, LocationType>([[1, { partId: 1, frame: FRAME(0.1, 0.2, 0.3) }], [3, { partId: 2, frame: FRAME(-0.1, 0, 0.05) }]]);

/** The real figure path with the WebGL builds stubbed. */
class StubHeldFigures extends PreviewFigures {
  /** Item setups whose build throws. */
  throwOn: ReadonlySet<number> = new Set();
  heldBuilds: number[] = [];
  /** Body piece ids whose build throws (a local body file that decodes but does not build). */
  bodyThrowOn: ReadonlySet<number> = new Set();
  bodies: CharacterLook[] = [];
  override buildLook(look: CharacterLook, opts: { local?: boolean } = {}): BuiltFigure {
    return this.withLocalReads(opts.local === true, () => {
      this.fetcher.resident.takeMisses();
      if (look.anim_parts.some((a) => this.bodyThrowOn.has(a.model))) throw new Error('a damaged body file');
      this.bodies.push(look);
      const g = new THREE.Group();
      for (let i = 0; i < 4; i++) { const p = new THREE.Group(); p.name = `part_${i}`; g.add(p); }
      void look;
      return { group: g, misses: [], unknownReads: [] };
    });
  }
  override sex(): null { return null; }
  protected override heldHoldingLocation(_setup: number, loc: number): LocationType | null { return HOLDING.get(loc) ?? null; }
  protected override buildHeldMesh(item: HeldItemLook): THREE.Object3D | null {
    this.heldBuilds.push(item.setup);
    if (this.throwOn.has(item.setup)) throw new Error('a damaged item file');
    // Read the item's setup through the figure's DAT, as the real build does: absent = a recorded miss.
    if (!this.db.getFileData(item.setup)) return null;
    const g = new THREE.Group();
    g.userData.setup = item.setup;
    g.scale.setScalar(heldVisual(item).objScale);
    return g;
  }
}

function fakeLocal(files: ReadonlyMap<number, Uint8Array> = LOCAL_FILES) {
  const asked: number[][] = [];
  const local: LocalPortalLike = {
    ensureRoots: async (ids) => { asked.push([...ids]); return new Set(ids.filter((id) => files.has(id))); },
    peek: (id) => files.get(id) ?? null, has: (id) => files.has(id), ids: () => files.keys(), clear: () => undefined,
  };
  return { local, asked };
}

function rig(local: LocalPortalLike | null, figOpts: Omit<PreviewFiguresOptions, 'local'> = {}) {
  const set = hostedSet();
  const fetcher = new ChargenSetFetcher({ fetch: set.fetch, sleep: async () => undefined });
  const figures = new StubHeldFigures(fetcher, { local, ...figOpts });
  const env: ControllerEnv = { setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), intentAllowed: () => false };
  const shown: ShownFigure[] = [];
  const c = new PreviewController(figures, (f) => shown.push(f), env);
  const statuses: PreviewStatus[] = [];
  c.onStatus((s) => statuses.push(s));
  const globalFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('no request outside chargen/v1/'); });
  const final = (): PreviewStatus | undefined => statuses.filter((s) => s.state !== 'loading').at(-1);
  const held = () => { const g = shown.at(-1)?.group; return g ? heldCopiesUnder(g) : []; };
  return { set, fetcher, figures, c, statuses, shown, final, held, globalFetch };
}

const partOf = (o: THREE.Object3D): string | undefined => o.parent?.name;

// -------------------------------------------------------------------------
describe('held items on the select doll', () => {
  it('with the player\'s files: each item hangs under its holding part, at its frame and scale; status unchanged', async () => {
    const lf = fakeLocal();
    const r = rig(lf.local);
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    expect(r.final()).toEqual({ state: 'ready' });
    const held = r.held();
    expect(held.map((o) => [o.name, partOf(o), o.userData.setup])).toEqual([['wielded_1', 'part_1', SWORD_SETUP], ['wielded_3', 'part_2', SHIELD_SETUP]]);
    // AC Z-up -> Y-up, as the world's attach: (x, y, z) -> (x, z, y); the item keeps its own scale.
    expect(held[0]!.position.toArray()).toEqual([0.1, 0.3, 0.2]);
    expect(held[0]!.scale.x).toBe(1.5);
    // Every held root was asked of the player's own files (P too, though the set carries it).
    expect(new Set(lf.asked.flat())).toEqual(new Set([...heldRoots(SWORD), ...heldRoots(SHIELD)]));
    // Nothing beyond the hosted set, and the hosted store never takes a held file.
    for (const p of r.set.paths) expect(p.startsWith('chargen/v1/'), p).toBe(true);
    expect(r.globalFetch).not.toHaveBeenCalled();
    for (const id of [SWORD_SETUP, SWORD_PAL, SHIELD_SETUP]) expect(r.fetcher.resident.has(id)).toBe(false);
    // The shown figure took local pieces: its later reads may use the overlay.
    expect(r.figures.readsLocal).toBe(true);
  });

  it('without the player\'s files: no held item, the same status and the same hosted requests as the look without held', async () => {
    for (const opts of [{ local: null, useLocal: true }, { local: fakeLocal().local, useLocal: false }]) {
      const withHeld = rig(opts.local);
      await withHeld.c.setLook(LOOK, OWNER, { useLocal: opts.useLocal });
      const without = rig(opts.local);
      await without.c.setLook(BODY, OWNER, { useLocal: opts.useLocal });
      expect(withHeld.held()).toEqual([]);
      expect(withHeld.figures.heldBuilds).toEqual([]);
      expect(withHeld.final()).toEqual(without.final());
      expect(withHeld.set.paths).toEqual(without.set.paths);
      for (const p of withHeld.set.paths) expect(p.startsWith('chargen/v1/'), p).toBe(true);
      expect(withHeld.globalFetch).not.toHaveBeenCalled();
    }
  });

  it('a hosted-partial body stays partial with the same count whether or not it holds items', async () => {
    const MISSING = 0x01000999; // a body piece neither source has
    const body: CharacterLook = { ...BODY, anim_parts: [...BODY.anim_parts, { part: 2, model: MISSING }] };
    const a = rig(fakeLocal().local);
    await a.c.setLook({ ...body, held: [SWORD, SHIELD, { ...SHIELD, loc: 9, setup: 0x02000999 }] }, OWNER, { useLocal: true });
    const b = rig(fakeLocal().local);
    await b.c.setLook(body, OWNER, { useLocal: true });
    expect(a.final()).toEqual({ state: 'partial', dropped: 1 });
    expect(a.final()).toEqual(b.final());
    expect(a.held().map((o) => o.name)).toEqual(['wielded_1', 'wielded_3']);
  });

  it('an item the player\'s files do not fully resolve is skipped alone, silently', async () => {
    const files = new Map(LOCAL_FILES);
    files.delete(SWORD_PAL); // the sword's palette is not in the files
    const r = rig(fakeLocal(files).local);
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    expect(r.final()).toEqual({ state: 'ready' });
    expect(r.held().map((o) => o.name)).toEqual(['wielded_3']);
    expect(r.figures.heldBuilds).toEqual([SHIELD_SETUP]); // never even built
  });

  it('a held build that throws drops that item only: the body draws, never unavailable, no hosted-only retry', async () => {
    const r = rig(fakeLocal().local);
    const prepare = vi.spyOn(r.figures, 'prepareLook');
    r.figures.throwOn = new Set([SWORD_SETUP]);
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    expect(r.statuses.some((s) => s.state === 'unavailable')).toBe(false);
    expect(r.final()).toEqual({ state: 'ready' });
    expect(r.shown).toHaveLength(1);
    expect(r.held().map((o) => o.name)).toEqual(['wielded_3']);
    expect(prepare).toHaveBeenCalledTimes(1);
    // Every item throwing: the body alone.
    const r2 = rig(fakeLocal().local);
    r2.figures.throwOn = new Set([SWORD_SETUP, SHIELD_SETUP]);
    await r2.c.setLook(LOOK, OWNER, { useLocal: true });
    expect(r2.final()).toEqual({ state: 'ready' });
    expect(r2.shown).toHaveLength(1);
    expect(r2.held()).toEqual([]);
  });

  it('an item with no holding location on the figure is skipped; the next look\'s figure carries no stale item', async () => {
    const r = rig(fakeLocal().local);
    await r.c.setLook({ ...BODY, held: [{ ...SWORD, loc: 5 }, SHIELD] }, OWNER, { useLocal: true });
    expect(r.held().map((o) => o.name)).toEqual(['wielded_3']);
    await r.c.setLook(BODY, OWNER, { useLocal: true });
    expect(r.shown).toHaveLength(2);
    expect(r.held()).toEqual([]);
  });
});

describe('the held read never costs the body', () => {
  const ARMORED: CharacterLook = { ...BODY, anim_parts: [...BODY.anim_parts, { part: 2, model: BODY_LOCAL }] };

  /** A local source that hangs (or answers nothing) on any call naming a held id; the body's pieces resolve. */
  function heldHostile(mode: 'hang' | 'empty') {
    const calls: number[][] = [];
    const local: LocalPortalLike = {
      ensureRoots: (ids) => {
        calls.push([...ids]);
        if (ids.some((id) => HELD_IDS.has(id))) return mode === 'hang' ? new Promise(() => undefined) : Promise.resolve(new Set<number>());
        return Promise.resolve(new Set(ids.filter((id) => LOCAL_FILES.has(id))));
      },
      peek: (id) => LOCAL_FILES.get(id) ?? null, has: (id) => LOCAL_FILES.has(id), ids: () => LOCAL_FILES.keys(), clear: () => undefined,
    };
    return { local, calls };
  }

  for (const mode of ['hang', 'empty'] as const) {
    it(`held roots that ${mode === 'hang' ? 'never answer' : 'answer nothing'}: the body keeps its local pieces, dropped identical to the no-held run`, async () => {
      const h = heldHostile(mode);
      const a = rig(h.local, { heldWaitMs: 20 });
      const pa = await a.figures.prepareLook({ ...ARMORED, held: [SWORD, SHIELD] }, OWNER, true);
      await a.c.setLook({ ...ARMORED, held: [SWORD, SHIELD] }, OWNER, { useLocal: true });
      const b = rig(heldHostile(mode).local, { heldWaitMs: 20 });
      const pb = await b.figures.prepareLook(ARMORED, OWNER, true);
      await b.c.setLook(ARMORED, OWNER, { useLocal: true });
      expect(pa.local).toEqual([BODY_LOCAL]);
      expect(pa.local).toEqual(pb.local);
      expect(pa.dropped).toBe(0);
      expect(pa.look).toEqual(pb.look);
      expect(pa.held).toEqual([]);
      expect(a.final()).toEqual({ state: 'ready' });
      expect(a.final()).toEqual(b.final());
      expect(a.held()).toEqual([]);
      // The body's own call names only body ids.
      expect(h.calls[0]).toEqual([BODY_LOCAL]);
    });
  }

  it('a local body build failure draws the hosted figure with no held item, though the items resolved locally', async () => {
    const r = rig(fakeLocal().local);
    r.figures.bodyThrowOn = new Set([BODY_LOCAL]);
    await r.c.setLook({ ...ARMORED, held: [SWORD, SHIELD] }, OWNER, { useLocal: true });
    expect(r.statuses.some((s) => s.state === 'unavailable')).toBe(false);
    expect(r.final()).toEqual({ state: 'partial', dropped: 1 }); // the hosted figure: the local armor dropped
    expect(r.held()).toEqual([]);
    expect(r.figures.heldBuilds).toEqual([]);
    // Control: the same look with a body that builds hangs both items.
    const ok = rig(fakeLocal().local);
    await ok.c.setLook({ ...ARMORED, held: [SWORD, SHIELD] }, OWNER, { useLocal: true });
    expect(ok.final()).toEqual({ state: 'ready' });
    expect(ok.held()).toHaveLength(2);
  });
});

describe('attachHeldItems', () => {
  it('cancels the figure\'s ObjScale the way the world does (the view scales the figure afterwards)', () => {
    const root = new THREE.Group();
    const part = new THREE.Group(); part.name = 'part_1'; root.add(part);
    const mesh = new THREE.Group(); mesh.scale.setScalar(2);
    const out = attachHeldItems(root, 0, [SWORD], { holdingLocation: () => HOLDING.get(1)!, build: () => mesh, buildMissed: () => false }, 1.25);
    expect(out).toEqual(['attached']);
    expect(mesh.parent).toBe(part);
    expect(mesh.scale.x).toBeCloseTo(2 / 1.25, 10);
    expect(mesh.position.y).toBeCloseTo(0.3 / 1.25, 10);
  });

  it('a build that read a missing file is not attached, and is freed', () => {
    const root = new THREE.Group();
    const part = new THREE.Group(); part.name = 'part_1'; root.add(part);
    const discarded: THREE.Object3D[] = [];
    const mesh = new THREE.Group();
    const out = attachHeldItems(root, 0, [SWORD], { holdingLocation: () => HOLDING.get(1)!, build: () => mesh, buildMissed: () => true, discard: (m) => discarded.push(m) });
    expect(out).toEqual(['missed']);
    expect(part.children).toEqual([]);
    expect(discarded).toEqual([mesh]);
  });
});
