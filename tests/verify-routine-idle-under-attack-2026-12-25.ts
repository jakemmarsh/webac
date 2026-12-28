/**
 * BUG.routine-idle-under-attack (2026-12-25, a level-60 mage on an ACE server through the hosted connector): the combat
 * routine stood silent for 2 minutes with a Tumerok Gladiator hitting it at 1.8 m and its own corpses within 3 m, until a
 * bolt by hand (which landed at once). The Gladiator had been set aside as a ghost: bolts from an earlier spot did
 * nothing, and its health "hadn't changed in 30 s" (a third of that time refused casts that never went out). A ghost is no
 * target until its health reads differently, so it followed the mage 20 m and hit him 71 times as nobody's target, and
 * the idle warning had been used up by an earlier stall of the run.
 *
 * The shipped AgentApi / RoutineEngine / VtMacro on the fake host, with the real spell table (DAT-gated).
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import { TargetTracker, type TrackerSettings } from '../packages/renderer/src/agent/macro/targetTracker.ts';

type Table = { spells: Map<number, { name: string; category: number; school: number; bitfield: number; power: number; duration?: number }> };
const GLAD = 0x80020001, FAR = 0x80020002, CORPSE = 0x80020010;
/** What a bolt at a monster does: nothing the server tells of, a hit, a resist. */
type Fate = 'nothing' | 'hit' | 'resist';

describe.skipIf(!existsSync(DAT_PATHS.portal))('a routine under attack never stands silent (BUG.routine-idle-under-attack)', () => {
  let table: Table;
  let bolt = 0;
  beforeAll(async () => {
    const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    table = new SpellTable(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x0e00000e)!)) as unknown as Table;
    bolt = [...table.spells].find(([, s]) => s.name === 'Flame Bolt I')![0];
  });
  let host: FakeHost;
  let api: AgentApi;
  let fate: Map<number, Fate>;
  /** Every bolt sent: when, at what, and from where. */
  let reports: string[];
  let shots: Array<{ t: number; at: number; x: number; y: number }>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    host.me = { ...host.me, combatMode: 'magic', health: { current: 200, max: 200 }, mana: { current: 5000, max: 5000 } };
    host.spells = () => { const s = table.spells.get(bolt)!; return [{ id: bolt, name: s.name, school: 'War', level: 1, category: s.category, power: s.power, duration: 0 }]; };
    // The spell list says it is a projectile (the pre-send checks and the flight wait read it).
    const spells0 = host.spells;
    host.spells = () => spells0().map((s) => ({ ...s, projectile: true }));
    (host as unknown as { spellTableData: () => Table }).spellTableData = () => table;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: 34, name: 'War Magic', training: 'trained', base: 150, buffed: 150 }];
    fate = new Map();
    shots = [];
    host.lineOfFire = (g) => { const o = host.objs.get(g); return o ? { dist: Math.hypot(o.x - host.me.x, o.y - host.me.y), blockedAt: null } : null; };
    host.cast = (id, t) => {
      host.sent.push(`cast ${id} ${t === null ? 'self' : t.toString(16)}`);
      if (t === null) return true;
      shots.push({ t: host.t, at: t, x: host.me.x, y: host.me.y });
      host.me.mana.current -= 5;
      api.pushChat('You say, "Zojak Quavosh"', 0x11);
      const name = host.objs.get(t)?.name ?? '?';
      const f = fate.get(t) ?? 'hit';
      if (f === 'hit') api.pushChat(`You scorch ${name} for 1 points with Flame Bolt I.`, 0x11);
      if (f === 'resist') api.pushChat(`${name} resists your spell`, 0x11);
      return true;
    };
    // The era's monster table knows its health, so the HP tracker (GhostDeleteHPTrackerSeconds) runs.
    (host as unknown as { monsterTable: () => Promise<Array<[string, string, number]>> }).monsterTable = async () => [['Tumerok Gladiator', 't', 223]];
    // The selection only: another monster's health is not known.
    (host as { targetHealth: () => number | undefined }).targetHealth = () => (host.target ? 1 : undefined);
    host.lineOfFireOpenSpot = () => null;
    api = new AgentApi(host);
    reports = [];
    api.routine.onReport = (t) => { reports.push(t); };
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });
  const monster = (guid: number, name: string, dx: number, dy: number, f: Fate): void => {
    host.add({ guid, name, itemType: 0x10, objectDescFlags: 0x10, level: 60, x: 80 + dx, y: 20 + dy, z: 94 });
    fate.set(guid, f);
  };
  const room = (f: (heading: number, metres: number) => boolean): void => { (host as unknown as { roomAhead: typeof f }).roomAhead = f; };
  const step = async (ms: number, each?: () => void): Promise<void> => {
    for (let t = 0; t < ms; t += 100) { each?.(); run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
  };
  const vt = (settings: Record<string, string | number | boolean> = {}, over: Partial<RoutineProfile> = {}): RoutineProfile => ({
    name: 'hunt', modules: { ...ALL_MODULES_OFF, combat: true, looting: true },
    initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
    settings: { AttackDistance: 25, EnableLooting: true, 'CorpseApproachRange-Max': 12, EnableNav: false, UseBreakableTurnTo: false, ...settings }, vtank: emptyVtankData(), ...over,
  });
  const log = (): string => api.routine.history().join('\n');
  const idle = (): string[] => reports.filter((r) => r.startsWith('Combat: '));
  const events = (): string[] => api.eventsSince(0).filter((e) => e.type === 'routine' && /stands idle/.test(e.text)).map((e) => e.text);
  const aside = (g: number): boolean => (api.routine as unknown as { vt: { setAside(g: number): boolean } }).vt.setAside(g);
  const hitBy = (name: string): (() => void) => { let n = 0; return () => { if (n++ % 10 === 0) api.pushChat(`${name} grazes your foot for 1 point of bludgeoning damage!`, 0x15); }; };

  const gladHits = hitBy('Tumerok Gladiator');
  /** A kill of this run 3 m off, its corpse not looted yet. */
  const kill = (): void => {
    host.add({ guid: CORPSE, name: 'Corpse of Tumerok Gladiator', objectDescFlags: 0x2000, x: host.me.x - 2, y: host.me.y - 1, z: 94 });
    host.appraisals.set(CORPSE, `Corpse of Tumerok Gladiator\nKilled by ${host.me.name}.`);
    (api.routine as unknown as { kills: unknown[] }).kills.push({ name: 'Tumerok Gladiator', at: host.t, guid: 0x80020099, counted: true });
  };
  const looted = (): boolean => /loot-nearby/.test(log());
  /** You walk 20 m on and it follows, 1.8 m off. */
  const walkOn = (): void => { host.me.x += 20; const o = host.objs.get(GLAD)!; o.x = host.me.x; o.y = host.me.y + 1.8; };

  it('the incident: an earlier stall, then a ghost that follows a mage to his corpses: fought, then the loot', async () => {
    // An earlier stall of the run: a monster coming at him behind a wall (the warning is used up).
    let wall = true;
    host.lineOfFire = () => ({ dist: 10, blockedAt: wall ? 4 : null, blocker: 'a wall' });
    monster(FAR, 'Tumerok Gladiator', 0, 10, 'hit');
    host.objs.get(FAR)!.seeks = { guid: host.me.guid, kind: 'move' };
    api.routine.start(vt({ GhostDeleteHPTrackerSeconds: 10 }));
    await step(30_000);
    host.objs.delete(FAR);
    // The Gladiator beside him, where his bolts do nothing.
    wall = false;
    room(() => false);
    monster(GLAD, 'Tumerok Gladiator', 0, 1.8, 'nothing');
    await step(20_000, gladHits);
    // He walks on to his kills; it follows and keeps hitting him, and bolts reach it here.
    walkOn();
    kill();
    fate.set(GLAD, 'hit');
    const n = shots.length;
    await step(56_000, gladHits);
    expect(shots.length - n, `bolts in 56 s under its blows; looted: ${looted()}; warnings in the run: ${idle().length}\n${log()}`).toBeGreaterThan(10);
    host.objs.delete(GLAD);
    await step(4000);
    expect(looted(), log()).toBe(true);
  });

  describe('what is hitting you is a target', () => {
    for (const [why, settings] of [
      ['set aside as a ghost', { GhostDeleteHPTrackerSeconds: 10 }],
      ['blacklisted for its misses', { DeleteGhostMonstersByHPTracker: false }],
    ] as const) {
      it(`one ${why} where bolts did nothing is fought when it follows you to an open spot`, async () => {
        room(() => false);
        monster(GLAD, 'Tumerok Gladiator', 0, 1.8, 'nothing');
        api.routine.start(vt(settings));
        await step(45_000, gladHits);
        expect(shots.length, log()).toBeGreaterThanOrEqual(2);
        walkOn();
        fate.set(GLAD, 'hit');
        const n = shots.length;
        await step(10_000, gladHits);
        expect(shots.length - n, log()).toBeGreaterThan(1);
        expect(aside(GLAD)).toBe(false);
      });
    }

    it('one set aside as a ghost while nothing told of its blows is a target again at its first blow', async () => {
      monster(GLAD, 'Tumerok Gladiator', 0, 6, 'nothing');
      room(() => false);
      api.routine.start(vt({ GhostDeleteHPTrackerSeconds: 5 }));
      await step(14_000);
      expect(log()).toMatch(/set aside: its health hasn't changed in 5 s/);
      expect(aside(GLAD)).toBe(true);
      fate.set(GLAD, 'hit');
      const n = shots.length;
      walkOn();
      await step(8000, gladHits);
      expect(log()).toMatch(/Tumerok Gladiator #80020001 is attacking you: no ghost, so a target again/);
      expect(shots.length, log()).toBeGreaterThan(n);
    });

    it('unmoved, the blacklist stands: no spamming bolts at the wall between you', async () => {
      room(() => false);
      monster(GLAD, 'Tumerok Gladiator', 0, 1.8, 'nothing');
      api.routine.start(vt());
      await step(100_000, gladHits);
      expect(shots, log()).toHaveLength(5);
    });

    it('is fought before the loot, and the loot follows', async () => {
      monster(GLAD, 'Tumerok Gladiator', 0, 1.8, 'hit');
      api.routine.start(vt());
      kill();
      await step(12_000, gladHits);
      expect(shots.length).toBeGreaterThan(1);
      expect(looted(), log()).toBe(false);
      host.objs.delete(GLAD);
      await step(4000);
      expect(looted(), log()).toBe(true);
    });
  });

  describe('a monster the macro can do nothing about holds up no loot', () => {
    const rows = (row: object): Partial<RoutineProfile> => ({ vtank: { ...emptyVtankData(), monsters: [{ name: '<DEFAULT>', priority: 1, on: ['A', 'S'], damage: 8, exVuln: 98, weapon: null, offhand: null, petDamage: 101, ...row }] } as never });
    for (const [why, settings, over, says] of [
      ['its row has priority -1', {}, rows({ priority: -1 }), /its Monsters tab row says to leave it alone \(priority -1\)/],
      ['its row attacks nothing', {}, rows({ on: [] }), /its Monsters tab row \("<DEFAULT>"\) has no attack column \(A, R or S\) on/],
      ['no spell for it', { noSpell: true }, rows({}), /the macro has nothing it can attack with/],
      ['a wall, and SeekLineOfFire off', { SeekLineOfFire: false, wall: true }, {}, /there is no line of fire to it \(a wall or object between you\), and SeekLineOfFire is off/],
    ] as const) {
      it(why, async () => {
        const { noSpell, wall, ...st } = settings as Record<string, boolean>;
        // A caster in hand, as a mage has: no falling back on fists.
        host.inv = [{ guid: 0x80020050, name: 'Orb', where: 'equipped', slot: 'Held', itemType: 0x8000 } as never];
        if (noSpell) host.spells = () => [];
        if (wall) host.lineOfFire = () => ({ dist: 2, blockedAt: 1, blocker: 'a wall' });
        monster(GLAD, 'Tumerok Gladiator', 0, 1.8, 'hit');
        api.routine.start(vt(st, over));
        kill();
        await step(8000, gladHits);
        expect(looted(), log()).toBe(true);
        expect(shots).toHaveLength(0);
        // The loot done, it stands under the blows: said, with that reason.
        host.objs.delete(CORPSE);
        (api.routine as unknown as { kills: unknown[] }).kills.length = 0;
        await step(30_000, gladHits);
        expect(idle(), log()).toHaveLength(1);
        expect(idle()[0]).toMatch(says);
        expect(idle()[0]).toMatch(/^Combat: Tumerok Gladiator is within Monster Range, but .*\(#80020001, 1\.8 m, hitting you\)$/);
      });
    }

    it('a sword-arm macro without VirindiTank tabs: a target the client refuses waits behind the loot', async () => {
      host.me.combatMode = 'melee';
      monster(GLAD, 'Tumerok Gladiator', 0, 1.8, 'hit');
      vi.spyOn(api, 'attack').mockReturnValue({ ok: false, message: 'refused: a ledge' });
      api.routine.start(vt({}, { vtank: undefined }));
      kill();
      await step(8000);
      expect(looted(), log()).toBe(true);
    });
  });

  it('one after you behind a wall holds the loot only while its line is waited for', async () => {
    host.lineOfFire = () => ({ dist: 20, blockedAt: 5, blocker: 'a wall' });
    monster(GLAD, 'Tumerok Gladiator', 0, 20, 'hit');
    host.objs.get(GLAD)!.seeks = { guid: host.me.guid, kind: 'move' };
    api.routine.start(vt());
    kill();
    await step(10_000);
    expect(looted(), log()).toBe(false);
    await step(15_000);
    expect(looted(), log()).toBe(true);
    expect(shots).toHaveLength(0);
  });

  it('a monster with no attack to make does not halt the fight with the one after it', async () => {
    const row = { priority: 1, on: ['A'], damage: 8, exVuln: 98, weapon: null, offhand: null, petDamage: 101 };
    monster(GLAD, 'Tumerok Gladiator', 0, 1.8, 'hit');
    monster(FAR, 'Tumerok Priest', 0, 9, 'hit');
    // R alone, inside the ring's reach, and no ring spell known.
    api.routine.start(vt({}, { vtank: { ...emptyVtankData(), monsters: [{ ...row, name: '<DEFAULT>' }, { ...row, name: 'Tumerok Gladiator', priority: 5, on: ['R'] }] } as never }));
    await step(8000, gladHits);
    expect(shots.length, log()).toBeGreaterThan(0);
    expect(shots.every((s) => s.at === FAR)).toBe(true);
  });

  describe('the idle warning', () => {
    const wall = (on: boolean): void => { host.lineOfFire = () => ({ dist: 2, blockedAt: on ? 1 : null, blocker: 'a wall' }); };
    it('comes once a stall, again for the next one, and names the wall', async () => {
      wall(true);
      monster(GLAD, 'Tumerok Gladiator', 0, 1.8, 'hit');
      api.routine.start(vt());
      await step(90_000, gladHits);
      expect(idle(), log()).toHaveLength(1);
      expect(idle()[0]).toMatch(/there is no line of fire to it \(a wall or object between you\): left alone for \d+ s more, or until a line opens/);
      // A line opens: fought. Then the wall again: another stall.
      wall(false);
      await step(6000, gladHits);
      expect(shots.length).toBeGreaterThan(0);
      wall(true);
      await step(50_000, gladHits);
      expect(idle(), log()).toHaveLength(2);
      expect(events()).toHaveLength(2);
    });

    it('comes again after a pause: the supervisor resumed into the same stall', async () => {
      wall(true);
      monster(GLAD, 'Tumerok Gladiator', 0, 1.8, 'hit');
      api.routine.start(vt());
      await step(40_000, gladHits);
      expect(idle()).toHaveLength(1);
      api.routine.pause();
      await step(3000, gladHits);
      api.routine.resume();
      await step(25_000, gladHits);
      expect(idle(), log()).toHaveLength(2);
    });

    it('is not said while it fights, nor for one behind a wall that is after nobody', async () => {
      monster(GLAD, 'Tumerok Gladiator', 0, 1.8, 'hit');
      api.routine.start(vt());
      await step(40_000, gladHits);
      wall(true);
      host.objs.get(GLAD)!.y += 10;
      await step(40_000);
      expect(idle(), log()).toHaveLength(0);
    });

    // BUG.routine-silent-left-alone (JawnTide, 2026-12-28 13:30Z): a pet's fight behind a wall, and not a word in the log.
    describe('a stand with every monster in range left alone', () => {
      const alone = (): string[] => log().split('\n').filter((l) => l.includes('nothing to attack for'));
      it('is in the log once, with each reason; no warning, no event', async () => {
        wall(true);
        monster(GLAD, 'Tumerok Gladiator', 0, 8, 'hit');
        monster(FAR, 'Tumerok Priest', 0, 12, 'hit');
        api.routine.start(vt());
        await step(15_000);
        expect(alone()).toHaveLength(0);
        await step(35_000);
        expect(alone(), log()).toHaveLength(1);
        expect(alone()[0]).toMatch(/2 in Monster Range left alone \(Tumerok Gladiator #80020001, 8\.0 m, and 1 more: there is no line of fire to it/);
        expect(idle()).toHaveLength(0);
        expect(events()).toHaveLength(0);
      });

      it('is said again for another stand, not in the same words within 2 minutes; never while it fights or nothing is in range', async () => {
        monster(GLAD, 'Tumerok Gladiator', 0, 8, 'hit');
        api.routine.start(vt({ DeleteGhostMonsters: false, DeleteGhostMonstersByHPTracker: false }));
        await step(25_000);
        expect(shots.length).toBeGreaterThan(2);
        expect(alone()).toHaveLength(0);
        wall(true);
        await step(30_000);
        expect(alone(), log()).toHaveLength(1);
        host.objs.delete(GLAD);
        await step(3000);
        monster(FAR, 'Tumerok Priest', 0, 9, 'hit');
        await step(30_000);
        expect(alone(), log()).toHaveLength(1);
        host.objs.delete(FAR);
        await step(125_000);
        expect(alone()).toHaveLength(1);
        monster(CORPSE, 'Tumerok Major', 0, 9, 'hit');
        await step(30_000);
        expect(alone(), log()).toHaveLength(2);
      });

      // BUG.routine-no-spells-after-portal: four refused stance changes in portal space left spells out for a minute.
      it('a run started in portal space asks for nothing until the arrival, then casts at once', async () => {
        host.me.combatMode = 'peace';
        monster(GLAD, 'Tumerok Gladiator', 0, 8, 'hit');
        const screen = host.screen;
        host.screen = () => 'portal-space';
        const real = host.setCombatMode.bind(host);
        let asked = 0;
        host.setCombatMode = ((...a: Parameters<typeof real>) => { if (host.screen() === 'portal-space') asked++; return real(...a); }) as typeof host.setCombatMode;
        api.routine.start(vt());
        await step(6000);
        expect(asked).toBe(0);
        host.screen = screen;
        await step(8000);
        expect(log()).not.toContain('leaving spells out');
        expect(shots.length, log()).toBeGreaterThan(0);
      });
    });
  });
});

describe('the tracker: a ghost and a blacklist, and what is hitting you', () => {
  const s: TrackerSettings = { BlacklistMonsterAttemptCount: 0, BlacklistMonsterTimeoutSeconds: 120, DeleteGhostMonsters: true, GhostMonsterSpellAttemptCount: 1, DeleteGhostMonstersByHPTracker: true, GhostDeleteHPTrackerSeconds: 30 };
  const G = 7;
  let t = 0;
  let k: TargetTracker;
  beforeEach(() => { t = 0; k = new TargetTracker(() => t); });
  const see = (onYou: boolean, x = 0, me = 0): string[] => k.observe([{ guid: G, name: 'Drudge', health: 1, onYou, at: { x, y: 2 } }], s, { x: me, y: 0 });

  it('makes no ghost of one hitting you, by its health or by unanswered casts', () => {
    k.engage(G, 'Drudge', 1);
    t = 40_000;
    see(true);
    expect(k.checkHp(() => true, s)).toBeNull();
    for (let i = 0; i < 5; i++) expect(k.silent(G, 'Drudge', 1, s)).toBeNull();
    expect(k.excluded(G)).toBe(false);
    see(false);
    expect(k.checkHp(() => true, s)).toMatch(/ghost monster Drudge set aside/);
    expect(k.why(G)).toMatch(/set aside as a ghost/);
    expect(see(true)).toHaveLength(1);
    expect(k.excluded(G)).toBe(false);
  });

  it('an order refused before it went out starts no count, and ends the one before it', () => {
    k.engage(G, 'Drudge', 1, false);
    t = 40_000;
    expect(k.checkHp(() => true, s)).toBeNull();
    k.engage(8, 'Rat', 1);
    k.engage(G, 'Drudge', 1, false);
    t = 80_000;
    expect(k.checkHp(() => true, s)).toBeNull();
  });

  it('a blacklist for misses ends when it hits you after either moved 3 m; "invalid target" never does', () => {
    see(true);
    k.miss(G, 'Drudge', s);
    expect(k.why(G)).toMatch(/blacklisted for 120 s more/);
    see(true, 2, 0);
    expect(k.excluded(G)).toBe(true);
    see(false, 20, 20);
    expect(k.excluded(G)).toBe(true);
    see(true, 20, 20);
    expect(k.excluded(G)).toBe(false);
    k.invalid(G, 'Drudge', s);
    see(true, 60, 60);
    expect(k.excluded(G)).toBe(true);
  });
});
