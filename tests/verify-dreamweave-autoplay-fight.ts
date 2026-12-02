/**
 * DreamWeave fork, auto-play MVP task 3B: Auto Fight (dreamweave/autoplay/).
 *
 * - buildAutoProfile: VirindiTank's [Default] macro profile in memory, buffs and looting off, Monster Range the
 *   largest engage range the loadout can produce, navigation only with a patrol route.
 * - engageRange / createEngageFilter (owner ruling 2026-12-01): melee 10 m, otherwise 0.9 x the max range of the
 *   weapon or war/void spell in use (10 when unknown); a target needs an open line of fire (unknown is not open)
 *   and no pet owner. The filter is the engine's targetFilter, so the real macro never fights or walks toward
 *   anything it refuses.
 * - isPlayerTakeover: which movement sources are the player's own (every listed source classified).
 * - AutoPlayController: the races during the loadout gather, the Thread refusal (fail closed while unknown), the
 *   stop reasons and their one chat line, and the engine's warnings said once a run.
 *
 * Every engine test drives the real AgentApi and RoutineEngine on the FakeHost (tests/_harness/agentFake.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { NAV_IDLE_MS } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { generateLoadout, type LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { MOVEMENT_EVENT_SOURCES, type MovementEventSource } from '../packages/renderer/src/scene/CameraController.ts';
import { getMaxMissileRange } from '../packages/shared/src/combat/MissileRange.ts';
import type { Route } from '../packages/shared/src/routines/index.ts';
import {
  MELEE_ENGAGE_M, RANGED_ENGAGE_FRACTION, attackSpellRangeM, createEngageFilter, currentEngageRangeM, engageRange, loadoutEngageMaxM,
} from '../packages/renderer/src/dreamweave/autoplay/engage.ts';
import { AUTO_PROFILE_NAME, buildAutoProfile } from '../packages/renderer/src/dreamweave/autoplay/profile.ts';
import { isPlayerTakeover } from '../packages/renderer/src/dreamweave/autoplay/takeover.ts';
import { AUTO_COPY, engineReportCopy } from '../packages/renderer/src/dreamweave/autoplay/copy.ts';
import { AutoPlayController, PORTAL_LINE_WAIT_MS, type AutoPlayDeps } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { AUTO_PLAY_ZONE_UPDATE, ThreadZoneFeed } from '../packages/renderer/src/dreamweave/autoplay/threadZone.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const SWORD = 0x50000301;
const BOW = 0x50000302;
const ARROWS = 0x50000303;
const WAND = 0x50000304;
const HEAVY = 44, MISSILE = 47, WAR = 34;
/** A bow whose appraised MaximumVelocity gives exactly 60 m (getMaxMissileRange: v^2 x 0.10204). */
const BOW_V = Math.sqrt(588);

const skill = (id: number, name: string) => ({ id, name, training: 'trained' as const, base: 200, buffed: 200 });
/** The macro plans nothing without the era's spell table (vtMacro decide: no families, no fight): a minimal one. */
const SPELL_TABLE = {
  spells: new Map([
    [27, { name: 'Flame Bolt I', desc: '', category: 120, school: 1, bitfield: 0, power: 1, baseMana: 10 }],
    [6, { name: 'Heal Self I', desc: '', category: 900, school: 2, bitfield: 0x8 | 0x4, power: 1, baseMana: 10 }],
  ]),
};
const withSpellTable = (host: FakeHost): void => { (host as unknown as { spellTableData: () => unknown }).spellTableData = () => SPELL_TABLE; };

describe('engageRange (owner ruling 2026-12-01)', () => {
  it('melee 10 m; missile and magic 0.9 x the max range; unknown max range falls back to 10', () => {
    expect(MELEE_ENGAGE_M).toBe(10);
    expect(RANGED_ENGAGE_FRACTION).toBe(0.9);
    expect(engageRange('melee', null)).toBe(10);
    expect(engageRange('melee', 60)).toBe(10);
    expect(engageRange('missile', 60)).toBeCloseTo(54, 9);
    expect(engageRange('magic', 50)).toBeCloseTo(45, 9);
    expect(engageRange('missile', null)).toBe(10);
    expect(engageRange('magic', null)).toBe(10);
  });

  it('the style in use comes from what is wielded: a launcher shoots, a caster casts, anything else is melee', () => {
    expect(getMaxMissileRange(BOW_V)).toBeCloseTo(60, 9);
    const spells = [
      { name: 'Flame Bolt I', school: 'War', projectile: true, range: 50 },
      { name: 'Frost Bolt I', school: 'War', projectile: true, range: 40 },
      { name: 'Heal Other I', school: 'Life', range: 70 },
      { name: 'Nether Bolt I', school: 'Void', projectile: true, self: true, range: 90 },
    ];
    expect(attackSpellRangeM(spells)).toBe(50);
    expect(attackSpellRangeM([{ school: 'Life', range: 30 }])).toBeNull();
    const launcher = (g: number) => (g === BOW ? 60 : null);
    const bowWielded = [{ guid: BOW, itemType: 0x100, where: 'equipped', slot: 'MissileWeapon' }, { guid: ARROWS, itemType: 0x100, where: 'equipped', slot: 'MissileAmmo' }];
    expect(currentEngageRangeM({ items: bowWielded, launcherMaxRangeM: launcher, spells })).toBeCloseTo(54, 9);
    // Ammunition alone in its slot is no launcher.
    expect(currentEngageRangeM({ items: [bowWielded[1]], launcherMaxRangeM: launcher, spells })).toBe(10);
    expect(currentEngageRangeM({ items: [{ guid: WAND, itemType: 0x8000, where: 'equipped' }], launcherMaxRangeM: launcher, spells })).toBeCloseTo(45, 9);
    expect(currentEngageRangeM({ items: [{ guid: SWORD, itemType: 0x1, where: 'equipped' }], launcherMaxRangeM: launcher, spells })).toBe(10);
    // A bow in the pack is not in use.
    expect(currentEngageRangeM({ items: [{ guid: BOW, itemType: 0x100, where: 'main pack' }], launcherMaxRangeM: launcher, spells })).toBe(10);
    // A launcher whose range is unknown (not appraised): the fallback.
    expect(currentEngageRangeM({ items: bowWielded, launcherMaxRangeM: () => null, spells })).toBe(10);
  });

  it('the largest range the loadout can produce: each listed weapon by its own style', () => {
    const items = [
      { guid: SWORD, itemType: 0x1, where: 'main pack' }, { guid: BOW, itemType: 0x100, where: 'main pack' }, { guid: WAND, itemType: 0x8000, where: 'main pack' },
    ];
    const spells = [{ name: 'Flame Bolt I', school: 'War', projectile: true, range: 50 }];
    const launcher = (g: number) => (g === BOW ? 60 : null);
    expect(loadoutEngageMaxM({ ids: [SWORD], items, launcherMaxRangeM: launcher, spells })).toBe(10);
    expect(loadoutEngageMaxM({ ids: [SWORD, BOW], items, launcherMaxRangeM: launcher, spells })).toBeCloseTo(54, 9);
    expect(loadoutEngageMaxM({ ids: [SWORD, WAND], items, launcherMaxRangeM: launcher, spells })).toBeCloseTo(45, 9);
    expect(loadoutEngageMaxM({ ids: [], items, launcherMaxRangeM: launcher, spells })).toBe(10);
  });
});

describe('createEngageFilter', () => {
  it('in range, open line, no pet owner; unknown line is not engageable; answers cached 250 ms per guid', () => {
    let t = 0;
    let calls = 0;
    const lof = new Map<number, { blockedAt: number | null } | null>([[1, { blockedAt: null }], [2, { blockedAt: 3 }], [3, null], [4, { blockedAt: null }]]);
    const f = createEngageFilter({
      lineOfFire: (g) => { calls++; return lof.get(g) ?? null; }, petOwner: (g) => (g === 4 ? 0x5000 : 0), now: () => t, rangeM: () => 10,
    });
    expect(f({ guid: 1, dist: 9.9 })).toBe(true);
    expect(f({ guid: 1, dist: 10.1 })).toBe(false);
    expect(f({ guid: 2, dist: 5 })).toBe(false);
    expect(f({ guid: 3, dist: 5 })).toBe(false);
    expect(f({ guid: 4, dist: 5 })).toBe(false);
    const before = calls;
    lof.set(1, { blockedAt: 2 });
    t = 200;
    expect(f({ guid: 1, dist: 5 })).toBe(true); // cached
    expect(calls).toBe(before);
    t = 260;
    expect(f({ guid: 1, dist: 5 })).toBe(false);
  });
});

describe('buildAutoProfile', () => {
  const loadout = { items: [{ name: 'Yaoji', id: SWORD }], consumables: ['Healing Kit'], unexamined: [] };
  it('the [Default] macro with buffs and looting off, Monster Range 10 for a melee loadout, no navigation', () => {
    const p = buildAutoProfile(loadout);
    expect(p.name).toBe(AUTO_PROFILE_NAME);
    expect(p.macro).toBe(true);
    expect(p.modules).toEqual({ buffs: false, vitals: true, combat: true, looting: false, navigation: false, inventory: false, service: false });
    expect(p.settings?.EnableBuffing).toBe(false);
    expect(p.settings?.EnableLooting).toBe(false);
    expect(p.settings?.AttackDistance).toBe(10);
    expect(p.settings?.EnableNav).toBe(false);
    expect(p.routes).toEqual([]);
    expect(p.navRoute).toBeUndefined();
    expect(p.vtank?.items).toEqual(loadout.items);
    expect(p.vtank?.consumables).toEqual(['Healing Kit']);
    expect(p.vtank?.monsters.length).toBeGreaterThan(0);
  });

  it('Monster Range follows the largest engage range of a loadout with a launcher or a caster', () => {
    expect(buildAutoProfile(loadout, undefined, { maxEngageM: engageRange('missile', 60) }).settings?.AttackDistance).toBeCloseTo(54, 9);
    expect(buildAutoProfile(loadout, undefined, { maxEngageM: engageRange('magic', 50) }).settings?.AttackDistance).toBeCloseTo(45, 9);
    // Never below the melee range.
    expect(buildAutoProfile(loadout, undefined, { maxEngageM: 4 }).settings?.AttackDistance).toBe(10);
  });

  it('with a patrol route: navigation on, the route loaded', () => {
    const route: Route = { name: 'Patrol', mode: 'circular', points: ['42.1N, 33.6E', '42.2N, 33.6E'] };
    const p = buildAutoProfile(loadout, route);
    expect(p.modules.navigation).toBe(true);
    expect(p.settings?.EnableNav).toBe(true);
    expect(p.routes).toEqual([route]);
    expect(p.navRoute).toBe('Patrol');
  });
});

describe('engineReportCopy (the engine reports auto-play says)', () => {
  it('only the combat-idle report maps to a line; the engine\'s other reports (as RoutineEngine words them) are dropped', () => {
    expect(engineReportCopy('Combat: Drudge Skulker is within Monster Range, but the macro has nothing it can attack with (no weapon, attack spell or ammunition it can use), or its Monsters tab row has no attack column (A, R or S) on')).toBe('nothingToAttack');
    expect(engineReportCopy('You died: stopped "DreamWeave Auto"')).toBeNull();
    expect(engineReportCopy('Stopped "DreamWeave Auto": it hit an error (boom). Check the profile in the VirindiTank window, then start it again.')).toBeNull();
    expect(engineReportCopy('No Ust in your inventory: items marked for salvage are kept until you carry one.')).toBeNull();
    expect(engineReportCopy('Navigation: no walk reaches the points of "Patrol" (blocked)')).toBeNull();
  });
});

describe('isPlayerTakeover', () => {
  // Every listed source, classified: a new upstream source fails here until it is.
  const TABLE: Record<MovementEventSource, boolean> = {
    key_down: true, key_up: false, autorun: true, stop_moving: true, mouse_left: true, mouse_turn: false, mouse_look: false,
    agent_key_down: false, agent_key_up: false, mouse_stop_moving: true, ui_stop_moving: true, agent_stop_moving: false,
    synthetic_stop_moving: false, synthetic_key_down: false, synthetic_key_up: false, synthetic_autorun: false,
    mouse_button_down: true, mouse_button_up: false,
  };
  it('covers exactly the listed sources', () => {
    expect(Object.keys(TABLE).sort()).toEqual([...MOVEMENT_EVENT_SOURCES].sort());
  });
  it.each([...MOVEMENT_EVENT_SOURCES])('%s', (s) => {
    expect(isPlayerTakeover(s)).toBe(TABLE[s]);
  });
});

describe('Auto Fight on the real engine', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lof: Map<number, { dist: number; blockedAt: number | null } | null>;
  let owners: Map<number, number>;
  let said: string[];
  let zone: 'unknown' | 'outside' | 'inside';
  let rangeM: () => number;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lof = new Map();
    owners = new Map();
    said = [];
    zone = 'outside';
    withSpellTable(host);
    host.lineOfFire = (g) => (lof.has(g) ? lof.get(g)! : { dist: 0, blockedAt: null });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons'), skill(MISSILE, 'Missile Weapons')];
    rangeM = () => currentEngageRangeM({
      items: host.inv, launcherMaxRangeM: (g) => { const v = host.appraisalDatas.get(g)?.maxVelocity; return v === undefined ? null : getMaxMissileRange(v); }, spells: host.spells(),
    });
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const engage = () => createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: (g) => owners.get(g) ?? 0, now: () => host.now(), rangeM: () => rangeM() });
  const input = (): LoadoutInput => ({
    items: host.inv.map((i) => ({ guid: i.guid, name: i.name, ...(i.itemType !== undefined ? { itemType: i.itemType } : {}), ...(host.appraisalDatas.get(i.guid) ? { ints: host.appraisalDatas.get(i.guid)!.int } : {}) })),
    skills: api.skillList(),
  });
  const controller = (over: Partial<AutoPlayDeps> = {}) => new AutoPlayController({
    startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => zone, engage: engage(), say: (l) => { said.push(l); },
    ...over,
  });
  const melee = () => {
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
  };
  const bow = () => {
    host.inv = [
      { guid: BOW, name: 'Yew Longbow', where: 'equipped', type: 'Missile Weapon', slot: 'MissileWeapon', itemType: 0x100 },
      { guid: ARROWS, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', fits: 'MissileAmmo', stack: 500, itemType: 0x100 },
    ] as never;
    host.appraisalDatas.set(BOW, { int: { 48: MISSILE, 50: 1 }, float: {}, string: {}, bool: {}, did: {}, spells: [], maxVelocity: BOW_V });
    host.appraisalDatas.set(ARROWS, { int: { 50: 1, 44: 9, 45: 0x1 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(BOW, ARROWS);
  };
  const monster = (guid: number, y: number, over: Record<string, unknown> = {}) => host.add({ guid, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y, ...over });
  const attacked = (g: number) => host.sent.some((x) => x.startsWith(`attack ${g.toString(16)} `));

  it('melee: a monster at 9.5 m with an open line is attacked', async () => {
    melee();
    monster(0x80001001, 29.5);
    // A bow in the pack would make Monster Range 54: the filter's melee 10 m is what holds the line.
    const c = controller({ maxEngageM: () => 54 });
    await c.setFight(true);
    expect(c.state.fight).toBe(true);
    expect(api.routine.loadedProfile?.settings?.AttackDistance).toBe(54);
    await step(3000);
    expect(attacked(0x80001001), api.routine.history().join('\n')).toBe(true);
  });

  it('melee: a monster at 10.5 m is not attacked, though within Monster Range', async () => {
    melee();
    monster(0x80001002, 30.5);
    const c = controller({ maxEngageM: () => 54 });
    await c.setFight(true);
    await step(3000);
    expect(attacked(0x80001002)).toBe(false);
  });

  it('bow (max range 60): a monster at 50 m with an open line is attacked', async () => {
    bow();
    monster(0x80001003, 70);
    // Monster Range past the bow's engage range: the filter's 54 m is what holds the line.
    await controller({ maxEngageM: () => 70 }).setFight(true);
    await step(4000);
    expect(attacked(0x80001003), api.routine.history().join('\n')).toBe(true);
  });

  it('bow (max range 60): a monster at 56 m is not attacked, though within Monster Range', async () => {
    bow();
    monster(0x80001004, 76);
    await controller({ maxEngageM: () => 70 }).setFight(true);
    await step(4000);
    expect(attacked(0x80001004), api.routine.history().join('\n')).toBe(false);
  });

  it('a monster at 6 m behind a wall (blockedAt 3) is never attacked, and the character never walks toward it', async () => {
    melee();
    monster(0x80001005, 26);
    lof.set(0x80001005, { dist: 6, blockedAt: 3 });
    const c = controller();
    await c.setFight(true);
    const at = { x: host.me.x, y: host.me.y };
    await step(5000);
    expect(attacked(0x80001005)).toBe(false);
    expect({ x: host.me.x, y: host.me.y }).toEqual(at);
    expect(host.keys.has('KeyW')).toBe(false);
  });

  it('a monster refused by the filter is not "within Monster Range" either: no false nothing-to-attack-with warning', async () => {
    melee();
    monster(0x8000100a, 26);
    lof.set(0x8000100a, { dist: 6, blockedAt: 3 });
    const c = controller();
    await c.setFight(true);
    await step(NAV_IDLE_MS + 3000);
    c.tick({ teleporting: false });
    expect(said).toEqual([]);
    expect(api.routine.history().some((h) => /nothing it can attack with/.test(h))).toBe(false);
  });

  it('a caster with no attack spell and a monster in range: one nothing-to-attack line, not repeated; no other engine report is said', async () => {
    host.inv = [{ guid: WAND, name: 'Training Wand', where: 'equipped', type: 'Caster', slot: 'Held', itemType: 0x8000 }] as never;
    host.appraisalDatas.set(WAND, { int: { 45: 0x10 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(WAND);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(WAR, 'War Magic')];
    host.spells = () => [{ id: 6, name: 'Heal Self I', school: 'Life', level: 1, self: true }];
    monster(0x8000100b, 30);
    const c = controller();
    await c.setFight(true);
    expect(c.state.fight).toBe(true);
    for (let t = 0; t < 2 * (NAV_IDLE_MS + 3000); t += 500) { await step(500); c.tick({ teleporting: false }); }
    expect(host.sent.some((x) => x.startsWith('cast ') || x.startsWith('attack ')), host.sent.join(',')).toBe(false);
    expect(said, api.routine.history().join('\n')).toEqual([AUTO_COPY.nothingToAttack]);
  });

  it('an unknown line (lineOfFire null) is not attacked', async () => {
    melee();
    monster(0x80001006, 26);
    lof.set(0x80001006, null);
    await controller().setFight(true);
    await step(3000);
    expect(attacked(0x80001006)).toBe(false);
  });

  it('another player\'s pet (pet owner 0x5000) is not attacked', async () => {
    melee();
    monster(0x80001007, 26);
    owners.set(0x80001007, 0x5000);
    await controller().setFight(true);
    await step(3000);
    expect(attacked(0x80001007)).toBe(false);
  });

  it('a player is never attacked', async () => {
    melee();
    monster(0x50000999, 26, { objectDescFlags: 0x8 | 0x10, name: 'Some Player' });
    await controller().setFight(true);
    await step(3000);
    expect(attacked(0x50000999)).toBe(false);
  });

  it('a target whose line closes mid-fight is dropped within 1 s', async () => {
    melee();
    const g = 0x80001008;
    monster(g, 26);
    const times: number[] = [];
    const attack = host.attack;
    host.attack = (guid, p, h) => { if (guid === g) times.push(host.t); attack(guid, p, h); };
    await controller().setFight(true);
    // The server answers each swing: done, so the macro swings again.
    const fight = async (ms: number) => { for (let t = 0; t < ms; t += 100) { if (host.pending) { host.pending = false; api.pushAttackDone(); } await step(100); } };
    await fight(3000);
    expect(times.length, api.routine.history().join('\n')).toBeGreaterThan(1);
    const closed = host.t;
    lof.set(g, { dist: 6, blockedAt: 2 });
    await fight(4000);
    expect(times.filter((t) => t > closed + 1000), `${closed} ${api.routine.history().join('\n')}`).toEqual([]);
  });

  it('a 5 s fight moves only through the agent\'s own inputs, which never count as taking over', async () => {
    melee();
    monster(0x80001009, 27);
    const c = controller();
    const sources: MovementEventSource[] = [];
    const record = (s: MovementEventSource) => { sources.push(s); c.onMovementSource(s); };
    // main.ts's host: key -> simulateKeyDown(code, 'agent') (agent_key_*), stopMovingAction -> agent_stop_moving; press -> synthetic_*.
    const key = host.key;
    host.key = (code, down) => { record(down ? 'agent_key_down' : 'agent_key_up'); key(code, down); };
    (host as unknown as { stopMovingAction: () => void }).stopMovingAction = () => { record('agent_stop_moving'); };
    const press = host.press;
    host.press = (k) => { record('synthetic_key_down'); return press(k); };
    await c.setFight(true);
    await step(5000);
    expect(c.state.fight).toBe(true);
    expect(attacked(0x80001009)).toBe(true);
    c.stop('player');
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.every((s) => s.startsWith('agent_'))).toBe(true);
    expect(sources.some(isPlayerTakeover)).toBe(false);
    expect(host.pressed).toEqual([]);
  });
});

describe('AutoPlayController', () => {
  let host: FakeHost;
  let api: AgentApi;
  let said: string[];
  let zone: 'unknown' | 'outside' | 'inside';
  let runtimeStarts: number;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    said = [];
    zone = 'outside';
    runtimeStarts = 0;
    withSpellTable(host);
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons')];
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const swordInput = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
  const controller = (over: Partial<AutoPlayDeps> = {}) => new AutoPlayController({
    startRuntime: () => { runtimeStarts++; }, routine: () => api.routine, loadout: async () => swordInput(), threadState: () => zone,
    engage: () => true, say: (l) => { said.push(l); }, ...over,
  });
  const deferred = () => {
    let resolve!: (v: LoadoutInput) => void;
    const p = new Promise<LoadoutInput>((r) => { resolve = r; });
    return { p, resolve };
  };
  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };

  it('starts the runtime, runs the auto profile as the player, the filter installed', async () => {
    const changes: Array<{ fight: boolean; patrol: boolean }> = [];
    const c = controller();
    c.onChange = (s) => { changes.push(s); };
    await c.setFight(true);
    expect(runtimeStarts).toBe(1);
    expect(api.routine.loadedProfile?.name).toBe(AUTO_PROFILE_NAME);
    expect(api.routine.targetFilter).not.toBeNull();
    expect(c.state).toEqual({ fight: true, patrol: false });
    await c.setFight(false);
    expect(api.routine.loadedProfile).toBeNull();
    expect(api.routine.targetFilter).toBeNull();
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(changes).toEqual([{ fight: true, patrol: false }, { fight: false, patrol: false }]);
    // Turned off by the player: no line.
    expect(said).toEqual([]);
  });

  it('setFight(false) before the loadout resolves: the routine is never started', async () => {
    const d = deferred();
    const start = vi.spyOn(api.routine, 'start');
    const c = controller({ loadout: () => d.p });
    const on = c.setFight(true);
    await c.setFight(false);
    d.resolve(swordInput());
    await on;
    expect(start).not.toHaveBeenCalled();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([]);
  });

  it('a takeover during the gather: never started, one takeover line', async () => {
    const d = deferred();
    const start = vi.spyOn(api.routine, 'start');
    const c = controller({ loadout: () => d.p });
    const on = c.setFight(true);
    c.onMovementSource('key_down');
    d.resolve(swordInput());
    await on;
    expect(start).not.toHaveBeenCalled();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.takeover]);
  });

  it('a portal during the gather: never started, one teleport line once the arrival is outside', async () => {
    const d = deferred();
    const start = vi.spyOn(api.routine, 'start');
    const c = controller({ loadout: () => d.p });
    const on = c.setFight(true);
    c.tick({ teleporting: true });
    c.tick({ teleporting: true });
    d.resolve(swordInput());
    await on;
    expect(start).not.toHaveBeenCalled();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([]);
    c.onThreadState('outside');
    expect(said).toEqual([AUTO_COPY.teleport]);
  });

  it('Thread state unknown: refused (fail closed), the runtime not even started', async () => {
    zone = 'unknown';
    const start = vi.spyOn(api.routine, 'start');
    const c = controller();
    await c.setFight(true);
    expect(start).not.toHaveBeenCalled();
    expect(runtimeStarts).toBe(0);
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.zoneUnknown]);
  });

  it('inside a Thread: refused with the Thread line', async () => {
    zone = 'inside';
    const start = vi.spyOn(api.routine, 'start');
    const c = controller();
    await c.setFight(true);
    expect(start).not.toHaveBeenCalled();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.thread]);
  });

  it('entering a Thread during the gather: never started, one Thread line', async () => {
    const d = deferred();
    const start = vi.spyOn(api.routine, 'start');
    const c = controller({ loadout: () => d.p });
    const on = c.setFight(true);
    zone = 'inside';
    c.onThreadState('inside');
    d.resolve(swordInput());
    await on;
    expect(start).not.toHaveBeenCalled();
    expect(said).toEqual([AUTO_COPY.thread]);
  });

  it('running, then the server says inside a Thread: stopped, exactly one Thread line', async () => {
    const c = controller();
    await c.setFight(true);
    expect(api.routine.loadedProfile).not.toBeNull();
    zone = 'inside';
    c.onThreadState('inside');
    c.onThreadState('inside');
    expect(api.routine.loadedProfile).toBeNull();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.thread]);
  });

  it('nothing to fight with (no loadout items): refused with the no-weapon line', async () => {
    const start = vi.spyOn(api.routine, 'start');
    const c = controller({ loadout: async () => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: [] }) });
    expect(generateLoadout({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: [] }).items).toEqual([]);
    await c.setFight(true);
    expect(start).not.toHaveBeenCalled();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.noWeapon]);
  });

  it('the engine stops on death: off, one died line (the engine\'s own death report is not repeated)', async () => {
    const c = controller();
    await c.setFight(true);
    host.me.dead = true;
    await step(1000);
    c.tick({ teleporting: false });
    expect(api.routine.loadedProfile).toBeNull();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.died]);
  });

  it('an engine fault: off, one fault line; a logout: off, no line', async () => {
    const c = controller();
    await c.setFight(true);
    api.routine.stop('boom', 'fault');
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.fault]);
    await c.setFight(true);
    api.routine.loggedOut();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.fault]);
  });

  it('chains the lifecycle listener it found (telemetry keeps its events)', async () => {
    const seen: string[] = [];
    api.routine.onLifecycle = (e) => { seen.push(e.type); };
    const c = controller();
    await c.setFight(true);
    await c.setFight(false);
    expect(seen).toEqual(['start', 'stop']);
  });

  it('a takeover while running: off, one line; turning mouse and agent input never stop it', async () => {
    const c = controller();
    await c.setFight(true);
    c.onMovementSource('mouse_turn');
    c.onMovementSource('agent_key_down');
    c.onMovementSource('key_up');
    expect(c.state.fight).toBe(true);
    c.onMovementSource('autorun');
    c.onMovementSource('key_down');
    expect(c.state.fight).toBe(false);
    expect(api.routine.loadedProfile).toBeNull();
    expect(said).toEqual([AUTO_COPY.takeover]);
  });

  it('a portal while running: stopped on the rising edge only', async () => {
    const c = controller();
    c.tick({ teleporting: false });
    await c.setFight(true);
    c.tick({ teleporting: false });
    expect(c.state.fight).toBe(true);
    c.tick({ teleporting: true });
    expect(c.state.fight).toBe(false);
    // The line waits for the arrival's zone (Minor 2): outside, the portal line.
    expect(said).toEqual([]);
    c.onThreadState('unknown');
    expect(said).toEqual([]);
    c.onThreadState('outside');
    c.onThreadState('outside');
    expect(said).toEqual([AUTO_COPY.teleport]);
  });

  // Final review Minor 2: a portal into a Thread says the Thread line, not the portal line (design: one line saying why).
  describe('the portal line waits for the arrival\'s zone', () => {
    let clock: number;
    beforeEach(() => { clock = 1000; });
    const timed = (over: Partial<AutoPlayDeps> = {}) => controller({ now: () => clock, ...over });

    it('portal stop, then the inside update within the wait: only the Thread line', async () => {
      const c = timed();
      await c.setFight(true);
      c.tick({ teleporting: true });
      expect(c.state.fight).toBe(false);
      expect(said).toEqual([]);
      clock += PORTAL_LINE_WAIT_MS - 1;
      c.tick({ teleporting: true });
      c.onThreadState('inside');
      expect(said).toEqual([AUTO_COPY.thread]);
      clock += PORTAL_LINE_WAIT_MS;
      c.tick({ teleporting: false });
      expect(said).toEqual([AUTO_COPY.thread]);
    });

    it('the inside update first (a Thread stop), then the portal edge: only the Thread line', async () => {
      const c = timed();
      await c.setFight(true);
      c.onThreadState('inside');
      c.tick({ teleporting: true });
      clock += PORTAL_LINE_WAIT_MS;
      c.tick({ teleporting: false });
      c.onThreadState('outside');
      expect(said).toEqual([AUTO_COPY.thread]);
    });

    it('no update within the wait: the portal line at PORTAL_LINE_WAIT_MS; a late inside update says nothing more', async () => {
      const c = timed();
      await c.setFight(true);
      c.tick({ teleporting: true });
      clock += PORTAL_LINE_WAIT_MS - 1;
      c.tick({ teleporting: false });
      expect(said).toEqual([]);
      clock += 1;
      c.tick({ teleporting: false });
      expect(said).toEqual([AUTO_COPY.teleport]);
      c.onThreadState('inside');
      expect(said).toEqual([AUTO_COPY.teleport]);
    });

    it('a turn-on while the line waits says it first, then the zone refusal', async () => {
      const c = timed();
      await c.setFight(true);
      c.tick({ teleporting: true });
      zone = 'unknown';
      await c.setFight(true);
      expect(said).toEqual([AUTO_COPY.teleport, AUTO_COPY.zoneUnknown]);
      c.onThreadState('inside');
      expect(said).toEqual([AUTO_COPY.teleport, AUTO_COPY.zoneUnknown]);
    });

    it('the session ends while the line waits (a logout fade is a portal edge): nothing is said', async () => {
      const c = timed();
      await c.setFight(true);
      c.tick({ teleporting: true });
      c.sessionEnded();
      clock += PORTAL_LINE_WAIT_MS;
      c.tick({ teleporting: false });
      c.onThreadState('outside');
      expect(said).toEqual([]);
    });
  });

  // Final review Important 2: the zone said before a portal is stale until the arrival's update.
  it('every portal edge, on or off, calls teleported; with the real feed a turn-on before the arrival\'s update is refused as unknown', async () => {
    const feedSent: Uint8Array[] = [];
    const feed = new ThreadZoneFeed({ send: (b) => { feedSent.push(b); }, log: () => {} });
    const update = (flags: number) => {
      const b = new Uint8Array(8);
      new DataView(b.buffer).setUint32(0, 1, true);
      new DataView(b.buffer).setUint32(4, flags, true);
      return { type: 'message', data: { type: 'direct', opcode: AUTO_PLAY_ZONE_UPDATE, payload: b } };
    };
    let edges = 0;
    const start = vi.spyOn(api.routine, 'start');
    const c = controller({ threadState: () => feed.state, teleported: () => { edges++; feed.invalidate(); } });
    feed.onChange = (st) => c.onThreadState(st);
    feed.subscribeOnce();
    feed.onConnectionEvent(update(0));
    expect(feed.state).toBe('outside');
    // Off: the portal still invalidates.
    c.tick({ teleporting: false });
    c.tick({ teleporting: true });
    c.tick({ teleporting: true });
    expect(edges).toBe(1);
    expect(feed.state).toBe('unknown');
    await c.setFight(true);
    expect(start).not.toHaveBeenCalled();
    expect(c.state.fight).toBe(false);
    expect(said).toEqual([AUTO_COPY.zoneUnknown]);
    // The arrival's update: outside again, and Fight turns on. The subscription was kept (no second subscribe).
    c.tick({ teleporting: false });
    feed.onConnectionEvent(update(0));
    expect(feed.state).toBe('outside');
    expect(feedSent).toHaveLength(1);
    await c.setFight(true);
    expect(c.state.fight).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    // On: the next portal stops it and invalidates again.
    c.tick({ teleporting: true });
    expect(edges).toBe(2);
    expect(feed.state).toBe('unknown');
    expect(c.state.fight).toBe(false);
  });
});
