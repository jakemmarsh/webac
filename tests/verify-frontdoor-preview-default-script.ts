/**
 * DreamWeave front door preview: the figure's Setup DefaultScript plays
 * (preview/effects.ts). The Umbraen body is drawn partly by it: Setups
 * 0x0200196F (male) / 0x02001970 (female) have invisible leg parts
 * (GfxObj 0x010001EC) and their DefaultScript 0x33001256 hangs particle
 * emitters on the pelvis (0x320009D0, the smoke lower half) and the head
 * (0x320009CE / 0x320009CF, the eyes). The preview never played it, so the
 * Umbraen doll ended at the waist (owner report, 2026-11-29).
 *
 * The kit block drives the kit through its seams with a fake effects player
 * (no WebGL, no DATs). The DAT block plays the real Umbraen script on a real
 * Umbraen figure.
 */
import { describe, expect, it, beforeAll, vi } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import {
  createCharacterPreview, EFFECTS_FRAME_MS, type FrameScheduler, type PreviewAnimator, type PreviewRenderer,
} from '../packages/renderer/src/dreamweave/frontdoor/preview/kit.js';
import { PreviewController, type ShownFigure } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import type { PreviewEffects } from '../packages/renderer/src/dreamweave/frontdoor/preview/effects.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

function fakeCanvas() {
  const c = new EventTarget() as EventTarget & Record<string, unknown>;
  Object.assign(c, { width: 300, height: 150, clientWidth: 300, clientHeight: 150, style: {}, parentElement: null, setPointerCapture: () => undefined });
  return c;
}

function fakeFrames() {
  const pending = new Map<number, (now: number) => void>();
  let next = 1, now = 0;
  const sched: FrameScheduler = {
    request: (cb) => { const id = next++; pending.set(id, cb); return id; },
    cancel: (id) => { pending.delete(id); },
  };
  return { sched, pending, step() { now += 16; const cbs = [...pending.values()]; pending.clear(); for (const cb of cbs) cb(now); } };
}

/** An animator that never plays (only the effects keep the loop running). */
const stillAnimator: PreviewAnimator = {
  bind: () => undefined, start: () => true, stop: () => true, update: () => false, playing: false, currentMode: 'idle', dispose: () => undefined,
};

/** A recording effects player: live while it has an attached figure and `live` is set. */
function fakeEffects() {
  const e = {
    scene: null as THREE.Scene | null,
    attached: [] as Array<[THREE.Object3D, number]>,
    detached: [] as THREE.Object3D[],
    updates: 0,
    live: true,
    disposed: 0,
    current: null as THREE.Object3D | null,
    roots: [new THREE.Group()] as THREE.Object3D[],
    liveRoots() { return e.roots; },
    attach(figure: THREE.Object3D, setupId: number) { e.attached.push([figure, setupId]); e.current = figure; return true; },
    detach(figure: THREE.Object3D) { e.detached.push(figure); if (e.current === figure) e.current = null; },
    update() { e.updates++; return e.live && e.current !== null; },
    dispose() { e.disposed++; },
  };
  return e;
}

function make() {
  const canvas = fakeCanvas();
  const renderer = { renders: 0, setClearColor: vi.fn(), setSize: vi.fn(), render() { renderer.renders++; }, dispose: vi.fn() };
  const frames = fakeFrames();
  const effects = fakeEffects();
  let show!: (f: ShownFigure) => void;
  let liveExtras: (() => Iterable<THREE.Object3D>) | undefined;
  const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
    fetch: vi.fn(), env: { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false },
    frames: frames.sched, ResizeObserver: null, devicePixelRatio: () => 1,
    createRenderer: () => renderer as unknown as PreviewRenderer,
    createAnimator: () => stillAnimator,
    createEffects: (scene) => { effects.scene = scene; return effects as PreviewEffects; },
    createController: (figures, s, env, extras) => { show = s; liveExtras = extras; return new PreviewController(figures, s, env, extras); },
  });
  frames.step(); // the first draw, then idle
  return { renderer, frames, effects, kit, show: (f: ShownFigure) => show(f), liveExtras: () => [...(liveExtras?.() ?? [])] };
}

describe('front door preview: the figure plays its Setup DefaultScript', () => {
  it('a shown figure starts its setup\'s default script, on the group the view draws', () => {
    const { effects, show, kit } = make();
    const group = new THREE.Group();
    show({ group, heritage: 5, kind: 'appearance', setupId: 0x0200196f });
    expect(effects.attached).toEqual([[group, 0x0200196f]]);
    expect(effects.scene).toBeInstanceOf(THREE.Scene);
    let root: THREE.Object3D = group;
    while (root.parent) root = root.parent;
    expect(root).toBe(effects.scene); // the emitters live in the scene the kit renders
    kit.dispose();
  });

  it('keeps the loop running while the effects are live, and idles when they are not', () => {
    const { effects, frames, show, kit } = make();
    show({ group: new THREE.Group(), heritage: 5, kind: 'appearance', setupId: 0x0200196f });
    for (let i = 0; i < 20; i++) {
      expect(frames.pending.size, `frame ${i}`).toBe(1);
      frames.step();
    }
    expect(effects.updates).toBeGreaterThanOrEqual(20); // the emitters advance every frame
    effects.live = false;
    frames.step();
    expect(frames.pending.size).toBe(0);
    kit.dispose();
  });

  it('effects alone redraw at about 30 fps, not every 16 ms frame', () => {
    const { frames, renderer, show, kit } = make();
    show({ group: new THREE.Group(), heritage: 5, kind: 'appearance', setupId: 0x0200196f });
    frames.step(); // the new figure's own draw
    const before = renderer.renders;
    for (let i = 0; i < 60; i++) frames.step(); // 960 ms of 16 ms frames
    const drawn = renderer.renders - before;
    expect(EFFECTS_FRAME_MS).toBeGreaterThan(16);
    expect(drawn).toBeGreaterThanOrEqual(28);
    expect(drawn).toBeLessThanOrEqual(31);
    kit.dispose();
  });

  it('the frame the effects end on is drawn, even inside the frame cap (a finite script\'s last particles go)', () => {
    const { effects, frames, renderer, show, kit } = make();
    show({ group: new THREE.Group(), heritage: 5, kind: 'appearance', setupId: 0x0200196f });
    frames.step(); // drawn: the new figure
    const before = renderer.renders;
    effects.live = false; // the script ends 16 ms later, inside EFFECTS_FRAME_MS
    frames.step();
    expect(renderer.renders).toBe(before + 1);
    expect(frames.pending.size).toBe(0);
    kit.dispose();
  });

  it('the figure release counts what the effects draw as live (the kit hands the controller their roots)', () => {
    const { effects, liveExtras, kit } = make();
    expect(liveExtras()).toEqual(effects.roots);
    kit.dispose();
  });

  it('a replaced figure\'s effects stop with it; dispose stops the last and frees the player', () => {
    const { effects, show, kit } = make();
    const a = new THREE.Group();
    const b = new THREE.Group();
    show({ group: a, heritage: 5, kind: 'appearance', setupId: 0x0200196f });
    show({ group: b, heritage: 5, kind: 'look', setupId: 0x02001970 });
    expect(effects.detached).toEqual([a]);
    expect(effects.attached.map(([, id]) => id)).toEqual([0x0200196f, 0x02001970]);
    kit.dispose();
    expect(effects.detached).toEqual([a, b]);
    expect(effects.disposed).toBe(1);
  });

  it('a figure without a setup id plays nothing', () => {
    const { effects, show, kit } = make();
    show({ group: new THREE.Group(), heritage: 1, kind: 'appearance' });
    expect(effects.attached).toEqual([]);
    kit.dispose();
  });
});

const datPresent = existsSync(DAT_PATHS.portal);

describe.skipIf(!datPresent)('front door preview: the Umbraen smoke body (needs DAT files)', () => {
  let scene: THREE.Scene;
  let figure: THREE.Group;
  let effects: PreviewEffects;
  let setupId: number;
  let defaultScript: number | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let dat: any;

  beforeAll(async () => {
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ClothingRenderer } = await import('../packages/renderer/src/models/ClothingRenderer.js');
    const { AppearanceManager } = await import('../packages/renderer/src/models/AppearanceManager.js');
    const { CharacterModelBuilder } = await import('../packages/renderer/src/models/CharacterModelBuilder.js');
    const { defaultAppearanceFor, PreviewFigures } = await import('../packages/renderer/src/dreamweave/frontdoor/preview/figure.js');
    const { createPreviewEffects } = await import('../packages/renderer/src/dreamweave/frontdoor/preview/effects.js');
    const db = openDat(DAT_PATHS.portal);
    const textures = new TextureManager(db);
    const materials = new MaterialFactory(db, textures);
    const models = new ModelRenderer(db, materials);
    const setups = new SetupModelRenderer(db, models);
    const builder = new CharacterModelBuilder(db, setups, new ClothingRenderer(db, setups, models, materials), new AppearanceManager(db));
    const sex = builder.getSexCG(5 as never, 1 as never)!;
    setupId = sex.setupId;
    defaultScript = setups.loadSetupModel(setupId)?.defaultScript;
    figure = builder.buildCharacterModel(5 as never, 1 as never, defaultAppearanceFor(sex))!;
    scene = new THREE.Scene();
    scene.add(figure);
    const setupDefaultScript = (id: number) => setups.loadSetupModel(id)?.defaultScript;
    effects = createPreviewEffects(scene, { db, textures, setupDefaultScript });
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { ParticleEmitterInfo } = await import('../packages/dat-parser/src/file-types/ParticleEmitterInfo.js');
    const { resolveEmitterSprite } = await import('../packages/renderer/src/effects/EmitterSprite.js');
    dat = {
      db, textures, materials, setups, builder, sex, defaultAppearanceFor, PreviewFigures, createPreviewEffects, TextureManager,
      setupDefaultScript, DatReader, ParticleEmitterInfo, resolveEmitterSprite,
    };
  }, 120_000);

  it('the Umbraen male setup is 0x0200196F with DefaultScript 0x33001256', () => {
    expect(setupId).toBe(0x0200196f);
    expect(defaultScript).toBe(0x33001256);
  });

  it('attaching plays its five emitters into the scene; they last, and detaching removes them', () => {
    const before = scene.children.length;
    expect(effects.attach(figure, setupId)).toBe(true);
    expect(effects.liveRoots()).toHaveLength(5); // started by attach itself, before any update
    for (let i = 0; i < 30; i++) expect(effects.update(1 / 30)).toBe(true);
    const added = scene.children.length - before;
    expect(added).toBe(5); // 2 x 0x320009CF, 2 x 0x320009CE (eyes), 1 x 0x320009D0 (pelvis smoke)
    expect(effects.liveRoots()).toHaveLength(5);
    // Still live seconds later: the smoke is a standing emitter, not a burst.
    for (let i = 0; i < 90; i++) effects.update(1 / 30);
    expect(scene.children.length - before).toBe(5);
    effects.detach(figure);
    expect(scene.children.length).toBe(before);
    expect(effects.update(1 / 30)).toBe(false);
    expect(effects.liveRoots()).toEqual([]);
  });

  it('100 rounds of attach / update / detach leave the scene as it was', () => {
    const s = new THREE.Scene();
    const f = dat.builder.buildCharacterModel(5, 1, dat.defaultAppearanceFor(dat.sex)) as THREE.Group;
    s.add(f);
    const baseline = s.children.length;
    const fx: PreviewEffects = dat.createPreviewEffects(s, { db: dat.db, textures: dat.textures, setupDefaultScript: dat.setupDefaultScript });
    for (let round = 0; round < 100; round++) {
      expect(fx.attach(f, setupId)).toBe(true);
      for (let i = 0; i < 5; i++) fx.update(1 / 30);
      expect(s.children.length - baseline, `round ${round}`).toBe(5);
      fx.detach(f);
      expect(s.children.length, `round ${round}`).toBe(baseline);
      expect(fx.update(1 / 30)).toBe(false);
    }
    fx.dispose();
  });

  // No retail 0x33 script in the portal DAT carries a Sound hook (hook type 1), so the sound path is driven by a
  // synthetic one: a Sound hook (wave 0x0A000001) at time 0, served by a wrapped DAT under an unused id.
  const SOUND_SCRIPT = 0x3300fff0;
  function soundScriptDb() {
    const b = new DataView(new ArrayBuffer(4 + 4 + 8 + 12));
    b.setUint32(0, SOUND_SCRIPT, true); b.setUint32(4, 1, true); b.setFloat64(8, 0, true);
    b.setUint32(16, 1, true); b.setInt32(20, 0, true); b.setUint32(24, 0x0a000001, true);
    return { getFileData: (id: number) => ((id >>> 0) === SOUND_SCRIPT ? b.buffer.slice(0) : dat.db.getFileData(id)) };
  }

  it('a Sound hook reaches the injected sound player, and the default player takes it without a script fault', () => {
    const db = soundScriptDb();
    const calls: string[] = [];
    const recorder = new Proxy({}, {
      get: (_t, key) => { calls.push(String(key)); return key === 'playPositionalSound' ? () => Promise.resolve() : 1; },
    });
    const f = new THREE.Group();
    const s = new THREE.Scene();
    s.add(f);
    const loud: PreviewEffects = dat.createPreviewEffects(s, { db, textures: dat.textures, setupDefaultScript: () => SOUND_SCRIPT, soundPlayer: recorder });
    expect(loud.attach(f, 1)).toBe(true);
    loud.update(1 / 30);
    expect(calls).toContain('playPositionalSound');
    loud.dispose();
    // The default (PREVIEW_SILENT_SOUND): the same hook runs without a throw (it chains .catch on the result).
    // A throwing hook is contained by PhysicsScriptPlayer.scriptFault, which logs it and drops the object's
    // scripts: no such log.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const quiet: PreviewEffects = dat.createPreviewEffects(s, { db, textures: dat.textures, setupDefaultScript: () => SOUND_SCRIPT });
      quiet.attach(f, 1);
      quiet.update(1 / 30);
      quiet.dispose();
      expect(errors.mock.calls.filter((c) => String(c[0]).includes('PhysicsScript error'))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it('a solid-colour emitter still plays: Setup 0x02000BA6 (script 0x33000453, emitter 0x320002C2)', () => {
    expect(dat.setupDefaultScript(0x02000ba6)).toBe(0x33000453);
    const s = new THREE.Scene();
    const f = new THREE.Group();
    s.add(f);
    const fx: PreviewEffects = dat.createPreviewEffects(s, { db: dat.db, textures: dat.textures, setupDefaultScript: dat.setupDefaultScript });
    expect(fx.attach(f, 0x02000ba6)).toBe(true);
    // Its emitter (surface type 0x10011: solid colour, additive, no Base1Image) is a short burst, live from
    // attach for ~0.3 s.
    expect(fx.liveRoots()).toHaveLength(1);
    expect(fx.update(1 / 30)).toBe(true);
    fx.dispose();
  });

  // Hiding the sprite texture 0x060038AF leaves each emitter's GfxObj resolved with map-less surfaces
  // (resolveEmitterSprite still builds it): drawn, they were the black squares of the first preview build.
  it('an emitter whose sprite carries no texture is left out (no solid squares)', () => {
    const hidden = { getFileData: (id: number) => ((id >>> 0) === 0x060038af ? null : dat.db.getFileData(id)) };
    const s = new THREE.Scene();
    const f = dat.builder.buildCharacterModel(5, 1, dat.defaultAppearanceFor(dat.sex)) as THREE.Group;
    s.add(f);
    const baseline = s.children.length;
    const fx: PreviewEffects = dat.createPreviewEffects(s, { db: hidden, textures: new dat.TextureManager(hidden), setupDefaultScript: dat.setupDefaultScript });
    fx.attach(f, setupId);
    for (let i = 0; i < 30; i++) fx.update(1 / 30);
    expect(s.children.length - baseline).toBe(0);
    expect(fx.liveRoots()).toEqual([]);
    fx.dispose();
  });

  it('swapping figures through the controller never disposes the live smoke sprite (the release counts the emitters)', async () => {
    const s = new THREE.Scene();
    const fx: PreviewEffects = dat.createPreviewEffects(s, { db: dat.db, textures: dat.textures, setupDefaultScript: dat.setupDefaultScript });
    let up: THREE.Object3D | null = null;
    // The kit's show (kit.ts): the old figure's effects stop, the new figure's start.
    const show = (f: ShownFigure) => {
      if (up) { fx.detach(up); s.remove(up); }
      s.add(f.group);
      fx.attach(f.group, f.setupId!);
      up = f.group;
    };
    const app = dat.defaultAppearanceFor(dat.sex);
    const figures = {
      fetcher: { ensure: async () => ({ fetched: [], unknownRoots: [] }), pack: async () => ({}) },
      sex: () => dat.sex,
      optionRoots: () => [],
      appearanceRoots: () => [],
      prepareAppearance: async () => [],
      buildAppearance: () => ({ group: dat.builder.buildCharacterModel(5, 1, app), misses: [], unknownReads: [] }),
      // The real release (PreviewFigures.releaseExcept) over the real texture and material caches.
      releaseExcept: (live: Iterable<THREE.Object3D>) => dat.PreviewFigures.prototype.releaseExcept.call({ materials: dat.materials, textures: dat.textures, lod: { updateParts() {} } }, live),
    };
    const env = { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false };
    // The emitters' sprite textures (resolveEmitterSprite caches them per DAT + texture manager, so these are
    // the objects the systems draw), watched from before the first figure is shown.
    const maps = new Set<THREE.Texture>();
    for (const id of [0x320009ce, 0x320009cf, 0x320009d0]) {
      const info = new dat.ParticleEmitterInfo(new dat.DatReader(dat.db.getFileData(id)));
      const sp = dat.resolveEmitterSprite(info, dat.db, dat.textures);
      for (const subs of sp?.gfx?.gfxObjs ?? []) for (const sub of subs) if (sub.surface.map) maps.add(sub.surface.map);
      if (sp?.map) maps.add(sp.map);
    }
    expect(maps.size).toBeGreaterThan(0);
    const disposed: THREE.Texture[] = [];
    for (const t of maps) t.addEventListener('dispose', () => disposed.push(t));
    const c = new PreviewController(figures as never, show, env, () => fx.liveRoots());
    // A throw inside the release is swallowed into an 'unavailable' status: watch for it, so a release that never
    // ran cannot pass for one that kept the sprites.
    const states: string[] = [];
    c.onStatus((st) => states.push(st.state));
    for (let round = 0; round < 4; round++) {
      await c.setAppearance(5, 1, { ...app });
      for (let i = 0; i < 10; i++) fx.update(1 / 30);
    }
    expect(c.stats.shown).toBe(4);
    expect(states).not.toContain('unavailable');
    expect(disposed).toEqual([]);
    fx.dispose();
  });
});
