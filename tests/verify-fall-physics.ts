/**
 * GAP.7 — client-side falling decisions (world/fallPhysics.ts, player/BodyQuantum.ts flyBody).
 *
 * ACE computes falling damage server-side (Player_Move.cs:247
 * HandleFallingDamage) from its own physics, which only integrates a fall
 * while the client reports NOT-in-contact. These tests cover the two
 * client decisions that make honest reporting possible:
 *   - losesContact: walking onto ground more than StepDownHeight below the
 *     feet transitions to falling instead of snapping down (ACE
 *     Transition.cs:462 StepDown probe depth).
 *   - an airborne player lands where its feet meet a walkable at an
 *     ABSOLUTE height: a jump off a cliff keeps falling to the lower terrain.
 * Plus a DAT-anchored pin: PLAYER_STEP_DOWN_HEIGHT must equal the human
 * player SetupModel (0x02000001) StepDownHeight from portal.dat, not an
 * invented threshold.
 *
 * BUG.fall-detection-step-down-height-hardcoded-human — resolvePlayerStepDownHeight
 * computes the real per-character threshold (Setup.StepDownHeight * Scale.Z,
 * ACE PartArray.cs:240) instead of always using the human-only constant, so
 * non-Human heritages (Olthoi/OlthoiAcid, etc.) lose ground contact at their
 * own real step-down depth, not the Human's.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  losesContact,
  PLAYER_STEP_DOWN_HEIGHT,
  resolvePlayerStepDownHeight,
} from '../packages/renderer/src/world/fallPhysics.js';
import { physicsQuantumSteps } from '../packages/shared/src/physics/PhysicsQuantum.js';
import { flyBody, type BodyMotion } from '../packages/renderer/src/player/BodyQuantum.js';
import { initialSlopeContact } from '../packages/renderer/src/player/SteepSlide.js';
import type { MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { openDat } from './_harness/dat.js';

const REPO = resolve(__dirname, '..');
const PORTAL = resolve(REPO, 'dat/client_portal.dat');

describe('GAP.7 — losesContact (walk-off detection)', () => {
  it('falls when the ground drops more than StepDownHeight in one step', () => {
    expect(losesContact(44, 16)).toBe(true);                              // 28m cliff
    expect(losesContact(10, 10 - PLAYER_STEP_DOWN_HEIGHT - 0.01)).toBe(true);
  });

  it('keeps contact within the StepDownHeight probe (stairs, slopes)', () => {
    expect(losesContact(10, 10)).toBe(false);            // flat
    expect(losesContact(10, 9.5)).toBe(false);           // half-meter step down
    expect(losesContact(10, 10 - PLAYER_STEP_DOWN_HEIGHT)).toBe(false); // exactly at probe depth
    expect(losesContact(10, 12)).toBe(false);            // ascending never falls
  });

  it('never falls without a basis: null prev feet (post-teleport) or unloaded ground', () => {
    expect(losesContact(null, 0)).toBe(false);
    expect(losesContact(44, null)).toBe(false);
    expect(losesContact(null, null)).toBe(false);
  });

  it('honors a custom step-down height (scaled setups)', () => {
    expect(losesContact(10, 8, 3.0)).toBe(false);
    expect(losesContact(10, 6.9, 3.0)).toBe(true);
  });
});

const G = -9.8;
/** Flat land at `ground`. */
function land(ground: number): MovementServices {
  const col = new DungeonCollision();
  col.setTerrainLanding(() => ({ height: ground, normal: { x: 0, y: 1, z: 0 }, waterDepth: 0 }));
  return { dungeonCollision: null, outdoorCollision: col, water: { blockWaterTypeAt: () => null }, creatureObstacles: null, slide: { slidingNormal: null } } as unknown as MovementServices;
}
/** A body launched straight up at `up` m/s from feet height `base`, flown for the quanta `steps` (stops when it lands). */
function fly(base: number, up: number, steps: readonly number[], ground: number, offsetY = 0) {
  const body: BodyMotion = {
    airborne: true, baseY: base, offsetY, velocityX: 0, velocityY: up, velocityZ: 0, groundVelocity: null, slope: initialSlopeContact(), prevFeetY: null,
  };
  const sv = land(ground);
  let peakY = -Infinity, airtime = 0;
  for (const dt of steps) {
    if (!body.airborne) break;
    peakY = Math.max(peakY, flyBody(body, { x: 10, z: 10 }, dt, sv, { inDungeon: false, gravity: G, hitGround: () => {} }).peakY);
    airtime += dt;
  }
  return { landed: !body.airborne, feet: body.baseY + body.offsetY, offsetY: body.offsetY, velocityY: body.velocityY, peakY, airtime };
}

describe('GAP.7 — landing at an absolute height', () => {
  it('a jump off a cliff does not land at its launch height: it falls to the lower terrain', () => {
    const steps = new Array(300).fill(1 / 60) as number[];
    expect(fly(44, 2, steps.slice(0, 40), 16).landed).toBe(false); // back past 44: the old bug landed here
    const r = fly(44, 2, steps, 16);
    expect(r.landed).toBe(true);
    expect(r.feet).toBeCloseTo(16, 3);
  });
  it('feet that meet higher ground land on it', () => {
    const r = fly(44, -1, [1 / 60], 44);
    expect(r.landed).toBe(true);
    expect(r.feet).toBeCloseTo(44, 3);
  });
});

describe('BUG.flow-movement-outdoor-jump-height — a flight steps per physics quantum', () => {
  // A 0.35 m jump (GetJumpHeight's floor): v0 = sqrt(0.35 * 19.6), apex at v0/9.8 s.
  const v0 = Math.sqrt(0.35 * 19.6);

  it('a long frame (0.79 s, cut like update_object) still reaches the apex before landing', () => {
    const steps = physicsQuantumSteps(0.79);
    expect(steps.length).toBe(4);
    const r = fly(94, v0, steps, 94);
    expect(r.landed).toBe(true);
    // Retail MAX_QUANTUM 0.2 s: quanta end at 0.2 / 0.4 s, each side of the 0.267 s apex (0.328 m).
    expect(r.peakY).toBeGreaterThan(0.32);
    expect(r.peakY).toBeLessThanOrEqual(0.35 + 1e-9);
    // It lands in the quantum its feet reach the ground (flight time 2·v0/g ≈ 0.53 s).
    expect(r.airtime).toBeCloseTo(0.6, 9);
    expect(r.feet).toBeCloseTo(94, 3);
    expect(r.velocityY).toBe(0);
  });

  it('short frames keep flying and carry offset + velocity to the next frame', () => {
    const r = fly(94, v0, [1 / 60], 94);
    expect(r.landed).toBe(false);
    expect(r.offsetY).toBeCloseTo(v0 / 60 + G * 0.5 / 3600, 9);
    expect(r.velocityY).toBeCloseTo(v0 + G / 60, 12);
    expect(r.peakY).toBe(r.offsetY);
  });

  it('a 60 fps arc peaks at the launch height and lands after 2·v0/g', () => {
    const r = fly(10, v0, new Array(200).fill(1 / 60), 10);
    expect(r.landed).toBe(true);
    expect(r.peakY).toBeCloseTo(0.35, 3);
    expect(r.airtime).toBeGreaterThanOrEqual(2 * v0 / 9.8 - 1 / 60);
    expect(r.airtime).toBeLessThan(2 * v0 / 9.8 + 1 / 60);
  });

  it('off a ledge the fall continues past the launch base down to the lower ground', () => {
    const half = fly(20, 0, physicsQuantumSteps(0.5), 18);
    expect(half.landed).toBe(false);
    expect(half.offsetY).toBeCloseTo(-1.225, 9);
    expect(fly(20, 0, physicsQuantumSteps(1), 18).landed).toBe(true);
  });
});

describe('BUG.fall-detection-step-down-height-hardcoded-human — resolvePlayerStepDownHeight', () => {
  it('scales the real per-setup StepDownHeight by Scale.Z', () => {
    expect(resolvePlayerStepDownHeight({ stepDownHeight: 0.942 }, 1)).toBeCloseTo(0.942, 6);
    expect(resolvePlayerStepDownHeight({ stepDownHeight: 2.0 }, 1)).toBeCloseTo(2.0, 6);
    expect(resolvePlayerStepDownHeight({ stepDownHeight: 1.5 }, 2)).toBeCloseTo(3.0, 6);
  });

  it('falls back to the human default when no setup has resolved yet', () => {
    expect(resolvePlayerStepDownHeight(null, 1)).toBe(PLAYER_STEP_DOWN_HEIGHT);
    expect(resolvePlayerStepDownHeight(undefined, 1)).toBe(PLAYER_STEP_DOWN_HEIGHT);
  });

  it('an Olthoi threshold (smaller than human) makes losesContact trigger on a drop the human threshold would forgive', () => {
    const olthoiStepDown = resolvePlayerStepDownHeight({ stepDownHeight: 0.942 }, 1);
    const drop = 1.2; // between Olthoi's real 0.942 and the human 1.5 default
    expect(losesContact(10, 10 - drop, olthoiStepDown)).toBe(true);
    expect(losesContact(10, 10 - drop, PLAYER_STEP_DOWN_HEIGHT)).toBe(false);
  });

  it('an OlthoiAcid threshold (larger than human) keeps contact on a drop the human threshold would fall on', () => {
    const olthoiAcidStepDown = resolvePlayerStepDownHeight({ stepDownHeight: 2.0 }, 1);
    const drop = 1.6; // between the human 1.5 default and OlthoiAcid's real 2.0
    expect(losesContact(10, 10 - drop, olthoiAcidStepDown)).toBe(false);
    expect(losesContact(10, 10 - drop, PLAYER_STEP_DOWN_HEIGHT)).toBe(true);
  });
});

describe.skipIf(!existsSync(PORTAL))('GAP.7 — StepDownHeight is DAT ground truth', () => {
  it('PLAYER_STEP_DOWN_HEIGHT equals human player Setup 0x02000001 StepDownHeight', async () => {
    const { DatDatabase } = await import('../packages/dat-parser/src/DatDatabase');
    const { SetupModel } = await import('../packages/dat-parser/src/file-types/SetupModel');
    const db = openDat(PORTAL);
    const reader = db.getReader(0x02000001);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const setup: any = new (SetupModel as any)(reader);
    expect(setup.stepDownHeight).toBeCloseTo(PLAYER_STEP_DOWN_HEIGHT, 6);
    // Discriminating check — the sibling field must NOT match, proving we
    // read the right offset (stepUp is 0.6, not 1.5).
    expect(setup.stepUpHeight).not.toBeCloseTo(PLAYER_STEP_DOWN_HEIGHT, 2);
  });

  it('Olthoi (0x02001a21) and OlthoiAcid (0x02001a20) StepDownHeight genuinely differ from the human default', async () => {
    const { DatDatabase } = await import('../packages/dat-parser/src/DatDatabase');
    const { SetupModel } = await import('../packages/dat-parser/src/file-types/SetupModel');
    const db = openDat(PORTAL);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const olthoi: any = new (SetupModel as any)(db.getReader(0x02001a21));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const olthoiAcid: any = new (SetupModel as any)(db.getReader(0x02001a20));
    expect(olthoi.stepDownHeight).toBeCloseTo(0.942, 3);
    expect(olthoiAcid.stepDownHeight).toBeCloseTo(2.0, 3);
    expect(olthoi.stepDownHeight).not.toBeCloseTo(PLAYER_STEP_DOWN_HEIGHT, 2);
    expect(olthoiAcid.stepDownHeight).not.toBeCloseTo(PLAYER_STEP_DOWN_HEIGHT, 2);
  });
});
