/**
 * Creatures on the real ServerObjectManager, moved by the server's own bytes (0xF74C, 0xF748), with a player to measure
 * them from: the tests of who attacks from where.
 */
import { vi } from 'vitest';
import * as THREE from 'three';
import { PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { ServerObjectManager } from '../../packages/renderer/src/world/ServerObjectManager.js';
import { MotionManager } from '../../packages/renderer/src/animation/MotionManager.js';
import { MotionCommand } from '../../packages/renderer/src/animation/MotionCommands.js';
import { applySequencePhysics, type SequenceMotion } from '../../packages/renderer/src/animation/SequenceFrame.js';

const STYLE = 0x8000003d;
export const LB = 0xA9B40017, X0 = 0xa9 * 192, Y0 = 0xb4 * 192;
const key = (m: number) => MotionManager.compositeKey(STYLE, m);
export const ME = 0x50000001, OTHER = 0x50000002, NAME = 'Gotrok Extas';
export const MOB = 0x80000100;

/** `clock`: a test's own clock (ms), else the world's, which `tick` moves. */
export function creatureWorld(clock?: () => number, myGuid = ME) {
  let perf = 1_000_000;
  vi.spyOn(performance, 'now').mockImplementation(clock ?? (() => perf));
  const spheres = [{ origin: { x: 0, y: 0, z: 0.475 }, radius: 0.48 }, { origin: { x: 0, y: 0, z: 1.35 }, radius: 0.48 }];
  const som = new ServerObjectManager({ loadSetupModel: () => ({ radius: 0.5, height: 1.8, cylSpheres: [], spheres }) } as never, {} as never, { add: () => {}, remove: () => {} } as never);
  (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = () => new THREE.Group();
  som.setPlayerGuid(myGuid);
  som.setTerrainCollision({ getHeightAt: () => 10 } as never);
  // Within one landblock (0..192): the player at its north end, the monster at its south.
  const me = { x: X0 + 100, y: Y0 + 90 };
  som.localPlayerPosition = () => ({ x: me.x, z: me.y, y: 10, radius: 0.45, height: 1.8 });
  const cyc = (bitfield: number, extra: object = {}) => ({ numAnims: 1, bitfield, flags: 0, anims: [], ...extra });
  const turn = { omega: { x: 0, y: 0, z: -1.5 } };
  const spawn = (guid: number, y: number, over: Partial<CreateObjectData> = {}, animated = true) => {
    som.createObject({
      guid, name: NAME, weenieClassId: 7, itemType: 0x10, setupId: 0x02000001, motionTableId: 0,
      position: { landblock: LB, x: 100, y, z: 10, rw: 1, rx: 0, ry: 0, rz: 0 },
      iconId: 0, physicsState: PhysicsState.Gravity, objectDescFlags: 0, radarColor: 0, radarBehavior: 0, basePalette: 0,
      subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0, wielderId: 0, currentWieldedLocation: 0,
      parentLocation: 0, validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0,
      useRadius: 0.6, velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0,
      defaultScript: 0, defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
      timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1], ...over,
    } as CreateObjectData);
    if (animated) animate(guid);
    return som.getObject(guid)!;
  };
  /** Its sequence (a stand-in with the human table's locomotion): none until its files have streamed in. */
  const animate = (guid: number): void => {
    let last: [number, number] = [0, 1];
    som.registerAnimatedEntity(guid, {
      motionManager: {
        activeMotionTable: {
          defaultStyle: STYLE, styleDefaults: new Map([[STYLE, MotionCommand.Ready]]), links: new Map(),
          cycles: new Map([[key(MotionCommand.Ready), cyc(0)], [key(MotionCommand.WalkForward), cyc(0)], [key(MotionCommand.RunForward), cyc(0)], [key(MotionCommand.TurnRight), cyc(2, turn)]]),
          modifiers: new Map([[MotionCommand.TurnRight & 0xfffff, cyc(0, turn)]]),
        },
        currentStyleId: STYLE, isPlayingAction: false, isChangingStyle: false, targetSubstate: 0, isDead: false,
        setForwardMotion: (k: number, sp: number) => { last = [k & 0xffff, sp]; return true; },
        setStanceFromId: () => true, changeStyle: () => true, queueAction: () => {}, playDeath: () => true, removeLinkAnimations: () => {},
      },
      update: (dt: number, motion?: SequenceMotion) => {
        if (!motion) return;
        applySequencePhysics(motion.frame, motion, dt, dt);
        if (last[0] === (MotionCommand.RunForward & 0xffff)) motion.frame.origin.y += 4 * last[1] * dt;
      },
    } as never);
  };
  const bytes = (n: number, put: (v: DataView) => void): Uint8Array => { const b = new Uint8Array(n); put(new DataView(b.buffer)); return b; };
  let seq = 1;
  return {
    som, me, spawn, animate,
    /** A 0xF74C body as captured, after its guid and instance stamp. */
    motion: (hex: string, guid = MOB) => som.handleMovementEvent({ guid, movementData: Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16)) } as never),
    tick: (seconds: number, each?: () => void) => { for (let i = 0; i < seconds * 30; i++) { perf += 1000 / 30; if (each && i % 6 === 0) each(); som.updateAnimations(1 / 30); } },
    /** 0xF74C MoveToObject (6): ACE Monster_Navigation's chase, run rate 2 (8 m/s). */
    chase: (target: number, guid = MOB) => som.handleMovementEvent({ guid, movementData: bytes(62, (v) => {
      v.setUint8(6, 6); v.setUint16(8, 0x3d, true); v.setUint32(10, target, true); v.setUint32(14, LB, true);
      v.setUint32(30, 0x1ee0f | 0x1f0, true);
      [0.6, 0, 100, 1, 1, 0, 2].forEach((f, i) => v.setFloat32(34 + i * 4, f, true));
    }) } as never),
    /** TurnToObject (8): a ranged monster facing its target. */
    face: (target: number, guid = MOB) => som.handleMovementEvent({ guid, movementData: bytes(30, (v) => {
      v.setUint8(6, 8); v.setUint16(8, 0x3d, true); v.setUint32(10, target, true); v.setUint32(18, 0x1ee0f, true); v.setFloat32(22, 1, true);
    }) } as never),
    /** A melee swing: type 0, StickToObject (motion flag 1), ACE Monster_Melee DoSwingMotion. */
    swing: (target: number, guid = MOB) => som.handleMovementEvent({ guid, movementData: bytes(18, (v) => {
      v.setUint8(6, 0); v.setUint8(7, 1); v.setUint16(8, 0x3d, true); v.setUint32(10, 0, true); v.setUint32(14, target, true);
    }) } as never),
    place: (y: number, guid = MOB) => som.updatePosition({ guid, landblock: LB, x: 100, y, z: 10, rw: 1, rx: 0, ry: 0, rz: 0, velocityX: 0, velocityY: 0, velocityZ: 0, flags: 0x4, isGrounded: true, instanceSequence: 1, positionSequence: ++seq, teleportSequence: 1, forcePositionSequence: 1 } as never),
  };
}
