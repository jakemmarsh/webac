/**
 * PERF.routine-steady-cost-crowd (2027-01-02) — one agent tick among 180 creatures and 600 objects. The host built where
 * you are ~1,500 times a tick (once for every creature described, and in every loadSeenKinds), each object 5 times over
 * and a monster's row ~1,000 times, and the combat planner walked the whole settings list for every setting of every
 * debuff of every monster. AgentApi.readScope now shares your place, the objects and what each reads as, and a combat
 * plan (combatPlan.ts planned) its settings, castable spells and elements.
 *
 * Every read counted here is the host's (tests/_harness/campHost.ts builds a new object each time, as main.ts does);
 * counts, not times. Shared code in every era; the spell table is synthetic, so this runs without DAT files.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EquipMask, VT_DAMAGE, VT_DEFAULT_MONSTER, type PlanItem, type PlanSkill, type PlanSpell } from '../packages/shared/src/index.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { slotNames } from '../packages/renderer/src/agent/inventoryRow.ts';
import { MACRO_DEFAULTS } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { buildCombatFamilies, pickTarget, planCombat, type CombatInput } from '../packages/renderer/src/agent/macro/combatPlan.ts';
import { indexSettings } from '../packages/renderer/src/agent/macro/settingsIndex.ts';
import { campHost, campTick, type Camp, type CampOptions } from './_harness/campHost.ts';

type Inside = { readScope: <T>(f: () => T) => T; routine: { acting: string | null; settings: Record<string, string | number | boolean> } };

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** A camp with its routine running; the server confirms each cast at once. */
function camping(opts: CampOptions, shared = true): { camp: Camp; api: AgentApi; inside: Inside } {
  const camp = campHost(opts);
  const api = new AgentApi(camp.host);
  const inside = api as unknown as Inside;
  // The comparison run: nothing shared, every read the host's own.
  if (!shared) inside.readScope = (f) => f();
  const cast = camp.host.cast;
  camp.host.cast = (sid, t) => { const r = cast(sid, t); api.pushChat(`You cast ${camp.table.spells.get(sid)!.name} on ${t === null ? 'yourself' : camp.host.objs.get(t)?.name ?? '?'}`, 7); return r; };
  expect(api.routine.start(camp.profile).ok).toBe(true);
  return { camp, api, inside };
}

/** What a run of a camp sent, said, raised and read, while everything about it changes. */
async function campRun(opts: CampOptions, shared: boolean): Promise<string[]> {
  const { camp, api, inside } = camping(opts, shared);
  const { host } = camp;
  const out: string[] = [];
  let n = 0, seq = 0, sent = 0, chats = 0;
  const ticks = async (k: number, each?: (i: number) => void): Promise<void> => {
    for (let i = 0; i < k; i++, n++) {
      each?.(i);
      for (let c = n % 7; c < camp.creatures.length; c += 7) { const o = host.objs.get(camp.creatures[c]); if (o) { o.x += ((c % 5) - 2) * 0.3; o.y += ((c % 3) - 1) * 0.3; } }
      await campTick(camp, () => api.tick());
      for (const l of host.sent.slice(sent)) out.push(`${n} sent ${l}`);
      for (const l of host.chats.slice(chats)) out.push(`${n} said ${l}`);
      sent = host.sent.length; chats = host.chats.length;
      for (const e of api.eventsSince(seq)) { out.push(`${n} ${JSON.stringify(e)}`); seq = e.seq; }
      out.push(`${n} doing ${inside.routine.acting}`);
      if (n % 25 === 0) out.push(JSON.stringify(api.observe()));
    }
  };
  const nearest = (): number[] => camp.creatures.filter((g) => host.objs.has(g)).sort((a, b) => { const d = (g: number): number => Math.hypot(host.objs.get(g)!.x - host.me.x, host.objs.get(g)!.y - host.me.y); return d(a) - d(b); });
  await ticks(40);
  // One dies and its body goes; two more come.
  const first = nearest()[0];
  host.dying.add(first); await ticks(10); host.objs.delete(first); await ticks(10);
  camp.creatures.push(camp.creature(500, 2, 6), camp.creature(501, 2, 6)); await ticks(15);
  // Settings changed mid-run.
  inside.routine.settings.AttackDistance = 10; await ticks(15); inside.routine.settings.AttackDistance = 40; await ticks(5);
  // The other wand in hand.
  camp.items[0].worn = false; camp.items[1].worn = true; await ticks(15);
  // The best levels gone from the book, a skill down.
  for (const id of [84, 85, 1326, 1327, 62, 63]) camp.known.delete(id);
  await ticks(15);
  camp.skill.set(33, 90); await ticks(15); camp.skill.set(33, 400);
  // Your buffs run out, and land again.
  host.buffs = []; await ticks(15); host.buffs = [camp.buff(1354), camp.buff(1341)]; await ticks(5);
  // You're hurt, and hit.
  host.me.health.current = 120;
  for (let i = 0; i < 5; i++) api.pushChat(`Shadow Wraith hits you for 1${i} points of damage!`, 0x15);
  await ticks(20); host.me.health.current = 400;
  // You walk and turn, and pick a target by hand, between ticks and in the middle of one (as a cast goes out).
  const cast = host.cast;
  host.cast = (sid, t) => { host.me.x += 0.5; host.target = nearest()[1]; return cast(sid, t); };
  await ticks(20, () => { host.me.y += 0.3; host.me.yaw += 0.2; });
  await ticks(10, (i) => { if (i % 3 === 0) host.objs.delete(nearest()[0]); });
  // The camp is cleared with your buffs gone.
  for (const g of camp.creatures) host.objs.delete(g);
  host.buffs = []; await ticks(30);
  api.routine.stop();
  await ticks(5);
  return out;
}

describe('a routine in a crowded camp: the same decisions, far fewer reads', () => {
  it('a camp\'s whole run is the same with the shared reads as with every read fresh', async () => {
    for (const fellows of [0, 3]) {
      const opts = { creatures: 40, things: 60, fellows, monsterRows: 5 };
      const shared = await campRun(opts, true);
      expect(shared, `${fellows} fellows`).toEqual(await campRun(opts, false));
      const text = shared.join('\n');
      // The run went through it all: debuffs, both elements, a recharge, a buff, an aggro and a death.
      for (const re of [/Imperil Other/, /Flame Bolt|Flame Streak/, /Acid (Stream|Vulnerability)/, /Heal Self/, /(Endurance|Strength) Self/, /"aggro"/, /wield /]) expect(text).toMatch(re);
    }
  }, 120_000);

  it('the host\'s reads per tick grow with the objects near, not with creatures times reads or settings', async () => {
    const perTick = async (opts: CampOptions): Promise<(k: string) => number> => {
      const { camp, api } = camping(opts);
      for (let i = 0; i < 30; i++) await campTick(camp, () => api.tick());
      camp.calls.clear();
      for (let i = 0; i < 50; i++) await campTick(camp, () => api.tick());
      return (k) => (camp.calls.get(k) ?? 0) / 50;
    };
    for (const fellows of [0, 4]) {
      const few = await perTick({ creatures: 20, things: 420, fellows });
      const many = await perTick({ creatures: 180, things: 420, fellows, monsterRows: 60 });
      // Where you are: before, 446 a tick with 180 creatures (1,320 with four fellows).
      expect(many('self')).toBeLessThan(15);
      expect(many('self') - few('self')).toBeLessThan(2);
      // The whole object list: before, 3.7-4.7 times a tick.
      expect(many('objects')).toBeLessThan(2.5);
      // One object by id: before, 247 (955 with four fellows).
      expect(many('object')).toBeLessThan(60);
      // Your skills: before, once for every item in the pack.
      expect(many('skillList')).toBeLessThan(2);
    }
  }, 120_000);

  it('nothing outlives its scope: what changed between two looks is in the second', () => {
    const { camp, api } = camping({ creatures: 10, things: 0 });
    const { host } = camp;
    const g = camp.creatures[0];
    const at = (): number | undefined => api.nearby(200).find((o) => o.guid === g)?.dist;
    const was = at()!;
    host.me.x += 30;
    expect(at()).not.toBe(was);
    host.objs.delete(g);
    expect(at()).toBeUndefined();
    camp.skill.set(34, 50);
    expect(api.skillList().find((s) => s.id === 34)!.buffed).toBe(50);
  });

  it('each look gets its own rows: marking one leaves the next clean', () => {
    const { api, camp } = camping({ creatures: 10, things: 0 });
    (api as unknown as Inside).readScope(() => {
      const a = api.nearby(200);
      a[0].attackingYou = 9;
      a[0].name = 'changed';
      expect(api.nearby(200)[0]).not.toHaveProperty('attackingYou');
      expect(api.nearby(200)[0].name).not.toBe('changed');
    });
    expect(camp.calls.get('objects')).toBeGreaterThan(0);
  });
});

describe('a combat plan\'s shared reads (combatPlan.ts planned)', () => {
  const camp = campHost({ creatures: 1, things: 0 });
  const school: Record<number, string> = { 1: 'War Magic', 2: 'Life Magic', 4: 'Creature Enchantment' };
  const spells: PlanSpell[] = [...camp.table.spells.values()].map((s) => ({ id: s.id, name: s.name, school: school[s.school], category: s.category, power: s.power, self: (s.bitfield & 0x8) !== 0, buff: (s.bitfield & 0x4) !== 0, duration: s.duration, range: 40 }));
  const families = buildCombatFamilies(camp.table as never);
  const wand = (guid: number, name: string, damage: number, equipped: boolean): PlanItem => ({ guid, name, itemType: 0x8000, ints: { 45: damage }, equipped } as PlanItem);
  const row = (name: string, over: object): CombatInput['rows'][number] => ({ ...structuredClone(VT_DEFAULT_MONSTER), name, ...over });
  const input = (monsters: CombatInput['monsters']): CombatInput => ({
    monsters, spells, families, now: 1_000_000, castLog: [], stance: 'magic', selectedGuid: null,
    rows: [row('<DEFAULT>', { on: ['I', 'A', 'V'], damage: VT_DAMAGE.Fire }), row('Drudge', { on: ['V', 'A'], damage: VT_DAMAGE.Acid }), row('Wisp', { on: ['A', 'S'], damage: VT_DAMAGE.Auto }), row('Rat', { priority: -1 })],
    skills: [34, 33, 31].map((id, i): PlanSkill => ({ id, name: ['War Magic', 'Life Magic', 'Creature Enchantment'][i], training: 'specialized', base: 400, buffed: 400 })),
    items: [wand(1, 'Fire Wand', 0x10, true), wand(2, 'Acid Wand', 0x20, false)], itemNames: ['Fire Wand', 'Acid Wand'], wielded: { weapon: 'Fire Wand' },
    settings: { ...MACRO_DEFAULTS, EnableCombat: true, DebuffEachFirst: 1, AttackDistance: 60 },
  } as unknown as CombatInput);
  const mob = (i: number): CombatInput['monsters'][number] => ({ guid: 100 + i, name: ['Wraith', 'Drudge', 'Wisp', 'Rat'][i % 4], dist: 3 + ((i * 7) % 30), relBearing: (i * 37) % 180 });

  it('the crowd changes nothing about the one it picks: the same plan as for that monster alone', () => {
    for (let n = 1; n < 40; n++) {
      const crowd = input(Array.from({ length: n }, (_, i) => mob(i * 3 + n)));
      // Some debuffed already, each with its own time left.
      crowd.castLog = crowd.monsters.flatMap((m, i) => (i % 3 ? [{ guid: m.guid, category: [116, 102, 110][i % 3], at: crowd.now - i * 2000, duration: 60 }] : [])) as CombatInput['castLog'];
      const top = pickTarget(crowd);
      if (!top) { expect(planCombat(crowd)).toBeNull(); continue; }
      expect(planCombat(crowd), `${n} monsters`).toEqual(planCombat({ ...crowd, monsters: [top] }));
    }
  });

  it('a plan sees what changed since the last one, the same input object and all', () => {
    const live = input([mob(0), mob(1), mob(2)]);
    const seen = new Set<string>();
    const same = (what: string): void => {
      const plan = planCombat(live);
      expect(plan, what).toEqual(planCombat({ ...live, settings: { ...live.settings }, items: [...live.items], castLog: [...live.castLog], skills: live.skills.map((s) => ({ ...s })) }));
      seen.add(JSON.stringify(plan));
    };
    same('at first');
    live.castLog.push({ guid: 100, category: 116, at: live.now, duration: 60 } as never); same('Imperil landed');
    live.castLog.push({ guid: 100, category: 110, at: live.now, duration: 60 } as never); same('the vulnerability landed');
    live.skills[0].buffed = 160; same('War Magic fell');
    live.settings['SpellDiffExcessThreshold-Hunt'] = 100; same('the threshold rose');
    live.rows[0].damage = VT_DAMAGE.Acid; same('the row turned to acid');
    live.monsters.shift(); same('the first one died');
    live.skills[0].training = 'untrained'; same('War Magic is gone');
    expect(seen.size).toBeGreaterThanOrEqual(5);
  });
});

describe('the settings index and the slot names', () => {
  it('a setting is found by any spelling VTank knows, the first listed winning, and one not set is absent', () => {
    const i = indexSettings({ attackdistance: 12, AttackDistance: 50, EnableCombat: false, NotASetting: 3 });
    expect(i.get('attackdistance')).toBe(12);
    expect(i.get('enablecombat')).toBe(false);
    expect(i.get('notasetting')).toBe(3);
    expect(i.has('debuffeachfirst')).toBe(false);
  });
  it('slotNames names every slot of a mask, asked again the same', () => {
    const mask = EquipMask.HeadWear | EquipMask.Shield;
    expect(slotNames(mask)).toBe('HeadWear+Shield');
    expect(slotNames(mask)).toBe('HeadWear+Shield');
    expect(slotNames(0)).toBe('');
  });
});
