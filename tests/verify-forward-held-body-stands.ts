/**
 * BUG.forward-held-body-stands — motions that cancel out behind an action are played once, as retail plays them.
 *
 * MotionTableManager::add_to_queue @ 0051bfe0 runs remove_redundant_links @ 0051bf20 after every motion it appends
 * (the 1999 client: 0x004a0bc0 → 0x004a0c50; GDL's and ACE's servers have the same step). Ours had none: motions that
 * cancel out piled up behind an action, so a body with two shots' Aim / Reload / Ready behind a heal stood through
 * both with forward held, and five forward taps made five starts and stops after the key was up.
 *
 * These run the shipped player stack on the real human motion table, in every era's DAT that is here.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { smartBoxPhysicsSteps } from '@ac/shared';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { localSequenceStep } from '../packages/renderer/src/player/LocalSequenceStep.js';
import { applyServerForwardToLocalPlayer } from '../packages/renderer/src/world/ServerObjectManager.js';
import { StandLedger, STOOD_SEQ_CODE } from '../packages/renderer/src/telemetry/StandLedger.js';
import { sanitizeClientPortal } from '../services/ws-tcp-bridge/src/clientWorld.js';

const PEACE = 0x8000003d, BOW = 0x8000003f, HEAL = 0x10e;
const FRAME = 1 / 60;
/** The combat heal's own pos-frames shift the body by 6 mm; a run's first frame is more than this. */
const ROOTED = 0.01;
const ERAS = [
  { era: 'end of retail', portal: DAT_PATHS.portal, style: BOW },
  { era: 'Dark Majesty', portal: 'dat-sets/classic-dereth-1.0/client_portal.dat', style: BOW },
  // The 1999 human table has the heal in peace only.
  { era: 'AC1999', portal: 'dat-sets/ac1999-retail/portal.dat', style: PEACE },
];

function player(dat: ReturnType<typeof openDat>, style: number) {
  const mm = new MotionManager(dat);
  mm.loadMotionTable(0x09000001);
  mm.setDefaultStance(1);
  const anim = new CharacterAnimController(mm);
  anim.runRate = 2.15;
  anim.setStance(PEACE);
  const cam = new CameraController(new THREE.PerspectiveCamera());
  cam.runRate = 2.15;
  cam.sequenceStep = (dt, st) => localSequenceStep({ motionManager: mm, update: (d, m) => mm.update(d, m) }, dt, st);
  let moved = 0;
  /** Seconds until the body has gone `metres`, or the whole time given. */
  const run = (seconds: number, metres = Infinity): number => {
    let gone = 0, t = 0;
    while (t < seconds - 1e-9 && gone < metres) {
      const p = cam.camera.position.clone();
      for (const s of smartBoxPhysicsSteps(FRAME, false, false)) cam.update(s);
      const d = p.distanceTo(cam.camera.position);
      gone += d; moved += d; t += FRAME;
      cam.useTime(anim.motionsPending, false);
      anim.update(FRAME, cam);
    }
    return t;
  };
  const tap = (code: string, held = 0.1, gap = 0.1): void => { cam.handleKeyDown(code); run(held); cam.handleKeyUp(code); run(gap); };
  run(0.5);
  if (style !== PEACE) { anim.setStance(style); run(2); }
  return { mm, anim, cam, run, tap, heal: () => mm.queueAction(MotionManager.compositeKey(style, HEAL), 1), moved: () => moved };
}

for (const { era, portal, style } of ERAS) {
  describe.skipIf(!existsSync(portal))(`forward behind a heal: ${era}`, () => {
    let dat: ReturnType<typeof openDat>;
    beforeAll(() => { dat = openDat(portal); });

    /** How far the body goes after `taps` forward taps behind a heal, and forward released. */
    const coastAfter = (taps: number): number => {
      const p = player(dat, style);
      p.heal();
      for (let i = 0; i < taps; i++) p.tap('KeyW');
      p.run(12);
      return p.moved();
    };

    it('however many taps, the body makes one start and one stop when the heal ends', () => {
      const one = coastAfter(1);
      expect(one).toBeGreaterThan(0.1);
      for (const taps of [2, 3, 5]) expect(coastAfter(taps), `${taps} taps`).toBeCloseTo(one, 3);
    });

    it('nothing moves the body while the heal plays, tapped or not', () => {
      const p = player(dat, style);
      p.heal();
      p.run(0.05);
      for (let i = 0; i < 5; i++) p.tap('KeyW');
      expect(p.mm.describeSequence()).toMatch(/^a/);
      expect(p.moved()).toBeLessThan(ROOTED);
    });

    it('a tap released behind the heal leaves the body standing in the end', () => {
      const p = player(dat, style);
      p.heal();
      for (let i = 0; i < 3; i++) p.tap('KeyW');
      p.run(6);
      const at = p.moved();
      p.run(1);
      expect(p.moved()).toBe(at);
      expect(p.mm.motionsPending).toBe(false);
      expect(p.mm.motion & 0xffff).toBe(0x03);
    });
  });
}

describe.skipIf(!existsSync(DAT_PATHS.portal))('missile motions waiting behind a heal (the server sends Aim, Reload, Ready per shot)', () => {
  it.each([['crossbow', 0x80000041], ['atlatl', 0x80000047]])('%s: forward waits for one shot\'s motions, not every shot\'s', (_n, style) => {
    const dat = openDat(DAT_PATHS.portal);
    /** Seconds from forward pressed until the body has gone 0.5 m, `shots` shots queued behind the heal. */
    const start = (shots: number): number => {
      const p = player(dat, style);
      p.heal();
      p.run(0.1);
      for (let i = 0; i < shots; i++) {
        for (const [m, speed] of [[0x1e, 1.2], [0x16, 0.6], [0x03, 1]]) applyServerForwardToLocalPlayer(p.mm, m, speed, style);
      }
      p.cam.handleKeyDown('KeyW');
      return p.run(30, 0.5);
    };
    const one = start(1);
    expect(start(2)).toBeCloseTo(one, 1);
    expect(start(3)).toBeCloseTo(one, 1);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('remove_redundant_links @ 0051bf20 on the queue', () => {
  let dat: ReturnType<typeof openDat>;
  beforeAll(() => { dat = openDat(DAT_PATHS.portal); });
  const key = (motion: number): number => MotionManager.compositeKey(BOW, motion);
  const queued = (mm: MotionManager): string[] => mm.describeSequence().split(',').slice(1).map((e) => e.split('t')[0]);
  const healing = (): MotionManager => {
    const p = player(dat, BOW);
    p.heal();
    p.run(0.1);
    return p.mm;
  };

  it('keeps the first of two equal substates and drops what followed it', () => {
    const mm = healing();
    for (const m of [7, 3, 7, 3, 7]) mm.setForwardMotion(key(m), m === 7 ? 2 : 1);
    expect(queued(mm)).toEqual(['s7']);
    mm.setForwardMotion(key(3));
    expect(queued(mm)).toEqual(['s7', 's3']);
  });

  it('an action, a turn or a sidestep between them keeps them all', () => {
    for (const between of [0x0d, 0x0f]) {
      const mm = healing();
      for (const m of [3, 7, between, 7]) mm.setForwardMotion(key(m));
      expect(queued(mm)).toEqual(['s3', 's7', `s${between.toString(16)}`, 's7']);
    }
    const mm = healing();
    mm.setForwardMotion(key(7));
    mm.queueAction(key(HEAL));
    mm.setForwardMotion(key(3));
    mm.setForwardMotion(key(7));
    expect(queued(mm)).toEqual(['s7', 'a10e', 's3', 's7']);
  });

  it('counts the links playing now, and the cycle takes the last request\'s speed', () => {
    const p = player(dat, BOW);
    p.mm.setForwardMotion(key(7), 2);
    p.run(0.05);
    expect(p.mm.isPlayingSubstateLink).toBe(true);
    p.mm.setForwardMotion(key(3));
    p.mm.setForwardMotion(key(7), 1);
    expect(queued(p.mm)).toEqual([]);
    const linkRate = p.mm.animationPlayer.playbackSpeed;
    expect(linkRate).toBe(2);
    while (p.mm.isPlayingSubstateLink) p.mm.update(FRAME);
    expect(p.mm.motion & 0xffff).toBe(7);
    expect(p.mm.animationPlayer.playbackSpeed).toBe(1);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('TELEM.unasked-move-sequence', () => {
  it('a stand of over 1 s names what plays and what waits, 1 s in and at its end', () => {
    const p = player(openDat(DAT_PATHS.portal), BOW);
    p.heal();
    p.cam.handleKeyDown('KeyW');
    const l = new StandLedger();
    let t = 0;
    for (let i = 0; i < 90; i++) { p.run(FRAME); t += 16; l.frame('z', 16, t, () => p.anim.describeMotion()); }
    l.frame(null, 16, t + 16, () => 'not read');
    const r = l.read(t + 16);
    expect(r.stoodSeq).toMatch(/^3ff7m7:a3@3[0-9a-f]+f\d+\/\d+r-?\d+\+0t\d+,s7t\d+$/);
    expect(r.stoodSeqEnd).toMatch(/^3ff7m7:a3@/);
    expect(r.stoodSeqEnd).not.toBe(r.stoodSeq);
    for (let i = 0; i < 20; i++) p.mm.queueAction(MotionManager.compositeKey(BOW, HEAL));
    expect(p.anim.describeMotion()).toMatch(/\*\d+$/);
    expect(p.anim.describeMotion()).toMatch(STOOD_SEQ_CODE);
  });

  it('only a `z` stand is read, and the bridge keeps only the pattern', () => {
    const l = new StandLedger();
    for (let i = 1; i <= 100; i++) l.frame('c', 16, i * 16, () => 'x');
    expect(l.read(1600)).toMatchObject({ stoodSeq: null, stoodSeqEnd: null });
    const keep = (v: unknown) => (sanitizeClientPortal({
      outcome: 'portal_unasked_move', trace: '0123456789abcdef', via: 'blip', dist: 3, stoodSeq: v, stoodSeqEnd: v,
    }) as unknown as Record<string, unknown> | null);
    expect(keep('3ff7m7:a3@30004aef3/40r30+0t120,s7t90')).toMatchObject({ stoodSeq: '3ff7m7:a3@30004aef3/40r30+0t120,s7t90' });
    for (const bad of ['a b', 'x"y', 'a'.repeat(241), 7]) expect(keep(bad)).toMatchObject({ stoodSeq: null, stoodSeqEnd: null });
  });
});
