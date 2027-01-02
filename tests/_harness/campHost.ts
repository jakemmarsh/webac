/**
 * A crowded camp for the routine's cost and same-decisions tests (PERF.routine-steady-cost-crowd): an AgentHost that
 * answers as main.ts's does, a new object on every call, over a fake camp of creatures, things and fellows, with every
 * read counted. The spell table is a small synthetic one on the real anchor ids (as tests/verify-macro-combat-plan.ts),
 * so it runs without DAT files.
 */
import { vi } from 'vitest';
import { ALL_MODULES_OFF, VT_DAMAGE, emptyVtankData, type RoutineProfile } from '../../packages/shared/src/index.ts';
import { MACRO_DEFAULTS } from '../../packages/renderer/src/agent/RoutineEngine.ts';
import { knownSpellRow } from '../../packages/renderer/src/agent/knownSpellRows.ts';
import type { AgentItem } from '../../packages/renderer/src/agent/types.ts';
import { FakeHost } from './agentFake.ts';

/** name, category, school, bitfield, power, seconds, description. */
type Row = [name: string, category: number, school: number, bitfield: number, power: number, duration?: number, desc?: string];
const ladder = (ids: number[], name: string, category: number, school: number, bitfield: number, duration = 0, desc = ''): Array<[number, Row]> =>
  ids.map((id, i) => [id, [`${name} ${['I', 'II', 'III', 'IV', 'V', 'VI'][i]}`, category, school, bitfield, [1, 50, 100, 150, 200, 250][i], duration, desc]]);
const TABLE = new Map<number, Row>([
  ...ladder([27, 81, 82, 83, 84, 85], 'Flame Bolt', 121, 1, 0x3),
  ...ladder([58, 59, 60, 61, 62, 63], 'Acid Stream', 117, 1, 0x3),
  ...ladder([1796, 1797, 1798, 1799, 1800, 1801], 'Flame Streak', 247, 1, 0x4003),
  ...ladder([25, 1323, 1324, 1325, 1326, 1327], 'Imperil Other', 116, 2, 0x13, 60),
  ...ladder([21, 1104, 1105, 1106, 1107, 1108], 'Fire Vulnerability Other', 110, 2, 0x13, 60),
  ...ladder([521, 522, 523, 524, 525, 526], 'Acid Vulnerability Other', 102, 2, 0x13, 60),
  ...ladder([15, 16, 17, 18, 19, 20], 'Vulnerability Other', 38, 4, 0x13, 60),
  ...ladder([6, 1157, 1158, 1159, 1160, 1161], 'Heal Self', 67, 2, 0xc, 0, "Restores 50-100 points of the caster's Health."),
  ...ladder([1349, 1350, 1351, 1352, 1353, 1354], 'Endurance Self', 2, 4, 0xc, 1800, "Increases the caster's Endurance by 35 points."),
  ...ladder([2, 1337, 1338, 1339, 1340, 1341], 'Strength Self', 1, 4, 0xc, 1800, "Increases the caster's Strength by 35 points."),
]);

const SCHOOL_SKILL: Record<number, [number, string]> = { 1: [34, 'War Magic'], 2: [33, 'Life Magic'], 3: [32, 'Item Enchantment'], 4: [31, 'Creature Enchantment'], 5: [43, 'Void Magic'] };

export interface CampOptions { creatures: number; things: number; fellows?: number; monsterRows?: number; settings?: Record<string, string | number | boolean> }
type Profile = RoutineProfile & { vtank: NonNullable<RoutineProfile['vtank']>; settings: Record<string, string | number | boolean> };

/** A level 200 mage at the middle of a camp: the nearest creatures come at you (and at your fellows). */
export function campHost(opts: CampOptions) {
  const host = new FakeHost();
  const h = host as unknown as Record<string, unknown>;
  Object.assign(host.me, { level: 200, x: 96, y: 96, combatMode: 'magic', health: { current: 400, max: 400 }, stamina: { current: 400, max: 400 }, mana: { current: 500, max: 500 } });
  // A fixed sequence: every run of a camp is the same camp.
  let seed = 12345;
  const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const creature = (i: number, near = 4, far = 76): number => {
    const a = rnd() * Math.PI * 2, d = near + (far - near) * Math.sqrt(rnd());
    const guid = 0x80000000 + i;
    host.add({ guid, name: ['Shadow Wraith', 'Drudge Raider', 'Olthoi Eviscerator'][i % 3], itemType: 0x10, objectDescFlags: 0x10, physicsState: 0x408, x: 96 + d * Math.cos(a), y: 96 + d * Math.sin(a), ...(i % 4 < 2 ? { seeks: { kind: 'move', guid: i % 4 && opts.fellows ? 0x50000100 + (i % opts.fellows) : host.me.guid } } : {}) } as never);
    return guid;
  };
  const creatures = Array.from({ length: opts.creatures }, (_, i) => creature(i));
  for (let i = 0; i < opts.things; i++) host.add({ guid: 0x90000000 + i, name: i % 9 ? `Pyreal Mote ${i % 7}` : 'Corpse of Drudge Raider', itemType: i % 9 ? 0x80 : 0x200, x: 20 + rnd() * 150, y: 20 + rnd() * 150 });
  const fellows = Array.from({ length: opts.fellows ?? 0 }, (_, i) => {
    const guid = 0x50000100 + i;
    host.add({ guid, name: `Fellow ${i}`, itemType: 0x10, objectDescFlags: 0x18, x: 92 + i * 2, y: 92 });
    return { guid, name: `Fellow ${i}`, health: { cur: 300, max: 300 }, stamina: { cur: 300, max: 300 }, mana: { cur: 300, max: 300 } };
  });
  if (fellows.length) h.fellows = () => fellows.map((f) => ({ ...f }));
  // The pack: two wands, a kit, worn armor and odds and ends.
  const items = Array.from({ length: 100 }, (_, i) => ({
    guid: 0x70000000 + i, name: i === 0 ? 'Fire Wand' : i === 1 ? 'Acid Wand' : i === 2 ? 'Healing Kit' : `Item ${i}`,
    worn: i === 0 || (i > 2 && i < 18), itemType: i < 2 ? 0x8000 : i < 18 ? 0x2 : 0x80, slot: i < 2 ? 0x1000000 : 1 << (i % 20), damage: i === 0 ? 0x10 : i === 1 ? 0x20 : 0,
  }));
  host.inventory = (): AgentItem[] => items.map((c) => ({ guid: c.guid, name: c.name, where: c.worn ? 'equipped' : 'main pack', ...(c.worn ? { slot: String(c.slot), mask: c.slot } : {}), itemType: c.itemType }) as AgentItem);
  // Wielding a wand puts the other away, at once.
  host.wield = (g: number) => { host.sent.push(`wield ${g.toString(16)}`); for (const c of items) if (c.itemType === 0x8000) c.worn = c.guid === g; return true; };
  host.carriedGuids = () => new Set(items.map((i) => i.guid));
  host.appraisalData = ((g: number) => { const c = items.find((i) => i.guid === g); return c ? { int: { 45: c.damage, 5: 10 }, float: {}, string: {}, bool: {}, did: {}, spells: [], spellIds: [], activeSpellIds: [] } : null; }) as never;
  const skill = new Map<number, number>([[31, 400], [32, 400], [33, 400], [34, 400]]);
  host.skill = (id: number) => (skill.has(id) ? { base: skill.get(id)!, buffed: skill.get(id)! } : null);
  h.skillList = () => [...skill].map(([id, v]) => ({ id, name: Object.values(SCHOOL_SKILL).find((s) => s[0] === id)![1], training: 'specialized', base: v, buffed: v }));
  const table = { spells: new Map([...TABLE].map(([id, [name, category, school, bitfield, power, duration, desc]]) => [id, { id, name, category, school, bitfield, power, duration: duration ?? 0, desc: desc ?? '', nonComponentTargetType: 0x10, metaSpellType: school === 1 ? 2 : 1, baseRangeMod: 0.1, baseRangeConstant: 30, formula: [], formulaVersion: 0 }])) };
  h.spellTableData = () => table;
  const known = new Set(TABLE.keys());
  let rows: { key: string; list: ReturnType<FakeHost['spells']> } | null = null;
  // As KnownSpellRows: the same frozen list until the book or a skill changes.
  host.spells = () => {
    const key = `${[...known]}|${[...skill]}`;
    if (rows?.key !== key) rows = { key, list: Object.freeze([...known].map((id) => { const s = table.spells.get(id)!; return Object.freeze(knownSpellRow({ id, name: s.name, school: s.school, level: 1 }, s as never, (k) => skill.get(k) ?? 0)); })) as never };
    return rows.list;
  };
  const buff = (id: number, remaining = 3000) => ({ spellId: id, name: TABLE.get(id)![0], remaining, beneficial: true });
  host.buffs = [buff(1354), buff(1341)];
  host.activeSpells = () => host.buffs.map((b) => ({ ...b }));
  // A new object each time, as main.ts builds them; every read counted.
  // (hostObject's shape there: its fields one by one, the optional ones spread in.)
  const copy = (o: ReturnType<FakeHost['object']>) => (o ? {
    guid: o.guid >>> 0, name: o.name, itemType: o.itemType, objectDescFlags: o.objectDescFlags, cell: o.cell, x: o.x, y: o.y, z: o.z,
    level: o.level || undefined, stack: o.stack || undefined, ...(o.petOwner ? { petOwner: o.petOwner } : {}), wielderId: o.wielderId, containerId: o.containerId,
    palettes: o.palettes?.map((p) => ({ ...p })), physicsState: o.physicsState, ...(o.radius ? { radius: o.radius } : {}), ...(o.lost ? { lost: true } : {}),
    ...(o.heardAt !== undefined ? { heardAt: o.heardAt } : {}), ...(o.seeks ? { seeks: { ...o.seeks } } : {}), ...(o.lastAim ? { lastAim: { ...o.lastAim } } : {}), ...(o.combatStance ? { combatStance: true } : {}),
  } : null);
  host.self = () => ({ ...host.me, health: { ...host.me.health }, stamina: { ...host.me.stamina }, mana: { ...host.me.mana } });
  host.objects = function* () { for (const o of host.objs.values()) { calls.set('objects.row', (calls.get('objects.row') ?? 0) + 1); yield copy(o)!; } } as never;
  host.object = (g: number) => copy(host.objs.get(g) ?? null);
  const calls = new Map<string, number>();
  for (const k of ['self', 'objects', 'object', 'inventory', 'appraisalData', 'activeSpells', 'carriedGuids', 'skillList'] as const) {
    const f = h[k] as (...a: unknown[]) => unknown;
    h[k] = (...a: unknown[]) => { calls.set(k, (calls.get(k) ?? 0) + 1); return f(...a); };
  }
  const data = emptyVtankData();
  data.monsters[0].on = ['I', 'A', 'V'];
  data.monsters[0].damage = VT_DAMAGE.Fire;
  data.monsters.push({ ...structuredClone(data.monsters[0]), name: 'Drudge Raider', damage: VT_DAMAGE.Acid });
  for (let i = 0; i < (opts.monsterRows ?? 0); i++) data.monsters.push({ ...structuredClone(data.monsters[0]), name: `Monster ${i}` });
  data.items = [{ name: 'Fire Wand' }, { name: 'Acid Wand' }];
  data.consumables = ['Healing Kit'];
  const profile = {
    name: 'VT', modules: { ...ALL_MODULES_OFF, buffs: true, vitals: true, combat: true }, initialState: 'Default', states: [{ name: 'Default', rules: [] }],
    loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
    settings: { ...MACRO_DEFAULTS, EnableCombat: true, EnableBuffing: true, AttackDistance: 40, ...opts.settings }, vtank: data,
  } as unknown as Profile;
  return { host, profile, items, skill, known, creatures, creature, buff, calls, table };
}
export type Camp = ReturnType<typeof campHost>;

/** One tick, 100 ms on. */
export async function campTick(camp: Camp, tick: () => void): Promise<void> {
  camp.host.t += 100;
  vi.advanceTimersByTime(100);
  tick();
  await vi.advanceTimersByTimeAsync(0);
}
