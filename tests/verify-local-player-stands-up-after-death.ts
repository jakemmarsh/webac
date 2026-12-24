/**
 * BUG.respawn-corpse-pose (Jake on the AC1999 world, 2026-10-07): after a
 * fall death the character respawned at the lifestone drawn as a corpse,
 * walking around lying down.
 *
 * The AC1999 server's Revive (WeenieObject.cpp) re-sends Dead with the
 * lifestone position (0xF619, split by the adapter into 0xF748 + an 0xF74C
 * Dead), then StopCompletely + the peace stance (an 0xF74C with no forward
 * command), then the vitals. Our client stood the player up only when the
 * Health came back (CharacterAnimController.revive), and applied no other
 * server movement to its own character: when the vitals were applied before
 * the late Dead, the Dead held the body for good. Retail applies a
 * non-autonomous server movement to the player (CPhysics::SetObjectMovement
 * @ 00509690), so the server's stand-up leaves Dead. GetObjectSequence
 * would play link(Dead → Ready), but the human table has links into Dead
 * and none out of it, so the body goes straight to the Ready cycle.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { MotionCommand, MotionStance } from '../packages/renderer/src/animation/MotionCommands.js';
import { bindPlayerServerMovement } from '../packages/renderer/src/controllers/PlayerServerMovement.js';
import { readyMotion } from '../packages/renderer/src/world/RemoteMotion.js';
import type { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { ObjectDescriptionFlag } from '@ac/shared';
import { openDat } from './_harness/dat.js';

const DEAD_WIRE = MotionCommand.Dead & 0xffff;
const READY_WIRE = MotionCommand.Ready & 0xffff;
const NONCOMBAT_WIRE = MotionStance.NonCombat & 0xffff;

/** An 0xF74C body: header (autonomous at byte 4), then an InterpretedMotionState with a style and an optional forward command. */
function motionEvent(guid: number, forwardWire: number | null, autonomous = false): { guid: number; movementData: Uint8Array } {
  const flags = 0x1 | (forwardWire !== null ? 0x2 : 0);
  const bytes = [0, 0, 0, 0, autonomous ? 1 : 0, 0, 0x00, 0x00, NONCOMBAT_WIRE & 0xff, NONCOMBAT_WIRE >> 8,
    flags, 0, 0, 0, NONCOMBAT_WIRE & 0xff, NONCOMBAT_WIRE >> 8];
  if (forwardWire !== null) bytes.push(forwardWire & 0xff, forwardWire >> 8);
  while (bytes.length % 4 !== 0) bytes.push(0);
  return { guid, movementData: new Uint8Array(bytes) };
}

/** No movement key down. */
const still = (over: object = {}): CameraController => ({
  isMovingForward: false, isMovingBackward: false, isStrafingLeft: false, isStrafingRight: false,
  isTurningLeft: false, isTurningRight: false, isRunning: true, isJumpHeld: false, ...over,
}) as unknown as CameraController;

const hasDat = fs.existsSync('dat/client_portal.dat');

describe.skipIf(!hasDat)('the server stands our own character back up after a death (human table 0x09000001)', () => {
  let db: unknown;
  beforeAll(() => { db = openDat('dat/client_portal.dat'); });

  async function setup(local: boolean) {
    const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
    const som = new ServerObjectManager({} as never, {} as never, { add: () => {}, remove: () => {} } as never);
    const group = new THREE.Group();
    const part = new THREE.Object3D(); part.name = 'part_0'; group.add(part);
    const entity = new AnimatedEntity(group, db as never);
    expect(entity.initFromMotionTable(0x09000001)).toBe(true);
    entity.motionManager.setStanceFromId(MotionStance.NonCombat);
    const guid = 0x50000001;
    som.registerAnimatedEntity(guid, entity, local);
    return { som, mm: entity.motionManager, guid };
  }

  it('the 1999 respawn order: Dead at the lifestone, then a stand-up with no forward command → alive, in the Ready cycle', async () => {
    const { som, mm, guid } = await setup(true);
    som.handleMovementEvent(motionEvent(guid, DEAD_WIRE) as never);
    mm.removeAllLinkAnimations();
    expect(mm.isDead).toBe(true);

    som.handleMovementEvent(motionEvent(guid, null) as never);
    expect(mm.isDead).toBe(false);
    expect(mm.targetSubstate & 0xffff).toBe(READY_WIRE);
    // No link out of Dead in the human table: straight to the Ready cycle.
    const links = mm.activeMotionTable!.links;
    expect([...links.keys()].some((k) => (k & 0xffff) === DEAD_WIRE)).toBe(false);
    for (let i = 0; i < 300; i++) som.updateAnimations(1 / 30);
    expect(mm.isDead).toBe(false);
    expect(mm.stance & 0xffff).toBe(READY_WIRE);
  });

  it('an explicit Ready stands up the same way', async () => {
    const { som, mm, guid } = await setup(true);
    som.handleMovementEvent(motionEvent(guid, DEAD_WIRE) as never);
    som.handleMovementEvent(motionEvent(guid, READY_WIRE) as never);
    expect(mm.isDead).toBe(false);
  });

  it('an autonomous echo of our own movement does not', async () => {
    const { som, mm, guid } = await setup(true);
    som.handleMovementEvent(motionEvent(guid, DEAD_WIRE) as never);
    som.handleMovementEvent(motionEvent(guid, null, true) as never);
    expect(mm.isDead).toBe(true);
  });

  it('BUG.remote-player-respawn-stays-dead: another player standing up in sight is alive, targetable and stays up', async () => {
    const { som, mm, guid } = await setup(false);
    const obj = { guid, objectDescFlags: ObjectDescriptionFlag.Player, motionState: readyMotion() };
    (som as unknown as { objects: Map<number, unknown> }).objects.set(guid, obj);
    som.handleMovementEvent(motionEvent(guid, DEAD_WIRE) as never);
    expect(som.isDying(guid)).toBe(true);
    // The 1999 / GDL stand-up (no forward command) or ACE's explicit Ready; a re-sent Dead first keeps the pose.
    som.handleMovementEvent(motionEvent(guid, DEAD_WIRE) as never);
    expect(mm.isDead).toBe(true);
    som.handleMovementEvent(motionEvent(guid, READY_WIRE) as never);
    expect(mm.isDead).toBe(false);
    expect(som.isDying(guid)).toBe(false);
    // A later emote ends in Ready, not back on the ground.
    mm.queueAction(MotionManager.compositeKey(MotionStance.NonCombat, MotionCommand.Wave & 0xffff));
    for (let i = 0; i < 600; i++) mm.update(1 / 30);
    expect(mm.motion & 0xffff).toBe(READY_WIRE);
  });

  /**
   * BUG.posture-survives-server-motion: a held Sit / Crouch was re-applied after the server's motion.
   * Real bytes through ServerObjectManager and main.ts's binding.
   */
  describe('a held posture against the server\'s motion', () => {
    async function sitting() {
      const { som, mm, guid } = await setup(true);
      const c = new CharacterAnimController(mm);
      const frames = (n: number, over: object = {}) => { for (let i = 0; i < n; i++) { c.update(1 / 30, still(over)); som.updateAnimations(1 / 30); } };
      bindPlayerServerMovement(som, {
        moveTo: () => ({ performMovement: () => 0 }) as never, cancelMoveTo: () => {}, unstick: () => {}, loseControl: () => {}, target: () => null,
        endPosture: (type, forward) => c.serverMotion(type, forward),
      });
      som.onLocalPlayerStyle = (id) => { if (c.stanceId !== id) c.setStance(id); };
      frames(5);
      c.setHeldSubstate(MotionCommand.Sitting);
      frames(200);
      expect(mm.targetSubstate & 0xffff).toBe(MotionCommand.Sitting & 0xffff);
      return { som, mm, guid, c, frames };
    }

    it('killed while sitting, stood up by the server: on its feet at the lifestone', async () => {
      const { som, mm, guid, c, frames } = await sitting();
      som.handleMovementEvent(motionEvent(guid, DEAD_WIRE) as never);
      c.markDead();
      frames(100);
      som.handleMovementEvent(motionEvent(guid, null) as never);
      c.revive();
      frames(200);
      expect(c.heldSubstate).toBe(0);
      expect(mm.targetSubstate & 0xffff).toBe(READY_WIRE);
    });

    it('a server state in Ready stands us up; the same posture re-sent, or our own echo, does not', async () => {
      const { som, mm, guid, c, frames } = await sitting();
      som.handleMovementEvent(motionEvent(guid, MotionCommand.Sitting & 0xffff) as never);
      som.handleMovementEvent(motionEvent(guid, READY_WIRE, true) as never);
      frames(100);
      expect(mm.targetSubstate & 0xffff).toBe(MotionCommand.Sitting & 0xffff);
      som.handleMovementEvent(motionEvent(guid, READY_WIRE) as never);
      frames(200);
      expect(c.heldSubstate).toBe(0);
      expect(mm.targetSubstate & 0xffff).toBe(READY_WIRE);
    });

    it('a Jump key pressed while dead and still down at the revive starts no charge; a fresh press does', async () => {
      const { mm, c, frames, som, guid } = await sitting();
      som.handleMovementEvent(motionEvent(guid, DEAD_WIRE) as never);
      c.markDead();
      frames(10, { isJumpHeld: true });
      som.handleMovementEvent(motionEvent(guid, READY_WIRE) as never);
      c.revive();
      frames(5, { isJumpHeld: true });
      expect(mm.isDead).toBe(false);
      expect(c.jumpCharging).toBe(false);
      frames(1);
      frames(1, { isJumpHeld: true });
      expect(c.jumpCharging).toBe(true);
    });
  });

  it('another creature that died stays a corpse (its corpse is a new object)', async () => {
    const { som, mm, guid } = await setup(false);
    som.handleMovementEvent(motionEvent(guid, DEAD_WIRE) as never);
    som.handleMovementEvent(motionEvent(guid, null) as never);
    expect(mm.isDead).toBe(true);
  });

  /**
   * BUG.respawn-keeps-combat-stance (Jake, JawnTide 2026-12-24): died in magic mode, respawned at the
   * lifestone still in the magic stance with no spell bar. ACE's peace stance comes while the health is
   * still 0; the controller dropped every stance until the revive.
   */
  describe.each([['health 0 before the Dead motion', true], ['health 0 after it', false]])('dying in magic mode, %s', (_n, healthFirst) => {
    async function die(peaceProperty: 'before the stand-up' | 'after the stand-up') {
      const { som, mm, guid } = await setup(true);
      const c = new CharacterAnimController(mm);
      som.onLocalPlayerStyle = (id) => { if (c.stanceId !== id) c.setStance(id); }; // main.ts
      c.setStance(MotionStance.Magic);
      for (let i = 0; i < 200; i++) som.updateAnimations(1 / 30);
      expect(mm.currentStyleId).toBe(MotionStance.Magic);
      if (healthFirst) c.markDead();
      som.handleMovementEvent(motionEvent(guid, DEAD_WIRE) as never);
      c.markDead();
      for (let i = 0; i < 200; i++) som.updateAnimations(1 / 30);
      expect(mm.isDead).toBe(true); // the peace stance does not get the corpse up
      if (peaceProperty === 'before the stand-up') { c.setStance(MotionStance.NonCombat); expect(mm.isDead).toBe(true); }
      som.handleMovementEvent(motionEvent(guid, READY_WIRE) as never);
      if (peaceProperty === 'after the stand-up') c.setStance(MotionStance.NonCombat);
      c.revive();
      for (let i = 0; i < 300; i++) som.updateAnimations(1 / 30);
      return { c, mm };
    }
    it.each(['before the stand-up', 'after the stand-up'] as const)('stands in peace (CombatMode property %s)', async (when) => {
      const { c, mm } = await die(when);
      expect(c.stanceId).toBe(MotionStance.NonCombat);
      expect(mm.currentStyleId).toBe(MotionStance.NonCombat);
      expect(mm.isDead).toBe(false);
      expect(mm.stance).toBe(MotionManager.compositeKey(MotionStance.NonCombat, READY_WIRE));
      // The next change to magic is a real one, not "already there".
      c.setStance(MotionStance.Magic);
      expect(mm.currentStyleId).toBe(MotionStance.Magic);
    });
  });

});

describe('CharacterAnimController.revive leaves a body the server already stood up alone', () => {
  function stub(dead: boolean) {
    const calls: string[] = [];
    let isDead = dead;
    return {
      calls,
      get isDead() { return isDead; },
      currentStyleId: MotionStance.NonCombat,
      revive() { calls.push('revive'); isDead = false; },
      setStanceFromId(id: number) { calls.push(`stance ${id.toString(16)}`); return true; },
    };
  }

  it('Health back while the body is still dead: snap to the stance (ACE: the vitals come after the stand-up, which is in portal space)', () => {
    const s = stub(true);
    const c = new CharacterAnimController(s as unknown as MotionManager);
    c.markDead();
    c.revive();
    expect(s.calls).toEqual(['revive', `stance ${(MotionStance.NonCombat >>> 0).toString(16)}`]);
  });

  it('Health back after the server already stood us up: no second stance request', () => {
    const s = stub(false);
    const c = new CharacterAnimController(s as unknown as MotionManager);
    c.markDead();
    c.revive();
    expect(s.calls).toEqual([]);
  });
});
