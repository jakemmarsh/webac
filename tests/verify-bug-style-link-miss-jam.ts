/**
 * BUG.style-link-miss-jams-motions (JawnTide 2026-12-24: a mage on a page open
 * for a day spoke its spell words and the spells landed, but the character
 * never raised its hands and no swirl showed).
 *
 * A style change plays the link into the new style. With streamed DATs that
 * link's Animation can be gone again (the store's LRU evicts leaves nobody
 * read for a while) and misses. The old style's cycle, a loop, was still on
 * the player, so the "finished" chain never finished: every windup, gesture,
 * swing and step queued behind it until the next style change. Every
 * creature and player goes through the same code. Whole DATs never miss.
 *
 * Found with it by the same fuzz:
 *  - confirming the style we are already in reset the controller to Ready but
 *    not the sequence, so a run let go in that frame kept running in place;
 *  - a death fall that never landed kept what queued behind it when the
 *    player had already revived.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { ACTION_ANIMATION_HOLD_MAX_S } from '../packages/renderer/src/animation/MotionManager.js';
import { applyServerForwardToLocalPlayer } from '../packages/renderer/src/world/ServerObjectManager.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

const HUMAN_TABLE = 0x09000001;
const NONCOMBAT = 0x8000003d;
const MAGIC = 0x80000049;
const POWER_UP_07 = 0x76; // the level VII windup, wire index
const WINDUP_ANIM = 0x030005a0;
const DEAD = 0x11;
const LOW = (id: number) => id & 0xffff;

describe.skipIf(!existsSync(DAT_PATHS.portal))('a style link that misses does not jam the motions behind it (human table)', () => {
  let db: DatDatabase;
  beforeAll(() => { db = openDat(DAT_PATHS.portal); });

  /** A human standing in peace; `gone` holds the Animations not resident (streamed misses). */
  function human() {
    const gone = new Set<number>();
    const portal = {
      getFileData: (id: number) => {
        if (gone.has(id >>> 0)) { noteDatMiss(); return null; }
        return db.getFileData(id);
      },
    } as unknown as DatDatabase;
    const group = new THREE.Group();
    for (let i = 0; i < 34; i++) { const p = new THREE.Object3D(); p.name = `part_${i}`; group.add(p); }
    const entity = new AnimatedEntity(group, portal);
    entity.initFromMotionTable(HUMAN_TABLE);
    const mm = entity.motionManager;
    const anim = new CharacterAnimController(mm);
    anim.setStance(NONCOMBAT);
    const input = { isRunning: true } as Record<string, boolean>;
    const run = (seconds: number) => {
      for (let t = 0; t < seconds; t += 0.05) { anim.update(0.05, input as never); entity.update(0.05); }
    };
    /** Every Animation the links into `style` use. */
    const linksInto = (style: number) => {
      const out = new Set<number>();
      for (const [, inner] of mm.activeMotionTable!.links) {
        for (const [to, data] of inner) if (LOW(to) === LOW(style)) for (const a of data.anims) out.add(a.animId >>> 0);
      }
      return out;
    };
    const playing = () => mm.animationPlayer.currentAnimation?.id;
    return { mm, anim, input, run, gone, linksInto, playing };
  }

  it('drawing the wand with its link gone: the next cast still raises the hands', () => {
    const h = human();
    h.run(0.5);
    for (const id of h.linksInto(MAGIC)) h.gone.add(id);
    h.anim.setStance(MAGIC);
    h.run(0.2);
    expect(h.mm.isPlayingAction).toBe(false);
    expect(h.mm.stance).toBe(0x490003);
    applyServerForwardToLocalPlayer(h.mm, POWER_UP_07, 2.0, MAGIC);
    h.run(0.2);
    expect(h.playing()).toBe(WINDUP_ANIM);
  });

  it('with the link resident the draw still plays, and a cast waits for it (unchanged)', () => {
    const h = human();
    h.run(0.5);
    h.anim.setStance(MAGIC);
    expect(h.mm.isChangingStyle).toBe(true);
    expect(h.linksInto(MAGIC).has(h.playing()!)).toBe(true);
    applyServerForwardToLocalPlayer(h.mm, POWER_UP_07, 2.0, MAGIC);
    expect(h.playing()).not.toBe(WINDUP_ANIM);
    let seen = false;
    for (let i = 0; i < 40 && !seen; i++) { h.run(0.05); seen = h.playing() === WINDUP_ANIM; }
    expect(seen).toBe(true);
  });

  it('the link and the new idle both gone: the idle comes up when it lands', () => {
    const h = human();
    h.run(0.5);
    const idle = h.mm.activeMotionTable!.cycles.get(0x490003)!.anims[0].animId >>> 0;
    for (const id of [...h.linksInto(MAGIC), idle]) h.gone.add(id);
    h.anim.setStance(MAGIC);
    h.run(0.2);
    expect(h.mm.isPlayingAction).toBe(false);
    h.gone.clear();
    expect(h.mm.retryMissedAnimation()).toBe(true);
    expect(h.playing()).toBe(idle);
  });

  it('the server confirming the current style mid-run: letting go of the key still stops the run', () => {
    const h = human();
    h.anim.setStance(MAGIC);
    h.run(2);
    h.input.isMovingForward = true;
    h.run(2);
    expect(LOW(h.mm.stance)).toBe(0x07);
    h.anim.setStance(MAGIC);
    h.input.isMovingForward = false;
    h.run(2);
    expect(LOW(h.mm.stance)).toBe(0x03);
  });

  it('revived while the fall was still being fetched: the stand-up is not left in the queue', () => {
    const h = human();
    h.run(0.5);
    for (const inner of h.mm.activeMotionTable!.links.values()) {
      for (const [to, data] of inner) if (LOW(to) === DEAD) for (const a of data.anims) h.gone.add(a.animId >>> 0);
    }
    h.mm.playDeath(DEAD);
    expect(h.mm.isHoldingForAnimation).toBe(true);
    h.mm.revive();
    h.mm.setForwardMotion(0x3d0003, 1);
    h.mm.update(ACTION_ANIMATION_HOLD_MAX_S + 0.1);
    expect(h.mm.motionsPending).toBe(false);
    expect(h.mm.stance).toBe(0x3d0003);
  });
});
