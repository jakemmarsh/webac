/**
 * A level 30-50 mage played by an agent on an ACE world (2026-12-24), three reports, each driven through the shipped
 * RoutineEngine / VtMacro / AgentApi over the fake host with the real spell tables:
 *  1. BUG.routine-walks-with-buffs-due: a routine resumed after a long pause walked its route with its buffs lapsed,
 *     while a monster it had no line of fire to was on it.
 *  2. BUG.routine-death-missed-while-held: a death while the player's own walk, a pause or a step under way held the
 *     routine did not stop it. BUG.routine-buff-order: the buffs that raise the casting come first, and lower ones the
 *     routine cast before them go up again at the level they allow.
 *  3. BUG.cast-list-mana: ac_cast spells= poured Stamina to Mana into an empty stamina bar and judged a spell by its
 *     cost before Mana Conversion.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_MODULES_OFF, VT_DEFAULT_MONSTER, emptyVtankData, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { manaCost } from '../packages/renderer/src/agent/macro/manaCost.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, DAT_SETS_DIR, openDat } from './_harness/dat.ts';

type Row = { name: string; desc: string; category: number; school: number; bitfield: number; power: number; baseMana: number; manaMod: number; duration?: number; nonComponentTargetType: number };
type Table = { spells: Map<number, Row> };
const SCHOOLS: Record<number, string> = { 1: 'War', 2: 'Life', 3: 'Item', 4: 'Creature', 5: 'Void' };
const ME = 0x50000001;
const MOB = 0x8000c8d4;

const ERAS = {
  'end of retail': DAT_PATHS.portal,
  'Dark Majesty': resolve(DAT_SETS_DIR, 'classic-dereth-1.1', 'client_portal.dat'),
  AC1999: resolve(DAT_SETS_DIR, 'ac1999-retail', 'portal.dat'),
} as const;
type Era = keyof typeof ERAS;

async function loadTable(era: Era): Promise<Table> {
  const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
  const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
  const db = openDat(ERAS[era]);
  if (era === 'AC1999') {
    const { ac1999PortalOverlay } = await import('../packages/dat-parser/src/era1999/Ac1999Overlay.js');
    db.setOverlay(ac1999PortalOverlay());
  }
  return new SpellTable(new DatReader(db.getFileData(0x0e00000e)!)) as unknown as Table;
}

/** A mage over the fake host: her skills follow the enchantments on her, the server answers casts. */
function mage(table: Table) {
  const host = new FakeHost();
  const id = (name: string): number => { const e = [...table.spells].find(([, s]) => s.name === name); if (!e) throw new Error(`no spell ${name}`); return e[0]; };
  const nameOf = (sid: number): string => table.spells.get(sid)!.name;
  let known: number[] = [];
  const base = { creature: 183, life: 183, item: 183, war: 183, manaConv: 0 };
  /** What the enchantments on you add to a skill (the spell's own "by N points"): its mastery, and Focus and Self / 4. */
  const bonus = (mastery: RegExp): number => {
    const best = (re: RegExp): number => Math.max(0, ...host.buffs.filter((b) => b.remaining > 0 && re.test(table.spells.get(b.spellId!)!.desc)).map((b) => Number(/by (\d+)/.exec(table.spells.get(b.spellId!)!.desc)![1])));
    return best(mastery) + Math.floor((best(/caster's Focus\b/) + best(/caster's Self\b/)) / 4);
  };
  const skillRows = () => [
    { id: 31, name: 'Creature Enchantment', training: 'trained', base: base.creature, buffed: base.creature + bonus(/Creature Enchantment/i) },
    { id: 33, name: 'Life Magic', training: 'trained', base: base.life, buffed: base.life + bonus(/Life Magic/i) },
    { id: 32, name: 'Item Enchantment', training: 'trained', base: base.item, buffed: base.item + bonus(/Item Enchantment/i) },
    { id: 34, name: 'War Magic', training: 'trained', base: base.war, buffed: base.war + bonus(/War Magic/i) },
    { id: 16, name: 'Mana Conversion', training: base.manaConv ? 'trained' : 'untrained', base: base.manaConv, buffed: base.manaConv },
  ];
  Object.assign(host, {
    spellTableData: () => table,
    skillList: skillRows,
    skill: (k: number) => { const s = skillRows().find((x) => x.id === k); return s ? { base: s.base, buffed: s.buffed } : null; },
    spells: () => known.map((k) => {
      const s = table.spells.get(k)!;
      const lvl = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII'].indexOf(/ ([IV]+)$/.exec(s.name)?.[1] ?? '') + 1;
      return { id: k, name: s.name, school: SCHOOLS[s.school] ?? '', level: lvl || 1, category: s.category, power: s.power, duration: s.duration ?? 0, targetType: s.nonComponentTargetType >>> 0,
        ...((s.bitfield & 0x8) ? { self: true } : {}), ...((s.bitfield & 0x4) && (s.duration ?? 0) !== 0 ? { buff: true } : {}) };
    }),
  });
  host.me.combatMode = 'magic';
  host.me.health = { current: 200, max: 200 };
  host.me.stamina = { current: 300, max: 300 };
  host.me.mana = { current: 900, max: 900 };
  host.inv = [{ guid: 0x50000093, name: 'Fire Wand', where: 'equipped', type: 'Caster', slot: 'Held', itemType: 0x8000 }] as never;
  const api = new AgentApi(host);
  const send = host.cast;
  /** Refuse a cast (the server's words), or answer it as landed. */
  const server = { onCast: (_s: Row, _sid: number, _t: number | null): boolean => false };
  host.cast = (sid, t) => {
    const r = send(sid, t);
    const s = table.spells.get(sid)!;
    if (server.onCast(s, sid, t)) return r;
    if (t === null || t === ME) {
      if (s.duration) host.buffs = [...host.buffs.filter((b) => b.spellId !== sid), { spellId: sid, name: s.name, remaining: s.duration }];
      api.pushChat(`You cast ${s.name} on yourself`, 7);
    } else api.pushChat(`You cast ${s.name} on ${host.objs.get(t)?.name ?? '?'}`, 7);
    return r;
  };
  const casts = (): string[] => host.sent.filter((x) => x.startsWith('cast ')).map((x) => nameOf(Number(x.split(' ')[1])));
  const step = async (ms: number, each?: () => void): Promise<void> => {
    for (let t = 0; t < ms; t += 100) { each?.(); run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
  };
  return { host, api, id, casts, step, server, base, know: (names: string[]) => { known = names.map(id); }, levels: (family: string, to: string[]) => to.map((l) => `${family} ${l}`) };
}

/** A Holtburg block-local spot as map coordinates (a route point). */
const M = (x: number, y: number): string => {
  const at = (block: number, v: number): number => (block * 192 + v) / 240 - 101.95;
  const ns = at(0xb4, y), ew = at(0xa9, x);
  return `${Math.abs(ns).toFixed(4)}${ns >= 0 ? 'N' : 'S'}, ${Math.abs(ew).toFixed(4)}${ew >= 0 ? 'E' : 'W'}`;
};
const profile = (settings: Record<string, string | number | boolean> = {}, over: Partial<RoutineProfile> = {}): RoutineProfile => ({
  name: 'Patrol', modules: { ...ALL_MODULES_OFF, buffs: true, vitals: true, combat: true, navigation: true },
  initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], macro: true, ruleFiring: 'once',
  navRoute: 'loop', routes: [{ name: 'loop', mode: 'circular', points: [M(80, 60), M(120, 60), M(120, 100)] }],
  settings: { EnableBuffing: true, EnableNav: true, AttackDistance: 30, ...settings }, vtank: emptyVtankData(), ...over,
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('routine rebuffing and deaths (needs DAT files)', () => {
  let table: Table;
  beforeAll(async () => { table = await loadTable('end of retail'); });
  let m: ReturnType<typeof mage>;
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); m = mage(table); });
  afterEach(() => { m.api.routine.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });

  /** A monster 6 m off behind a wall (no line of fire), hitting you every second. */
  const blockedAttacker = (): (() => void) => {
    m.host.add({ guid: MOB, name: 'Olthoi Worker', itemType: 0x10, objectDescFlags: 0x10, level: 40, x: 84, y: 25, seeks: { guid: ME, kind: 'stick' } } as never);
    m.host.lineOfFire = () => ({ dist: 6, blockedAt: 2, blocker: 'wall' });
    let n = 0;
    return () => { if (++n % 10 === 1) m.api.pushChat('Olthoi Worker bites your hand for 1 point of piercing damage!', 0x15); };
  };
  const lapse = () => { m.host.buffs = []; };

  describe('1. no route walked with a buff due', () => {
    it('resumed after the buffs lapsed, a monster on you with no line of fire to it: rebuffs, does not walk', async () => {
      m.know(['Strength Self I', 'Armor Self I', 'Flame Bolt I']);
      m.api.routine.start(profile());
      await m.step(4000);
      expect(m.casts()).toEqual(expect.arrayContaining(['Strength Self I', 'Armor Self I']));
      m.api.routine.pause();
      await m.step(5000);
      lapse();
      const hits = blockedAttacker();
      m.host.sent.length = 0;
      const at = { x: m.host.me.x, y: m.host.me.y };
      hits();
      m.api.routine.resume();
      let movedUnbuffed = 0;
      await m.step(6000, () => { hits(); if (m.host.buffs.length < 2) movedUnbuffed = Math.max(movedUnbuffed, Math.hypot(m.host.me.x - at.x, m.host.me.y - at.y)); });
      const log = m.api.routine.history().join('\n');
      expect(m.casts(), log).toEqual(expect.arrayContaining(['Strength Self I', 'Armor Self I']));
      expect(movedUnbuffed, log).toBeLessThan(0.5);
    });

    it('Boost Nav. Priority: the due buff still comes before the route (VTank: navigation is boosted above Attack, not above the buffs)', async () => {
      m.know(['Strength Self I', 'Flame Bolt I']);
      m.api.routine.start(profile({ NavPriorityBoost: true }));
      await m.step(3000);
      expect(m.casts(), m.api.routine.history().join('\n')).toContain('Strength Self I');
      const y = m.host.me.y;
      await m.step(4000);
      expect(Math.abs(m.host.me.y - y)).toBeGreaterThan(1);
    });

    it('the inverse: a buff that never takes does not hold the route for good', async () => {
      m.know(['Strength Self I']);
      m.server.onCast = () => { m.api.pushChat('Your spell fizzled.', 7); return true; };
      m.api.routine.start(profile());
      const y = m.host.me.y;
      await m.step(40_000);
      const log = m.api.routine.history().join('\n');
      expect(m.casts().length, log).toBeLessThanOrEqual(6);
      expect(Math.abs(m.host.me.y - y), log).toBeGreaterThan(1);
    });

    it('the inverse: ten buffs with no mana for any do not wait out one after another', async () => {
      const names = ['Strength', 'Endurance', 'Coordination', 'Quickness', 'Focus', 'Armor'].map((x) => `${x} Self I`);
      m.know(names);
      m.host.me.mana = { current: 0, max: 900 };
      m.server.onCast = () => { m.api.pushChat("You don't have enough Mana to cast this spell.", 0); return true; };
      m.api.routine.start(profile({ 'Recharge-Norm-Mana': 0, 'Recharge-NoTarg-Mana': 0 }));
      const y = m.host.me.y;
      await m.step(200_000);
      expect(Math.abs(m.host.me.y - y), m.api.routine.history().join('\n')).toBeGreaterThan(1);
    });
  });

  describe('4. a buff list your mana cannot carry', () => {
    const LIST = ['Strength', 'Endurance', 'Coordination', 'Quickness', 'Focus', 'Willpower', 'Armor', 'Acid Protection', 'Blade Protection', 'Piercing Protection'].map((x) => `${x} Self I`);
    /** The server's mana: a cast it can't pay for is refused, else paid; about 1 back every 3 s. */
    const payForReal = (): (() => void) => {
      m.server.onCast = (s) => {
        const cost = s.baseMana + (s.category >= 160 && s.category <= 189 ? s.manaMod * 3 : 0);
        if (cost > m.host.me.mana.current) { refusals++; m.api.pushChat("You don't have enough Mana to cast this spell.", 0); return true; }
        m.host.me.mana.current -= cost;
        return false;
      };
      let n = 0;
      return () => { if (++n % 30 === 0) m.host.me.mana.current = Math.min(m.host.me.mana.max, m.host.me.mana.current + 1); };
    };
    let refusals = 0;
    const weak = (): void => { refusals = 0; Object.assign(m.base, { creature: 60, life: 60, item: 60, war: 60 }); m.host.me.mana = { current: 20, max: 20 }; };

    it('a fighter with 20 mana, a buff list of 150 and two monsters near: fights within seconds, sends no cast the server refuses, and casts again as mana comes', async () => {
      weak();
      m.know([...LIST, 'Impenetrability I']);
      m.host.me.combatMode = 'melee';
      m.host.inv = [{ guid: 0x50000093, name: 'Training Wand', where: 'inventory', type: 'Caster', itemType: 0x8000 }, { guid: 0x50000094, name: 'Training Stick', where: 'equipped', type: 'MeleeWeapon', slot: 'MeleeWeapon', itemType: 0x1 },
        ...[1, 2, 3].map((i) => ({ guid: 0x50000100 + i, name: `Piece ${i}`, where: 'equipped', itemType: 0x2 }))] as never;
      m.host.wield = (g) => { m.host.sent.push(`wield ${g.toString(16)}`); m.host.inv = m.host.inv.map((i) => ({ ...i, where: (i.itemType ?? 0) & 0x8001 ? (i.guid === g ? 'equipped' : 'inventory') : i.where })) as never; return true; };
      for (const [i, x] of [[0, 84], [1, 76]]) m.host.add({ guid: MOB + i, name: 'Mosswart Kin', itemType: 0x10, objectDescFlags: 0x10, level: 1, x, y: 22 } as never);
      const p = profile({ EnableNav: false, AttackDistance: 8 });
      p.vtank!.items = [{ name: 'Training Stick' }, { name: 'Training Wand' }];
      p.vtank!.monsters = [{ ...VT_DEFAULT_MONSTER, on: ['A'], weapon: 'Training Stick' }];
      const regen = payForReal();
      m.api.routine.start(p);
      await m.step(12_000, regen);
      const log = m.api.routine.history().join('\n');
      expect(m.host.sent.some((x) => x.startsWith('attack ')), log).toBe(true);
      expect(log).toMatch(/buff: mana short: \d+ buffs due .* carrying on without them/);
      const early = m.casts().length;
      await m.step(70_000, regen);
      expect(m.casts().length, m.api.routine.history().join('\n')).toBeGreaterThan(early);
      expect(refusals).toBe(0);
    });

    it('the inverse: a mage with a Stamina to Mana recharges and buffs before pulling the monster near', async () => {
      Object.assign(m.base, { creature: 100, life: 100, item: 100, war: 100 });
      m.host.me.mana = { current: 30, max: 100 };
      m.know([...LIST, 'Stamina to Mana Self I', 'Flame Bolt I']);
      const regen = payForReal();
      const pay = m.server.onCast;
      m.server.onCast = (s, sid, t) => {
        if (pay(s, sid, t)) return true;
        if (!s.name.startsWith('Stamina to Mana')) return false;
        const d = Math.min(50, Math.round(m.host.me.stamina.current / 2));
        m.host.me.stamina.current -= d; m.host.me.mana.current = Math.min(100, m.host.me.mana.current + Math.round(d * 0.9));
        m.api.pushChat(`You cast ${s.name} on yourself and lose ${d} points of stamina and also gain ${d} points of mana`, 0x11);
        return true;
      };
      m.host.add({ guid: MOB, name: 'Olthoi Worker', itemType: 0x10, objectDescFlags: 0x10, level: 40, x: 84, y: 25 } as never);
      m.api.routine.start(profile({ EnableNav: false, 'Recharge-Norm-Mana': 40, 'Recharge-NoTarg-Mana': 80 }));
      await m.step(40_000, regen);
      const c = m.casts(), bolt = c.indexOf('Flame Bolt I');
      const log = `${c.join('\n')}\n${m.api.routine.history().join('\n')}`;
      expect(c, log).toContain('Stamina to Mana Self I');
      for (const b of LIST) { expect(c, log).toContain(b); if (bolt >= 0) expect(c.indexOf(b), log).toBeLessThan(bolt); }
    });
  });

  describe('2a. a death stops the routine, whatever held it', () => {
    const die = async (ms: number): Promise<void> => { m.host.me.dead = true; await m.step(ms); m.host.me.dead = false; };
    it.each(['a hand walk', 'a pause', 'nothing'])('held by %s: stopped, and nothing cast after it', async (held) => {
      m.know(['Strength Self I']);
      m.api.routine.start(profile({ EnableNav: false }));
      await m.step(3000);
      const s = m.api.surface() as unknown as { walkTo: (t: unknown, o?: unknown) => Promise<AgentResult> };
      if (held === 'a pause') m.api.routine.pause();
      if (held === 'a hand walk') void s.walkTo('42.3N 33.6E');
      await m.step(300);
      await die(1500);
      if (held === 'a hand walk') void s.walkTo('42.3N 33.6E');
      lapse();
      m.host.sent.length = 0;
      await m.step(8000);
      expect(m.api.routine.status().running, m.api.routine.history().join('\n')).toBe(false);
      expect(m.casts()).toEqual([]);
      expect(m.api.routine.statsNow().deaths).toBe(1);
    });

    it('switched to another routine just before the death: that one stops too', async () => {
      m.know(['Strength Self I']);
      m.api.routine.start(profile({ EnableNav: false }));
      await m.step(2000);
      const s = m.api.surface() as unknown as { walkTo: (t: unknown, o?: unknown) => Promise<AgentResult> };
      m.api.routine.start(profile({ EnableNav: false }, { name: 'Guard' }));
      void s.walkTo('42.3N 33.6E');
      await m.step(200);
      await die(1000);
      await m.step(2000);
      expect(m.api.routine.status().running).toBe(false);
    });

    it('the inverse: one started after the respawn runs on, and StopMacroOnDeath off carries on after a death', async () => {
      m.know(['Strength Self I']);
      await m.step(300);
      await die(1000);
      m.api.routine.start(profile({ EnableNav: false }));
      await m.step(3000);
      expect(m.api.routine.status().running).toBe(true);
      m.api.routine.start(profile({ EnableNav: false, StopMacroOnDeath: false }));
      await m.step(1000);
      await die(2000);
      await m.step(1000);
      expect(m.api.routine.status().running).toBe(true);
      expect(m.api.routine.statsNow().deaths).toBe(1);
    });

    it("/vt fakedeath fires a meta's death rule only: it stops nothing", async () => {
      m.know(['Strength Self I']);
      m.api.routine.start(profile({ EnableNav: false }));
      await m.step(1000);
      m.api.routine.fakeDeath();
      await m.step(1000);
      expect(m.api.routine.status().running).toBe(true);
    });
  });

  describe('2b. buff order and level', () => {
    const upTo5 = ['I', 'II', 'III', 'IV', 'V'];
    it('a lower buff the routine cast before its mastery was known to be castable is raised, not left for its half hour', async () => {
      m.know(m.levels('Strength Self', upTo5));
      m.api.routine.start(profile({ EnableNav: false }));
      await m.step(3000);
      expect(m.casts()).toEqual(['Strength Self IV']);
      m.base.creature = 240;
      await m.step(4000);
      expect(m.casts()).toEqual(['Strength Self IV', 'Strength Self V']);
    });
  });
});

const UP_TO_5 = ['I', 'II', 'III', 'IV', 'V'];
const FAMILIES = ['Strength Self', 'Endurance Self', 'Focus Self', 'Willpower Self', 'Creature Enchantment Mastery Self', 'Life Magic Mastery Self', 'War Magic Mastery Self', 'Armor Self'];
describe.each(Object.keys(ERAS) as Era[])('2b. the buff order on the %s spell table', (era) => {
  describe.skipIf(!existsSync(ERAS[era]))('needs its DAT', () => {
    let m: ReturnType<typeof mage>;
    let table: Table;
    beforeAll(async () => { table = await loadTable(era); });
    beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); m = mage(table); });
    afterEach(() => { m.api.routine.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });
    it('Focus and Self, then Creature, then the other schools, then the rest; what they raised is cast again at the higher level, once', async () => {
      m.know(FAMILIES.flatMap((f) => m.levels(f, UP_TO_5)));
      m.api.routine.start(profile({ EnableNav: false }));
      await m.step(60_000);
      const c = m.casts();
      const first = (f: string): number => c.findIndex((x) => x.startsWith(f));
      const log = c.join('\n');
      expect(Math.max(first('Focus'), first('Willpower')), log).toBeLessThan(first('Creature Enchantment Mastery'));
      expect(first('Creature Enchantment Mastery'), log).toBeLessThan(Math.min(first('Life Magic Mastery'), first('War Magic Mastery')));
      expect(Math.max(first('Life Magic Mastery'), first('War Magic Mastery')), log).toBeLessThan(Math.min(first('Strength'), first('Endurance'), first('Armor')));
      // Everything ends at the level the masteries allow, and each level is cast once.
      for (const f of FAMILIES) expect(c.filter((x) => x.startsWith(f)).at(-1), log).toBe(`${f} V`);
      expect(new Set(c).size, log).toBe(c.length);
      // The rest is cast once, at its best level: the masteries were up first.
      for (const f of ['Strength Self', 'Endurance Self', 'Armor Self']) expect(c.filter((x) => x.startsWith(f)), log).toEqual([`${f} V`]);
    });
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('3. mana for a list of casts (needs DAT files)', () => {
  let table: Table;
  beforeAll(async () => { table = await loadTable('end of retail'); });
  let m: ReturnType<typeof mage>;
  beforeEach(() => {
    vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); m = mage(table);
    Object.assign(m.base, { creature: 260, life: 260, item: 260, war: 260 });
    m.know(['Stamina to Mana Self V', 'Revitalize Self V', 'Strength Self V', 'Armor Self V', 'Strength Self I']);
    // The server: refuses a cast its roll says you can't pay for, else takes the mana and does what the spell says.
    m.server.onCast = (s) => {
      const cost = roll ? Math.round(s.baseMana * roll) : s.baseMana;
      if (cost > m.host.me.mana.current) { m.api.pushChat("You don't have enough Mana to cast this spell.", 0); return true; }
      m.host.me.mana.current -= cost;
      if (s.name.startsWith('Stamina to Mana')) {
        const d = Math.round(m.host.me.stamina.current / 2), g = Math.round(d * 1.35);
        m.host.me.stamina.current -= d; m.host.me.mana.current += g;
        m.api.pushChat(`You cast ${s.name} on yourself and lose ${d} points of stamina and also gain ${g} points of mana`, 0x11); return true;
      }
      if (s.name.startsWith('Revitalize')) { m.host.me.stamina.current = Math.min(300, m.host.me.stamina.current + 90); m.api.pushChat(`You cast ${s.name} and restore 90 points of your stamina.`, 0x11); return true; }
      return false;
    };
    roll = 0;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  /** The Mana Conversion roll's share of the cost; 0: none. */
  let roll = 0;
  const list = async (spells: string[]): Promise<AgentResult> => {
    let out: AgentResult | undefined;
    void m.api.castList(spells, 'self').then((r) => { out = r; });
    for (let t = 0; t < 120_000 && !out; t += 200) { m.host.t += 200; await vi.advanceTimersByTimeAsync(200); }
    return out!;
  };

  it('stamina near 0: never Stamina to Mana for next to nothing; it stops and says why', async () => {
    m.host.me.mana.current = 55; m.host.me.stamina.current = 20;
    const r = await list(['Strength Self V']);
    expect(m.casts(), r.message).toEqual([]);
    expect(r.message).toMatch(/stopped: mana 55 won't pay for Strength Self V \(up to 60\): at 20\/300 stamina Stamina to Mana Self V gives too little for its cost/);
  });

  it('too little mana for the restoring cast itself: says so, not that the stamina is short', async () => {
    m.host.me.mana.current = 2; m.host.me.stamina.current = 300;
    const r = await list(['Strength Self V']);
    expect(m.casts(), r.message).toEqual([]);
    expect(r.message).toMatch(/mana 2 won't pay for Strength Self V \(up to 60\): that is too little for Stamina to Mana Self V too/);
  });

  it('49 mana with Mana Conversion: a spell of up to 60 is cast at once, as a direct cast is', async () => {
    m.base.manaConv = 200; roll = 0.5;
    m.host.me.mana.current = 49; m.host.me.stamina.current = 20;
    const r = await list(['Revitalize Self V']);
    expect(m.casts(), r.message).toEqual(['Revitalize Self V']);
    expect(r.message).toMatch(/^cast 1 of 1 on yourself: 1 landed/);
  });

  it('low stamina and a good Mana Conversion: Revitalize first, then Stamina to Mana, then the spell', async () => {
    m.base.manaConv = 300; roll = 0.1;
    m.know(['Stamina to Mana Self V', 'Revitalize Self V', 'Acid Bane V']);
    m.host.inv = [...m.host.inv, ...Array.from({ length: 9 }, (_, i) => ({ guid: 0x50000100 + i, name: `Piece ${i}`, where: 'equipped', itemType: 0x2 }))] as never;
    const cost = m.api.manaCostOf(m.id('Acid Bane V'), 'self')!;
    expect(cost.most).toBe(50 + 9 * 10); // ACE: ManaMod for each worn piece
    m.host.me.mana.current = cost.expected - 1; m.host.me.stamina.current = 10;
    const r = await list(['Acid Bane V']);
    expect(m.casts(), r.message).toEqual(['Revitalize Self V', 'Stamina to Mana Self V', 'Acid Bane V']);
  });

  it('a roll over your mana: the refused cast is sent again, twice at most', async () => {
    m.base.manaConv = 200; roll = 1;
    m.host.me.mana.current = 49; m.host.me.stamina.current = 20;
    const r = await list(['Strength Self V', 'Armor Self V']);
    expect(m.casts(), r.message).toEqual(['Strength Self V', 'Revitalize Self V', 'Strength Self V', 'Strength Self V']);
    expect(r.message).toMatch(/stopped: the server refused Strength Self V for mana: 49 left, and it costs about \d+ with your Mana Conversion, up to 60/);
  });

  it("the routine's own Stamina to Mana waits for stamina worth it too, and the restore hint doesn't offer it", async () => {
    m.know(['Stamina to Mana Self V']);
    m.host.me.mana.current = 60; m.host.me.stamina.current = 30;
    m.api.routine.start(profile({ EnableNav: false, 'Recharge-Norm-Mana': 50, 'Recharge-NoTarg-Mana': 50, 'Recharge-Norm-Stam': 0, 'Recharge-NoTarg-Stam': 0 }));
    await m.step(4000);
    expect(m.casts(), m.api.routine.history().join('\n')).toEqual([]);
    expect(m.api.restoreOptions('mana').spell).toBeNull();
    m.host.me.stamina.current = 250;
    expect(m.api.restoreOptions('mana').spell).toContain('Stamina to Mana Self');
    await m.step(2000);
    expect(m.casts()[0]).toBe('Stamina to Mana Self V');
    m.api.routine.stop();
  });
});

describe("the expected cost against each server family's own roll", () => {
  const chance = (s: number, d: number): number => 1 - 1 / (1 + Math.exp(0.03 * (s - d)));
  it.each([['ace', 200, 200], ['ace', 200, 1], ['gdle', 150, 100], ['gdle', 90, 250]] as const)('%s, Mana Conversion %d, power %d', (server, mc, power) => {
    let seed = 7;
    const rnd = (): number => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
    const difficulty = server === 'ace' ? Math.max(power, 25) : 50 + power;
    let sum = 0, min = Infinity;
    const N = 60_000;
    for (let i = 0; i < N; i++) {
      const luck = rnd();
      let cost = 600;
      for (const d of [Math.trunc(difficulty / 2), difficulty]) { const p = chance(mc, d), r = rnd(); if (r < p) cost = Math.round(cost * (1 - (p - r * luck))); }
      sum += cost; min = Math.min(min, cost);
    }
    const c = manaCost({ spell: { baseMana: 600, power, bitfield: 0, school: 4, category: 1 }, manaConversion: mc, server })!;
    expect(Math.abs(c.expected - sum / N)).toBeLessThan(5);
    expect(c.least).toBeLessThanOrEqual(min + 1);
    expect(c.most).toBe(600);
  });
  it('untrained, or a spell ACE exempts from Mana Conversion: the full cost', () => {
    const spell = { baseMana: 60, power: 200, bitfield: 0, school: 2, category: 1 };
    expect(manaCost({ spell, manaConversion: 0, server: 'ace' })).toEqual({ most: 60, expected: 60, least: 60 });
    expect(manaCost({ spell: { ...spell, bitfield: 0x800 }, manaConversion: 300, server: 'ace' })!.expected).toBe(60);
  });
});
