/**
 * BUG.teleport-leaves-stale-objects — after a teleport the objects of the
 * previous area stayed in the ServerObjectManager with their scripts, sounds
 * and lights running (Holtburg portal hums were recorded inside a dungeon).
 *
 * Retail (see packages/renderer/src/world/ObjectMaint.ts): an object whose
 * cell is released leaves visibility (CPhysicsObj::leave_visibility
 * @ 00514220) — not drawn, lights out of the cells, `update_object`
 * @ 00515d10 frozen — and is queued for destruction
 * NONVISIBLE_OBJECT_DESTRUCTION_TIME (25 s) later
 * (CObjectMaint::AddObjectToBeDestroyed @ 00508f70 / UseTime @ 005089b0 →
 * DeleteObject @ 00508460). Back in a loaded cell it leaves the queue
 * (prepare_to_enter_world @ 00511fa0). Which cells are loaded:
 * CellManager::ChangePosition @ 004559b0 (the full-detail 3×3 of the
 * landscape grid around an outdoor / SeenOutside viewer — LScape::get_landblock
 * @ 00505e40 has no cells elsewhere; a sealed env-cell viewer releases the
 * landscape).
 *
 * BUG.ghost-objects (2026-10-11) — the ring was the whole Landscape Draw
 * Distance (8 blocks): objects the server stopped mentioning (ACE / GDLE
 * update only the 3×3) stayed forever — monsters that died while the player
 * was away, a fellow who went to the lifestone, an NPC twice under two guids.
 *
 * BUG.default-script-80-cap — every object plays its Setup DefaultScript
 * (no 80-script cap).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as THREE from 'three';
import { PhysicsState } from '@ac/shared';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { isCellLoaded, NONVISIBLE_OBJECT_DESTRUCTION_TIME, type ViewerLoadPoint } from '../packages/renderer/src/world/ObjectMaint.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { DatLightBudget } from '../packages/renderer/src/effects/DatLightBudget.js';
import { objectLightsOf, setObjectLightSink } from '../packages/renderer/src/effects/ObjectLights.js';
import { playCreationDefaultScript } from '../packages/renderer/src/effects/PlayScriptResolve.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import type { PhysicsScript } from '../packages/dat-parser/src/index.js';
import type { LightInfo } from '../packages/dat-parser/src/file-types/SetupModel.js';

afterEach(() => setObjectLightSink(null));

const HOLTBURG = 0xA9B4FFFF >>> 0;

function viewer(over: Partial<ViewerLoadPoint> = {}): ViewerLoadPoint {
  return { viewerCellId: HOLTBURG, sealed: false, midRadius: 8, isSeenOutside: () => true, ...over };
}

describe('ObjectMaint.isCellLoaded — CellManager::ChangePosition', () => {
  it('outdoors: the full-detail 3×3 of the LScape grid around the viewer (Chebyshev), land and SeenOutside cells', () => {
    const v = viewer();
    expect(isCellLoaded(0xA9B40021, v)).toBe(true);
    expect(isCellLoaded(0xAAB4FFFF, v)).toBe(true); // 1 block east
    expect(isCellLoaded(0xA8B3003A, v)).toBe(true); // 1 west, 1 south
    expect(isCellLoaded(0xABB4FFFF, v)).toBe(false); // 2 blocks east: terrain only, no cells
    expect(isCellLoaded(0xB1B4FFFF, v)).toBe(false); // 8 blocks east, the grid's edge
    expect(isCellLoaded(0xA9B60001, v)).toBe(false); // 2 north
    expect(isCellLoaded(0xA9B40105, v)).toBe(true); // a building interior
    expect(isCellLoaded(0xAAB50105, v)).toBe(true); // a building interior on a neighbouring block
    expect(isCellLoaded(0xABB40105, v)).toBe(false); // a building 2 blocks off (CEnvCell::release_visible)
    expect(isCellLoaded(0xA9B40105, viewer({ isSeenOutside: () => false }))).toBe(false); // a dungeon under the town
    expect(isCellLoaded(0, v)).toBe(false);
  });

  it('whatever the Landscape Draw Distance: objects live on the full-detail blocks only', () => {
    for (const midRadius of [1, 3, 5, 8, 11, 15, 25]) {
      const v = viewer({ midRadius });
      expect(isCellLoaded(0xAAB5FFFF, v)).toBe(true);
      expect(isCellLoaded(0xABB4FFFF, v)).toBe(false);
      expect(isCellLoaded(0xB2B4FFFF, v)).toBe(false);
    }
  });

  it('a sealed dungeon viewer releases the landscape: only its landblock\'s env cells stay', () => {
    const v = viewer({ viewerCellId: 0x01D90108, sealed: true });
    expect(isCellLoaded(0x01D9011A, v)).toBe(true);
    expect(isCellLoaded(0x01D9FFFF, v)).toBe(false);
    expect(isCellLoaded(HOLTBURG, v)).toBe(false);
    expect(isCellLoaded(0x01DA0108, v)).toBe(false);
  });

  it('the destruction delay is the retail NONVISIBLE_OBJECT_DESTRUCTION_TIME', () => {
    expect(NONVISIBLE_OBJECT_DESTRUCTION_TIME).toBe(25);
  });
});

function light(): LightInfo {
  return {
    viewerSpaceLocation: { origin: { x: 0, y: 0, z: 1 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
    color: 0xffc89664, intensity: 3, falloff: 8, coneAngle: 0,
  } as LightInfo;
}

function createData(guid: number, landblock: number, over: Record<string, unknown> = {}) {
  return {
    guid, name: `Portal ${guid.toString(16)}`, weenieClassId: 1, itemType: 0x10000, setupId: 0x020001B3,
    position: { landblock, x: 10, y: 10, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 },
    motionTableId: 0, iconId: 0, physicsState: PhysicsState.LightingOn, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0,
    wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0,
    maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0,
    velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0,
    defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0,
    ...over,
  };
}

/** A portal-like DefaultScript: an endless emitter + a hum that CallPES-loops every 2.7 s. */
function humScript(): PhysicsScript {
  const s = {
    id: 0x3300067A,
    steps: [
      { startTime: 0, hook: { hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: 0x320009D9, partIndex: 0xFFFFFFFF, offset: { origin: { x: 0, y: 0, z: 0 } }, emitterId: 7 } },
      { startTime: 0, hook: { hookType: AnimationHookType.SoundTweaked, direction: 0, soundId: 0x0A00038E, probability: 1, priority: 0, volume: 0.05 } },
      { startTime: 2.7, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0A00038E } },
    ],
  };
  return s as unknown as PhysicsScript;
}

/** The wiring main.ts does: SOM + the real script player + the real light pool. */
function rig() {
  const scene = new THREE.Scene();
  const budget = new DatLightBudget(scene, { fixedLightCount: true });
  setObjectLightSink(budget);
  const smr = { createSetupMeshWithOverrides: () => new THREE.Group(), loadSetupModel: () => ({ lights: new Map([[0, light()]]), defaultScript: 0x3300067A }) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const som = new ServerObjectManager(smr as any, { loadPaletteColors: () => null } as any, scene);
  const systems = new Set<{ object3D: THREE.Object3D }>();
  const sounds: number[] = [];
  const player = new PhysicsScriptPlayer({
    spellEffects: {
      spawnParticleEffect: () => { const s = { object3D: new THREE.Object3D(), stop() {} }; systems.add(s); return s; },
      removeParticleSystem: (s: { object3D: THREE.Object3D }) => { systems.delete(s); },
    } as never,
    soundPlayer: { playPositionalSound: vi.fn(async (id: number) => { sounds.push(id); }) } as never,
    loadEmitterInfo: (id: number) => ({ id, hwGfxObjId: 0x01000001, lifespan: 1, lifespanRand: 0, totalSeconds: 0, totalParticles: 0 } as never),
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    setLights: (anchor, on) => { const o = som.objectForMesh(anchor); if (o) som.setLights(o.guid, on); },
  });
  som.onObjectCreated = (obj) => {
    playCreationDefaultScript(obj.mesh!, 0x3300067A, () => humScript(), (script, anchor) => player.play(script, anchor));
  };
  som.onObjectLeftWorld = (obj) => { if (obj.mesh) player.setAnchorSuspended(obj.mesh, true); };
  som.onObjectReenteredWorld = (obj) => { if (obj.mesh) player.setAnchorSuspended(obj.mesh, false); };
  som.onObjectDeleted = (obj) => { if (obj.mesh) player.stopForAnchor(obj.mesh); };
  return { scene, budget, som, player, systems, sounds };
}

describe('ServerObjectManager.updateObjectMaint — leave visibility, freeze, destroy after 25 s', () => {
  it('a teleport away hides + freezes the old area (no hum, no lights, no emitters) and deletes it 25 s later', () => {
    const { scene, budget, som, player, systems, sounds } = rig();
    const portal = som.createObject(createData(0x7A9B4001, 0xA9B40021) as never)!;
    const mesh = portal.mesh!;
    let v = viewer();
    const loaded = (id: number) => isCellLoaded(id, v);
    som.updateObjectMaint(loaded, 100);
    expect(mesh.visible).toBe(true);
    expect(systems.size).toBe(1);
    expect(sounds.length).toBe(1);
    expect(objectLightsOf(mesh)).toHaveLength(1);
    budget.update(new THREE.Vector3(), 0);

    // Teleport into a dungeon (sealed): the landscape is released.
    v = viewer({ viewerCellId: 0x01D90108, sealed: true });
    som.updateObjectMaint(loaded, 101);
    expect(portal.lostCell).toBe(true);
    expect(som.lostObjectCount).toBe(1);
    expect(mesh.visible).toBe(false);
    expect([...systems].every((s) => s.object3D.visible === false)).toBe(true);
    budget.update(new THREE.Vector3(), 10);
    expect(objectLightsOf(mesh)[0].visible).toBe(false);
    // Frozen: 10 s pass, the 2.7 s hum never fires.
    player.update(10);
    expect(sounds.length).toBe(1);
    expect(player.isAnchorSuspended(mesh)).toBe(true);

    // 24.9 s after leaving it is still known…
    som.updateObjectMaint(loaded, 101 + 24.9);
    expect(som.getObject(portal.guid)).toBeDefined();
    // …at 25 s it is gone, with everything anchored on it.
    som.updateObjectMaint(loaded, 101 + NONVISIBLE_OBJECT_DESTRUCTION_TIME);
    expect(som.getObject(portal.guid)).toBeUndefined();
    expect(som.lostObjectCount).toBe(0);
    expect(systems.size).toBe(0);
    expect(player.activeCount).toBe(0);
    expect(mesh.parent).toBeNull();
    expect(scene.children.filter((c) => c.name === 'object-light-carrier')).toHaveLength(0);
  });

  it('coming back within 25 s: the object reappears and its scripts carry on', () => {
    const { som, player, systems, sounds } = rig();
    const portal = som.createObject(createData(0x7A9B4002, 0xA9B40021) as never)!;
    let v = viewer();
    const loaded = (id: number) => isCellLoaded(id, v);
    som.updateObjectMaint(loaded, 0);
    player.update(1.0);
    v = viewer({ viewerCellId: 0x01D90108, sealed: true });
    som.updateObjectMaint(loaded, 1);
    player.update(20);
    expect(sounds.length).toBe(1);
    v = viewer();
    som.updateObjectMaint(loaded, 20);
    expect(portal.lostCell).toBe(false);
    expect(portal.mesh!.visible).toBe(true);
    expect([...systems].every((s) => s.object3D.visible)).toBe(true);
    // The script resumes at 1.0 s: the 2.7 s hum is 1.7 s away, not 20 s late.
    player.update(1.6);
    expect(sounds.length).toBe(1);
    player.update(0.2);
    expect(sounds.length).toBe(2);
    // No longer queued: long after the old deadline it is still there.
    som.updateObjectMaint(loaded, 100);
    expect(som.getObject(portal.guid)).toBeDefined();
  });

  it('a server position update into a loaded cell brings a lost object back; a wielded item follows its wielder; carried items are never queued', () => {
    const { som } = rig();
    const creature = som.createObject(createData(0x80000010, 0x01D90108) as never)!; // dungeon, seen from Holtburg
    const sword = som.createObject(createData(0x80000011, 0, { position: null, wielderId: 0x80000010 }) as never)!;
    const pack = som.createObject(createData(0x80000012, 0, { position: null }) as never)!;
    som.keepsOutOfWorld = (g) => g === pack.guid; // one of ours (main.ts asks the inventory); nobody's: verify-held-items-never-released
    const v = viewer();
    const loaded = (id: number) => isCellLoaded(id, v);
    som.updateObjectMaint(loaded, 0);
    expect(creature.lostCell).toBe(true);
    expect(sword.lostCell).toBe(true);
    expect(pack.lostCell).toBeFalsy();
    som.updatePosition({ guid: creature.guid, flags: 0x4, landblock: 0xA9B40022, x: 5, y: 5, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 } as never);
    som.updateObjectMaint(loaded, 1);
    expect(creature.lostCell).toBe(false);
    expect(sword.lostCell).toBe(false);
    som.updateObjectMaint(loaded, 60);
    expect(som.getObject(pack.guid)).toBeDefined();
    expect(som.getObject(creature.guid)).toBeDefined();
  });

  it('a lost object does not animate or interpolate (update_object returns at once)', () => {
    const { som } = rig();
    const obj = som.createObject(createData(0x80000020, 0xA9B40021) as never)!;
    som.updatePosition({ guid: obj.guid, flags: 0x4, landblock: 0x01D90108, x: 50, y: 50, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 } as never);
    const v = viewer();
    som.updateObjectMaint((id) => isCellLoaded(id, v), 0);
    expect(obj.lostCell).toBe(true);
    const before = obj.mesh!.position.clone();
    som.updateAnimations(1);
    expect(obj.mesh!.position.equals(before)).toBe(true);
  });

  it('ten teleports: nothing accumulates — objects, scripts, emitters, lights and scene nodes return to the baseline', () => {
    const { scene, som, player, systems } = rig();
    const baselineChildren = scene.children.length;
    let v = viewer();
    const loaded = (id: number) => isCellLoaded(id, v);
    let t = 0;
    let guid = 0x7A000000;
    for (let i = 0; i < 10; i++) {
      // Arrive in a town: the server sends its 30 portals / lamps.
      const block = (((0x10 + i * 0x10) << 24) | (0x20 << 16) | 0xFFFF) >>> 0;
      v = viewer({ viewerCellId: block });
      for (let k = 0; k < 30; k++) som.createObject(createData(guid++, (block & 0xFFFF0000 | 0x0021) >>> 0) as never);
      som.updateObjectMaint(loaded, t);
      player.update(1);
      t += 30; // …and stay past the 25 s destruction delay before the next hop.
    }
    v = viewer({ viewerCellId: 0x01D90108, sealed: true });
    som.updateObjectMaint(loaded, t);
    som.updateObjectMaint(loaded, t + NONVISIBLE_OBJECT_DESTRUCTION_TIME);
    expect(som.getAllObjects().size).toBe(0);
    expect(player.activeCount).toBe(0);
    expect(systems.size).toBe(0);
    expect(scene.children.length).toBe(baselineChildren);
  });
});

describe('BUG.default-script-80-cap — no cap on DefaultScripts', () => {
  it('the 200th object still plays its Setup DefaultScript', () => {
    const { som, player, systems } = rig();
    for (let i = 0; i < 200; i++) som.createObject(createData(0x7B000000 + i, 0xA9B40021) as never);
    expect(player.activeCount).toBe(200);
    expect(systems.size).toBe(200);
  });

  it('playCreationDefaultScript plays whatever else is running, and nothing without a DefaultScript', () => {
    const play = vi.fn();
    const script = { id: 1, steps: [] } as unknown as PhysicsScript;
    expect(playCreationDefaultScript('a', 0x3300067A, () => script, play)).toBe(0x3300067A);
    expect(play).toHaveBeenCalledWith(script, 'a');
    expect(playCreationDefaultScript('a', 0, () => script, play)).toBeUndefined();
    expect(playCreationDefaultScript('a', 0x33000001, () => null, play)).toBeUndefined();
    expect(play).toHaveBeenCalledTimes(1);
  });
});

// BUG.ac1999-world-objects-missing-after-login diagnostic — each pass that
// changed something reports who left (guid + cell) and who was destroyed;
// quiet passes report nothing.
describe('ServerObjectManager.onObjectMaintReport', () => {
  it('reports the leave, stays quiet while waiting, then reports the destroy', () => {
    const { som } = rig();
    const portal = som.createObject(createData(0x7A9B4001, 0xA9B40021) as never)!;
    const reports: Array<{ left: Array<{ guid: number; cell: number }>; destroyed: number[] }> = [];
    som.onObjectMaintReport = (r) => { reports.push(r); };
    let v = viewer();
    const loaded = (id: number) => isCellLoaded(id, v);
    som.updateObjectMaint(loaded, 100);
    expect(reports).toEqual([]);
    v = viewer({ viewerCellId: 0x01D90108, sealed: true });
    som.updateObjectMaint(loaded, 101);
    expect(reports).toEqual([{ left: [{ guid: portal.guid, cell: 0xA9B40021 }], destroyed: [] }]);
    som.updateObjectMaint(loaded, 110);
    expect(reports).toHaveLength(1);
    som.updateObjectMaint(loaded, 101 + NONVISIBLE_OBJECT_DESTRUCTION_TIME);
    expect(reports[1]).toEqual({ left: [], destroyed: [portal.guid] });
  });
});

// BUG.ac1999-world-objects-missing-after-login diagnostic — the removal
// journal: a pass that took BULK_REMOVAL_REPORT or more objects out of the
// table reports each with its path; fewer, or a teardown, report nothing.
describe('ServerObjectManager.onBulkRemoval', () => {
  const statics = (som: ServerObjectManager, n: number) =>
    Array.from({ length: n }, (_, i) => som.createObject(createData(0x7017e000 + i, 0x017e0104) as never)!.guid);

  it('five server deletes in one pass are reported with their reason; four are not', () => {
    const { som } = rig();
    const reports: Array<Array<{ guid: number; reason: string }>> = [];
    som.onBulkRemoval = (r) => { reports.push(r); };
    const loaded = () => true;
    const guids = statics(som, 9);
    for (const g of guids.slice(0, 4)) som.deleteObject(g);
    som.updateObjectMaint(loaded, 1);
    expect(reports).toEqual([]);
    som.deleteObject(guids[4], 'pickup');
    for (const g of guids.slice(5)) som.deleteObject(g);
    som.updateObjectMaint(loaded, 2);
    expect(reports).toEqual([[
      { guid: guids[4], reason: 'pickup' },
      ...guids.slice(5).map((guid) => ({ guid, reason: 'server' })),
    ]]);
    som.updateObjectMaint(loaded, 3);
    expect(reports).toHaveLength(1);
  });

  it('CObjectMaint destroys are journaled as maint', () => {
    const { som } = rig();
    const reports: Array<Array<{ guid: number; reason: string }>> = [];
    som.onBulkRemoval = (r) => { reports.push(r); };
    const guids = statics(som, 5);
    const sealedElsewhere = (id: number) => isCellLoaded(id, viewer({ viewerCellId: 0x01D90108, sealed: true }));
    som.updateObjectMaint(sealedElsewhere, 10);
    som.updateObjectMaint(sealedElsewhere, 10 + NONVISIBLE_OBJECT_DESTRUCTION_TIME);
    expect(reports).toEqual([guids.map((guid) => ({ guid, reason: 'maint' }))]);
  });

  it('clear() (the world teardown) is not reported', () => {
    const { som } = rig();
    const reports: unknown[] = [];
    som.onBulkRemoval = (r) => { reports.push(r); };
    statics(som, 8);
    som.clear();
    som.updateObjectMaint(() => true, 1);
    expect(reports).toEqual([]);
    expect(som.getAllObjects().size).toBe(0);
  });
});

// BUG.ghost-objects — two agents near Holtburg (2026-10-11): after deaths,
// lifestone recalls and portal trips each client kept monsters that had died
// meanwhile (melee → AttackDone 0x36, spells → TargetNotAcquired), the
// partner standing where they had last been, and Alcott twice under two guids.
// ACE / GDLE only ever tell a client about the 3×3 landblocks around it and
// send no DeleteObject for an object it no longer knows; retail's client
// keeps objects only on those same full-detail blocks.
describe('BUG.ghost-objects — what the server stops mentioning does not stay', () => {
  const S = 0xA9AE0000; // six blocks south of Holtburg, where the fight was
  const at = (block: number, cell = 0x0012) => ((block & 0xFFFF0000) | cell) >>> 0;
  const named = (som: ServerObjectManager, name: string) => [...som.getAllObjects().values()].filter((o) => o.name === name);

  it('a death six blocks out: the monster and the fellow there leave with the area and are gone 25 s later; back there, the fresh creates are the only copies', () => {
    const { som } = rig();
    let v = viewer({ viewerCellId: at(S, 0xFFFF) });
    const loaded = (id: number) => isCellLoaded(id, v);
    som.createObject(createData(0x8000e941, at(S), { name: 'Mite Sentry' }) as never);
    som.createObject(createData(0x50000002, at(S, 0x0013), { name: 'Claude Bulwark' }) as never);
    som.updateObjectMaint(loaded, 0);
    expect(som.lostObjectCount).toBe(0);

    // Dead: the server puts you at the Holtburg lifestone (ACE Player.Teleport). It says nothing more of S.
    v = viewer();
    som.updateObjectMaint(loaded, 5);
    expect(som.getObject(0x8000e941)!.lostCell).toBe(true);
    expect(som.getObject(0x50000002)!.lostCell).toBe(true);
    expect(som.getObject(0x8000e941)!.mesh!.visible).toBe(false);
    som.updateObjectMaint(loaded, 5 + NONVISIBLE_OBJECT_DESTRUCTION_TIME);
    expect(som.getObject(0x8000e941)).toBeUndefined();
    expect(som.getObject(0x50000002)).toBeUndefined();

    // The Sentry died meanwhile (no DeleteObject: you no longer knew it). Walking back, the server sends what is
    // there now: its corpse and the fellow. Nothing of the old picture is left to swing at.
    v = viewer({ viewerCellId: at(S, 0xFFFF) });
    som.createObject(createData(0x8000f939, at(S, 0x0020), { name: 'Corpse of Mite Sentry' }) as never);
    som.createObject(createData(0x50000002, at(S, 0x0031), { name: 'Claude Bulwark' }) as never);
    som.updateObjectMaint(loaded, 60);
    expect(named(som, 'Mite Sentry')).toHaveLength(0);
    expect(named(som, 'Claude Bulwark')).toHaveLength(1);
    expect(som.getObject(0x50000002)!.objCellId).toBe(at(S, 0x0031));
  });

  it('an NPC re-spawned under a new guid while you were away is listed once (Alcott #8000e8b2 / #8000f3c6)', () => {
    const { som } = rig();
    let v = viewer();
    const loaded = (id: number) => isCellLoaded(id, v);
    som.createObject(createData(0x8000e8b2, 0xA9B40021, { name: 'Alcott' }) as never);
    som.updateObjectMaint(loaded, 0);
    // Off hunting six blocks south (inside the old 8-block ring, outside the 3×3): Holtburg unloads on the server.
    v = viewer({ viewerCellId: at(S, 0xFFFF) });
    som.updateObjectMaint(loaded, 10);
    som.updateObjectMaint(loaded, 10 + NONVISIBLE_OBJECT_DESTRUCTION_TIME);
    expect(named(som, 'Alcott')).toHaveLength(0);
    // Back at the lifestone: the reloaded block's Alcott has a new dynamic guid.
    v = viewer();
    som.createObject(createData(0x8000f3c6, 0xA9B40021, { name: 'Alcott' }) as never);
    som.updateObjectMaint(loaded, 100);
    expect(named(som, 'Alcott').map((o) => o.guid)).toEqual([0x8000f3c6]);
  });

  it('a fellow the server places at a far lifestone leaves your world, though the cell they stood in is still yours', () => {
    const { som } = rig();
    const v = viewer({ viewerCellId: at(S, 0xFFFF) });
    const loaded = (id: number) => isCellLoaded(id, v);
    const fellow = som.createObject(createData(0x50000002, at(S, 0x0013), { name: 'Claude Bulwark' }) as never)!;
    som.updateObjectMaint(loaded, 0);
    // ACE Player.Teleport broadcasts the destination (SendUpdatePosition with the new Location) to who knows them.
    som.updatePosition({ guid: fellow.guid, flags: 0x4, landblock: 0xA9B40021, x: 10, y: 10, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 } as never);
    som.updateObjectMaint(loaded, 1);
    expect(fellow.lostCell).toBe(true);
    expect(fellow.mesh!.visible).toBe(false);
    som.updateObjectMaint(loaded, 1 + NONVISIBLE_OBJECT_DESTRUCTION_TIME);
    expect(som.getObject(fellow.guid)).toBeUndefined();
  });

  it('a block step keeps the 3×3 around you: the column left behind waits 25 s, and stepping back in time keeps it', () => {
    const { som } = rig();
    let v = viewer();
    const loaded = (id: number) => isCellLoaded(id, v);
    const west = som.createObject(createData(0x80000100, 0xA8B40021, { name: 'Drudge Skulker' }) as never)!;
    som.updateObjectMaint(loaded, 0);
    expect(west.lostCell).toBeFalsy();
    v = viewer({ viewerCellId: 0xAAB4FFFF }); // one block east: the western column is two blocks off
    som.updateObjectMaint(loaded, 1);
    expect(west.lostCell).toBe(true);
    v = viewer(); // back within 25 s (ACE's own queue kept it known too: no new create comes)
    som.updateObjectMaint(loaded, 20);
    expect(west.lostCell).toBe(false);
    som.updateObjectMaint(loaded, 100);
    expect(som.getObject(west.guid)).toBeDefined();
  });
});

/**
 * Arwic Mines (0x01E3), stream players 2026-10-15: the client kept the dungeon's whole landblock, ACE only the player
 * cell's visible cells (ObjectMaint.GetVisibleObjects(EnvCell)) and forgets an object 25 s after it left them. A Drudge
 * Hoarder (#8000b387, 0x01E301F2) and a Drudge Slave (#8000aa82) that died while out of sight stayed, alive and
 * targetable ("the server has no Drudge Hoarder where you are", TargetNotAcquired). Retail keeps the viewer cell and its
 * stab list (CEnvCell::grab_visible_cells @ 0052e220; flush_cells @ 0052def0 releases the rest).
 */
describe('a sealed viewer keeps its own cell and that cell\'s visible cells (Arwic Mines, 2026-10-15)', () => {
  const ARWIC = 0x01E30000;
  const c = (i: number) => (ARWIC | i) >>> 0;
  // 0x0200 sees the Hoarder's room 0x01F2; 0x029A (east) sees 0x0296 and 0x029C, not 0x01F2 nor 0x0200.
  const stabs: Record<number, number[]> = { [c(0x0200)]: [0x01F2, 0x0203], [c(0x029A)]: [0x0296, 0x029C], [c(0x029C)]: [0x029A] };
  const sealedAt = (cell: number, over: Partial<ViewerLoadPoint> = {}) => viewer({ viewerCellId: cell, sealed: true, visibleCells: (id) => stabs[id] ?? null, ...over });

  it('isCellLoaded: the viewer cell and its stab list only; without a stab list, the whole landblock as before', () => {
    const v = sealedAt(c(0x029A));
    expect(isCellLoaded(c(0x029A), v)).toBe(true);
    expect(isCellLoaded(c(0x0296), v)).toBe(true);
    expect(isCellLoaded(c(0x029C), v)).toBe(true);
    expect(isCellLoaded(c(0x01F2), v)).toBe(false);
    expect(isCellLoaded(c(0x0200), v)).toBe(false);
    expect(isCellLoaded(0x01E4029A, v)).toBe(false);
    expect(isCellLoaded(0x01E3FFFF, v)).toBe(false);
    expect(isCellLoaded(c(0x01F2), sealedAt(c(0x0200)))).toBe(true);
    // An unreadable cell (null), no reader, or a viewer known only by its landblock: the whole landblock stays.
    expect(isCellLoaded(c(0x01F2), sealedAt(c(0x0333)))).toBe(true);
    expect(isCellLoaded(c(0x01F2), sealedAt(c(0x029A), { visibleCells: undefined }))).toBe(true);
    expect(isCellLoaded(c(0x01F2), sealedAt(0x01E3FFFF))).toBe(true);
    // A Set works as well as the DAT's array.
    expect(isCellLoaded(c(0x0296), sealedAt(c(0x029A), { visibleCells: () => new Set([0x0296]) }))).toBe(true);
  });

  it('a Hoarder out of sight leaves the world; it is deleted once you change cell after its 25 s (when ACE forgets it too)', () => {
    const { som } = rig();
    let v = sealedAt(c(0x0200));
    const loaded = (id: number) => isCellLoaded(id, v);
    const hoarder = som.createObject(createData(0x8000b387, c(0x01F2), { name: 'Drudge Hoarder' }) as never)!;
    som.updateObjectMaint(loaded, 0, c(0x0200));
    expect(hoarder.lostCell).toBeFalsy();
    // East into 0x029A: its room is out of sight. Hidden, frozen, queued.
    v = sealedAt(c(0x029A));
    som.updateObjectMaint(loaded, 10, c(0x029A));
    expect(hoarder.lostCell).toBe(true);
    expect(hoarder.mesh!.visible).toBe(false);
    // 25 s on, still standing in 0x029A: ACE has not run its DestroyObjects (it does on your cell change), so it still
    // counts the Hoarder as known and would send no CreateObject if it walked back: keep the copy, hidden.
    som.updateObjectMaint(loaded, 10 + NONVISIBLE_OBJECT_DESTRUCTION_TIME + 5, c(0x029A));
    expect(som.getObject(hoarder.guid)).toBeDefined();
    expect(hoarder.lostCell).toBe(true);
    // Step into 0x029C: both sides forget it. It died meanwhile; nothing of it is left to target.
    v = sealedAt(c(0x029C));
    som.updateObjectMaint(loaded, 50, c(0x029C));
    expect(som.getObject(hoarder.guid)).toBeUndefined();
    v = sealedAt(c(0x0200));
    som.updateObjectMaint(loaded, 60, c(0x0200));
    expect(som.getObject(hoarder.guid)).toBeUndefined();
  });

  it('one that walks back into view before you change cell carries on (the server still updates it)', () => {
    const { som } = rig();
    let v = sealedAt(c(0x029A));
    const loaded = (id: number) => isCellLoaded(id, v);
    const slave = som.createObject(createData(0x8000b634, c(0x0296), { name: 'Drudge Slave' }) as never)!;
    som.updateObjectMaint(loaded, 0, c(0x029A));
    som.updatePosition({ guid: slave.guid, flags: 0x4, landblock: c(0x01F2), x: 10, y: 10, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 } as never);
    som.updateObjectMaint(loaded, 1, c(0x029A));
    expect(slave.lostCell).toBe(true);
    som.updateObjectMaint(loaded, 40, c(0x029A));
    som.updatePosition({ guid: slave.guid, flags: 0x4, landblock: c(0x029C), x: 10, y: 10, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 } as never);
    som.updateObjectMaint(loaded, 41, c(0x029A));
    expect(som.getObject(slave.guid)).toBeDefined();
    expect(slave.lostCell).toBe(false);
    expect(slave.mesh!.visible).toBe(true);
    void v;
  });

  it('outdoors (no viewer cell given) the 25 s are retail\'s clock alone', () => {
    const { som } = rig();
    let v = sealedAt(c(0x0200));
    const loaded = (id: number) => isCellLoaded(id, v);
    const o = som.createObject(createData(0x8000b388, c(0x01F2), { name: 'Drudge Slave' }) as never)!;
    som.updateObjectMaint(loaded, 0);
    v = sealedAt(c(0x029A));
    som.updateObjectMaint(loaded, 1);
    expect(o.lostCell).toBe(true);
    som.updateObjectMaint(loaded, 1 + NONVISIBLE_OBJECT_DESTRUCTION_TIME);
    expect(som.getObject(o.guid)).toBeUndefined();
  });
});

/**
 * Mountain Keep (0x01D2), stream players 2026-10-17 00:36–00:45Z: Claude Arcanist's client did not show Claude Bulwark
 * for ~8 minutes while they fought side by side in 0x01D20107 / 0x01D2010C. Our ObjectMaint deleted him (out of her
 * cell's stab list 25 s, then a cell change of hers) while ACE still counted him as known: ACE forgets only from the
 * player's own server-side cell change, on a clock his cell changes reset (Physics/Common/ObjectMaint.cs
 * DestroyObjects / PhysicsObj.handle_visible_obj), so it never re-sent his CreateObject (prevKnown) and every later
 * position and movement of his named a guid we no longer held. The client now keeps a deleted object's last record
 * and re-makes it on the first message the server sends about it; one the server never speaks of again (a monster
 * that died out of sight, Arwic Mines 2026-10-15) stays gone.
 */
describe('a released object the server speaks of again is re-made (Mountain Keep, 2026-10-17)', () => {
  const KEEP = 0x01D20000;
  const c = (i: number) => (KEEP | i) >>> 0;
  // The real stab lists' relevant halves: 0x010C sees 0x0107 / 0x0117 / 0x011F; 0x012E (the ledge above) sees
  // neither 0x010C nor 0x011F; 0x01A7 sees none of them.
  const stabs: Record<number, number[]> = {
    [c(0x010C)]: [0x0107, 0x0117, 0x011F],
    [c(0x0107)]: [0x010C, 0x0117, 0x011F],
    [c(0x012E)]: [0x0137],
    [c(0x01A7)]: [0x01A8],
  };
  const sealedAt = (cell: number) => viewer({ viewerCellId: cell, sealed: true, visibleCells: (id) => stabs[id] ?? null });
  const pos = (guid: number, cell: number, x: number, seq: number) =>
    ({ guid, flags: 0x4, landblock: cell, x, y: 20, z: -12, rw: 1, rx: 0, ry: 0, rz: 0, positionSequence: seq, teleportSequence: 0 }) as never;
  const BULWARK = 0x50000c3a;

  function releasedFellow() {
    const r = rig();
    let v = sealedAt(c(0x010C));
    const loaded = (id: number) => isCellLoaded(id, v);
    const fellow = r.som.createObject(createData(BULWARK, c(0x010C), {
      name: 'Claude Bulwark', timestamps: [1, 0, 0, 0, 0, 0, 0, 0, 1],
    }) as never)!;
    r.som.updateObjectMaint(loaded, 0, c(0x010C));
    expect(fellow.lostCell).toBeFalsy();
    // He is placed in 0x011F; she climbs to the ledge (0x012E) that sees neither room.
    r.som.updatePosition(pos(BULWARK, c(0x011F), 30, 2));
    v = sealedAt(c(0x012E));
    r.som.updateObjectMaint(loaded, 1, c(0x012E));
    expect(fellow.lostCell).toBe(true);
    // 25 s on she walks on into 0x01A7: our side deletes him; ACE (whose clock his own moves reset) still knows him.
    v = sealedAt(c(0x01A7));
    r.som.updateObjectMaint(loaded, 40, c(0x01A7));
    expect(r.som.getObject(BULWARK)).toBeUndefined();
    expect(r.som.releasedRecordCount).toBe(1);
    return { ...r, setViewer: (cell: number) => { v = sealedAt(cell); }, loaded };
  }

  it('without the record an update for him lands nowhere: the 8 minutes he stayed invisible', () => {
    const { som } = releasedFellow();
    som.updatePosition(pos(BULWARK, c(0x010C), 12, 3));
    expect(som.getObject(BULWARK)).toBeUndefined();
  });

  it('his next position re-makes him where the server says, and he shows once her cell sees his', () => {
    const { som, setViewer, loaded } = releasedFellow();
    const made: number[] = [];
    // main.ts: reviveReleased(guid) before the UpdatePosition applies, through the CreateObject path.
    expect(som.reviveReleased(BULWARK, (rec) => { made.push(rec.guid); som.createObject(rec); })).toBe(true);
    som.updatePosition(pos(BULWARK, c(0x0107), 12, 3));
    const back = som.getObject(BULWARK)!;
    expect(made).toEqual([BULWARK]);
    expect(back.name).toBe('Claude Bulwark');
    expect(back.objCellId).toBe(c(0x0107));
    expect(back.serverPlace!.worldX).toBeCloseTo(0x01 * 192 + 12, 3);
    // She is back in 0x010C beside him: in sight, drawn.
    setViewer(c(0x010C));
    som.updateObjectMaint(loaded, 50, c(0x010C));
    expect(back.lostCell).toBeFalsy();
    expect(back.mesh!.visible).toBe(true);
    // Taken once.
    expect(som.releasedRecordCount).toBe(0);
    expect(som.reviveReleased(BULWARK, () => { throw new Error('made twice'); })).toBe(false);
  });

  it('the record is his latest: the last server position (and its stamp) and his state, not the create', () => {
    const r = rig();
    let v = sealedAt(c(0x010C));
    const loaded = (id: number) => isCellLoaded(id, v);
    r.som.createObject(createData(BULWARK, c(0x010C), { name: 'Claude Bulwark', timestamps: [1, 0, 0, 0, 0, 0, 0, 0, 1] }) as never);
    r.som.updateObjectMaint(loaded, 0, c(0x010C));
    r.som.updatePosition(pos(BULWARK, c(0x011F), 33, 7));
    r.som.setPhysicsState(BULWARK, PhysicsState.LightingOn | PhysicsState.ReportCollisions, 4);
    v = sealedAt(c(0x012E));
    r.som.updateObjectMaint(loaded, 1, c(0x012E));
    v = sealedAt(c(0x01A7));
    r.som.updateObjectMaint(loaded, 40, c(0x01A7));
    let rec: { position: { landblock: number; x: number } | null; physicsState: number; timestamps?: number[]; initialMotion?: unknown } | null = null;
    r.som.reviveReleased(BULWARK, (d) => { rec = d as never; });
    expect(rec).not.toBeNull();
    expect(rec!.position!.landblock).toBe(c(0x011F));
    expect(rec!.position!.x).toBe(33);
    expect(rec!.timestamps![0]).toBe(7);
    expect(rec!.timestamps![2]).toBe(4);
    expect(rec!.physicsState).toBe(PhysicsState.LightingOn | PhysicsState.ReportCollisions);
    expect(rec!.initialMotion).toBeUndefined();
  });

  it('a monster that died out of sight is never spoken of again: it stays gone, even back in its room', () => {
    const { som, setViewer, loaded } = releasedFellow();
    // Nothing more arrives about him; she walks back into the room he was last placed in.
    setViewer(c(0x0107));
    som.updateObjectMaint(loaded, 60, c(0x0107));
    expect(som.getObject(BULWARK)).toBeUndefined();
  });

  it('a server DeleteObject (or a fresh CreateObject) for it drops the record', () => {
    const a = releasedFellow();
    a.som.deleteObject(BULWARK);
    expect(a.som.reviveReleased(BULWARK, () => { throw new Error('re-made after a delete'); })).toBe(false);
    const b = releasedFellow();
    b.som.createObject(createData(BULWARK, c(0x010C), { name: 'Claude Bulwark' }) as never);
    expect(b.som.releasedRecordCount).toBe(0);
    const d = releasedFellow();
    d.som.clear();
    expect(d.som.releasedRecordCount).toBe(0);
  });

  it('the items he held come back with him', () => {
    const r = rig();
    let v = sealedAt(c(0x010C));
    const loaded = (id: number) => isCellLoaded(id, v);
    r.som.createObject(createData(BULWARK, c(0x010C), { name: 'Claude Bulwark' }) as never);
    const SWORD = 0x80001234;
    r.som.createObject(createData(SWORD, c(0x010C), { name: 'Sword', itemType: 1, wielderId: BULWARK, physicsParentId: BULWARK, parentLocation: 1, position: null }) as never);
    r.som.updateObjectMaint(loaded, 0, c(0x010C));
    v = sealedAt(c(0x01A7));
    r.som.updateObjectMaint(loaded, 1, c(0x01A7));
    v = sealedAt(c(0x012E));
    r.som.updateObjectMaint(loaded, 40, c(0x012E));
    expect(r.som.getObject(BULWARK)).toBeUndefined();
    expect(r.som.getObject(SWORD)).toBeUndefined();
    const made: number[] = [];
    r.som.reviveReleased(BULWARK, (d) => { made.push(d.guid >>> 0); r.som.createObject(d); });
    expect(made).toEqual([BULWARK, SWORD]);
    expect(r.som.getObject(SWORD)?.wielderId).toBe(BULWARK);
  });

  it('outdoors too (retail\'s 25 s clock, unchanged): a creature the server moves again is re-made', () => {
    const { som } = rig();
    let v = viewer();
    const loaded = (id: number) => isCellLoaded(id, v);
    const o = som.createObject(createData(0x80005555, 0xA9B40021, { name: 'Drudge Skulker' }) as never)!;
    som.updateObjectMaint(loaded, 0);
    v = viewer({ viewerCellId: 0xACB4FFFF });
    som.updateObjectMaint(loaded, 1);
    expect(o.lostCell).toBe(true);
    som.updateObjectMaint(loaded, 1 + NONVISIBLE_OBJECT_DESTRUCTION_TIME);
    expect(som.getObject(0x80005555)).toBeUndefined();
    expect(som.reviveReleased(0x80005555, (d) => { som.createObject(d); })).toBe(true);
    expect(som.getObject(0x80005555)?.name).toBe('Drudge Skulker');
  });
});
