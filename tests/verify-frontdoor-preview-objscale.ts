/**
 * DreamWeave front door preview: the figure is drawn at the world's ObjScale.
 *
 * Owner report (2026-11-30): the Empyrean paper doll's eye glow sat on its
 * forehead. The Empyrean Setups' DefaultScripts (0x33001285 male, 0x33001284
 * female) hang emitter 0x320009E3 on the head part (16) at offsets such as
 * (+-0.041, -0.11, 0.138). In the world the player's model is drawn at its
 * ObjScale (ACE PlayerFactory.Create: DefaultScale = sex.Scale / 100, 1.2 for
 * an Empyrean male; world/LocalPlayerObject.ts initLocalPlayerObject), while
 * ParticleSystem applies the hook offset in the part's UNSCALED frame. The
 * offsets are therefore authored for the scaled body: on the head's own mesh
 * the glow sits at offset / 1.2. The preview drew the figure unscaled, so the
 * glow landed at 1.2x the eyes' distance from the head part's origin: up on
 * the forehead and wider apart.
 *
 * The kit block (no DATs, no WebGL) pins the wiring: the controller hands the
 * sex's scale over, the kit draws the figure at it, and the camera scales with
 * it so the body frames exactly as before. The DAT block plays the real
 * Empyrean scripts on real Empyrean figures and compares each emitter's
 * position on the head mesh with the same figure set up the world's way.
 */
import { describe, expect, it, beforeAll, afterEach, vi } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import {
  createCharacterPreview, type FrameScheduler, type PreviewAnimator, type PreviewRenderer,
} from '../packages/renderer/src/dreamweave/frontdoor/preview/kit.js';
import { PreviewController, type ShownFigure } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import { sexObjScale, type CharacterLook, type PreviewFigures } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';
import type { PreviewEffects } from '../packages/renderer/src/dreamweave/frontdoor/preview/effects.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

function fakeCanvas() {
  const c = new EventTarget() as EventTarget & Record<string, unknown>;
  Object.assign(c, { width: 300, height: 400, clientWidth: 300, clientHeight: 400, style: {}, parentElement: null, setPointerCapture: () => undefined });
  return c;
}

function fakeFrames() {
  const pending = new Map<number, (now: number) => void>();
  let next = 1, now = 0;
  const sched: FrameScheduler = {
    request: (cb) => { const id = next++; pending.set(id, cb); return id; },
    cancel: (id) => { pending.delete(id); },
  };
  return { sched, pending, step() { now += 40; const cbs = [...pending.values()]; pending.clear(); for (const cb of cbs) cb(now); } };
}

const stillAnimator: PreviewAnimator = {
  bind: () => undefined, start: () => true, stop: () => true, update: () => false, playing: false, currentMode: 'idle', dispose: () => undefined,
};

const noEffects: PreviewEffects = {
  attach: () => false, detach: () => undefined, update: () => false, liveRoots: () => [], dispose: () => undefined,
};

/** A kit over fakes; `renders` records the camera of every draw (its view-projection, and the scene drawn). */
function makeKit(createEffects?: (scene: THREE.Scene) => PreviewEffects) {
  const canvas = fakeCanvas();
  const draws: Array<{ viewProj: THREE.Matrix4; near: number }> = [];
  const renderer = {
    setClearColor: vi.fn(), setSize: vi.fn(), dispose: vi.fn(),
    render(scene: THREE.Object3D, camera: THREE.PerspectiveCamera) {
      scene.updateMatrixWorld(true);
      draws.push({ viewProj: new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), near: camera.near });
    },
  };
  const frames = fakeFrames();
  let show!: (f: ShownFigure) => void;
  const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
    fetch: vi.fn(), env: { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false },
    frames: frames.sched, ResizeObserver: null, devicePixelRatio: () => 1,
    createRenderer: () => renderer as unknown as PreviewRenderer,
    createAnimator: () => stillAnimator,
    createEffects: (scene) => (createEffects ? createEffects(scene) : noEffects),
    createController: (figures, s, env, extras) => { show = s; return new PreviewController(figures, s, env, extras); },
  });
  frames.step();
  return { kit, frames, draws, show: (f: ShownFigure) => show(f) };
}

/** A figure stand-in: a setup group with a head part (part_16) where the human setups put it (three axes). */
function headFigure(): { group: THREE.Group; head: THREE.Object3D } {
  const group = new THREE.Group();
  const head = new THREE.Group();
  head.name = 'part_16';
  head.position.set(0, 1.5875, -0.0134);
  head.rotation.set(0, Math.PI, 0);
  group.add(head);
  return { group, head };
}

/** Where a point of the head part's own mesh lands on screen (NDC) in the last draw. */
function ndc(draw: { viewProj: THREE.Matrix4 }, head: THREE.Object3D, local: THREE.Vector3): THREE.Vector3 {
  return head.localToWorld(local.clone()).applyMatrix4(draw.viewProj);
}

describe('front door preview: the figure is drawn at the world ObjScale (no DATs)', () => {
  it('sexObjScale is the chargen sex scale as a fraction (ACE PlayerFactory: DefaultScale = Scale / 100)', () => {
    expect(sexObjScale({ scale: 120 })).toBeCloseTo(1.2, 9);
    expect(sexObjScale({ scale: 115 })).toBeCloseTo(1.15, 9);
    expect(sexObjScale({ scale: 100 })).toBe(1);
    expect(sexObjScale({ scale: 0 })).toBe(1);
    expect(sexObjScale(null)).toBe(1);
  });

  it('the controller hands the heritage + sex scale to the view, for a creator appearance and for a summary look', async () => {
    const shown: ShownFigure[] = [];
    const figures = {
      fetcher: { pack: async () => ({}), ensure: async () => ({ fetched: [], unknownRoots: [] }) },
      sex: (h: number, g: number) => (h === 9 ? { scale: g === 1 ? 120 : 115, setupId: g === 1 ? 0x02001a16 : 0x02001a10, hairStyleList: [] } : { scale: 100, setupId: 0x02000001, hairStyleList: [] }),
      appearanceRoots: () => [], optionRoots: () => [],
      prepareAppearance: async () => [],
      buildAppearance: () => ({ group: new THREE.Group(), misses: [], unknownReads: [] }),
      prepareLook: async (look: CharacterLook) => ({ look, dropped: 0, fetched: [] }),
      buildLook: () => ({ group: new THREE.Group(), misses: [], unknownReads: [] }),
      releaseExcept: () => 0,
    };
    const c = new PreviewController(figures as unknown as PreviewFigures, (f) => shown.push(f), { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false });
    await c.setAppearance(9, 1, {} as never);
    await c.setAppearance(9, 2, {} as never);
    await c.setAppearance(1, 1, {} as never);
    const look = { setup: 0x02001a16, motion: 0, palette: 0, sub_palettes: [], texture_changes: [], anim_parts: [] } as CharacterLook;
    await c.setLook(look, { heritage: 9, gender: 1 });
    await c.setLook(null, { heritage: 9, gender: 2 });
    expect(shown.map((f) => [f.kind, f.objScale])).toEqual([
      ['appearance', 1.2], ['appearance', 1.15], ['appearance', 1], ['look', 1.2], ['look', 1.15],
    ]);
    c.dispose();
  });

  it('a scaled figure is drawn at its ObjScale, and frames exactly as the same figure unscaled (camera and near plane scale with it)', () => {
    const plain = makeKit();
    const a = headFigure();
    plain.show({ group: a.group, heritage: 9, kind: 'appearance' });
    plain.frames.step();
    const scaled = makeKit();
    const b = headFigure();
    scaled.show({ group: b.group, heritage: 9, kind: 'appearance', objScale: 1.2 });
    scaled.frames.step();
    const ws = new THREE.Vector3();
    b.head.getWorldScale(ws);
    expect([ws.x, ws.y, ws.z].map((v) => +v.toFixed(9))).toEqual([1.2, 1.2, 1.2]);
    // Points of the head mesh (crown, chin, an eye) and of the feet land on the same pixels.
    for (const p of [new THREE.Vector3(0, 0.23, 0), new THREE.Vector3(0, -0.06, 0.1), new THREE.Vector3(0.034, 0.115, 0.09), new THREE.Vector3(0, -1.58, 0)]) {
      const pa = ndc(plain.draws.at(-1)!, a.head, p), pb = ndc(scaled.draws.at(-1)!, b.head, p);
      expect(pb.x).toBeCloseTo(pa.x, 9);
      expect(pb.y).toBeCloseTo(pa.y, 9);
    }
    expect(scaled.draws.at(-1)!.near).toBeCloseTo(plain.draws.at(-1)!.near * 1.2, 9);
    // The zoomed-in face camera too.
    plain.kit.zoom(10); scaled.kit.zoom(10);
    for (let i = 0; i < 200 && (plain.frames.pending.size || scaled.frames.pending.size); i++) { plain.frames.step(); scaled.frames.step(); }
    const eye = new THREE.Vector3(0.034, 0.115, 0.09);
    const za = ndc(plain.draws.at(-1)!, a.head, eye), zb = ndc(scaled.draws.at(-1)!, b.head, eye);
    expect(zb.x).toBeCloseTo(za.x, 9);
    expect(zb.y).toBeCloseTo(za.y, 9);
    // The next figure (unscaled) draws at 1 again.
    const c = headFigure();
    scaled.show({ group: c.group, heritage: 1, kind: 'appearance' });
    c.head.getWorldScale(ws);
    expect(ws.x).toBe(1);
    plain.kit.dispose(); scaled.kit.dispose();
  });
});

const datPresent = existsSync(DAT_PATHS.portal);

/** An emitter's origin, in AC axes (ParticleSystem.emitterOrigin: the parent frame plus the hook offset, unscaled). */
type WithOrigin = { emitterOrigin(out: THREE.Vector3): THREE.Vector3 };

describe.skipIf(!datPresent)('front door preview: the Empyrean eye glow sits where the world puts it (needs DAT files)', () => {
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
    const { defaultAppearanceFor } = await import('../packages/renderer/src/dreamweave/frontdoor/preview/figure.js');
    const { createPreviewEffects } = await import('../packages/renderer/src/dreamweave/frontdoor/preview/effects.js');
    const { SpellEffects } = await import('../packages/renderer/src/effects/SpellEffects.js');
    const { initLocalPlayerObject } = await import('../packages/renderer/src/world/LocalPlayerObject.js');
    const db = openDat(DAT_PATHS.portal);
    const textures = new TextureManager(db);
    const materials = new MaterialFactory(db, textures);
    const models = new ModelRenderer(db, materials);
    const setups = new SetupModelRenderer(db, models);
    const builder = new CharacterModelBuilder(db, setups, new ClothingRenderer(db, setups, models, materials), new AppearanceManager(db));
    const setupDefaultScript = (id: number) => setups.loadSetupModel(id)?.defaultScript;
    dat = { db, textures, setups, builder, defaultAppearanceFor, createPreviewEffects, SpellEffects, initLocalPlayerObject, setupDefaultScript };
  }, 120_000);

  afterEach(() => { vi.restoreAllMocks(); });

  /**
   * Play `setupId`'s DefaultScript on `figure` (already in `scene` and placed), advance it, and return each
   * emitter's origin in the head part's own frame (three axes), sorted.
   */
  function headLocalEmitters(scene: THREE.Scene, figure: THREE.Group, play: (scene: THREE.Scene) => PreviewEffects, setupId: number): number[][] {
    const spawn = vi.spyOn(dat.SpellEffects.prototype, 'spawnParticleEffect');
    const fx = play(scene);
    expect(fx.attach(figure, setupId)).toBe(true);
    fx.update(1 / 30);
    const systems = spawn.mock.results.map((r) => r.value as unknown as WithOrigin);
    spawn.mockRestore();
    return onHead(scene, figure, systems);
  }

  /** Each system's emitter origin in the figure's head part frame (three axes), sorted by x. */
  function onHead(scene: THREE.Scene, figure: THREE.Group, systems: WithOrigin[]): number[][] {
    const head = figure.children.find((c) => c.name === 'part_16')!;
    expect(head).toBeTruthy();
    scene.updateMatrixWorld(true);
    return systems.map((s) => {
      const ac = s.emitterOrigin(new THREE.Vector3());
      const local = head.worldToLocal(new THREE.Vector3(ac.x, ac.z, ac.y));
      return [local.x, local.y, local.z].map((v) => +v.toFixed(4));
    }).sort((p, q) => p[0] - q[0]);
  }

  for (const [gender, setupId, script, scale] of [[1, 0x02001a16, 0x33001285, 120], [2, 0x02001a10, 0x33001284, 115]] as const) {
    it(`Empyrean ${gender === 1 ? 'male' : 'female'}: setup 0x${setupId.toString(16)} plays 0x${script.toString(16)}, scale ${scale}; the glow lands on the head mesh where the world's does`, () => {
      const sex = dat.builder.getSexCG(9, gender);
      expect(sex.setupId >>> 0).toBe(setupId);
      expect(sex.scale).toBe(scale);
      expect(dat.setupDefaultScript(setupId)).toBe(script);
      const app = dat.defaultAppearanceFor(sex);

      // The reference: the world's arrangement. initLocalPlayerObject scales the model by the ObjScale ACE sends
      // (PlayerFactory: DefaultScale = Scale / 100), then the world's PhysicsScriptPlayer plays the script on it.
      const worldScene = new THREE.Scene();
      const worldFigure = dat.builder.buildCharacterModel(9, gender, app) as THREE.Group;
      dat.initLocalPlayerObject(worldFigure, { name: 'ref', setupId, objScale: scale / 100 });
      worldScene.add(worldFigure);
      const world = headLocalEmitters(worldScene, worldFigure, (s) => dat.createPreviewEffects(s, dat), setupId);

      // The preview: the kit shows the figure the controller built, with the scale the controller hands over.
      const previewFigure = dat.builder.buildCharacterModel(9, gender, app) as THREE.Group;
      let kitScene!: THREE.Scene;
      const spawn = vi.spyOn(dat.SpellEffects.prototype, 'spawnParticleEffect');
      const k = makeKit((scene) => { kitScene = scene; return dat.createPreviewEffects(scene, dat); });
      k.show({ group: previewFigure, heritage: 9, kind: 'appearance', setupId, objScale: sexObjScale(sex) });
      k.frames.step();
      const systems = spawn.mock.results.map((r) => r.value as unknown as WithOrigin);
      spawn.mockRestore();
      expect(systems).toHaveLength(2); // the two eyes
      const preview = onHead(kitScene, previewFigure, systems);

      expect(world).toHaveLength(2);
      expect(preview).toEqual(world);
      // On the head's own mesh the glow is the hook offset / ObjScale: the unscaled offset was the forehead.
      const hookZ = gender === 1 ? 0.138 : 0.128;
      const up = Math.max(...preview.map((p) => p[1]));
      expect(up).toBeCloseTo(hookZ / (scale / 100), 3);
      k.kit.dispose();
    });
  }
});
