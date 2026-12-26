/**
 * BUG.agent-thrower-between-throws (2026-12-26): a Gotrok Tiatus stood 22 m off throwing rocks at an agent's mage. Its
 * rock exists only from the reload to the throw, and its server TurnTo is cancelled by the throw's own motion, so when the
 * hit or evade line came it held nothing and faced nobody: "hit by a Gotrok Tiatus you can't see", for minutes, while the
 * routine left it alone. What stays with it is its motion style.
 *
 * The movement bytes are a local ACE server's for one shot (0xF74C after the guid and instance stamp), through the shipped
 * ServerObjectManager, motionSigns, AgentApi and VtMacro.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateObjectData } from '@ac/network';
import { ALL_MODULES_OFF } from '../packages/shared/src/index.ts';
import { AgentApi, type AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import { formatObservation } from '../packages/renderer/src/agent/format.ts';
import { motionSigns } from '../packages/renderer/src/agent/motionSigns.ts';
import { isMissileStyle, shootsFromAfar } from '../packages/renderer/src/world/AttackReach.js';
import { FakeHost } from './_harness/agentFake.ts';
import { MOB, OTHER, Y0, creatureWorld } from './_harness/creatureWorld.ts';
import { PORTALS, loadEra, mage, profile, type Era, type EraName } from './_harness/componentMage.ts';

/** The player the captured turn aims at. */
const ME = 0x5000017b, NAME = 'Gotrok Tiatus', ROCK = 0x80000900;
const TURN = '110011000000080047007b010050000000000fee01000000803f00000000';
const THROW = '120012000000000047004300000047001e0000001040';
const RELOAD = '130013000000000047004700000047001600e2e1e13f00001040';
const READY = '14001400000000004700430000004700030000001040';
/** The same Ready in HandCombat (ACE Monster_Missile.SwitchToMeleeAttack's end). */
const FISTS = READY.replaceAll('4700', '3c00');
const EVADE = `You evaded ${NAME}!`, HIT = `${NAME} bashes your chest for 9 points of bludgeoning damage!`;
const THROWN = 0x80000047;

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

/** The world's creatures as main.ts's host shows them: the fake host's player at 80, 20; the world's at 100, 90. */
function join(host: FakeHost) {
  host.me.guid = ME;
  host.t = 1_000_000;
  const w = creatureWorld(() => host.t, ME);
  const rocks = new Set<number>();
  const sync = (): void => {
    for (const [guid, o] of w.som.getAllObjects()) {
      if (o.wielderId) continue;
      host.objs.set(guid, { ...(host.objs.get(guid) ?? { guid, itemType: 0x10, objectDescFlags: 0x10, level: 60 }), name: o.name,
        cell: host.me.cell, x: 80, y: 20 + (o.worldZ - (Y0 + 90)), z: 94, heardAt: o.serverPlaceAt, style: undefined, lastAim: undefined, seeks: undefined, ...motionSigns(o) } as AgentHostObject);
    }
  };
  Object.assign(host, { wielded: () => [...rocks].map((g) => ({ guid: ROCK, name: 'Rock', itemType: 0x100, objectDescFlags: 0, cell: null, x: 0, y: 0, z: 0, wielderId: g })) });
  const at = (m: string, guid = MOB): void => { w.motion(m, guid); sync(); };
  return {
    w, sync, rocks, at,
    thrower: (dist: number, guid = MOB, over: Partial<CreateObjectData> = {}, animated = true) => { const o = w.spawn(guid, 90 + dist, { name: NAME, ...over }, animated); sync(); return o; },
    /** A whole shot up to where its line comes: rock in hand, the turn, the throw, the rock gone. */
    shot: (guid = MOB, turn = TURN): void => { rocks.add(guid); at(RELOAD, guid); at(READY, guid); at(turn, guid); at(THROW, guid); rocks.delete(guid); sync(); },
  };
}
function agent() {
  const host = new FakeHost();
  const j = join(host);
  const api = new AgentApi(host);
  return { host, api, ...j, events: (type: string) => api.eventsSince(0).filter((e) => e.type === type).map((e) => e.text) };
}

describe('the rule', () => {
  it('a missile style is one a missile can be loosed from; an empty bow is not', () => {
    for (const s of [0x3f, 0x41, 0x43, 0x47, 0x13b, 0x13c]) expect(isMissileStyle((0x80000000 | s) >>> 0), s.toString(16)).toBe(true);
    for (const s of [0xe8, 0xe9, 0x3c, 0x3d, 0x3e, 0x40, 0x44, 0x46, 0x49]) expect(isMissileStyle((0x80000000 | s) >>> 0), s.toString(16)).toBe(false);
    expect(isMissileStyle(undefined)).toBe(false);
  });
  it('the style, the weapon held, or a turn at you: any one; not while it aims at someone else', () => {
    const none = { holdsMissile: false, turnedAtYou: false };
    expect(shootsFromAfar(none)).toBe(false);
    expect(shootsFromAfar({ ...none, style: THROWN })).toBe(true);
    expect(shootsFromAfar({ ...none, holdsMissile: true })).toBe(true);
    expect(shootsFromAfar({ ...none, turnedAtYou: true })).toBe(true);
    expect(shootsFromAfar({ ...none, style: THROWN, lastAim: { you: false, agoMs: 1000 } })).toBe(false);
    expect(shootsFromAfar({ ...none, style: THROWN, lastAim: { you: false, agoMs: 9000 } })).toBe(true);
    expect(shootsFromAfar({ ...none, style: THROWN, lastAim: { you: true, agoMs: 1000 } })).toBe(true);
  });
});

describe('a thrower at 22 m, by the server\'s bytes', () => {
  it('holds nothing and faces nobody when its line comes, and is the attacker all the same', () => {
    const a = agent();
    a.thrower(22);
    a.shot();
    const seen = a.host.objs.get(MOB)!;
    expect(seen.seeks).toBeUndefined();
    expect(seen).toMatchObject({ style: THROWN, lastAim: { guid: ME, kind: 'turn' } });
    for (const line of [EVADE, HIT]) a.api.pushChat(line, 0x15);
    expect([...a.api.attackersOfMe()]).toEqual([[MOB, 2]]);
    expect(a.api.attackersUnplaced()).toEqual([]);
    expect(a.api.observe().nearby[0]).toMatchObject({ guid: MOB, dist: 22, attackingYou: 2, shootingAtYou: true });
    expect(formatObservation(a.api.observe())).toMatch(/ATTACKING YOU \(2× in 10 s, throwing or shooting from where it stands, 22 m off\)/);
    expect(a.events('attackers-up').join()).toMatch(/throwing or shooting at you from 22 m/);
    expect(a.w.som.attackerCensus(NAME)).toMatchObject({ live: 1, far: null });
  });
  it('the same through every step of the shot', () => {
    for (const steps of [[RELOAD], [RELOAD, READY], [RELOAD, READY, TURN], [RELOAD, READY, TURN, THROW]]) {
      const a = agent();
      a.thrower(22);
      for (const s of steps) a.at(s);
      a.api.pushChat(EVADE, 0x15);
      expect([...a.api.attackersOfMe().keys()], String(steps.length)).toEqual([MOB]);
      expect(a.w.som.attackerCensus(NAME).far).toBeNull();
      vi.restoreAllMocks();
    }
  });
  it('one whose animation has not streamed in yet, and one first seen already in the stance', () => {
    const a = agent();
    a.thrower(22, MOB, {}, false);
    expect(a.w.som.getAnimated(MOB)).toBeUndefined();
    a.shot();
    expect(a.w.som.getObject(MOB)!.motionStyle).toBe(THROWN);
    a.api.pushChat(EVADE, 0x15);
    expect([...a.api.attackersOfMe().keys()]).toEqual([MOB]);
    for (const animated of [true, false]) {
      vi.restoreAllMocks();
      const b = agent();
      b.thrower(22, MOB, { initialMotion: { movementType: 0, autonomous: false, motionFlags: 0, styleIndex: 0x47, forwardCommand: 3, sidestepCommand: 0, turnCommand: 0, forwardSpeed: 1, sidestepSpeed: 1, turnSpeed: 1, actions: [], stickyObject: 0 } }, animated);
      b.api.pushChat(EVADE, 0x15);
      expect([...b.api.attackersOfMe().keys()], String(animated)).toEqual([MOB]);
    }
  });
  it('between throws it still reads as turned to face you; once it stops, no more', () => {
    const a = agent();
    a.thrower(22);
    a.shot();
    a.host.t += 600; a.api.tick();
    expect(a.api.comingAt(ME)).toEqual([expect.objectContaining({ guid: MOB, how: 'turned to face you', on: false })]);
    a.host.t += 11_000; a.api.tick();
    expect(a.api.comingAt(ME)).toEqual([]);
  });
});

describe('the other way round', () => {
  it('once it takes to its fists it swings: far off it is nobody\'s attacker, beside you it is', () => {
    const a = agent();
    a.thrower(22);
    a.shot();
    a.at(FISTS);
    a.host.t += 11_000;
    a.api.pushChat(HIT, 0x15);
    expect(a.api.attackersUnplaced()).toEqual([{ name: NAME, count: 1 }]);
    expect(a.w.som.attackerCensus(NAME).far).toMatchObject({ style: 0x3c });
    vi.restoreAllMocks();
    const b = agent();
    b.thrower(2);
    b.at(FISTS);
    b.api.pushChat(HIT, 0x15);
    expect([...b.api.attackersOfMe().keys()]).toEqual([MOB]);
    expect(b.api.observe().nearby[0].shootingAtYou).toBeUndefined();
  });
  it('in the stance and beside you: the attacker, not said to shoot from afar', () => {
    const a = agent();
    a.thrower(2);
    a.shot();
    a.api.pushChat(HIT, 0x15);
    expect(a.api.observe().nearby[0]).toMatchObject({ guid: MOB, attackingYou: 1 });
    expect(a.api.observe().nearby[0].shootingAtYou).toBeUndefined();
  });
  it('one of the name at your body takes the line before a far thrower; the thrower gets it once that one is gone', () => {
    const a = agent();
    a.thrower(22);
    a.thrower(2, MOB + 1);
    a.at(FISTS, MOB + 1);
    a.shot();
    a.api.pushChat(HIT, 0x15);
    expect([...a.api.attackersOfMe()]).toEqual([[MOB + 1, 1]]);
    a.w.som.deleteObject(MOB + 1);
    a.host.objs.delete(MOB + 1);
    a.shot();
    a.api.pushChat(HIT, 0x15);
    expect(a.api.attackersOfMe().get(MOB)).toBe(1);
  });
  it('but one at your body that is after somebody else does not', () => {
    const a = agent();
    a.thrower(22);
    a.thrower(2, MOB + 1);
    a.w.chase(OTHER, MOB + 1);
    a.at(FISTS, MOB + 1);
    a.shot();
    a.api.pushChat(HIT, 0x15);
    expect([...a.api.attackersOfMe().keys()]).toEqual([MOB]);
  });
  it('one throwing at another player is not yours; of two throwers, the one that turned to you', () => {
    const theirs = TURN.replace('7b010050', '02000050');
    const a = agent();
    a.thrower(20);
    a.shot(MOB, theirs);
    a.api.pushChat(HIT, 0x15);
    expect(a.api.attackersOfMe().size).toBe(0);
    expect(a.w.som.attackerCensus(NAME).far).toMatchObject({ style: 0x47 });
    expect(a.api.comingAt(ME)).toEqual([]);
    a.thrower(30, MOB + 1);
    a.shot(MOB + 1);
    for (let i = 0; i < 3; i++) a.api.pushChat(HIT, 0x15);
    expect([...a.api.attackersOfMe()]).toEqual([[MOB + 1, 3]]);
  });
  it('a player in a missile stance is no monster\'s attacker, and past 78 m nobody throws', () => {
    const a = agent();
    a.thrower(22);
    a.shot();
    a.host.objs.get(MOB)!.objectDescFlags = 0x8;
    a.api.pushChat(HIT, 0x15);
    expect(a.api.attackersOfMe().size).toBe(0);
    vi.restoreAllMocks();
    const b = agent();
    b.thrower(79);
    b.shot();
    b.api.pushChat(HIT, 0x15);
    expect(b.api.attackersOfMe().size).toBe(0);
    expect(b.w.som.attackerCensus(NAME).far).toMatchObject({ style: 0x47 });
  });
  it('a chaser drawn far off that only swings is still not named', () => {
    const a = agent();
    a.thrower(28);
    a.w.chase(ME); a.sync();
    a.api.pushChat(HIT, 0x15);
    expect(a.api.attackersUnplaced()).toEqual([{ name: NAME, count: 1 }]);
    expect(a.w.som.attackerCensus(NAME).far).not.toBeNull();
  });
});

for (const eraName of Object.keys(PORTALS) as EraName[]) describe.skipIf(!existsSync(PORTALS[eraName]))(`${eraName}: a mage's routine that starts no fights`, () => {
  let era: Era;
  let m: ReturnType<typeof mage> | null = null;
  beforeAll(async () => { era = await loadEra(eraName); });
  afterEach(() => { m?.api.routine.stop(); m = null; });
  const fight = async (dist: number, throws: boolean) => {
    m = mage(era, { word: false, charges: false, foci: eraName !== 'AC1999' });
    const j = join(m.host);
    j.thrower(dist);
    m.api.routine.start(profile({ AttackDistance: 25, OnlyEngaged: true, UseProjectileAwareness: true }, { modules: { ...ALL_MODULES_OFF, combat: true } }));
    let n = 0;
    await m.step(12_000, () => { if (throws && n++ % 30 === 0) { j.shot(); m!.api.pushChat(EVADE, 0x15); } });
    return m.host.sent.filter((x) => x.startsWith('cast ') && x.endsWith(MOB.toString(16))).length;
  };
  it('casts at the thrower within Monster Range from where it stands', async () => {
    expect(await fight(22, true), m?.log()).toBeGreaterThan(1);
    expect(m!.host.me).toMatchObject({ x: 80, y: 20 });
  });
  it('leaves alone one that throws at nobody, and one past Monster Range', async () => {
    expect(await fight(22, false)).toBe(0);
    m!.api.routine.stop(); vi.restoreAllMocks();
    expect(await fight(29, true)).toBe(0);
    expect(m!.api.attackersOfMe().has(MOB)).toBe(true);
  });
});
