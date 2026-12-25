/**
 * BUG.cast-animation-missing-in-hunt (JawnTide 2026-12-25): on a page open for hours a mage's spells
 * landed with no wind-up over them, and much later, with no reload, they animated again.
 *
 * ACE sends a PK's wind-ups as stamped actions beside Ready (Player_Magic.cs DoWindupGestures, FastTick →
 * EnqueueMotionAction); GDL and the AC1999 server send casts and swings that way for everyone, and ACE
 * every recall (SendMotionAsCommands). The stamp counts up per server object and starts over with the
 * new Player of each login. Ours kept the ended session's last stamp (our character is not in
 * ServerObjectManager's object list, which is what clear() walked), so after a relog or reconnect in the
 * same page every action was "older" until the new count passed the old one. Retail's stamp lives on the
 * object's CMotionInterp (move_to_interpreted_state @ 005289c0): a new object starts at 0.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { ServerObjectManager, isServerActionNewer1999 } from '../packages/renderer/src/world/ServerObjectManager.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

const ME = 0x50000001;
const OTHER_CHARACTER = 0x50000002;
const MAGIC = 0x80000049;
const READY = 0x03;
const POWER_UP_06 = 0x74;    // a level VI spell's wind-up
const THROW_MISSILE = 0x32;  // a bolt's gesture

/** 0xF74C, not autonomous: style, forward command + speed, then stamped actions. */
function motion(guid: number, forward: number, speed: number, actions: { cmd: number; stamp: number }[] = []) {
  const b = new Uint8Array(22 + actions.length * 8);
  const v = new DataView(b.buffer);
  v.setUint16(8, MAGIC & 0xffff, true);
  v.setUint32(10, 0x7 | (actions.length << 7), true); // CurrentStyle | ForwardCommand | ForwardSpeed
  v.setUint16(14, MAGIC & 0xffff, true);
  v.setUint16(16, forward, true);
  v.setFloat32(18, speed, true);
  actions.forEach((a, i) => {
    v.setUint16(22 + i * 8, a.cmd, true);
    v.setUint16(24 + i * 8, a.stamp, true);
    v.setFloat32(26 + i * 8, 2, true);
  });
  return { guid, movementData: b } as never;
}

function manager() {
  return new ServerObjectManager({ loadSetupModel: () => null } as never, {} as never, new THREE.Scene());
}

function fakeBody() {
  const played: number[] = [];
  let steps = 0;
  const mm = { queueAction: (k: number) => { played.push(k & 0xffff); }, setForwardMotion: () => true, isPlayingAction: false, currentStyleId: MAGIC };
  return { entity: { motionManager: mm, update: () => { steps++; } } as never, played, get steps() { return steps; } };
}

describe('our own action stamps start over with each character session', () => {
  for (const era of ['ACE and GDL (wrap window)', 'AC1999 (plain less-than)']) {
    const setup = () => {
      const som = manager();
      if (era.startsWith('AC1999')) som.actionStampIsNewer = isServerActionNewer1999;
      const first = fakeBody();
      som.registerAnimatedEntity(ME, first.entity, true);
      som.handleMovementEvent(motion(ME, READY, 2, [{ cmd: POWER_UP_06, stamp: 300 }]));
      expect(first.played).toEqual([POWER_UP_06]);
      return som;
    };

    it(`${era}: the first action after a relog in the same page plays, and a repeat of it does not`, () => {
      const som = setup();
      som.clear();
      const again = fakeBody();
      som.registerAnimatedEntity(ME, again.entity, true);
      som.handleMovementEvent(motion(ME, READY, 2, [{ cmd: POWER_UP_06, stamp: 2 }]));
      som.handleMovementEvent(motion(ME, READY, 2, [{ cmd: POWER_UP_06, stamp: 2 }]));
      expect(again.played).toEqual([POWER_UP_06]);
    });

    it(`${era}: so does one on an own body rebuilt with no teardown between (a drop while entering)`, () => {
      const som = setup();
      const again = fakeBody();
      som.registerAnimatedEntity(ME, again.entity, true);
      som.handleMovementEvent(motion(ME, READY, 2, [{ cmd: POWER_UP_06, stamp: 2 }]));
      expect(again.played).toEqual([POWER_UP_06]);
    });

    it(`${era}: within one session an older stamp is still dropped`, () => {
      const som = manager();
      if (era.startsWith('AC1999')) som.actionStampIsNewer = isServerActionNewer1999;
      const me = fakeBody();
      som.registerAnimatedEntity(ME, me.entity, true);
      som.handleMovementEvent(motion(ME, READY, 2, [{ cmd: POWER_UP_06, stamp: 9 }]));
      som.handleMovementEvent(motion(ME, READY, 2, [{ cmd: POWER_UP_06, stamp: 8 }]));
      expect(me.played).toEqual([POWER_UP_06]);
    });
  }

  it('the last character played is no longer animated after switching to another', () => {
    const som = manager();
    const old = fakeBody();
    som.registerAnimatedEntity(ME, old.entity, true);
    som.clear();
    const next = fakeBody();
    som.registerAnimatedEntity(OTHER_CHARACTER, next.entity, true);
    som.updateAnimations(0.05);
    expect(next.steps).toBe(1);
    expect(old.steps).toBe(0);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('a PK mage relogs in the page and casts (human table)', () => {
  let db: DatDatabase;
  beforeAll(() => { db = openDat(DAT_PATHS.portal); });

  it('the first bolt of the new session raises the hands once, then throws, then stands ready', () => {
    const som = manager();
    let entity!: AnimatedEntity;
    const login = () => {
      const group = new THREE.Group();
      for (let i = 0; i < 34; i++) { const p = new THREE.Object3D(); p.name = `part_${i}`; group.add(p); }
      entity = new AnimatedEntity(group, db);
      entity.initFromMotionTable(0x09000001);
      const anim = new CharacterAnimController(entity.motionManager);
      som.onLocalPlayerStyle = (s) => anim.setStance(s);
      som.registerAnimatedEntity(ME, entity, true);
      anim.setStance(MAGIC);
      const run = (s: number, log: number[]) => {
        for (let t = 0; t < s; t += 0.05) {
          anim.update(0.05, { isRunning: true } as never);
          entity.update(0.05);
          const id = entity.motionManager.animationPlayer.currentAnimation?.id ?? 0;
          if (log[log.length - 1] !== id) log.push(id);
        }
      };
      run(2, []);
      return run;
    };
    const cast = (run: ReturnType<typeof login>, stamp: number) => {
      const log: number[] = [];
      som.handleMovementEvent(motion(ME, READY, 2, [{ cmd: POWER_UP_06, stamp }]));
      run(1.4, log);
      som.handleMovementEvent(motion(ME, THROW_MISSILE, 2));
      run(0.5, log);
      som.handleMovementEvent(motion(ME, READY, 1));
      run(2, log);
      return log;
    };
    const expected = [0x030005a0, 0x0300059d, 0x0300076c]; // wind-up, throw, the Magic idle
    const first = login();
    for (let stamp = 2; stamp < 6; stamp++) expect(cast(first, stamp)).toEqual(expected);
    som.clear();
    expect(cast(login(), 2)).toEqual(expected);
  });
});
