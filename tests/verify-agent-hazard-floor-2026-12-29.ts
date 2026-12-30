/**
 * BUG.agent-hazard-floor-unseen (2026-12-29): the agent tools name damage from the place you stand on, step off it, and
 * walk round it. A Matron Hive hunt healed and fought on in an acid pool, 218 health to 92, told only of creatures' hits.
 *
 * Server texts: ACE Hotspot.cs:220-224 (Broadcast 0, TriggerActivated before it on a sent object), GDL / GDLE
 * WeenieObject.cpp:5359-5371 and AC1999 WeenieObject.cpp:5564-5572 (LTT_DEFAULT 0, no sound); the wording is the world
 * DB's ActivationTalk. The acid floor is weenie 6122, Setup 0x020007A7: one cylsphere r 6.714, h 1.476.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { HazardBook, parseHarmLine, wayOut, zoneAt, type HazardObject } from '../packages/renderer/src/agent/hazards.ts';
import { formatObservation } from '../packages/renderer/src/agent/format.ts';
import { setupTouchShape } from '../packages/renderer/src/world/CreatureCollision.ts';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const ACID = 'You suffer 33 damage from acid!';
const TOUCH = { r: 6.714, lo: 0, hi: 1.476 };

describe('the server line, read by its words', () => {
  it('a hotspot line on the default channel is the place, with what, which vital and how much', () => {
    const of = (t: string) => { const l = parseHarmLine(t, 0); return l && [l.kind, l.what, l.vital, l.amount]; };
    expect(of(ACID)).toEqual(['place', 'acid', 'health', 33]);
    expect(of('You suffer 148 damage from being submerged in acid!')).toEqual(['place', 'acid', 'health', 148]);
    expect(of('The fire burns you for 12 of damage.')).toEqual(['place', 'fire', 'health', 12]);
    expect(of('You stagger as 25 points of mana are drained by the mysterious crystal!')).toEqual(['place', 'a mana drain', 'mana', 25]);
    expect(of('The vines batter you for 9 points of damage.')).toEqual(['place', 'something where you stand', 'health', 9]);
  });

  it('a place that gives is no hazard, and neither is another channel, a creature, or a line with no harm', () => {
    expect(parseHarmLine('The fountain refreshes you, restoring 20 points of your stamina.', 0)?.kind).toBe('restore');
    // A creature's acid spell and bite: Magic and Combat channels.
    expect(parseHarmLine('Acid Matron dissolves you for 33 points with Acid Stream V!', 0x11)).toBeNull();
    expect(parseHarmLine('Matron corrodes your chest for 33 points of acid damage!', 0x16)).toBeNull();
    for (const t of ['You have 33 damage left.', 'You give 5 health kits to the healer.', 'You cast Drain Health Other I and drain 20 points of health from the drudge', 'You have gained 1,200 experience!', 'You are now level 33!',
      'You heal yourself for 20 Health points.', 'The Mana Stone gives 500 points of mana to the following items: Sword.']) expect(parseHarmLine(t, 0), t).toBeNull();
  });

  it('periodic damage and falls, in each server family\'s words, are told apart from the floor', () => {
    for (const t of ['You receive 5 points of periodic damage.', 'You take 5 points of periodic damage.', 'You take 5 points of periodic nether damage from a Shadow.']) expect(parseHarmLine(t, 6)?.kind, t).toBe('periodic');
    for (const t of ['You suffer 23 points of heavy impact damage.', 'You suffer 23 points of minor impact damage.']) expect(parseHarmLine(t, 0)?.kind, t).toBe('fall');
  });
});

describe('HazardBook', () => {
  const pool = (o: Partial<HazardObject> = {}): HazardObject => ({ guid: 0x761450b9, name: 'Acid', x: 0, y: 0, z: 0, touch: TOUCH, field: true, uiHidden: false, ...o });
  const tick = (b: HazardBook, t: number, me: { x: number; y: number; z: number }, objs: HazardObject[], text = ACID): void => b.tick(parseHarmLine(text, 0)!, t, me, objs);

  it('a pool that was sent: its own shape plus the body\'s, for every pool like it', () => {
    const b = new HazardBook();
    const objs = [pool(), pool({ guid: 2, x: 40 })];
    expect(b.zones(objs)).toEqual([]);
    tick(b, 0, { x: 5, y: 0, z: 0 }, objs);
    const z = b.zones(objs);
    expect(z.map((q) => [q.guid, q.what, q.proven])).toEqual([[0x761450b9, 'acid', true], [2, 'acid', true]]);
    expect(z[0].r).toBeCloseTo(6.714 + 0.48 + 0.15, 3);
    // Feet from 1.83 m under it (the head touches) to 1.476 m over it.
    expect(zoneAt(z, { x: 0, y: 0, z: 1.4 })).toBeTruthy();
    expect(zoneAt(z, { x: 0, y: 0, z: 1.6 })).toBeNull();
    expect(zoneAt(z, { x: 0, y: 0, z: -1.7 })).toBeTruthy();
    expect(zoneAt(z, { x: 0, y: 0, z: -2 })).toBeNull();
  });

  it('ACE\'s trigger sound names the object, whatever it is called', () => {
    const b = new HazardBook();
    const objs = [pool({ name: 'Vines' }), pool({ guid: 9, name: 'Banner' })];
    b.triggered(9, 1000);
    tick(b, 1100, { x: 1, y: 0, z: 0 }, objs, 'The thorns pierce you for 9 points of damage.');
    expect(b.zones(objs).map((z) => z.guid)).toEqual([9]);
  });

  it('a restoring field never becomes a hazard, though a hidden name would say so', () => {
    const b = new HazardBook();
    const o = pool({ name: 'Flames', uiHidden: true });
    expect(b.zones([o]).map((z) => z.proven)).toEqual([false]);
    tick(b, 0, { x: 0, y: 0, z: 0 }, [o], 'The warm fire heals you, restoring 10 points of your health.');
    expect(b.zones([o])).toEqual([]);
  });

  it('a hit that lands just after you stepped out is the pool\'s, not a new spot where you are now', () => {
    const line = parseHarmLine('You suffer 33 points of acid damage!', 0) ?? parseHarmLine('The acid burns your flesh for 33 points of damage!', 0)!;
    const out = { x: 9.5, y: 0, z: 0 };
    const b = new HazardBook();
    b.tick(line, 1000, out, [pool()], [{ x: 5, y: 0, z: 0 }, { x: 8, y: 0, z: 0 }]);
    expect(b.zones([pool()]).map((z) => z.guid)).toEqual([0x761450b9]);
    // Not in it lately: something else hurt you there, and that spot is learned.
    const c = new HazardBook();
    c.tick(line, 1000, { x: 20, y: 0, z: 0 }, [pool()], [{ x: 18, y: 0, z: 0 }]);
    expect(c.zones([pool()]).some((z) => z.guid < 0)).toBe(true);
  });

  it('one never sent is learned from where it hurt, and shrinks when standing there does nothing', () => {
    const b = new HazardBook();
    tick(b, 0, { x: 0, y: 0, z: 0 }, []);
    expect(b.zones([])[0]).toMatchObject({ x: 0, y: 0, r: 2.5, what: 'acid' });
    const at = { x: 2, y: 0, z: 0 };
    for (let t = 1000; t <= 20_000; t += 500) b.stand(t, at, b.zones([]));
    expect(b.zones([])[0].r).toBeCloseTo(1.7, 3);
    expect(b.here(20_000, at, b.zones([]))).toBeNull();
  });

  it('the way out: the nearest clear spot, else the way you came, else none', () => {
    const b = new HazardBook();
    tick(b, 0, { x: 5, y: 0, z: 0 }, [pool()]);
    const z = b.zones([pool()]);
    const me = { x: 5, y: 0, z: 0 };
    const out = wayOut(me, z, (to) => ({ ...to, z: 0 }), [])!;
    expect(out.by).toBe('straight');
    expect(out.y).toBeCloseTo(0, 5);
    expect(out.x).toBeGreaterThan(8.2);
    expect(wayOut(me, z, () => null, [{ x: 6, y: 0, z: 0 }, { x: 0, y: 12, z: 0 }])).toMatchObject({ x: 0, y: 12, by: 'trail' });
    expect(wayOut(me, z, () => null, [])).toBeNull();
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('the touch shape from the DAT', () => {
  it('an acid floor (0x020007A7) is its cylsphere, not its Setup radius', async () => {
    const { SetupModel } = await import('../packages/dat-parser/src/file-types/SetupModel.js');
    const s = new SetupModel(openDat(DAT_PATHS.portal).getReader(0x020007a7)!);
    const t = setupTouchShape(s as never, 1)!;
    expect(t.r).toBeCloseTo(6.714, 2);
    expect(t.hi - t.lo).toBeCloseTo(1.476, 2);
    expect(setupTouchShape(s as never, 2)!.r).toBeCloseTo(13.43, 1);
    expect(setupTouchShape({ cylSpheres: [], spheres: [] })).toBeNull();
  });
});

describe('the tools in an acid pool', () => {
  // VirindiTank's planners read the spell table (DAT-gated cases).
  const dats = existsSync(DAT_PATHS.portal);
  let table: unknown;
  beforeAll(async () => {
    if (!dats) return;
    const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    table = new SpellTable(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x0e00000e)!));
  });
  let host: FakeHost;
  let api: AgentApi;
  /** Whether the pool hurts at the body now; its line comes every 3 s as the server sends it. */
  let hurts: () => boolean;
  let line: { text: string; dmg: number };
  let sound: boolean;
  let ticks: number;
  let next: number;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    host.wall = () => false;
    host.me = { ...host.me, health: { current: 400, max: 400 } };
    api = new AgentApi(host);
    line = { text: ACID, dmg: 33 };
    sound = false; ticks = 0; next = 0;
    hurts = () => [...host.objs.values()].some((o) => o.name === 'Acid' && Math.hypot(o.x - host.me.x, o.y - host.me.y) < 7.19);
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });
  const pool = (x = 80, y = 20, guid = 0x761450b9): void => { host.add({ guid, name: 'Acid', itemType: 0x80, physicsState: 0xc, touch: TOUCH, x, y }); };
  const step = async (ms: number): Promise<void> => {
    for (let t = 0; t < ms; t += 100) {
      if (hurts() && host.t >= next) {
        next = host.t + 3000; ticks++;
        if (sound) api.pushObjectSound(0x761450b9, 0x95);
        api.pushChat(line.text, 0);
        host.me.health.current = Math.max(1, host.me.health.current - line.dmg);
      }
      run(api, host, 100);
      await vi.advanceTimersByTimeAsync(100);
    }
  };
  const call = async <T,>(p: Promise<T>, ms = 60_000): Promise<T> => {
    let out: T | undefined;
    void p.then((x) => { out = x; });
    for (let t = 0; t < ms && out === undefined; t += 100) await step(100);
    expect(out, 'no answer').toBeDefined();
    return out!;
  };
  const fromPool = (): number => Math.hypot(host.me.x - 80, host.me.y - 20);

  describe('1. named', () => {
    it('observe says it, and an answer leads with it apart from the attacks, once', async () => {
      pool(); host.me.x = 84;
      await step(7000);
      expect(ticks).toBe(3);
      const text = formatObservation(api.observe());
      expect(text).toMatch(/FLOOR DAMAGE \(the place you stand in, not a creature\): acid, 33 health about every 3 s, 3 hits; step off it, 4 m E \(ac_walk_to target="[\d.]+m 90°"\)/);
      expect(text).toContain('HURTS TO STAND IN, near you: acid where you stand (7 m round its middle)');
      const s = api.surface() as unknown as { say: (t: string) => { message: string } };
      const first = s.say('hm').message;
      expect(first).toMatch(/^FLOOR DAMAGE/);
      expect(first).not.toContain('ATTACKED');
      expect(s.say('hm').message).not.toContain('FLOOR DAMAGE');
    });

    it('standing in it wakes a wait that asked for something else, with the cause', async () => {
      pool();
      const evs = await call(api.waitFor({ types: ['tell'] as never }, 30_000));
      expect(evs[0].type).toBe('vitals-low');
      expect(evs[0].text).toMatch(/^health 3\d\d\/400: FLOOR DAMAGE .*acid, 33 health.*this wakes every wait/);
    });

    it('periodic damage and a fall are named as no floor, and move nobody', async () => {
      hurts = () => false;
      api.pushChat('You receive 40 points of periodic nether damage.', 0x11);
      const m = (api.surface() as unknown as { say: (t: string) => { message: string } }).say('hm').message;
      expect(m).toContain('OTHER DAMAGE since your last call\'s answer: periodic nether damage 1 hit for 40 health (periodic damage is an effect on you, not the floor');
      expect(api.hazardHere()).toBeNull();
      expect(api.observe().hazards).toBeUndefined();
    });

    it('a player\'s words are no harm', async () => {
      hurts = () => false;
      api.pushChat('Bob says, "You suffer 33 damage from acid!"', 0x2);
      expect(api.hazardHere()).toBeNull();
    });
  });

  describe('2. stepped off', () => {
    const profile = (o: Partial<RoutineProfile> = {}): RoutineProfile => ({
      name: 'hunt', modules: { ...ALL_MODULES_OFF }, initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [],
      macro: true, ruleFiring: 'once', settings: {}, vtank: emptyVtankData(), ...o,
    });

    /** A melee fighter with a sword in hand, and a VirindiTank default row that attacks. */
    const armed = (): RoutineProfile['vtank'] => {
      (host as unknown as { spellTableData: () => unknown }).spellTableData = () => table;
      (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: 44, name: 'Heavy Weapons', training: 'trained', base: 150, buffed: 150 }];
      host.me.combatMode = 'melee';
      host.inv = [{ guid: 0x50000301, name: 'Yaoji', where: 'equipped', type: 'Melee Weapon', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
      host.appraisalDatas.set(0x50000301, { int: { 45: 0x1, 47: 0x2, 353: 2 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
      const data = emptyVtankData();
      data.monsters[0].on = ['A'];
      data.monsters[0].damage = 1;
      return data;
    };

    it('a routine leaves a pool the server sent, and stays out', async () => {
      pool(); host.me.x = 83; sound = true;
      api.routine.start(profile());
      await step(8000);
      expect(fromPool()).toBeGreaterThan(7.19);
      const n = ticks;
      expect(n).toBeLessThanOrEqual(2);
      const at = { x: host.me.x, y: host.me.y };
      await step(30_000);
      expect(ticks).toBe(n);
      expect(Math.hypot(host.me.x - at.x, host.me.y - at.y)).toBeLessThan(0.5);
      expect(api.routine.history().join('\n')).toMatch(/the floor hurts \(acid, 33 health, 1 hit\): stepped off the acid: [\d.]+ m E/);
    });

    it('at critical health, with a monster on you, it still gets out before anything else', async () => {
      pool(); host.me.x = 82; host.me.health.current = 150;
      host.add({ guid: 0x80000001, name: 'Matron', itemType: 0x10, objectDescFlags: 0x10, x: 81, y: 20 });
      api.routine.start(profile());
      for (let i = 0; i < 16 && hurts(); i++) { api.pushChat('Matron hits you for 5 points of slashing damage!', 0x15); host.me.health.current -= 5; await step(500); }
      expect(hurts()).toBe(false);
      expect(ticks).toBeLessThanOrEqual(2);
      const m = (api.surface() as unknown as { say: (t: string) => { message: string } }).say('hm').message;
      expect(m).toMatch(/ATTACKED/);
      expect(m).toMatch(/FLOOR DAMAGE since your last call's answer \(a place you stood in or went through, not a creature\): acid \d hits? for \d+ health; you are out of it now/);
    });

    it('a pool never sent: off the spot it hurt, on until it stops', async () => {
      hurts = () => Math.hypot(host.me.x - 80, host.me.y - 20) < 5;
      line = { text: 'You suffer 33 damage from being submerged in acid!', dmg: 33 };
      api.routine.start(profile());
      await step(40_000);
      expect(hurts()).toBe(false);
      expect(ticks).toBeLessThan(6);
    });

    it('walled in: says it cannot get out, wakes the owner, and tries again later', async () => {
      pool();
      host.wall = (x, y) => Math.max(Math.abs(x - 80), Math.abs(y - 20)) > 2;
      api.routine.start(profile());
      await step(5000);
      const said = api.eventsSince(0).filter((e) => e.type === 'routine').map((e) => e.text).join('\n');
      expect(said).toMatch(/your routine "hunt" cannot get out of the acid: .*recall or use a portal/);
      expect(api.routine.status().hazard).toMatch(/^acid, 33 health/);
    });

    it('a paused routine and a routineless player are never moved', async () => {
      pool();
      await step(9000);
      expect(fromPool()).toBeLessThan(0.01);
      api.routine.start(profile());
      api.routine.pause();
      await step(9000);
      expect(fromPool()).toBeLessThan(0.01);
    });

    it('an agent\'s walk that stops in a pool ends out of it, and says so', async () => {
      pool(80, 32);
      host.add({ guid: 0x80000042, name: 'Chest', itemType: 0x200, x: 80, y: 60 });
      // A wall just past the pool's middle: the walk ends in the pool.
      host.wall = (_x, y) => y > 33;
      host.me.y = 30;
      await step(300);
      const s = api.surface() as unknown as { walkTo: (t: string, o?: object) => Promise<{ ok: boolean; message: string }> };
      const r = await call(s.walkTo('Chest', { timeoutMs: 8000 }), 60_000);
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/The walk had stopped where the floor hurts \(acid\); stepped off the acid/);
      expect(hurts()).toBe(false);
    });

    for (const macro of [true, false]) {
      it.skipIf(macro && !dats)(`a melee hunt (${macro ? 'the macro' : 'rules'}) leaves the monster in a known pool, fights the one outside, and leaves a corpse that lies in it`, async () => {
        pool(80, 40);
        host.me.y = 36; await step(300); host.me.y = 20; await step(300);
        const n = ticks;
        const vtank = armed();
        host.use = (g: number) => { host.sent.push(`use ${g.toString(16)}`); return true; };
        host.add({ guid: 0x80000001, name: 'Matron', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 38 });
        host.add({ guid: 0x80000002, name: 'Drone', itemType: 0x10, objectDescFlags: 0x10, x: 60, y: 20 });
        api.routine.start(profile(macro
          ? { vtank, modules: { ...ALL_MODULES_OFF, combat: true, looting: true }, settings: { AttackDistance: 40, EnableLooting: true, EnableBuffing: false } }
          : { vtank: undefined, macro: false, modules: { ...ALL_MODULES_OFF, combat: true, looting: true }, states: [{ name: 'Default', rules: [{ label: 'Fight', when: [{ kind: 'monster-within', meters: 40 }], do: [{ kind: 'attack-nearest', meters: 40 }, { kind: 'loot-nearby', meters: 40 }] }] }] }));
        await step(6000);
        expect(host.sent.some((x) => x.startsWith('attack 80000002'))).toBe(true);
        expect(host.sent.some((x) => x.startsWith('attack 80000001'))).toBe(false);
        // It dies, and its corpse lies in the acid.
        host.pending = false; host.dying.add(0x80000002);
        await step(300);
        host.objs.delete(0x80000002);
        host.add({ guid: 0x80000003, name: 'Corpse of Drone', objectDescFlags: 0x2000, x: 80, y: 36 });
        await step(20_000);
        expect(host.sent).not.toContain('use 80000003');
        expect(host.sent.some((x) => x.startsWith('attack 80000001'))).toBe(false);
        expect(ticks).toBe(n);
      });
    }

    it.skipIf(!dats)('with no way out the fight goes on between the tries', async () => {
      pool(); host.wall = (x, y) => Math.max(Math.abs(x - 80), Math.abs(y - 20)) > 2;
      host.me = { ...host.me, health: { current: 40_000, max: 40_000 } };
      host.add({ guid: 0x80000001, name: 'Matron', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21 });
      api.routine.start(profile({ vtank: armed(), modules: { ...ALL_MODULES_OFF, combat: true }, settings: { AttackDistance: 20, EnableBuffing: false } }));
      await step(20_000);
      expect(host.sent.some((x) => x.startsWith('attack 80000001'))).toBe(true);
      expect(api.eventsSince(0).filter((e) => e.type === 'routine' && /cannot get out/.test(e.text))).toHaveLength(1);
    });

    it('a melee fighter is not sent in after a monster; a caster or a bow may shoot it', async () => {
      pool(80, 40);
      host.add({ guid: 0x80000001, name: 'Matron', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 40 });
      host.me.combatMode = 'melee';
      expect(api.hazardBar(0x80000001)).toBeNull();
      host.me.y = 36; await step(300); host.me.y = 20; await step(300);
      expect(api.hazardBar(0x80000001)).toBe('it stands in acid, which hurts whoever goes in');
      host.me.combatMode = 'magic';
      expect(api.hazardBar(0x80000001)).toBeNull();
      expect(api.hazardAtObject(0x80000001)).toBe('acid');
    });
  });

  describe('3. marked and walked round', () => {
    const learn = async (): Promise<void> => { const { x, y } = host.me; host.me.x = 80; host.me.y = 40; await step(200); host.me.x = x; host.me.y = y; await step(300); };

    it('ac_map marks it', async () => {
      pool(80, 30);
      const m0 = api.map({ radius: 15 });
      expect(m0.message).not.toContain('~');
      host.me.y = 24; await step(200); host.me.y = 20; await step(300);
      const m = api.map({ radius: 15 });
      expect(m.message).toContain('~~~~~');
      expect(m.message).toContain('~ floor that hurts whoever stands there: acid');
    });

    it('a walk goes round it and says so', async () => {
      pool(80, 40); await learn();
      const n = ticks;
      host.add({ guid: 0x80000042, name: 'Chest', itemType: 0x200, x: 80, y: 60 });
      const r = await call(api.walkTo('Chest'));
      expect(r.message).toMatch(/^arrived/);
      expect(r.message).toContain('kept out of acid on the way');
      expect(ticks).toBe(n);
    });

    it('the only way leads through: walked, not refused, and said', async () => {
      host.wall = (x, y) => x < 78 || x > 82 || y > 70;
      pool(80, 40); await learn();
      host.add({ guid: 0x80000042, name: 'Chest', itemType: 0x200, x: 80, y: 60 });
      const r = await call(api.walkTo('Chest'), 120_000);
      expect(r.ok, r.message).toBe(true);
      expect(r.message).toMatch(/the only way it found leads through acid, which hurts: walked through it \(acid \d hits? for \d+ health\)/);
    });

    for (const other of [true, false]) {
      it(`indoors, a doorway in the pool: ${other ? 'the way by other doorways is taken' : 'the only doorway is walked through'}`, async () => {
        host.me = { ...host.me, cell: 0xa9b40100 };
        const add = host.add.bind(host);
        host.add = (o) => add({ cell: 0xa9b40100, ...o });
        pool(80, 40); await learn();
        const n = ticks;
        host.add({ guid: 0x80000042, name: 'Chest', itemType: 0x200, cell: 0xa9b40105, x: 80, y: 60 });
        const near = (c: { x: number; y: number }): boolean => Math.hypot(c.x - 80, c.y - 40) < 1;
        // The short way by the doorway at (80, 40); the long one by (95, 25) and (95, 55), when there is one.
        host.route = ((_f: number, _a: unknown, _t: number, to: { x: number; y: number; z: number }, o?: { closed?: Array<{ x: number; y: number }> }) =>
          !o?.closed?.some(near) ? [{ x: 80, y: 40, z: 94 }, to] : other ? [{ x: 95, y: 25, z: 94 }, { x: 95, y: 55, z: 94 }, to] : null) as never;
        const r = await call(api.walkTo('Chest'), 120_000);
        expect(r.message).toMatch(/^arrived/);
        if (other) { expect(ticks).toBe(n); expect(r.message).toContain('kept out of acid on the way'); }
        else { expect(ticks).toBeGreaterThan(n); expect(r.message).toContain('the only way it found leads through acid'); }
      });
    }

    it('a goal in the pool is walked to', async () => {
      pool(80, 40); await learn();
      host.add({ guid: 0x80000042, name: 'Chest', itemType: 0x200, x: 80, y: 40 });
      expect((await call(api.walkTo('Chest'))).message).toMatch(/^arrived/);
    });
  });
});
