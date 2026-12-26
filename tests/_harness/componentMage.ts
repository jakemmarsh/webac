/**
 * A mage as the game shows one to the agent (each era's own spell and component tables, the server's word through the
 * shipped PlayerState), over the fake host: for the tests of what a routine does and says when its components run out.
 */
import { resolve } from 'node:path';
import { vi } from 'vitest';
import { ALL_MODULES_OFF, appropriateSpellFormula, emptyVtankData, getPlayerFormula, type RoutineProfile } from '../../packages/shared/src/index.ts';
import { AgentApi } from '../../packages/renderer/src/agent/AgentApi.ts';
import { suppliesText } from '../../packages/renderer/src/agent/format.ts';
import { PlayerState } from '../../packages/renderer/src/player/PlayerState.ts';
import type { AgentItem } from '../../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './agentFake.ts';
import { DAT_PATHS, DAT_SETS_DIR, openDat } from './dat.ts';

export type Row = { name: string; category: number; school: number; bitfield: number; power: number; duration?: number; formula: number[]; formulaVersion: number; nonComponentTargetType: number };
export interface Era { spells: Map<number, Row>; names: Map<number, string> }
const SCHOOLS: Record<number, string> = { 1: 'War', 2: 'Life', 3: 'Item', 4: 'Creature', 5: 'Void' };
export const PORTALS = {
  'end of retail': DAT_PATHS.portal,
  'Dark Majesty': resolve(DAT_SETS_DIR, 'classic-dereth-1.1', 'client_portal.dat'),
  AC1999: resolve(DAT_SETS_DIR, 'ac1999-retail', 'portal.dat'),
} as const;
export type EraName = keyof typeof PORTALS;

export async function loadEra(era: EraName): Promise<Era> {
  const { SpellTable } = await import('../../packages/dat-parser/src/file-types/SpellTable.js');
  const { SpellComponentTable } = await import('../../packages/dat-parser/src/file-types/SpellComponentTable.js');
  const { DatReader } = await import('../../packages/dat-parser/src/DatReader.js');
  const db = openDat(PORTALS[era]);
  if (era === 'AC1999') {
    const { ac1999PortalOverlay } = await import('../../packages/dat-parser/src/era1999/Ac1999Overlay.js');
    db.setOverlay(ac1999PortalOverlay());
  }
  const spells = (new SpellTable(new DatReader(db.getFileData(0x0e00000e)!)) as unknown as { spells: Map<number, Row> }).spells;
  const comps = new SpellComponentTable(new DatReader(db.getFileData(0x0e00000f)!)).components;
  return { spells, names: new Map([...comps].map(([id, c]) => [id, c.name])) };
}

export const MOB = 0x80020001, KIT = 0x80000010, WAND = 0x50000093, ME = 0x50000001;
const HEALER = 0x00010000;
export const BOLT = 'Flame Bolt III', HEAL = 'Heal Self III', BUFFS = ['Strength Self III', 'Endurance Self III', 'Focus Self III', 'Willpower Self III', 'Armor Self III'];

export interface MageOptions {
  /** What the server says of SpellComponentsRequired: 'silent' as ACE does; true as the AC1999 server; false as ACE with require_spell_comps off. */
  word?: boolean | 'silent';
  /** Whether it charges them. */
  charges?: boolean;
  /** A focus for each school (scarabs and Prismatic Tapers), or the account's own formula. */
  foci?: boolean;
  know?: string[];
  kits?: { chanceSkill: number; training?: string; uses?: number } | null;
}

/** A mage as main.ts's host shows one: the server's word through PlayerState, each spell's formula by the era's tables. */
export function mage(era: Era, o: MageOptions = {}) {
  const { word = 'silent', charges = true, foci = true, know = [BOLT, HEAL], kits = null } = o;
  const host = new FakeHost();
  const player = new PlayerState();
  player.seedSpellComponentsRequired(word === 'silent' ? undefined : word);
  const id = (name: string): number => { const e = [...era.spells].find(([, s]) => s.name === name); if (!e) throw new Error(`no spell ${name}`); return e[0]; };
  const known = know.map(id);
  const formula = (sid: number): string[] => {
    const s = era.spells.get(sid)!;
    return appropriateSpellFormula({
      school: s.school, baseFormula: s.formula, customizedFormula: () => getPlayerFormula(s.formula, s.formulaVersion, 'someaccount'),
      fociWcidBySchool: new Map([1, 2, 3, 4, 5].map((n) => [n, n])), ownsWcid: () => foci, intProperty: () => undefined,
    }).flatMap((c) => (c ? [era.names.get(c)!] : []));
  };
  const stack = (name: string, n: number, i: number, where = 'main pack'): AgentItem => ({ guid: 0x80001000 + i, name, where, stack: n, itemType: 0x1000 }) as AgentItem;
  /** Every component the known spells use, `n` of each. */
  const all = [...new Set(known.flatMap(formula))];
  host.inv = [
    { guid: WAND, name: 'Fire Wand', where: 'equipped', type: 'Caster', slot: 'Held', itemType: 0x8000, mask: 0x01000000 } as AgentItem,
    ...all.map((n, i) => stack(n, 500, i)),
  ];
  if (kits) {
    host.inv.push({ guid: KIT, name: 'Healing Kit', where: 'main pack', itemType: 0x80, objectDescFlags: HEALER, structure: kits.uses ?? 440 } as AgentItem);
    host.appraised.push(KIT);
    host.appraisalDatas.set(KIT, { int: { 89: 2, 90: 10, 92: kits.uses ?? 440, 94: 0x10, 16: 0x00080008 }, float: { 100: 1.1 }, string: {}, bool: {}, did: {}, spells: [] });
  }
  const magic = (n: number, name: string) => ({ id: n, name, training: 'trained', base: 250, buffed: 250 });
  const skills = [magic(31, 'Creature Enchantment'), magic(32, 'Item Enchantment'), magic(33, 'Life Magic'), magic(34, 'War Magic'),
    { id: 21, name: 'Healing', training: kits ? kits.training ?? 'trained' : 'untrained', base: kits?.chanceSkill ?? 5, buffed: kits?.chanceSkill ?? 5 }];
  Object.assign(host, {
    spellTableData: () => era,
    skillList: () => skills,
    skill: (k: number) => skills.find((s) => s.id === k) ?? null,
    spellComponents: formula,
    spellComponentsRequired: () => player.spellComponentsSaid,
    spells: () => known.map((k) => {
      const s = era.spells.get(k)!;
      return { id: k, name: s.name, school: SCHOOLS[s.school], level: 3, category: s.category, power: s.power, duration: s.duration ?? 0, targetType: s.nonComponentTargetType >>> 0,
        ...((s.bitfield & 0x8) ? { self: true } : {}), ...((s.bitfield & 0x4) && (s.duration ?? 0) !== 0 ? { buff: true } : {}) };
    }),
  });
  host.me = { ...host.me, combatMode: 'magic', health: { current: 200, max: 200 }, stamina: { current: 300, max: 300 }, mana: { current: 90_000, max: 90_000 } };
  host.lineOfFire = (g) => { const t = host.objs.get(g); return t ? { dist: Math.hypot(t.x - host.me.x, t.y - host.me.y), blockedAt: null } : null; };
  const api = new AgentApi(host);
  const reports: string[] = [];
  api.routine.onReport = (t) => { reports.push(t); };
  const count = (name: string): number => host.inv.filter((i) => i.name === name && i.where !== 'equipped').reduce((n, i) => n + (i.stack ?? 1), 0);
  const set = (name: string, n: number): void => { const i = host.inv.find((x) => x.name === name) ?? stack(name, n, 100 + all.indexOf(name)); host.inv = [...host.inv.filter((x) => x !== i), ...(n > 0 ? [{ ...i, stack: n }] : [])]; };
  host.cast = (sid, t) => {
    host.sent.push(`cast ${sid} ${t === null ? 'self' : t.toString(16)}`);
    const s = era.spells.get(sid)!;
    const need = new Map<string, number>();
    for (const c of formula(sid)) need.set(c, (need.get(c) ?? 0) + 1);
    if (charges) {
      if ([...need].some(([c, n]) => count(c) < n)) { api.pushChat("You don't have all the components for this spell.", 0); return true; }
      for (const [c, n] of need) if (/Taper/.test(c)) set(c, count(c) - n);
    }
    if (t === null || t === ME) {
      if (s.duration) host.buffs = [...host.buffs.filter((b) => b.spellId !== sid), { spellId: sid, name: s.name, remaining: s.duration }];
      if (/^Heal Self/.test(s.name)) { host.me.health.current = Math.min(200, host.me.health.current + 60); api.pushChat(`You cast ${s.name} and restore 60 points of your health.`, 0x11); }
      else api.pushChat(`You cast ${s.name} on yourself`, 0x11);
    } else api.pushChat(`You scorch ${host.objs.get(t)?.name} for 1 points with ${s.name}.`, 0x11);
    return true;
  };
  const step = async (ms: number, each?: () => void): Promise<void> => { for (let t = 0; t < ms; t += 100) { each?.(); run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  let n = 0;
  /** `Tumerok Gladiator` hits you once a second. */
  const blows = (): void => { if (n++ % 10 === 0) api.pushChat('Tumerok Gladiator grazes your foot for 1 point of bludgeoning damage!', 0x15); };
  return {
    host, api, player, reports, count, set, step, blows, formula: (name: string) => formula(id(name)),
    fight: () => host.add({ guid: MOB, name: 'Tumerok Gladiator', itemType: 0x10, objectDescFlags: 0x10, level: 60, x: 80, y: 23, z: 94 }),
    casts: () => host.sent.filter((x) => x.startsWith('cast ')).map((x) => era.spells.get(Number(x.split(' ')[1]))!.name),
    events: (type: string) => api.eventsSince(0).filter((e) => e.type === type).map((e) => e.text),
    supplies: () => suppliesText(api.observe().supplies) ?? '',
    log: () => api.routine.history().join('\n'),
  };
}
export const profile = (settings: Record<string, string | number | boolean> = {}, over: Partial<RoutineProfile> = {}): RoutineProfile => ({
  name: 'Mage', modules: { ...ALL_MODULES_OFF, buffs: true, vitals: true, combat: true },
  initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
  settings: { EnableBuffing: true, EnableNav: false, AttackDistance: 25, UseBreakableTurnTo: false, 'Recharge-Norm-HitP': 70, 'Recharge-Norm-Stam': 1, 'Recharge-Norm-Mana': 1, MinimumHealKitSuccessChance: 80, ...settings },
  vtank: { ...emptyVtankData(), consumables: ['Healing Kit'] }, ...over,
});

export const taper = (x: { formula: (n: string) => string[] }, spell = BOLT): string => x.formula(spell).find((c) => /Taper/.test(c))!;
export const needs = (x: { formula: (n: string) => string[] }, spell: string, c: string): number => x.formula(spell).filter((n) => n === c).length;
