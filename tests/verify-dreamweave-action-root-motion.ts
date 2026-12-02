/**
 * DreamWeave rule (owner ruling 2026-12-01): attack and cast animations never move
 * the player; locomotion moves it exactly as before.
 *
 * Owner report: "Every shot fired from a bow moves my character backwards
 * slightly." The body moves by the root pos-frames of every node its sequence
 * plays (player/LocalSequenceStep.ts). In the human table 0x09000001 a bow shot
 * aimed AimHigh60..90 / AimLow60..90 leaves the archer 1.3-3.7 cm back per shot
 * (a crossbow up to 6 cm), because the aim link's pos-frames are not undone by
 * the return. dreamweave/world/actionRootMotion.ts drops the root pos-frames of
 * attack and cast nodes.
 *
 * Driven through the shipped local path: the server's forward commands through
 * applyServerForwardToLocalPlayer, the motion-table state of the real
 * CharacterAnimController, the real CameraController moving the body by
 * localSequenceStep. The synthetic table runs in CI; the real-DAT block pins the
 * measured numbers where the DATs are present.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import type { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import type { MotionTable, MotionData } from '../packages/dat-parser/src/file-types/MotionTable.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { MotionCommand, MotionStance } from '../packages/renderer/src/animation/MotionCommands.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { localSequenceStep } from '../packages/renderer/src/player/LocalSequenceStep.js';
import { applyServerForwardToLocalPlayer, ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { isActionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import {
  configureRemoteSequence, installActionRootMotionRule, isAttackOrCastMotion, nodeCarriesRootMotion, wireActionRootMotion,
} from '../packages/renderer/src/dreamweave/world/actionRootMotion.js';
import { ObjectDescriptionFlag } from '@ac/shared';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const FRAME = 1 / 60;
const key = MotionManager.compositeKey;
const BOW = MotionStance.BowCombat;
const XBOW = MotionStance.CrossbowCombat;
const MAGIC = MotionStance.Magic;
const SWORD = MotionStance.SwordCombat;
const { Ready: READY, WalkForward: WALK, RunForward: RUN, Reload: RELOAD, AimHigh60, MagicThrowMissile, SlashHigh } = MotionCommand;
const MagicPowerUp01 = MotionCommand.MagicPowerUp01;
const wire = (cmd: number) => cmd & 0xffff;

// -- Synthetic table: every attack / cast animation carries root pos-frames that do NOT cancel --
const A = { READY: 0x03002001, RUN: 0x03002002, R2RUN: 0x03002003, RUN2R: 0x03002004, AIM: 0x03002005, RELOAD: 0x03002006, GESTURE: 0x03002007, WINDUP: 0x03002008, SWING: 0x03002009 };
/** Root pos-frame per frame (player-local y = ahead): locomotion forward, attack / cast nodes all one way. */
const STEP: Record<number, number> = { [A.READY]: 0, [A.RUN]: 0.1, [A.R2RUN]: 0.05, [A.RUN2R]: 0.05, [A.AIM]: -0.01, [A.RELOAD]: -0.005, [A.GESTURE]: -0.004, [A.WINDUP]: 0.01, [A.SWING]: 0.02 };
const FRAMES: Record<number, number> = { [A.AIM]: 18, [A.RELOAD]: 40, [A.GESTURE]: 40 };

function anim(id: number, steps: Record<number, number> = STEP): Animation {
  const n = FRAMES[id] ?? 12;
  const frame = (y: number) => ({ origin: { x: 0, y, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } });
  const partFrames = Array.from({ length: n }, () => ({ frames: [frame(0)], hooks: [] }));
  const posFrames = steps[id] ? Array.from({ length: n }, () => frame(steps[id])) : [];
  return { id, flags: 0, numParts: 1, numFrames: n, posFrames, partFrames } as unknown as Animation;
}
const md = (animId: number, framerate = 30, lowFrame = 0, highFrame = -1): MotionData =>
  ({ numAnims: 1, bitfield: 0, flags: 0, anims: [{ animId, lowFrame, highFrame, framerate }] }) as unknown as MotionData;

function syntheticTable(): MotionTable {
  const cycles = new Map<number, MotionData>();
  const links = new Map<number, Map<number, MotionData>>();
  for (const s of [BOW, MAGIC, SWORD]) {
    cycles.set(key(s, READY), md(A.READY));
    cycles.set(key(s, WALK), md(A.RUN));
    cycles.set(key(s, RUN), md(A.RUN));
    links.set(key(s, READY), new Map([[WALK, md(A.R2RUN)], [RUN, md(A.R2RUN)]]));
    links.set(key(s, RUN), new Map([[READY, md(A.RUN2R)]]));
    links.set(key(s, WALK), new Map([[READY, md(A.RUN2R)]]));
  }
  // Bow: Ready -> AimHigh60 (frames 0-8), hold 8, AimHigh60 -> Ready reversed; Ready -> Reload 0-22, hold 22, Reload -> Ready 22-end (the nock).
  cycles.set(key(BOW, AimHigh60), md(A.AIM, 0, 8));
  cycles.set(key(BOW, RELOAD), md(A.RELOAD, 0, 22));
  links.get(key(BOW, READY))!.set(AimHigh60, md(A.AIM, 30, 0, 8));
  links.get(key(BOW, READY))!.set(RELOAD, md(A.RELOAD, 30, 0, 22));
  links.set(key(BOW, AimHigh60), new Map([[READY, md(A.AIM, -30, 0, 8)]]));
  links.set(key(BOW, RELOAD), new Map([[READY, md(A.RELOAD, 30, 22)]]));
  // Magic: the windup (an Action), then the cast gesture's link, hold and release.
  cycles.set(key(MAGIC, MagicThrowMissile), md(A.GESTURE, 0, 21));
  links.get(key(MAGIC, READY))!.set(MagicThrowMissile, md(A.GESTURE, 30, 0, 21));
  links.get(key(MAGIC, READY))!.set(MagicPowerUp01, md(A.WINDUP));
  links.set(key(MAGIC, MagicThrowMissile), new Map([[READY, md(A.GESTURE, 30, 21)]]));
  // Sword: a swing that lunges.
  links.get(key(SWORD, READY))!.set(SlashHigh, md(A.SWING));
  return {
    defaultStyle: BOW,
    styleDefaults: new Map([[BOW, READY], [MAGIC, READY], [SWORD, READY]]),
    cycles, modifiers: new Map(), links,
  } as unknown as MotionTable;
}

interface Rig {
  mm: MotionManager;
  cam: CameraController;
  /** Advance the main loop's order for `ms`: CameraController (the sequence step moves the body), then the anim controller. */
  run(ms: number): void;
  /** One main-loop frame of `dt` seconds (a long hitch: one sequence update crosses several nodes). */
  tick(dt: number): void;
  /** A server forward command for our character (ServerObjectManager -> applyServerForwardToLocalPlayer). */
  server(cmd: number, speed?: number): void;
  /** Horizontal distance from the start (m), and the largest seen so far. */
  readonly moved: number;
  readonly maxMoved: number;
}

function rigOn(mm: MotionManager, style: number, rule: boolean): Rig {
  if (rule) installActionRootMotionRule(mm);
  const anim = new CharacterAnimController(mm);
  anim.setStance(style);
  const cam = new CameraController(new THREE.PerspectiveCamera());
  cam.sequenceStep = (dt, st) => localSequenceStep({ motionManager: mm, update: (d, m) => mm.update(d, m) }, dt, st);
  for (let i = 0; i < 120; i++) { cam.update(FRAME); anim.update(FRAME, cam); } // the stance settles; the motion-table state exists
  const start = cam.camera.position.clone();
  let maxMoved = 0;
  const dist = () => Math.hypot(cam.camera.position.x - start.x, cam.camera.position.z - start.z);
  return {
    mm, cam,
    run(ms) {
      for (let t = 0; t < ms; t += FRAME * 1000) {
        cam.update(FRAME);
        anim.update(FRAME, cam);
        maxMoved = Math.max(maxMoved, dist());
      }
    },
    tick(dt) { cam.update(dt); anim.update(dt, cam); maxMoved = Math.max(maxMoved, dist()); },
    server(cmd, speed = 1) { applyServerForwardToLocalPlayer(mm, wire(cmd), speed, style); },
    get moved() { return dist(); },
    get maxMoved() { return maxMoved; },
  };
}

function syntheticRig(style: number, rule: boolean, steps: Record<number, number> = STEP): Rig {
  const mm = new MotionManager({ getFileData: () => null } as never);
  mm.setMotionTable(syntheticTable());
  const cache = (mm as unknown as { animationCache: Map<number, Animation> }).animationCache;
  for (const id of Object.values(A)) cache.set(id, anim(id, steps));
  expect(mm.setStanceFromId(style)).toBe(true);
  return rigOn(mm, style, rule);
}

/** ACE Player_Missile: the aim level, then Reload at the reload speed, then Ready. */
function bowShot(r: Rig, aim: number = AimHigh60): void {
  r.server(aim); r.run(300);
  r.server(RELOAD, 0.88); r.run(400);
  r.server(READY); r.run(1500);
}
/** ACE Player_Magic: the windup (an Action), the cast gesture, then FinishCast's Ready. */
function spellCast(r: Rig): void {
  r.server(MagicPowerUp01); r.run(600);
  r.server(MagicThrowMissile); r.run(900);
  r.server(READY); r.run(1500);
}
/** W held for `ms`, then released and the stop link left to coast out. */
function runTap(r: Rig, ms: number): void {
  r.cam.simulateKeyDown('KeyW'); r.run(ms);
  r.cam.simulateKeyUp('KeyW'); r.run(1500);
}

describe('DreamWeave: attack and cast nodes do not move the local player (synthetic table)', () => {
  it('a bow shot (aim -> reload -> ready) leaves the archer where it stood, at every step', () => {
    const r = syntheticRig(BOW, true);
    bowShot(r);
    expect(r.mm.stance).toBe(key(BOW, READY));
    expect(r.maxMoved).toBeLessThan(1e-9);
    expect(r.moved).toBeLessThan(1e-9);
  });

  it('control: without the rule the same shot moves the archer (the fixture discriminates)', () => {
    const r = syntheticRig(BOW, false);
    bowShot(r);
    expect(r.moved).toBeGreaterThan(0.05);
  });

  it('a spell cast (windup action, cast gesture, release) does not move the caster', () => {
    const r = syntheticRig(MAGIC, true);
    spellCast(r);
    expect(r.maxMoved).toBeLessThan(1e-9);
    const control = syntheticRig(MAGIC, false);
    spellCast(control);
    expect(control.moved).toBeGreaterThan(0.02);
  });

  it('a melee swing that lunges does not move the attacker', () => {
    const r = syntheticRig(SWORD, true);
    r.server(SlashHigh, 1.5); r.run(1500);
    expect(r.maxMoved).toBeLessThan(1e-9);
    const control = syntheticRig(SWORD, false);
    control.server(SlashHigh, 1.5); control.run(1500);
    expect(control.moved).toBeGreaterThan(0.05);
  });

  it('locomotion is unchanged: a run start / stop moves the body exactly as without the rule, before and after a shot', () => {
    const withRule = syntheticRig(BOW, true);
    const without = syntheticRig(BOW, false);
    runTap(withRule, 700);
    runTap(without, 700);
    expect(withRule.moved).toBeGreaterThan(0.5);
    expect(withRule.moved).toBe(without.moved);
    // A run tap after a shot covers the same ground as one before it.
    const before = withRule.moved;
    bowShot(withRule);
    expect(withRule.moved).toBe(before);
    runTap(withRule, 700);
    expect(withRule.moved - before).toBeCloseTo(before, 9);
  });
});

describe('DreamWeave: one long update that crosses from an attack node into locomotion', () => {
  /**
   * Aim held, the server's Ready (link AimHigh60 -> Ready plays), W pressed (Ready -> Run queued behind it),
   * then ONE 0.5 s update: it finishes the aim link and runs on into the start link. The rule is decided per
   * node, so the frames after the boundary still move the body - exactly as far as with an aim link that never
   * carried pos-frames.
   */
  function crossing(rule: boolean, steps: Record<number, number>): Rig {
    const r = syntheticRig(BOW, rule, steps);
    r.server(AimHigh60); r.run(400);
    r.server(READY);
    r.cam.simulateKeyDown('KeyW');
    r.tick(FRAME); // the controller asks for the run; it queues behind the playing aim link
    expect(r.mm.isPlayingAction).toBe(true);
    r.tick(0.5);
    return r;
  }

  it('the run start link frames after the boundary move the body; the aim frames before it do not', () => {
    const withRule = crossing(true, STEP);
    const reference = crossing(false, { ...STEP, [A.AIM]: 0 });
    expect(reference.moved).toBeGreaterThan(0.05);
    expect(withRule.moved).toBeCloseTo(reference.moved, 12);
    // Control: the same long update without the rule mixes the aim link's backwards frames in.
    const without = crossing(false, STEP);
    expect(Math.abs(without.moved - reference.moved)).toBeGreaterThan(0.005);
  });
});

describe('isAttackOrCastMotion / nodeCarriesRootMotion', () => {
  it('classifies attacks and casts, never locomotion', () => {
    for (const m of [MotionCommand.SlashHigh, MotionCommand.Shoot, RELOAD, MotionCommand.AimLevel, MotionCommand.AimLow90,
      MotionCommand.MagicBlast, MotionCommand.MagicPray, MotionCommand.CastSpell, MotionCommand.UseMagicStaff,
      MotionCommand.UseMagicWand, MagicPowerUp01]) {
      expect(isAttackOrCastMotion(m), m.toString(16)).toBe(true);
    }
    for (const m of [READY, WALK, RUN, MotionCommand.WalkBackwards, MotionCommand.TurnRight, MotionCommand.SideStepRight,
      MotionCommand.Jump, MotionCommand.Falling, MotionCommand.Dead, MotionCommand.Sitting, BOW, MAGIC]) {
      expect(isAttackOrCastMotion(m), m.toString(16)).toBe(false);
    }
  });

  it('a link moves the body only when neither end is an attack or cast; an unfiled MotionData moves it', () => {
    const T = syntheticTable();
    expect(nodeCarriesRootMotion(T, T.links.get(key(BOW, READY))!.get(RUN)!)).toBe(true);
    expect(nodeCarriesRootMotion(T, T.links.get(key(BOW, RUN))!.get(READY)!)).toBe(true);
    expect(nodeCarriesRootMotion(T, T.cycles.get(key(BOW, RUN))!)).toBe(true);
    expect(nodeCarriesRootMotion(T, T.links.get(key(BOW, READY))!.get(AimHigh60)!)).toBe(false);
    expect(nodeCarriesRootMotion(T, T.links.get(key(BOW, RELOAD))!.get(READY)!)).toBe(false);
    expect(nodeCarriesRootMotion(T, T.cycles.get(key(MAGIC, MagicThrowMissile))!)).toBe(false);
    expect(nodeCarriesRootMotion(T, md(A.SWING))).toBe(true);
  });
});

describe('wiring: the hook points main.ts uses reach the sequences', () => {
  afterEach(() => vi.restoreAllMocks());

  function baseData(guid: number, objectDescFlags: number) {
    return {
      guid, name: 'Obj', weenieClassId: 1, itemType: 0x10, position: { landblock: 0x00000001, x: 0, y: 0, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 }, setupId: 0x02000001,
      motionTableId: 0x09000001, iconId: 0, physicsState: 0, objectDescFlags, radarColor: 0, radarBehavior: 0,
      basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0,
      wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0,
      maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0,
      velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0,
      defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0,
    } as never;
  }
  function objectManager(): ServerObjectManager {
    const twoParts = () => {
      const g = new THREE.Group();
      for (let i = 0; i < 2; i++) { const p = new THREE.Group(); p.name = `part_${i}`; g.add(p); }
      return g;
    };
    const smr = { createSetupMeshWithOverrides: twoParts, loadSetupModel: () => null };
    const som = new ServerObjectManager(smr as never, { loadPaletteColors: () => null } as never, new THREE.Scene());
    som.setPortalDb({ getFileData: () => null, masterMapId: 0 } as never);
    vi.spyOn(AnimatedEntity.prototype, 'initFromMotionTable').mockReturnValue(true);
    return som;
  }

  it('a remote player created by the object manager gets the rule; a creature keeps retail root motion', () => {
    const som = objectManager();
    wireActionRootMotion(true, { objects: som });
    som.createObject(baseData(0x50000011, ObjectDescriptionFlag.Player));
    som.createObject(baseData(0x80000022, 0));
    expect(som.getAnimated(0x50000011)?.motionManager.rootMotionFilter).toBe(nodeCarriesRootMotion);
    expect(som.getAnimated(0x80000022)?.motionManager.rootMotionFilter).toBeNull();
  });

  it('the local player\'s sequence gets the rule in the DreamWeave edition only', () => {
    const dw = new MotionManager({ getFileData: () => null } as never);
    wireActionRootMotion(true, { localPlayer: dw });
    expect(dw.rootMotionFilter).toBe(nodeCarriesRootMotion);
    const upstream = new MotionManager({ getFileData: () => null } as never);
    const som = objectManager();
    wireActionRootMotion(false, { localPlayer: upstream, objects: som });
    expect(upstream.rootMotionFilter).toBeNull();
    expect(som.onAnimatedObjectReady).toBeNull();
  });

  it('configureRemoteSequence installs on a player, not on a creature', () => {
    const player = new MotionManager({ getFileData: () => null } as never);
    const creature = new MotionManager({ getFileData: () => null } as never);
    configureRemoteSequence({ objectDescFlags: ObjectDescriptionFlag.Player }, player);
    configureRemoteSequence({ objectDescFlags: 0 }, creature);
    expect(player.rootMotionFilter).toBe(nodeCarriesRootMotion);
    expect(creature.rootMotionFilter).toBeNull();
  });
});

// -- The real human table: the measured drift, and the rule removing it --
const HUMAN_MOTION_TABLE = 0x09000001;
const { AimHigh90, AimLow90 } = MotionCommand;

describe.skipIf(!existsSync(DAT_PATHS.portal))('DreamWeave: attack root motion on the human table 0x09000001', () => {
  function realRig(style: number, rule: boolean): Rig {
    const mm = new MotionManager(openDat(DAT_PATHS.portal));
    mm.loadMotionTable(HUMAN_MOTION_TABLE);
    mm.setDefaultStance(1);
    return rigOn(mm, style, rule);
  }

  for (const [name, style, aim, drift] of [
    ['bow AimHigh90', BOW, AimHigh90, 0.037],
    ['bow AimLow90', BOW, AimLow90, 0.037],
    ['crossbow AimLow90', XBOW, AimLow90, 0.059],
  ] as const) {
    it(`${name}: a shot moved the archer ~${drift} m; with the rule it does not move it`, () => {
      const without = realRig(style, false);
      bowShot(without, aim);
      expect(without.moved).toBeGreaterThan(drift * 0.9);
      const r = realRig(style, true);
      bowShot(r, aim);
      expect(r.mm.stance).toBe(key(style, READY));
      expect(r.maxMoved).toBeLessThan(1e-9);
    });
  }

  it('every link whose target is an Action-class command carries no root motion (inner keys keep their class bits)', () => {
    const T = new MotionManager(openDat(DAT_PATHS.portal)).loadMotionTable(HUMAN_MOTION_TABLE)!;
    let checked = 0;
    const leaks: string[] = [];
    for (const [outer, inner] of T.links) {
      for (const [to, data] of inner) {
        if (!isActionCommand(to >>> 0)) continue;
        checked++;
        if (nodeCarriesRootMotion(T, data)) leaks.push(`${(outer >>> 0).toString(16)} -> ${(to >>> 0).toString(16)}`);
      }
    }
    expect(checked).toBeGreaterThan(100);
    expect(leaks).toEqual([]);
  });

  it('a run start / stop in the bow stance is unchanged by the rule', () => {
    const withRule = realRig(BOW, true);
    const without = realRig(BOW, false);
    runTap(withRule, 700);
    runTap(without, 700);
    expect(withRule.moved).toBeGreaterThan(1);
    expect(withRule.moved).toBe(without.moved);
  });
});
