/**
 * A routine's refused targets (2026-12-24, a level-80 mage hunting on an ACE server through the hosted connector).
 *
 * 1. BUG.routine-bolt-refusal-stall: ~90 s of "Force Bolt VI not cast: 2 bolts from here at Tumerok Priest did no damage
 *    you were told of …" once a second, no kills, with four other monsters within 3 m. The client's refusal was no
 *    set-aside (only "no line of fire" was), so the sticky target was picked again every pass. Now: another monster; with
 *    none, a step aside; with no room, the bolt again. The count itself: a resist, or a line that came late, is a bolt
 *    that got there.
 * 2. BUG.routine-waits-other-floor: "waiting for it to come round the wall" for ever at a monster on another floor
 *    (cells 0xDA740102 / 0xDA740104). Now: a walk by the doorways after 15 s, twice at most, then left alone.
 *
 * The shipped AgentApi / RoutineEngine / VtMacro on the fake host, with the real spell table (DAT-gated).
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

type Table = { spells: Map<number, { name: string; category: number; school: number; bitfield: number; power: number; duration?: number }> };
const PRIEST = 0x80020001, TWIN = 0x80020002, GLAD = 0x80020003;
/** What a bolt at a monster does: nothing the server tells of, a hit, a resist. */
type Fate = 'nothing' | 'hit' | 'resist';

describe.skipIf(!existsSync(DAT_PATHS.portal))('a routine and the targets its casts are refused at', () => {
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
    api = new AgentApi(host);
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
  const call = async <T,>(p: Promise<T>, ms = 12_000): Promise<T> => {
    let out: T | undefined;
    void p.then((x) => { out = x; });
    for (let t = 0; t < ms && out === undefined; t += 100) await step(100);
    expect(out, 'no answer').toBeDefined();
    return out!;
  };
  const vt = (settings: Record<string, string | number | boolean> = {}, navigation = false): RoutineProfile => ({
    name: 'hunt', modules: { ...ALL_MODULES_OFF, combat: true, navigation },
    initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
    settings: { AttackDistance: 30, UseBreakableTurnTo: false, ...settings }, vtank: emptyVtankData(),
  });
  const log = (): string => api.routine.history().join('\n');
  const at = (g: number): typeof shots => shots.filter((s) => s.at === g);
  const aside = (g: number): boolean => (api.routine as unknown as { vt: { setAside(g: number): boolean } }).vt.setAside(g);
  const hitBy = (name: string): (() => void) => { let n = 0; return () => { if (n++ % 10 === 0) api.pushChat(`${name} hits you for 3 points of bludgeoning damage!`, 0x15); }; };

  describe('1. a bolt refused because the last two did nothing', () => {
    for (const aware of [true, false]) {
      it(`goes to the next monster, never standing (UseProjectileAwareness ${aware ? 'on' : 'off'})`, async () => {
        monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'nothing');
        monster(TWIN, 'Tumerok Priest', 2.5, 0, 'hit');
        monster(GLAD, 'Tumerok Gladiator', 0, -2.8, 'hit');
        api.routine.start(vt({ UseProjectileAwareness: aware }));
        await step(45_000, hitBy('Tumerok Priest'));
        expect(at(PRIEST), log()).toHaveLength(2);
        expect(at(TWIN).length + at(GLAD).length, log()).toBeGreaterThan(5);
        // No gap: from the first bolt on, one goes out at least every 5 s.
        for (let i = 1; i < shots.length; i++) expect(shots[i].t - shots[i - 1].t).toBeLessThan(5000);
        expect(log()).not.toMatch(/not cast: 2 bolts/);
        // Someone else to fight: no stepping about.
        expect(Math.hypot(host.me.x - 80, host.me.y - 20)).toBeLessThan(0.1);
      });
    }

    it('is over when the monster moves: it is a target again', async () => {
      monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'nothing');
      monster(GLAD, 'Tumerok Gladiator', 0, -2.8, 'hit');
      api.routine.start(vt());
      await step(20_000);
      expect(at(PRIEST)).toHaveLength(2);
      expect(api.boltRefused(PRIEST)).toBe(true);
      host.objs.get(PRIEST)!.y += 1;
      expect(api.boltRefused(PRIEST)).toBe(false);
    });

    it('and lapses by itself after a minute', async () => {
      monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'nothing');
      await call(api.cast(bolt, PRIEST));
      await call(api.cast(bolt, PRIEST));
      expect(api.boltRefused(PRIEST)).toBe(true);
      await step(60_000);
      expect(api.boltRefused(PRIEST)).toBe(false);
    });

    it('nothing else near: steps 3 m aside and tries again', async () => {
      monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'nothing');
      api.routine.start(vt());
      await step(25_000, hitBy('Tumerok Priest'));
      expect(log()).toMatch(/combat: your bolts from here do nothing to Tumerok Priest #80020001 \(1\.5 m, hitting you\): stepping 3 m south of you to try again \(SeekLineOfFire\)/);
      expect(shots.length, log()).toBeGreaterThan(2);
      expect(Math.hypot(shots[2].x - shots[1].x, shots[2].y - shots[1].y)).toBeGreaterThan(2);
      expect(shots[2].t - shots[1].t).toBeLessThan(8000);
    });

    describe('bolts from one spot that do nothing to any of several monsters (BUG.routine-silent-bolts-rotate)', () => {
      const crowd = (f: Fate): void => { [[0, 1.5], [1.5, 0], [-1.5, 0], [1, 2]].forEach(([x, y], i) => monster(PRIEST + 0x100 + i, 'Tumerok Major', x, y, f)); };
      const stirred = (): (() => void) => { // they shuffle, so no one target's count ever stands
        let n = 0;
        return () => { n++; for (let i = 0; i < 4; i++) host.objs.get(PRIEST + 0x100 + i)!.x += n % 20 < 10 ? 0.09 : -0.09; };
      };
      it('a step away after the third, though there are others to fight', async () => {
        crowd('nothing');
        api.routine.start(vt());
        await step(30_000, stirred());
        expect(log()).toMatch(/combat: the last 3 bolts from here did nothing to \d monsters: stepping 3 m \w+ of you to try again \(SeekLineOfFire\)/);
        expect(Math.hypot(shots[3].x - shots[2].x, shots[3].y - shots[2].y), log()).toBeGreaterThan(2);
      });
      it('none when they hit; none with the setting off; the fight goes on from here with no room', async () => {
        crowd('hit');
        api.routine.start(vt());
        await step(20_000, stirred());
        expect(log()).not.toMatch(/did nothing to/);
        expect(shots.length).toBeGreaterThan(4);
      });
      for (const [why, settings, open] of [['the setting off', { SeekLineOfFire: false }, true], ['no room', {}, false]] as const) {
        it(`${why}: the bolts go on from here`, async () => {
          room(() => open);
          crowd('nothing');
          api.routine.start(vt(settings));
          await step(30_000, stirred());
          expect(log()).not.toMatch(/bolts from here did nothing to/);
          expect(shots.length, log()).toBeGreaterThan(4);
          expect(Math.hypot(host.me.x - 80, host.me.y - 20)).toBeLessThan(0.1);
        });
      }
      it('one hit starts the count again; misses at monsters far off are not counted', async () => {
        crowd('nothing');
        for (let i = 0; i < 2; i++) await call(api.cast(bolt, PRIEST + 0x100 + i));
        fate.set(PRIEST + 0x102, 'hit');
        await call(api.cast(bolt, PRIEST + 0x102));
        await call(api.cast(bolt, PRIEST + 0x103));
        expect(api.boltSpotDead()).toBeNull();
        monster(TWIN, 'Tumerok Priest', 0, 12, 'nothing'); monster(GLAD, 'Tumerok Gladiator', 12, 0, 'nothing');
        await call(api.cast(bolt, TWIN)); await call(api.cast(bolt, GLAD));
        expect(api.boltSpotDead()).toBeNull();
        await call(api.cast(bolt, PRIEST + 0x100)); await call(api.cast(bolt, PRIEST + 0x101));
        expect(api.boltSpotDead()).toEqual({ n: 3, targets: 3 });
        host.me.x += 1;
        expect(api.boltSpotDead()).toBeNull();
      });
    });

    it('the step goes where there is room and no other monster', () => {
      monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'nothing');
      for (let i = 0; i < 1; i++) void api.cast(bolt, PRIEST);
      expect(api.boltStepAside(PRIEST)?.walk).toBe('3m south');
      monster(GLAD, 'Tumerok Gladiator', 0, -3, 'hit');
      expect(api.boltStepAside(PRIEST)?.walk).toBe('3m southwest');
      room((h) => h === 90);
      expect(api.boltStepAside(PRIEST)?.walk).toBe('3m east');
      room(() => false);
      expect(api.boltStepAside(PRIEST)).toBeNull();
    });

    for (const [why, settings, open, words] of [
      ['no room to step', {}, false, /no room to step aside: trying it again from here/],
      ['SeekLineOfFire off', { SeekLineOfFire: false }, true, /SeekLineOfFire is off: trying it again from here/],
    ] as const) {
      it(`${why}: the bolt goes out again from here, until the blacklist's count ends it`, async () => {
        room(() => open);
        monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'nothing');
        api.routine.start(vt(settings));
        await step(40_000, hitBy('Tumerok Priest'));
        expect(log()).toMatch(words);
        expect(shots, log()).toHaveLength(5);
        expect(log()).toMatch(/Tumerok Priest blacklisted for 120 s: 5 attempts in a row didn't reach it/);
        expect(host.me.y).toBeCloseTo(20, 1);
        expect(aside(PRIEST)).toBe(true);
      });
    }

    it('room for a short step only: that one is taken (BUG.routine-no-step-after-dead-bolts)', async () => {
      room((_h, m) => m <= 1.5);
      monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'nothing');
      api.routine.start(vt());
      await step(15_000, hitBy('Tumerok Priest'));
      expect(log()).toMatch(/stepping 1\.5 m \w+ of you to try again/);
      expect(log()).not.toMatch(/no room to step aside/);
      expect(Math.hypot(host.me.x - 80, host.me.y - 20)).toBeGreaterThan(0.75);
    });

    it('one monster\'s refused bolts try the same distances as a dead spot: 6 m when 3 has no room (BUG.dead-spot-step-room-too-long)', async () => {
      room((_h, m) => m === 6);
      monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'nothing');
      api.routine.start(vt());
      await step(15_000, hitBy('Tumerok Priest'));
      expect(log()).toMatch(/your bolts from here do nothing to Tumerok Priest .*: stepping 6 m \w+ of you to try again/);
    });

    it('bolts that hit, or are resisted: no refusal, no step, no blacklist', async () => {
      for (const f of ['hit', 'resist'] as const) {
        monster(PRIEST, 'Tumerok Priest', 0, 1.5, f);
        api.routine.start(vt());
        shots.length = 0;
        await step(40_000, hitBy('Tumerok Priest'));
        expect(shots.length, log()).toBeGreaterThan(8);
        expect(log()).not.toMatch(/stepping|blacklisted/);
        expect(host.me.y).toBeCloseTo(20, 1);
        api.routine.stop();
      }
    });

    it('a resist between two misses starts the count again (the bolt got there)', async () => {
      monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'nothing');
      expect((await call(api.cast(bolt, PRIEST))).boltNoHit).toBe(true);
      fate.set(PRIEST, 'resist');
      expect((await call(api.cast(bolt, PRIEST))).boltNoHit).toBeUndefined();
      fate.set(PRIEST, 'nothing');
      await call(api.cast(bolt, PRIEST));
      expect(api.boltRefused(PRIEST)).toBe(false);
      await call(api.cast(bolt, PRIEST));
      expect(api.boltRefused(PRIEST)).toBe(true);
      const no = await call(api.cast(bolt, PRIEST));
      expect(no.boltRefused).toBe(true);
      // The advice names no body: a bolt passes every creature but its target (ACE ObjectInfo.MissileIgnore).
      expect(no.message).toMatch(/another monster standing between is not it/);
    });

    it('what hits you during the flight does not end its wait: a damage line 1 s behind it is its own', async () => {
      monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'nothing');
      let busyUntil = 0;
      host.busy = () => host.t < busyUntil;
      const cast0 = host.cast;
      host.cast = (id, t) => { busyUntil = host.t + 600; return cast0(id, t); };
      const p = call(api.cast(bolt, PRIEST));
      const lines: Array<[number, string]> = [[300, 'Tumerok Priest hits you for 9 points with Shock Wave II.'], [400, 'You resist the spell cast by Tumerok Priest'], [1500, 'You scorch Tumerok Priest for 40 points with Flame Bolt I.']];
      for (const [ms, text] of lines) setTimeout(() => api.pushChat(text, 0x11), ms);
      const r = await p;
      expect(r.message).toMatch(/for 40 points with Flame Bolt I/);
      expect(r.boltNoHit).toBeUndefined();
    });

    it('a line that came after the answer takes the miss back; one much later (another bolt\'s) does not', async () => {
      monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'nothing');
      await call(api.cast(bolt, PRIEST));
      await call(api.cast(bolt, PRIEST));
      expect(api.boltRefused(PRIEST)).toBe(true);
      await step(3000);
      api.pushChat('You scorch Tumerok Priest for 40 points with Flame Bolt I.', 0x11);
      expect(api.boltRefused(PRIEST)).toBe(true);
      host.objs.get(PRIEST)!.y += 1;
      await call(api.cast(bolt, PRIEST));
      await call(api.cast(bolt, PRIEST));
      expect(api.boltRefused(PRIEST)).toBe(true);
      api.pushChat('You scorch Tumerok Priest for 40 points with Flame Bolt I.', 0x11);
      expect(api.boltRefused(PRIEST)).toBe(false);
    });
  });

  it('a cast out of range is asked once, not every pass, and again when the monster is nearer', async () => {
    const spells0 = host.spells;
    host.spells = () => spells0().map((s) => ({ ...s, range: 15 }));
    monster(PRIEST, 'Tumerok Priest', 0, 25, 'hit');
    api.routine.start(vt());
    await step(10_000);
    expect(shots).toHaveLength(0);
    expect(log().match(/not cast: out of range/g), log()).toHaveLength(1);
    host.objs.get(PRIEST)!.y -= 15;
    await step(2000);
    expect(shots.length, log()).toBeGreaterThan(0);
  });

  it('ac_attack with a wand: bolts that do nothing step you aside, then go again (was: the fight ended "lost")', async () => {
    monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'nothing');
    expect(api.attack(PRIEST).ok).toBe(true);
    await step(20_000);
    expect(shots.length).toBeGreaterThan(2);
    expect(Math.hypot(shots.at(-1)!.x - 80, shots.at(-1)!.y - 20)).toBeGreaterThan(2);
  });

  it('a sword: an attack the client refuses sets that monster aside for the next one', async () => {
    host.me.combatMode = 'melee';
    host.spells = () => [];
    monster(PRIEST, 'Tumerok Priest', 0, 1.5, 'hit');
    monster(GLAD, 'Tumerok Gladiator', 0, -2.8, 'hit');
    const orders: number[] = [];
    vi.spyOn(api, 'attack').mockImplementation((g) => {
      orders.push(g as number);
      return g === PRIEST ? { ok: false, message: 'on a floor above: no attack was started' } : { ok: true, message: 'attacking' };
    });
    api.routine.start(vt());
    await step(12_000, hitBy('Tumerok Priest'));
    expect(orders.filter((g) => g === PRIEST), log()).toHaveLength(1);
    expect(orders).toContain(GLAD);
    // Not for good: asked again once the 15 s are over, if it still comes first.
    host.objs.delete(GLAD);
    await step(20_000, hitBy('Tumerok Priest'));
    expect(orders.filter((g) => g === PRIEST).length).toBeGreaterThan(1);
  });

  it('an approach that finds no way is not walked again at every step', async () => {
    monster(PRIEST, 'Tumerok Priest', 0, 25, 'hit');
    const walks = vi.spyOn(api, 'walkTo').mockResolvedValue({ ok: false, message: 'walking to Tumerok Priest: no way there' } as never);
    api.routine.start(vt({ AttackDistance: 10, ApproachDistance: 40, EnableNav: true }, true));
    await step(20_000);
    expect(walks).toHaveBeenCalledTimes(1);
    await step(25_000);
    expect(walks).toHaveBeenCalledTimes(2);
  });

  describe('2. a monster on another floor', () => {
    const CELL = 0xda740102, BELOW = 0xda740104;
    /** Down the stairs at (90, 20), then back under. */
    const STAIRS = [{ x: 90, y: 20, z: 94 }, { x: 90, y: 24, z: 88 }];
    let seesIt: () => boolean;
    /** The body on the stairs: down with y, east of x 88 (the fake's plain walk keeps its height). */
    const stairs = (): void => { if (host.me.x > 88) host.me.z = 94 - 6 * Math.min(1, Math.max(0, (host.me.y - 20) / 4)); };
    beforeEach(() => {
      host.me.cell = CELL;
      host.add({ guid: PRIEST, name: 'Tumerok Priest', itemType: 0x10, objectDescFlags: 0x10, level: 60, cell: BELOW, x: 80, y: 24, z: 88, seeks: { guid: host.me.guid, kind: 'move' } });
      fate.set(PRIEST, 'hit');
      host.cellSealed = () => false;
      seesIt = () => host.me.x > 88;
      host.lineOfFire = (g) => (g === PRIEST ? { dist: 7, blockedAt: seesIt() ? null : 1, blocker: 'the floor' } : null);
      host.lineOfFireOpenSpot = () => null;
      host.routeTo = STAIRS;
    });

    it('waits 15 s, walks to it by the doorways, and bolts it once a line opens', async () => {
      api.routine.start(vt({ EnableNav: true }, true));
      await step(14_000);
      expect(log()).toMatch(/waiting for it to come round the wall/);
      expect(host.me.x).toBeCloseTo(80, 1);
      await step(20_000, stairs);
      expect(log()).toMatch(/it is 6 m down, on another floor: walking to it by the doorways \(about \d+ m\) for one \(SeekLineOfFire\)/);
      expect(host.me.x, log()).toBeGreaterThan(85);
      expect(shots.length, log()).toBeGreaterThan(0);
    });

    it('no way there: left alone after the wait, once said, and a line that opens makes it a target again', async () => {
      host.routeTo = null;
      host.route = () => null;
      api.routine.start(vt({ EnableNav: true }, true));
      await step(50_000);
      expect(log().match(/left alone \(loot, other monsters and the route go on\)/g), log()).toHaveLength(1);
      expect(host.me.x).toBeCloseTo(80, 1);
      expect(aside(PRIEST)).toBe(true);
      expect(shots).toHaveLength(0);
      seesIt = () => true;
      await step(3000);
      expect(shots.length, log()).toBeGreaterThan(0);
    });

    it('walks that open no line: two, then left alone', async () => {
      seesIt = () => false;
      api.routine.start(vt({ EnableNav: true }, true));
      await step(150_000);
      expect(log().match(/walking to it by the doorways/g)?.length, log()).toBeLessThanOrEqual(2);
      expect(aside(PRIEST)).toBe(true);
    });

    for (const [why, settings, nav] of [['navigation off', { EnableNav: false }, true], ['no navigation in the routine', { EnableNav: true }, false], ['SeekLineOfFire off', { EnableNav: true, SeekLineOfFire: false }, true]] as const) {
      it(`${why}: never walks`, async () => {
        api.routine.start(vt(settings, nav));
        await step(40_000);
        expect(log()).not.toMatch(/walking to it/);
        expect(host.me.x).toBeCloseTo(80, 1);
      });
    }

    it('a way of more than 60 m, or one with a drop, is not taken', () => {
      expect(api.lineWalk(PRIEST, 60)?.len).toBeGreaterThan(10);
      expect(api.lineWalk(PRIEST, 5)).toBeNull();
      host.routeTo = [{ x: 90, y: 20, z: 94, drop: 6, landing: 88 } as never];
      expect(api.lineWalk(PRIEST, 60)).toBeNull();
    });

    it('its walk ends for health under the heal mark', async () => {
      seesIt = () => false;
      host.routeTo = [{ x: 102, y: 20, z: 94 }, { x: 102, y: 24, z: 88 }];
      api.routine.start(vt({ EnableNav: true }, true));
      await step(18_500);
      expect(host.me.x).toBeGreaterThan(82);
      expect(host.me.x).toBeLessThan(98);
      host.me.health.current = 20;
      await step(1500);
      const x = host.me.x;
      await step(4000);
      expect(Math.abs(host.me.x - x), log()).toBeLessThan(1);
      expect(log()).toMatch(/walking to it by the doorways .*health under Recharge-Norm-HitP/);
    });

    describe('GuardWalkDistance: a guard in place (navigation off) fetches its line to what is hitting it, and goes back', () => {
      const WAY = 40;
      const guard = (o: Record<string, string | number | boolean> = {}): RoutineProfile => vt({ EnableNav: false, GuardWalkDistance: WAY, ...o });
      const hits = (): (() => void) => { let n = 0; return () => { if (host.objs.has(PRIEST) && n++ % 10 === 0) api.pushChat('Tumerok Priest scorches you for 3 points with Flame Bolt II.', 0x15); }; };
      beforeEach(() => {
        // Behind a dividing wall on this floor, 6 m off: round it by a doorway at x 90, and the same way home.
        Object.assign(host.objs.get(PRIEST)!, { y: 26, z: 94 });
        seesIt = () => host.me.y > 23;
        host.route = (_a, _b, _c, to) => (to.y > 23 ? [{ x: 90, y: 20, z: 94 }, { x: 90, y: 26, z: 94 }, to] : [{ x: 90, y: 20, z: 94 }, to]);
      });

      it('after 10 s of hits and no line it walks there, fights, and stands where it stood once it is dead', async () => {
        api.routine.start(guard());
        const each = hits();
        await step(9000, each);
        expect(host.me.x).toBeCloseTo(80, 1);
        await step(16_000, each);
        expect(log()).toMatch(/walking to it by the doorways \(about \d+ m\) for one, then back here \(GuardWalkDistance\)/);
        expect(host.me.x, log()).toBeGreaterThan(83);
        expect(shots.length, log()).toBeGreaterThan(0);
        host.objs.delete(PRIEST);
        await step(25_000);
        expect(log()).toMatch(/back to the place it guards/);
        expect(Math.hypot(host.me.x - 80, host.me.y - 20), log()).toBeLessThan(1.6);
        const lines = log().match(/back to the place it guards/g)!.length;
        await step(20_000);
        expect(log().match(/back to the place it guards/g)).toHaveLength(lines);
      });

      // The report's own case: chasing, stuck against the wall, no hit and no spell landed (0x011C01FC, seen live 2026-12-31).
      it('one only running at you, stuck behind the wall, is fetched too', async () => {
        api.routine.start(guard());
        await step(25_000);
        expect(log()).toMatch(/running at you\): walking to it by the doorways .*then back here \(GuardWalkDistance\)/);
        expect(shots.length, log()).toBeGreaterThan(0);
      });

      it('your own walk while it is away: the place it left is forgotten', async () => {
        api.routine.start(guard());
        await step(25_000, hits());
        expect(host.me.x).toBeGreaterThan(83);
        host.objs.delete(PRIEST);
        const surface = api.surface() as unknown as { stopMoving(): unknown };
        surface.stopMoving();
        await step(20_000);
        expect(log()).not.toMatch(/back to the place it guards/);
      });

      it('no line from there either: back, once more a minute later, then no more', async () => {
        seesIt = () => false;
        api.routine.start(guard());
        await step(65_000, hits());
        expect(log().match(/then back here/g), log()).toHaveLength(1);
        expect(log()).toMatch(/back to the place it guards/);
        expect(host.me.x, log()).toBeLessThan(82);
        // Two such walks, then it stays where it guards however long the hits go on.
        await step(300_000, hits());
        expect(log().match(/then back here/g), log()).toHaveLength(2);
        expect(host.me.x, log()).toBeLessThan(82);
      });

      for (const [why, o, hurt] of [
        ['the setting is 0', { GuardWalkDistance: 0 }, true], ['the way is longer than it says', { GuardWalkDistance: 12 }, true],
        ['SeekLineOfFire is off', { SeekLineOfFire: false }, true], ['it is not after you', {}, false],
      ] as const) {
        it(`stays put: ${why}`, async () => {
          if (!hurt) vi.spyOn(api, 'comingAt').mockReturnValue([]);
          api.routine.start(guard(o));
          await step(40_000, hurt ? hits() : undefined);
          expect(log()).not.toMatch(/walking to it/);
          expect(host.me.x).toBeCloseTo(80, 1);
        });
      }

      it('stays put with a bow, a sword, a held position or health under the heal mark', async () => {
        const bar = async (set: () => void): Promise<void> => {
          api.routine.stop();
          host.me = { ...host.me, x: 80, y: 20, z: 94 };
          set();
          await step(30_000, hits());
          expect(log()).not.toMatch(/walking to it/);
          expect(host.me.x).toBeCloseTo(80, 1);
        };
        await bar(() => { host.me.combatMode = 'missile'; api.routine.start(guard()); });
        await bar(() => { host.me.combatMode = 'melee'; api.routine.start(guard()); });
        await bar(() => { host.me.combatMode = 'magic'; host.me.health.current = 60; api.routine.start(guard()); });
        await bar(() => {
          host.me.health.current = 200;
          api.routine.start(guard());
          (api.routine as unknown as { hold: unknown }).hold = { x: api.self()!.pos.x, y: api.self()!.pos.y, meters: 30 };
        });
      });

      it('another monster it can bolt comes first', async () => {
        monster(GLAD, 'Tumerok Gladiator', 0, -2.8, 'hit');
        const line = host.lineOfFire!;
        host.lineOfFire = (g) => (g === GLAD ? { dist: 2.8, blockedAt: null } : line(g));
        host.objs.get(GLAD)!.cell = CELL;
        api.routine.start(guard());
        await step(30_000, hits());
        expect(at(GLAD).length).toBeGreaterThan(3);
        expect(log()).not.toMatch(/walking to it/);
      });
    });

    it('one behind a wall that is after nobody holds up no loot; one coming at you does', async () => {
      host.objs.get(PRIEST)!.seeks = undefined;
      api.routine.start(vt());
      await step(2000);
      expect(aside(PRIEST)).toBe(true);
      host.objs.get(PRIEST)!.seeks = { guid: host.me.guid, kind: 'move' };
      await step(1000);
      expect(aside(PRIEST)).toBe(false);
    });
  });
});
