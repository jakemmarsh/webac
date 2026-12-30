/**
 * BUG.routine-range-ignores-height (2026-12-30, Coldeve, Arwic Mines 0x01E301B7): a caster's routine sent four bolts
 * straight down an open shaft at a Drudge Servant 24 m below and 2 m away along the ground. Monster Range and "nearest"
 * read AgentObject.dist, which is horizontal. They count height now, in the engine and in the planners alike.
 *
 * The shipped AgentApi / RoutineEngine / VtMacro on the fake host; the caster's half needs the real spell table (DAT-gated).
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { pickCorpse, RoutineEngine } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { matchMonsterRow } from '../packages/renderer/src/agent/macro/combatPlan.ts';
import { inMonsterRange, straightDist } from '../packages/renderer/src/agent/macro/monsterRange.ts';
import { VT_DEFAULT_MONSTER } from '../packages/shared/src/index.ts';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineAction, type RoutineCondition, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const BELOW = 0x80030001, FLOOR = 0x80030002, CORPSE = 0x80030010;
let host: FakeHost;
let api: AgentApi;
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  host = new FakeHost();
  api = new AgentApi(host);
});
afterEach(() => { api.routine.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });
const monster = (guid: number, name: string, dx: number, dy: number, dz: number): void => {
  host.add({ guid, name, itemType: 0x10, objectDescFlags: 0x10, level: 10, x: host.me.x + dx, y: host.me.y + dy, z: host.me.z + dz });
};
const step = async (ms: number, each?: () => void): Promise<void> => {
  for (let t = 0; t < ms; t += 100) { each?.(); run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
};
const profile = (settings: Record<string, string | number | boolean> = {}, over: Partial<RoutineProfile> = {}): RoutineProfile => ({
  name: 'hunt', modules: { ...ALL_MODULES_OFF, combat: true, looting: true, navigation: true },
  initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
  settings: { AttackDistance: 12, EnableLooting: true, EnableNav: false, UseBreakableTurnTo: false, ...settings }, ...over,
});
const log = (): string => api.routine.history().join('\n');
const act = (a: RoutineAction): Promise<{ ok: boolean; message: string }> =>
  (api.routine as unknown as { act(a: RoutineAction, p: RoutineProfile): Promise<{ ok: boolean; message: string }> }).act(a, profile());
const check = (c: RoutineCondition): { ok: boolean; why: string } => api.routine.check(c, api.look({ max: 60, radius: 120 }));

describe('the distance', () => {
  it('counts height; without a dz it is the distance given', () => {
    expect(straightDist({ dist: 3, dz: -4 })).toBe(5);
    expect(straightDist({ dist: 3 })).toBe(3);
    expect(inMonsterRange({ dist: 2, dz: -24 }, 12)).toBe(false);
    expect(inMonsterRange({ dist: 11, dz: 3 }, 12)).toBe(true);
  });
  it('one attacking you is in range by the ground alone, and only by that', () => {
    expect(inMonsterRange({ dist: 2, dz: 24, attackingYou: 1 }, 12)).toBe(true);
    expect(inMonsterRange({ dist: 2, dz: 24, castingAtYou: {} }, 12)).toBe(true);
    expect(inMonsterRange({ dist: 13, dz: 0, attackingYou: 1 }, 12)).toBe(false);
  });
  it('a Monsters row\'s "range" and the corpse picked count it too', () => {
    const far = { ...VT_DEFAULT_MONSTER, name: 'range>10', expr: true };
    expect(matchMonsterRow([VT_DEFAULT_MONSTER, far], { guid: 1, name: 'Rat', dist: 2, dz: -24, relBearing: 0 })).toBe(far);
    expect(matchMonsterRow([VT_DEFAULT_MONSTER, far], { guid: 1, name: 'Rat', dist: 2, dz: 0, relBearing: 0 })).toBe(VT_DEFAULT_MONSTER);
    expect(pickCorpse([{ guid: 1, dist: 1, dz: -24, relBearing: 0 }, { guid: 2, dist: 4, dz: 0, relBearing: 90 }] as Array<{ guid: number; dist: number; dz: number; relBearing: number }>)?.guid).toBe(2);
  });
  it('an approach stops where its monster is in range, up to the height a walk stops at', () => {
    expect(RoutineEngine.approachWithin(20)).toBe(19.5); // a ranged walk: measured in a straight line
    for (const r of [3, 4, 5, 5.4]) {
      const w = RoutineEngine.approachWithin(r);
      expect(w).toBeLessThan(AgentApi.RANGED_WITHIN_M);
      expect(Math.hypot(w, AgentApi.FLOOR_APART_M), `range ${r}`).toBeLessThanOrEqual(r + 1e-9);
    }
    expect(RoutineEngine.approachWithin(1)).toBe(1);
  });
});

describe('rules and the macro without VirindiTank tabs', () => {
  it('monster conditions agree with attack-nearest: 24 m down is not within 12 m', async () => {
    monster(BELOW, 'Drudge Servant', 0, 2, -24);
    expect(check({ kind: 'monster-within', meters: 12 } as RoutineCondition).ok).toBe(false);
    expect(check({ kind: 'no-monster-within', meters: 12 } as RoutineCondition).ok).toBe(true);
    expect(check({ kind: 'monster-count', pattern: 'Drudge', count: 1, meters: 12 } as RoutineCondition).ok).toBe(false);
    expect((await act({ kind: 'attack-nearest', meters: 12 })).message).toMatch(/no monster in reach/);
    expect(check({ kind: 'monster-within', meters: 30 } as RoutineCondition)).toMatchObject({ ok: true, why: 'Drudge Servant at 24.1 m' });
  });

  it('fights the one 8 m off on your floor, not the one down the shaft', async () => {
    monster(BELOW, 'Drudge Servant', 0, 2, -24);
    monster(FLOOR, 'Drudge Skulker', 0, 8, 0);
    const attack = vi.spyOn(api, 'attack');
    api.routine.start(profile({ AttackDistance: 30 }));
    await step(3000);
    expect(attack.mock.calls[0]?.[0], log()).toBe(FLOOR);
  });

  it('one down the shaft holds up neither the loot nor the run', async () => {
    monster(BELOW, 'Drudge Servant', 0, 2, -24);
    host.add({ guid: CORPSE, name: 'Corpse of Drudge Skulker', objectDescFlags: 0x2000, x: host.me.x - 2, y: host.me.y - 1, z: host.me.z });
    host.appraisals.set(CORPSE, `Corpse of Drudge Skulker\nKilled by ${host.me.name}.`);
    api.routine.start(profile());
    (api.routine as unknown as { kills: unknown[] }).kills.push({ name: 'Drudge Skulker', at: host.t, guid: 0x80030099, counted: true });
    await step(4000);
    expect(log()).toMatch(/loot-nearby/);
  });

  it('a corpse down the shaft is not within reach', async () => {
    host.add({ guid: CORPSE, name: 'Corpse of Drudge Skulker', objectDescFlags: 0x2000, x: host.me.x, y: host.me.y + 2, z: host.me.z - 24 });
    const walk = vi.spyOn(api, 'walkTo');
    const r = act({ kind: 'loot-corpse', name: 'Corpse of Drudge Skulker', meters: 12 } as RoutineAction);
    await step(1000);
    expect((await r).message).toMatch(/no Corpse of Drudge Skulker within 12 m/);
    expect(walk).not.toHaveBeenCalled();
  });

  it('beside one that height alone keeps out of a short range, the approach is not walked over and over', async () => {
    monster(FLOOR, 'Drudge Skulker', 0, 1, 2.2);
    const walk = vi.spyOn(api, 'walkTo').mockImplementation(async () => ({ ok: true, message: 'arrived' }));
    api.routine.start(profile({ AttackDistance: 2, ApproachDistance: 20, EnableNav: true }));
    await step(8000);
    expect(walk, log()).toHaveBeenCalledTimes(1);
  });
});

type Table = { spells: Map<number, { name: string; category: number; power: number }> };
describe.skipIf(!existsSync(DAT_PATHS.portal))('a caster with VirindiTank tabs', () => {
  let table: Table;
  let bolt = 0;
  beforeAll(async () => {
    const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    table = new SpellTable(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x0e00000e)!)) as unknown as Table;
    bolt = [...table.spells].find(([, s]) => s.name === 'Flame Bolt I')![0];
  });
  let shots: number[];
  beforeEach(() => {
    shots = [];
    host.me = { ...host.me, combatMode: 'magic', health: { current: 200, max: 200 }, mana: { current: 5000, max: 5000 } };
    host.spells = () => { const s = table.spells.get(bolt)!; return [{ id: bolt, name: s.name, school: 'War', level: 1, category: s.category, power: s.power, duration: 0, projectile: true }]; };
    (host as unknown as { spellTableData: () => Table }).spellTableData = () => table;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: 34, name: 'War Magic', training: 'trained', base: 150, buffed: 150 }];
    host.lineOfFire = (g) => { const o = host.objs.get(g); return o ? { dist: Math.hypot(o.x - host.me.x, o.y - host.me.y, o.z - host.me.z), blockedAt: null } : null; };
    host.cast = (_id, t) => {
      if (t === null) return true;
      shots.push(t);
      api.pushChat('You say, "Zojak Quavosh"', 0x11);
      api.pushChat(`You scorch ${host.objs.get(t)?.name} for 1 points with Flame Bolt I.`, 0x11);
      return true;
    };
  });
  const vt = (settings: Record<string, string | number | boolean> = {}): RoutineProfile => profile(settings, { vtank: emptyVtankData() });
  const engine = (): { fightsLeft: unknown[]; vt: { setAside(g: number): boolean } } => api.routine as unknown as { fightsLeft: unknown[]; vt: { setAside(g: number): boolean } };

  it('the incident: no bolt down the shaft; the one 8 m off is fought', async () => {
    monster(BELOW, 'Drudge Servant', 0, 2, -24);
    api.routine.start(vt());
    await step(6000);
    expect(shots, log()).toEqual([]);
    monster(FLOOR, 'Drudge Skulker', 0, 8, 0);
    await step(6000);
    expect(shots.length, log()).toBeGreaterThan(0);
    expect(new Set(shots)).toEqual(new Set([FLOOR]));
  });

  it('in range both, the nearer in a straight line goes first (TargetSelectMethod 1)', async () => {
    monster(BELOW, 'Drudge Servant', 0, 2, -24);
    monster(FLOOR, 'Drudge Skulker', 0, 8, 0);
    api.routine.start(vt({ AttackDistance: 40, TargetSelectMethod: 1 }));
    await step(6000);
    expect(shots[0], log()).toBe(FLOOR);
  });

  it('engine and planner agree: with only that one about, the route is walked and nobody is said to stand idle', async () => {
    monster(BELOW, 'Drudge Servant', 0, 2, -24);
    const reports: string[] = [];
    api.routine.onReport = (t) => { reports.push(t); };
    const nav = vi.spyOn(api.routine as unknown as { walkNav(): Promise<void> }, 'walkNav').mockImplementation(async () => {});
    api.routine.start({ ...vt({ EnableNav: true }), routes: [{ name: 'r', mode: 'circular', points: ['0.0N, 0.0E', '0.1N, 0.1E'] }], navRoute: 'r' } as unknown as RoutineProfile);
    await step(20_000);
    expect(nav, log()).toHaveBeenCalled();
    expect(shots).toEqual([]);
    expect(reports.filter((r) => r.startsWith('Combat: '))).toEqual([]);
  });

  it('inverse: one hitting you from a ledge 24 m up is fought as before', async () => {
    monster(BELOW, 'Drudge Slinker', 0, 2, 24);
    host.objs.get(BELOW)!.style = 0x8000003f; // a bow: its blows come from beyond a swing's reach
    let n = 0;
    api.routine.start(vt());
    await step(10_000, () => { if (n++ % 10 === 0) api.pushChat('Drudge Slinker grazes your foot for 1 point of piercing damage!', 0x15); });
    expect(api.look({ radius: 60 }).nearby[0].attackingYou, log()).toBeGreaterThan(0);
    expect(shots.length, log()).toBeGreaterThan(0);
  });

  it('inverse: one on a slope inside the range is still fought', async () => {
    monster(FLOOR, 'Drudge Skulker', 0, 10, 5);
    api.routine.start(vt());
    await step(6000);
    expect(shots.length, log()).toBeGreaterThan(0);
  });
});
