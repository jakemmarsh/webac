/**
 * PERF.routine-plan-per-frame (2026-12-08) — the routine engine's 'plan' part (VirindiTank's planners: VtMacro.decide and
 * the rest) averaged 48 ms a frame for a macro player on a Snapdragon X laptop on battery (first_minute 2026-12-08
 * 01:05Z, trace 57e170820aa5dd45; end of retail, ACE, indoors, a resumed session). These run the real AgentApi, VtMacro
 * and RoutineEngine over a host that builds its answers as the game's does (main.ts: every inventory row, every item's
 * examination with its public description copied over it, the known-spell rows from the era's spell table), with ~1,500
 * known spells, 150 carried items and 96 objects around.
 *
 * The causes found, each step (twice a second):
 *  - the host rebuilt every known spell's row from the spell table, and the agent worked out every cast chance again
 *    (knownSpellRows.ts KnownSpellRows, AgentApi.spellsWithChance; the macro's own list, VtMacro.spells);
 *  - the inventory was read ~25 times and item examinations ~3,600-4,700 times (AgentApi.readScope);
 *  - combat's bestSpell walked the whole book for every family of every monster (combatPlan.ts familySpells).
 * And the macro saw only the first 1,000 spells of the book (spells('', 1000)).
 *
 * PERF.routine-standby-upkeep (2026-12-08, first_minute 04:11Z, trace 753d5f1e3f40a13d: `upkeep` 11.2 ms a frame with
 * no macro running, GTX 1050 laptop): the stand-by upkeep's dead check built the whole observation of you (a pack
 * rebuild per side pack), and a paused run's nav watch did the same. Measured here with a full VirindiTank import.
 *
 * Shared code in every era: the cost runs over the end-of-retail, Dark Majesty (Classic Dereth 1.1) and AC1999 spell
 * tables where their DATs are present. `PLAN_COST_REPORT=1` prints the per-step numbers.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance as perfHooks } from 'node:perf_hooks';
import { ALL_MODULES_OFF, EquipMask, emptyVtankData, getPlayerFormula, importUsd, type RoutineProfile } from '../packages/shared/src/index.ts';
import { MACRO_DEFAULTS } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { VtMacro } from '../packages/renderer/src/agent/macro/vtMacro.ts';
import { KnownSpellRows, knownSpellRow, type KnownSpellTableRow } from '../packages/renderer/src/agent/knownSpellRows.ts';
import { withPublicDescription, type AgentAppraisal } from '../packages/renderer/src/agent/itemRecord.ts';
import { MagicController } from '../packages/renderer/src/controllers/MagicController.ts';
import { ROUTINE_PHASE } from '../packages/renderer/src/telemetry/MainThreadCost.ts';
import type { AgentItem } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, DAT_SETS_DIR, openDat } from './_harness/dat.js';

const realNow = perfHooks.now.bind(perfHooks);
const REPORT = !!process.env.PLAN_COST_REPORT;
const ASSERT = !process.env.PLAN_COST_NO_ASSERT;
/** `PLAN_COST_HOST_MEMO=0`: the host builds its spell rows on every call, as main.ts did (the before numbers). */
const HOST_MEMO = process.env.PLAN_COST_HOST_MEMO !== '0';

type Row = KnownSpellTableRow & { formula: number[]; formulaVersion: number };
type Table = { spells: Map<number, Row> };
type VtProfile = RoutineProfile & { vtank: NonNullable<RoutineProfile['vtank']>; settings: Record<string, string | number | boolean> };

const ERA_PORTALS = {
  'end of retail': DAT_PATHS.portal,
  'Dark Majesty': resolve(DAT_SETS_DIR, 'classic-dereth-1.1', 'client_portal.dat'),
  AC1999: resolve(DAT_SETS_DIR, 'ac1999-retail', 'portal.dat'),
} as const;
type Era = keyof typeof ERA_PORTALS;

async function loadTable(era: Era): Promise<Table> {
  const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
  const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
  const db = openDat(ERA_PORTALS[era]);
  if (era === 'AC1999') {
    const { ac1999PortalOverlay } = await import('../packages/dat-parser/src/era1999/Ac1999Overlay.js');
    db.setOverlay(ac1999PortalOverlay());
  }
  return new SpellTable(new DatReader(db.getFileData(0x0e00000e)!)) as unknown as Table;
}

/** EquipMask names of a mask, as main.ts's inventory rows spell them (every row, every call). */
const slotNames = (mask: number): string => Object.entries(EquipMask).filter(([, v]) => typeof v === 'number' && v && (v & (v - 1)) === 0 && (mask & v)).map(([k]) => k).join('+');

/**
 * A player with a high-level book, a pack and a crowd around, over a host that answers as main.ts's does. `memo`: the
 * host keeps its known-spell rows (KnownSpellRows, as main.ts now does) or builds them on every call (as it did).
 */
function prodLikePlayer(table: Table, opts: { memo: boolean }) {
  const host = new FakeHost();
  host.me.level = 200;
  host.me.health = { current: 400, max: 400 };
  host.me.stamina = { current: 400, max: 400 };
  host.me.mana = { current: 500, max: 500 };
  const all = [...table.spells].filter(([, s]) => s.school >= 1 && s.school <= 5 && s.power <= 400).map(([id]) => id);
  const stride = Math.max(1, Math.floor(all.length / 1500));
  const book = new MagicController();
  for (const id of all.filter((_, i) => i % stride === 0)) book.learnSpell({ id, name: table.spells.get(id)!.name, school: table.spells.get(id)!.school, level: 1 } as never);
  const skill = new Map<number, number>([[31, 400], [32, 400], [33, 400], [34, 400], [43, 400]]);
  const rows = new KnownSpellRows({ book: () => ({ version: book.version, spells: () => book.knownSpells }), table: () => table, skillLevel: (id) => skill.get(id) ?? 0 });
  host.spells = opts.memo ? () => rows.rows() : () => book.knownSpells.map((s) => knownSpellRow(s, table.spells.get(s.id), (id) => skill.get(id) ?? 0));
  const h = host as unknown as Record<string, unknown>;
  h.spellTableData = () => table;
  h.spellComponents = (id: number) => { const s = table.spells.get(id); return s ? getPlayerFormula(s.formula, s.formulaVersion, 'someaccount').map((c) => `Component ${c}`) : []; };
  const names: Record<number, string> = { 31: 'Creature Enchantment', 32: 'Item Enchantment', 33: 'Life Magic', 34: 'War Magic', 43: 'Void Magic' };
  h.skillList = () => [...skill].map(([id, v]) => ({ id, name: names[id], training: 'specialized', base: v, buffed: v })).concat([{ id: 6, name: 'Melee Defense', training: 'trained', base: 300, buffed: 300 }]);
  host.skill = (id: number) => (skill.has(id) ? { base: skill.get(id)!, buffed: skill.get(id)! } : null);
  // 150 carried items, 18 worn, each with an examination of ~40 ints.
  const carried = Array.from({ length: 150 }, (_, i) => ({
    guid: 0x70000000 + i, name: i === 0 ? 'Wand' : i === 1 ? 'Healing Kit' : `Item ${i}`, worn: i < 18,
    slot: i === 0 ? EquipMask.Held : 1 << (i % 20), itemType: i === 0 ? 0x8000 : i < 18 ? 0x2 : 0x80, stack: i === 1 ? 10 : 1,
  }));
  const records = new Map<number, AgentAppraisal>(carried.map((c) => [c.guid, { int: Object.fromEntries(Array.from({ length: 40 }, (_, k) => [k + 100, k])), float: { 5: 1 }, string: {}, bool: {}, did: {}, spells: [], spellIds: [], activeSpellIds: [] }]));
  host.inventory = (): AgentItem[] => carried.map((c) => ({
    guid: c.guid, name: c.name, where: c.worn ? 'equipped' : 'main pack', ...(c.worn ? { slot: slotNames(c.slot) || String(c.slot), mask: c.slot } : { fits: slotNames(c.slot) }),
    ...(c.stack > 1 ? { stack: c.stack } : {}), itemType: c.itemType, type: c.itemType === 0x8000 ? 'Caster' : 'Armor',
  }) as AgentItem);
  host.appraisalData = ((g: number) => {
    const rec = records.get(g);
    if (!rec) return null;
    const c = carried.find((x) => x.guid === g);
    return withPublicDescription(rec, c ? { itemType: c.itemType, stackSize: c.stack, ...(c.worn ? { currentWieldedLocation: c.slot } : {}) } : null);
  }) as never;
  // 96 objects: 25 monsters within 30 m, 15 corpses, 40 things on the ground, 16 people.
  let g = 0x80000000;
  const monsters: number[] = [];
  for (let i = 0; i < 25; i++) { monsters.push(g); host.add({ guid: g++, name: `Drudge ${i % 5}`, itemType: 0x10, objectDescFlags: 0x10, x: 80 + (i % 5) * 4, y: 30 + Math.floor(i / 5) * 6 }); }
  for (let i = 0; i < 15; i++) host.add({ guid: g++, name: `Corpse of Drudge ${i}`, itemType: 0x200, x: 60 + i, y: 10 });
  for (let i = 0; i < 40; i++) host.add({ guid: g++, name: `Pyreal Scarab ${i}`, itemType: 0x2, x: 50 + i, y: 50 });
  for (let i = 0; i < 16; i++) host.add({ guid: g++, name: `Townsperson ${i}`, itemType: 0x10, x: 20 + i, y: 70 });
  // Your enchantments: the strongest known buff of each family, up for a while.
  const best = new Map<number, number>();
  for (const s of book.knownSpells) {
    const r = table.spells.get(s.id)!;
    if (!(r.bitfield & 0x4) || !((r.duration ?? 0) > 0)) continue;
    const had = best.get(r.category);
    if (had === undefined || table.spells.get(had)!.power < r.power) best.set(r.category, s.id);
  }
  host.buffs = [...best.values()].map((id) => ({ spellId: id, name: table.spells.get(id)!.name, remaining: 3000, beneficial: true }));
  const data = emptyVtankData();
  data.monsters[0].on = ['I', 'A'];
  data.items = [{ name: 'Wand' }];
  data.consumables = ['Healing Kit'];
  const profile = {
    name: 'VT', modules: { ...ALL_MODULES_OFF, buffs: true, vitals: true, combat: true, looting: true, navigation: true, inventory: true },
    initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
    settings: { EnableBuffing: true, AttackDistance: 30 }, vtank: data,
  } as VtProfile;
  // The host reads the planners make, counted.
  const calls = new Map<string, number>();
  for (const k of ['inventory', 'appraisalData', 'spells', 'activeSpells'] as const) {
    const f = h[k] as (...a: unknown[]) => unknown;
    h[k] = (...a: unknown[]) => { calls.set(k, (calls.get(k) ?? 0) + 1); return f(...a); };
  }
  return { host, book, skill, rows, carried, monsters, profile, calls };
}
type Player = ReturnType<typeof prodLikePlayer>;

/**
 * PERF.routine-standby-upkeep — a full VirindiTank import as a player keeps it selected in the window: hunter.usd's
 * tabs grown to a hunting profile's size (81 monster rows naming their weapons by object id, as a .usd made on another
 * character does; 31 Items-tab rows, 21 consumables, 60 extra buffs), every setting written out, a meta of 20 states ×
 * 15 rules, 400 loot rules and a 300-point route.
 */
function vtankImport(): VtProfile {
  const base = { name: 'Hunter', modules: { ...ALL_MODULES_OFF, buffs: true, vitals: true, combat: true, looting: true, navigation: true, inventory: true }, initialState: 'Default', states: [], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once', settings: {} } as unknown as RoutineProfile;
  const imp = importUsd(base, readFileSync(resolve(__dirname, 'fixtures/vtank/hunter.usd'), 'latin1')).value as VtProfile;
  const v = imp.vtank;
  for (let i = 0; i < 80; i++) v.monsters.push({ ...v.monsters[0], name: `Monster ${i}`, weapon: null, offhand: null, vt: { weapon: 0x7f000000 + i } });
  for (let i = 0; i < 30; i++) v.items.push({ name: `Buff Item ${i}` });
  for (let i = 0; i < 20; i++) v.consumables.push(`Mana Stone ${i}`);
  for (let i = 0; i < 60; i++) v.extraBuffs.push(`Extra Buff ${i}`);
  imp.settings = { ...MACRO_DEFAULTS, ...imp.settings };
  imp.states = Array.from({ length: 20 }, (_, s) => ({ name: s ? `S${s}` : 'Default', rules: Array.from({ length: 15 }, (_, r) => ({ when: [{ kind: 'all', conditions: [{ kind: 'always' }, { kind: 'not', condition: { kind: 'inventory', names: [`X${r}`], count: 2 } }] }], do: [{ kind: 'chat', text: `/vt opt set x ${r}` }] })) })) as never;
  imp.loot = Array.from({ length: 400 }, (_, i) => ({ action: 'keep', match: { name: `Thing ${i}` } })) as never;
  imp.routes = [{ name: 'Loop', mode: 'circular', points: Array.from({ length: 300 }, (_, i) => `${(i / 10).toFixed(1)}N, 33.6E`) }];
  return imp;
}


type Scenario = 'fight' | 'idle' | 'buff due, never lands' | 'component test on' | 'a scarab out' | 'a scarab out, looked for each step';
function setScenario(pl: Player, vt: VtMacro, sc: Scenario, scarab = 5): { combat: boolean; buffing: boolean; idle: boolean } {
  if (sc === 'idle') for (const g of pl.monsters) pl.host.objs.delete(g);
  if (sc === 'buff due, never lands') pl.host.buffs = [];
  if (sc === 'component test on') { vt.componentsRequired = true; pl.profile.vtank.excludedScarabs = ['Component 1']; }
  // In magic mode, every component but the best castable level's `scarab`: the weaker spell in its place is looked for (VtMacro.lookForFallback),
  // said once, or (the worst case) found and never taken as said.
  if (sc.startsWith('a scarab out')) {
    vt.componentsRequired = true;
    pl.host.me.combatMode = 'magic';
const comps = Array.from({ length: 200 }, (_, i) => i + 1).filter((c) => c !== scarab).map((c) => ({ guid: 0x81000000 + c, name: `Component ${c}`, where: 'main pack', stack: 500, itemType: 0x1000 }) as unknown as AgentItem);
    const pack = pl.host.inventory;
    pl.host.inventory = () => [...pack(), ...comps];
    const told = new Set<string>();
    vt.fallbackTold = (k) => told.has(k);
    vt.onFallback = (f) => { fallbacks.push(f.doing); if (sc === 'a scarab out') for (const m of f.missing) told.add(m.name.toLowerCase()); };
  }
  return { combat: true, buffing: true, idle: sc === 'idle' };
}

/** What the macro said it does in place of a spell it can't pay for, in the scenario running. */
let fallbacks: string[] = [];

/** Steps of the macro half a second apart (its cadence): ms per step and the host reads per step. */
async function stepCost(pl: Player, vt: VtMacro, ctx: { combat: boolean; buffing: boolean; idle: boolean }, n: number) {
  const ms: number[] = [];
  const labels: string[] = [];
  const before = new Map(pl.calls);
  for (let i = 0; i < n; i++) {
    pl.host.t += 500;
    vi.advanceTimersByTime(500);
    const t0 = realNow();
    const step = vt.decide(pl.profile, pl.profile.settings, ctx);
    ms.push(realNow() - t0);
    labels.push(step?.label ?? 'nothing');
    await vi.advanceTimersByTimeAsync(0);
  }
  const per = (k: string): number => ((pl.calls.get(k) ?? 0) - (before.get(k) ?? 0)) / n;
  return { mean: ms.reduce((s, x) => s + x, 0) / n, max: Math.max(...ms), labels, inventory: per('inventory'), appraisals: per('appraisalData') };
}

const anyEra = Object.values(ERA_PORTALS).some((p) => existsSync(p));
describe.skipIf(!anyEra)('a VirindiTank step\'s planning cost (needs DAT files)', () => {
  const tables = new Map<Era, Table>();
  beforeAll(async () => {
    for (const era of Object.keys(ERA_PORTALS) as Era[]) if (existsSync(ERA_PORTALS[era])) tables.set(era, await loadTable(era));
  });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const SCENARIOS: Scenario[] = ['fight', 'idle', 'buff due, never lands', 'component test on', 'a scarab out', 'a scarab out, looked for each step'];

  it('each step reads the pack once, each examination once, and the book\'s rows are built once', async () => {
    const report: string[] = [];
    for (const [era, table] of tables) {
      for (const sc of SCENARIOS) {
        const pl = prodLikePlayer(table, { memo: HOST_MEMO });
        const api = new AgentApi(pl.host);
        const vt = new VtMacro(api, () => pl.host.t);
        fallbacks = [];
        const ctx = setScenario(pl, vt, sc, era === 'AC1999' ? 6 : 5);
        // The first step after a login or a resume: nothing cached yet (the families, the rows, the cast chances).
        pl.host.t += 500;
        const coldT0 = realNow();
        vt.decide(pl.profile, pl.profile.settings, ctx);
        const cold = realNow() - coldT0;
        await stepCost(pl, vt, ctx, 4);
        const r = await stepCost(pl, vt, ctx, 30);
        report.push(`${era.padEnd(14)} ${sc.padEnd(22)} book ${pl.book.knownSpells.length}  first step ${cold.toFixed(1)} ms  then mean ${r.mean.toFixed(2)} ms, max ${r.max.toFixed(2)}  inventory ${r.inventory.toFixed(1)}/step  examinations ${r.appraisals.toFixed(0)}/step  ${fallbacks.length ? `[${fallbacks.length}: ${fallbacks[0]}] ` : ''}${[...new Set(r.labels)].slice(0, 2).join(' | ')}`);
        if (!ASSERT) continue;
        if (sc === 'a scarab out') expect(fallbacks, era).toHaveLength(1);
        if (sc === 'a scarab out, looked for each step') expect(fallbacks.length, era).toBeGreaterThan(30);
        // Before: ~25-33 inventory reads and ~3,600-4,700 examinations a step (every row of every read).
        expect(r.inventory, `${era} ${sc}`).toBeLessThanOrEqual(2);
        expect(r.appraisals, `${era} ${sc}`).toBeLessThanOrEqual((pl.carried.length + (sc.startsWith('a scarab out') ? 199 : 0)) * 2);
        // The book didn't change: its rows were built once for the whole run.
        expect(pl.rows.builds, `${era} ${sc}`).toBe(1);
        // A generous ceiling (an M-series Mac measures 0.5-2 ms after, 4-8 ms before): a return to per-read rebuilds shows.
        expect(r.mean, `${era} ${sc}`).toBeLessThan(25);
      }
    }
    if (REPORT) process.stderr.write(`\n${report.join('\n')}\n`);
  }, 120_000);

  it('the routine engine\'s plan time per tick (the telemetry\'s routinePhaseMs.plan) through a fight', async () => {
    const report: string[] = [];
    for (const [era, table] of tables) {
      const pl = prodLikePlayer(table, { memo: HOST_MEMO });
      const api = new AgentApi(pl.host);
      // A server that answers every cast, so each step ends and the macro steps again.
      const cast = pl.host.cast;
      pl.host.cast = (sid, t) => { const r = cast(sid, t); const s = table.spells.get(sid); if (s) api.pushChat(`You cast ${s.name} on ${t === null ? 'yourself' : pl.host.objs.get(t)?.name ?? '?'}`, 7); return r; };
      // The engine times its parts on the page's clock; fake timers stop performance.now, so the real one.
      api.routine.tickClock = realNow;
      api.routine.start(pl.profile);
      let plan = 0, all = 0;
      const ticks = 200;
      for (let i = 0; i < ticks; i++) {
        pl.host.t += 100;
        vi.advanceTimersByTime(100);
        api.tick();
        plan += api.routine.tickMs[ROUTINE_PHASE.plan];
        for (const v of api.routine.tickMs) all += v;
        await vi.advanceTimersByTimeAsync(0);
      }
      api.routine.stop();
      report.push(`${era.padEnd(14)} routine ${(all / ticks).toFixed(2)} ms/tick, plan ${(plan / ticks).toFixed(2)} ms/tick over ${ticks} ticks (20 s)`);
      if (ASSERT) expect(plan / ticks, era).toBeLessThan(10);
    }
    if (REPORT) process.stderr.write(`\n${report.join('\n')}\n`);
  }, 120_000);

  it('the stand-by upkeep (Run Macro off) and a paused run cost one pack read a step, with a full VirindiTank import', async () => {
    const report: string[] = [];
    for (const [era, table] of tables) {
      const pl = prodLikePlayer(table, { memo: true });
      // The main pack and seven side packs (main.ts's packs(): Autocram's view, which the observation of you names).
      (pl.host as unknown as Record<string, unknown>).packs = () => [{ slot: 0, guid: pl.host.me.guid, capacity: 102, count: 60 }, ...Array.from({ length: 7 }, (_, i) => ({ slot: i + 1, guid: pl.carried[140 + i].guid, capacity: 24, count: 10 }))];
      // No agent attached (Claude off, no relay): the API's idle tick, as for every player who only uses the plugins.
      (pl.host as unknown as Record<string, unknown>).agentAttached = () => false;
      // The worn items' examinations every 90 s (manaStep) are answered, as the server does.
      for (const c of pl.carried) pl.host.appraisals.set(c.guid, c.name);
      const api = new AgentApi(pl.host);
      api.routine.tickClock = realNow;
      // The VirindiTank window's answer (VTankWindow.standbyProfile): the selected profile of the character in the world.
      const doc = { profiles: [vtankImport()] };
      api.routine.standby = () => (api.characterName() ? doc.profiles.find((p) => p.name === 'Hunter') ?? null : null);
      const ticks = 200; // 20 s at the agent tick's 100 ms: 40 steps
      const steps = (ticks * 100) / 500;
      const measure = async (): Promise<{ perStep: number; perTick: number; maxTick: number; reads: number }> => {
        const before = pl.calls.get('inventory') ?? 0;
        let sum = 0, max = 0;
        for (let i = 0; i < ticks; i++) {
          pl.host.t += 100;
          vi.advanceTimersByTime(100);
          api.tick();
          let tick = 0;
          for (const v of api.routine.tickMs) tick += v;
          sum += tick;
          max = Math.max(max, tick);
          await vi.advanceTimersByTimeAsync(0);
        }
        return { perStep: sum / steps, perTick: sum / ticks, maxTick: max, reads: ((pl.calls.get('inventory') ?? 0) - before) / steps };
      };
      const off = await measure();
      api.routine.start(doc.profiles[0]);
      api.routine.pause();
      const paused = await measure();
      api.routine.stop();
      const line = (r: typeof off) => `${r.perStep.toFixed(2)} ms/step (${r.perTick.toFixed(2)} ms/tick, worst tick ${r.maxTick.toFixed(2)}), host pack reads ${r.reads.toFixed(1)}/step`;
      report.push(`${era.padEnd(14)} stand-by ${line(off)}\n${''.padEnd(14)} paused   ${line(paused)}`);
      if (!ASSERT) continue;
      // Before: 1 + 8 host pack reads a step (the dead check's whole observation: trade notes and each side pack's name)
      // plus the monsters' weapon names, each a copy of the pack: ~5 ms a step on an M-series Mac.
      expect(off.reads, era).toBeLessThanOrEqual(1);
      expect(paused.reads, era).toBeLessThanOrEqual(1);
      expect(off.perStep, era).toBeLessThan(3);
      expect(paused.perStep, era).toBeLessThan(3);
    }
    if (REPORT) process.stderr.write(`\n${report.join('\n')}\n`);
  }, 120_000);

  it('decides the same with the shared reads and kept rows as with every read fresh, through a fight\'s changes', async () => {
    for (const [era, table] of tables) {
      const run = (fast: boolean): string[] => {
        const pl = prodLikePlayer(table, { memo: fast });
        const api = new AgentApi(pl.host);
        if (!fast) (api as unknown as { readScope: <T>(f: () => T) => T }).readScope = (f) => f();
        const vt = new VtMacro(api, () => pl.host.t);
        const ctx = { combat: true, buffing: true, idle: false };
        const out: string[] = [];
        const step = (): void => { pl.host.t += 500; vi.advanceTimersByTime(500); out.push(vt.decide(pl.profile, pl.profile.settings, ctx)?.label ?? 'nothing'); };
        for (let i = 0; i < 3; i++) step();
        // The fight ends: the monsters are gone.
        for (const g of pl.monsters) pl.host.objs.delete(g);
        step(); step();
        // A buff runs out.
        pl.host.buffs = pl.host.buffs.slice(1);
        step(); step();
        // You're hurt.
        pl.host.me.health.current = 80;
        step(); step();
        pl.host.me.health.current = 400;
        // A monster comes back while two schools drop (a debuff on you): lower levels become the best castable.
        pl.host.add({ guid: 0x80009999, name: 'Drudge Raider', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 32 });
        pl.skill.set(34, 120); pl.skill.set(31, 120);
        step(); step();
        return out;
      };
      const fresh = run(false);
      const fast = run(true);
      expect(fast, era).toEqual(fresh);
      // The script went through different decisions (not a run of "nothing").
      expect(new Set(fresh).size, era).toBeGreaterThan(2);
    }
  }, 120_000);

  it('nothing goes stale between steps: a buff running out, a vital dropping, a monster arriving, a spell learned, a skill raised', () => {
    const table = tables.get('end of retail') ?? [...tables.values()][0];
    const pl = prodLikePlayer(table, { memo: true });
    for (const g of pl.monsters) pl.host.objs.delete(g);
    pl.host.me.combatMode = 'magic';
    const api = new AgentApi(pl.host);
    const vt = new VtMacro(api, () => pl.host.t);
    const step = (idle = false): string => { pl.host.t += 500; vi.advanceTimersByTime(500); return vt.decide(pl.profile, pl.profile.settings, { combat: true, buffing: true, idle })?.label ?? 'nothing'; };
    const quiet = step();
    expect(quiet).not.toMatch(/^(buff|recharge|combat): /);
    // A buff running out: due at the very next step.
    const was = pl.host.buffs;
    pl.host.buffs = was.slice(1);
    expect(step()).toMatch(/^buff: /);
    pl.host.buffs = was;
    expect(step()).toBe(quiet);
    // A vital dropping: recharged at the next step.
    pl.host.me.health.current = 60;
    expect(step()).toMatch(/^recharge: health/);
    pl.host.me.health.current = 400;
    // A monster arriving: fought at the next step.
    pl.host.add({ guid: 0x80009999, name: 'Drudge Raider', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 32 });
    expect(step()).toMatch(/^combat: /);
    pl.host.objs.delete(0x80009999);
    // A spell learned between steps: in the planners' list at the next step (its row built then, once).
    const builds = pl.rows.builds;
    const known = new Set(pl.book.knownSpells.map((s) => s.id));
    const newId = [...table.spells].find(([id, s]) => !known.has(id) && s.school === 1 && s.power <= 400)![0];
    pl.book.learnSpell({ id: newId, name: table.spells.get(newId)!.name, school: 1, level: 1 } as never);
    step();
    expect(pl.rows.builds).toBe(builds + 1);
    expect(api.knownSpellsAll().some((s) => s.id === newId)).toBe(true);
    // A skill raised: its cast chances follow at once.
    const war = api.knownSpellsAll().find((s) => s.school === 'War' && (s.power ?? 0) >= 300)!;
    pl.skill.set(34, 200);
    const low = api.knownSpellsAll().find((s) => s.id === war.id)!.castChance!;
    pl.skill.set(34, 400);
    const high = api.knownSpellsAll().find((s) => s.id === war.id)!.castChance!;
    expect(high).toBeGreaterThan(low);
  }, 60_000);

  it('the macro plans with the whole book: a bolt past the first 1,000 spells known is cast', async () => {
    const table = tables.get('end of retail') ?? [...tables.values()][0];
    const host = new FakeHost();
    host.me.level = 200;
    const bolt = [...table.spells].find(([, s]) => s.school === 1 && / Bolt I$/.test(s.name))![0];
    // 1,100 known creature and life spells first and the bolt last (a book's order is the server's).
    const filler = [...table.spells].filter(([, s]) => (s.school === 4 || s.school === 2) && s.power <= 400).slice(0, 1100).map(([id]) => id);
    const book = [...filler, bolt].map((id) => ({ id, name: table.spells.get(id)!.name, school: table.spells.get(id)!.school, level: 1 }));
    expect(book.length).toBeGreaterThan(1000);
    const rows = new KnownSpellRows({ book: () => ({ version: 1, spells: () => book }), table: () => table, skillLevel: () => 300 });
    host.spells = () => rows.rows();
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => table;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: 34, name: 'War Magic', training: 'specialized', base: 300, buffed: 300 }, { id: 31, name: 'Creature Enchantment', training: 'trained', base: 300, buffed: 300 }, { id: 33, name: 'Life Magic', training: 'trained', base: 300, buffed: 300 }];
    host.skills.set(34, { base: 300, buffed: 300 });
    host.me.combatMode = 'magic';
    host.inv = [{ guid: 0x70000001, name: 'Wand', where: 'equipped', itemType: 0x8000 }] as never;
    host.add({ guid: 0x80005001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 35 });
    const data = emptyVtankData();
    data.monsters[0].on = ['A'];
    const p = { name: 'VT', modules: { ...ALL_MODULES_OFF, combat: true }, initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once', settings: { AttackDistance: 30, EnableBuffing: false }, vtank: data } as VtProfile;
    const vt = new VtMacro(new AgentApi(host), () => host.t);
    host.t += 500;
    // The first fight step waits for the era's monster table.
    expect(vt.decide(p, p.settings, { combat: true, buffing: false, idle: false })?.label).toBe('combat: reading the monster table');
    await vi.advanceTimersByTimeAsync(0);
    host.t += 500;
    const step = vt.decide(p, p.settings, { combat: true, buffing: false, idle: false });
    // Before 2026-12-08 the planners saw spells('', 1000): no bolt known, nothing to cast it with.
    expect(step?.label).toBe('combat: bolt at Drudge Skulker');
    void step!.run();
    await vi.advanceTimersByTimeAsync(100);
    expect(host.sent).toContain(`cast ${bolt} 80005001`);
  }, 60_000);
});

describe('the known-spell rows (knownSpellRows.ts): kept until the book, the table or a magic skill changes', () => {
  const row = (over: Partial<Row> = {}): Row => ({
    name: 'Flame Bolt II', desc: 'Shoots a bolt of flame.', school: 1, category: 0x2c, bitfield: 0x1, power: 50, duration: -1,
    nonComponentTargetType: 0x10, metaSpellType: 2, baseRangeMod: 0.25, baseRangeConstant: 5, formula: [], formulaVersion: 1, ...over,
  });
  const table = (): Table => ({ spells: new Map<number, Row>([
    [28, row()],
    [1, row({ name: 'Strength Self I', desc: 'Increases the caster\'s Strength by 10 points.', school: 4, category: 1, bitfield: 0x4 | 0x8, power: 1, duration: 1800, metaSpellType: 1, baseRangeMod: 0, baseRangeConstant: 0 })],
    [245, row({ name: 'Invulnerability Self I', desc: 'Increases the caster\'s Melee Defense skill by 10 points.', school: 4, category: 0x1b, bitfield: 0x4 | 0x8, power: 1, duration: 1800, metaSpellType: 1, baseRangeMod: 0, baseRangeConstant: 0 })],
  ]) });

  it('a row says what the host said before: self, buff, family, power, duration, target type, skill, missile, range', () => {
    const t = table();
    expect(knownSpellRow({ id: 28, name: 'Flame Bolt II', school: 1, level: 2 }, t.spells.get(28), () => 200))
      .toEqual({ id: 28, name: 'Flame Bolt II', school: 'War', level: 2, category: 0x2c, power: 50, duration: -1, targetType: 0x10, projectile: true, range: 55 });
    expect(knownSpellRow({ id: 245, name: 'Invulnerability Self I', school: 4, level: 1 }, t.spells.get(245), () => 200))
      .toEqual({ id: 245, name: 'Invulnerability Self I', school: 'Creature', level: 1, self: true, buff: true, category: 0x1b, power: 1, duration: 1800, targetType: 0x10, skill: { name: 'Melee Defense', raises: true } });
    // No table row (the table not loaded yet): the spellbook's own fields only.
    expect(knownSpellRow({ id: 9, name: 'Mystery', school: 2, level: 1 }, undefined, () => 0)).toEqual({ id: 9, name: 'Mystery', school: 'Life', level: 1 });
  });

  it('the same frozen array while nothing changed; rebuilt for a learned or forgotten spell, a new table, a skill\'s ranks', () => {
    const book = new MagicController();
    book.replaceSpellbook([{ id: 28, name: 'Flame Bolt II', school: 1, level: 2 }] as never);
    let t: Table | null = null;
    let war = 200;
    const rows = new KnownSpellRows({ book: () => ({ version: book.version, spells: () => book.knownSpells }), table: () => t, skillLevel: (id) => (id === 0x22 ? war : 50) });
    const a = rows.rows();
    // Before the table loads: the book's own fields.
    expect(a).toEqual([{ id: 28, name: 'Flame Bolt II', school: 'War', level: 2 }]);
    expect(rows.rows()).toBe(a);
    expect(Object.isFrozen(a) && Object.isFrozen(a[0])).toBe(true);
    t = table();
    const b = rows.rows();
    expect(b).not.toBe(a);
    expect(b[0].range).toBe(55);
    expect(rows.rows()).toBe(b);
    war = 260;
    expect(rows.rows()[0].range).toBe(70);
    book.learnSpell({ id: 1, name: 'Strength Self I', school: 4, level: 1 } as never);
    expect(rows.rows().map((s) => s.id)).toEqual([28, 1]);
    book.forgetSpell(28);
    expect(rows.rows().map((s) => s.id)).toEqual([1]);
    expect(rows.builds).toBe(5);
    // Nothing changed since: no rebuild.
    rows.rows();
    expect(rows.builds).toBe(5);
  });

  it('MagicController.version changes with every change to the book, and only then', () => {
    const m = new MagicController();
    const v0 = m.version;
    expect(m.learnSpell({ id: 1, name: 'A', school: 1, level: 1 } as never)).toBe(true);
    const v1 = m.version;
    expect(v1).not.toBe(v0);
    expect(m.learnSpell({ id: 1, name: 'A', school: 1, level: 1 } as never)).toBe(false);
    expect(m.version).toBe(v1);
    expect(m.forgetSpell(99)).toBe(false);
    expect(m.version).toBe(v1);
    expect(m.forgetSpell(1)).toBe(true);
    const v2 = m.version;
    expect(v2).not.toBe(v1);
    m.replaceSpellbook([{ id: 2, name: 'B', school: 1, level: 1 }] as never);
    const v3 = m.version;
    expect(v3).not.toBe(v2);
    m.clear();
    expect(m.version).not.toBe(v3);
  });
});

describe('AgentApi.readScope: one planner step\'s reads shared, never past it', () => {
  it('within a scope the pack is read once (each read its own copy); after it every read is fresh', () => {
    const host = new FakeHost();
    host.inv = [{ guid: 1, name: 'Healing Kit', where: 'main pack', stack: 3 }] as never;
    let reads = 0;
    const inv = host.inventory;
    host.inventory = () => { reads++; return inv(); };
    const api = new AgentApi(host);
    api.readScope(() => {
      const a = api.inventory();
      const b = api.inventory();
      expect(b).toEqual(a);
      expect(b).not.toBe(a);
      // A reader that changes its copy changes nobody else's.
      a.length = 0;
      expect(api.inventory()).toHaveLength(1);
      // Nested: the same scope.
      api.readScope(() => api.inventory());
    });
    expect(reads).toBe(1);
    // The scope is over: the next read sees what the host has now.
    host.inv = [...host.inv, { guid: 2, name: 'Mana Potion', where: 'main pack' }] as never;
    expect(api.inventory().map((i) => i.name)).toEqual(['Healing Kit', 'Mana Potion']);
    expect(reads).toBe(2);
  });

  it('a scope that throws still ends (the next read is fresh)', () => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    expect(() => api.readScope(() => { api.inventory(); throw new Error('boom'); })).toThrow('boom');
    host.inv = [{ guid: 5, name: 'Wand', where: 'equipped' }] as never;
    expect(api.inventory().map((i) => i.guid)).toEqual([5]);
  });

  it('your enchantments: read once in a scope, fresh after it (a buff running out is seen at the next step)', () => {
    const host = new FakeHost();
    let reads = 0;
    host.buffs = [{ spellId: 1, name: 'Strength Self I', remaining: 100 }];
    const active = host.activeSpells;
    host.activeSpells = () => { reads++; return active(); };
    const api = new AgentApi(host);
    api.readScope(() => { api.activeSpellsNow(); api.activeSpellsNow(); });
    expect(reads).toBe(1);
    host.buffs = [];
    expect(api.activeSpellsNow()).toEqual([]);
  });
});

describe('remembered places are written behind (the agent tick, PERF.routine-plan-per-frame)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('NPCs walking about write the places at most every PLACES_SAVE_MS, and the last positions are written', () => {
    const store = new Map<string, string>();
    let writes = 0;
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { if (k.startsWith('acAgent.places.')) writes++; store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } });
    const host = new FakeHost();
    const npcs = Array.from({ length: 12 }, (_, i) => host.add({ guid: 0x80000a00 + i, name: `Townsperson ${i}`, itemType: 0x10, x: 60 + i, y: 60 }));
    const api = new AgentApi(host);
    const tick = (): void => { host.t += 100; vi.advanceTimersByTime(100); api.tick(); };
    tick();
    // Ten seconds of townspeople walking 1.5 m a tick: before, one write of every place each tick (100).
    for (let i = 0; i < 100; i++) { for (const n of npcs) n.y += 1.5; tick(); }
    expect(writes).toBeGreaterThan(0);
    expect(writes).toBeLessThanOrEqual(Math.ceil(10_000 / AgentApi.PLACES_SAVE_MS) + 1);
    // They stop: within PLACES_SAVE_MS the stored places are where they stopped.
    for (let i = 0; i < AgentApi.PLACES_SAVE_MS / 100 + 1; i++) tick();
    const saved = new Map<number, { y: number }>(JSON.parse(store.get(`acAgent.places.${host.me.name}`)!));
    expect(saved.get(npcs[0].guid)?.y).toBeCloseTo(npcs[0].y, 5);
  });
});

describe('PERF.routine-standby-upkeep: the stand-by upkeep (Run Macro off) and a paused run read only what they use, and nothing goes stale', () => {
  let host: FakeHost;
  let api: AgentApi;
  let reads: number;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    (host as unknown as Record<string, unknown>).spellTableData = () => ({ spells: new Map() });
    // No agent attached, as for every player who only uses the plugins (one attached adds a supplies look every 3 s).
    (host as unknown as Record<string, unknown>).agentAttached = () => false;
    reads = 0;
    const inv = host.inventory;
    host.inventory = () => { reads++; return inv(); };
    api = new AgentApi(host);
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });
  const data = (i: Record<number, number>) => ({ int: i, float: {}, string: {}, bool: {}, did: {}, spells: [] });
  const AMULET = 0x50000081, STONE = 0x50000082;
  const uses = (): string[] => host.sent.filter((x) => x.startsWith(`usewith ${STONE.toString(16)}`));
  /** A worn amulet (at `mana` of 1000) and a charged stone, and the window's selected profile for them. */
  function profile(mana: number, over: { consumables?: string[]; settings?: Record<string, string | number | boolean> } = {}): VtProfile {
    host.inv = [{ guid: AMULET, name: 'Amulet', where: 'equipped' }, { guid: STONE, name: 'Mana Stone', where: 'main pack' }] as never;
    host.appraised.push(AMULET, STONE);
    host.appraisals.set(AMULET, 'Amulet').set(STONE, 'Mana Stone');
    host.appraisalDatas.set(AMULET, data({ 107: mana, 108: 1000 }));
    host.appraisalDatas.set(STONE, data({ 107: 5000 }));
    const v = emptyVtankData();
    v.consumables = over.consumables ?? ['Mana Stone'];
    return {
      name: 'VT', modules: { ...ALL_MODULES_OFF, buffs: true, vitals: true, combat: true, looting: true, navigation: true, inventory: true },
      initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, vtank: v,
      settings: { EnableBuffing: false, AutoStack: false, AutoFellowManagement: false, ...(over.settings ?? {}) },
    } as VtProfile;
  }
  const step = async (ms: number): Promise<void> => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };

  it('with M. Charges When Off or RefillWornMana off, nothing of yours is read; on, one read of the pack a step', async () => {
    for (const off of [{ ManaChargesWhenOff: false }, { RefillWornMana: false }] as Array<Record<string, boolean>>) {
      const p = profile(100, { settings: off });
      api.routine.standby = () => p;
      reads = 0;
      await step(2000);
      expect(reads, JSON.stringify(off)).toBe(0);
      expect(uses()).toEqual([]);
    }
    const p = profile(900);
    api.routine.standby = () => p;
    reads = 0;
    await step(2000);
    // Four steps in two seconds (STEP_MS), not one per tick (20).
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(4);
  });

  it('with nothing worn running low, a step examines what you wear and not the rest of the pack', async () => {
    const p = profile(900);
    const pack = Array.from({ length: 100 }, (_, i) => 0x50001000 + i);
    for (const g of pack) { (host.inv as unknown[]).push({ guid: g, name: `Sword ${g}`, where: 'main pack' }); host.appraisalDatas.set(g, data({ 158: 2, 159: 44, 160: 100 })); }
    const examined: number[] = []; let skills = 0;
    const exam = host.appraisalData, list = (host as unknown as { skillList?: () => unknown[] }).skillList;
    host.appraisalData = (g) => { examined.push(g); return exam.call(host, g); };
    (host as unknown as Record<string, unknown>).skillList = () => { skills++; return list?.call(host) ?? []; };
    api.routine.standby = () => p;
    // Past the first step, which also looks whether a worn piece's spells are off (every 3 s).
    await step(600);
    examined.length = 0; skills = 0;
    await step(2000);
    expect(examined).toContain(AMULET);
    expect(examined.filter((g) => pack.includes(g))).toEqual([]);
    expect(skills).toBe(0);
  });

  it('a profile edited in the window reaches the next step: a consumable added in place, the setting switched off and on, a worn item running low', async () => {
    // The window's selected profile, the same object throughout (VTankWindow edits it in place: the Consumables tab's Add pushes).
    const p = profile(100, { consumables: [] });
    api.routine.standby = () => p;
    await step(1500);
    expect(uses()).toEqual([]);
    p.vtank.consumables.push('Mana Stone');
    await step(600);
    expect(uses()).toHaveLength(1);
    // The window's setting change replaces the settings object (VTankWindow's set): off, and the next low item waits.
    p.settings = { ...p.settings, ManaChargesWhenOff: false };
    host.sent.length = 0;
    // The used stone's fresh examination (still charged): usable again.
    host.appraisalDatas.set(STONE, data({ 107: 4500 }));
    await step(6000);
    expect(uses()).toEqual([]);
    p.settings = { ...p.settings, ManaChargesWhenOff: true };
    await step(600);
    expect(uses()).toHaveLength(1);
    // Topped up; then the amulet runs low again: the stone at the next step after the 4 s look-again.
    host.sent.length = 0;
    host.appraisalDatas.set(AMULET, data({ 107: 900, 108: 1000 }));
    host.appraisalDatas.set(STONE, data({ 107: 4000 }));
    await step(6000);
    expect(uses()).toEqual([]);
    host.appraisalDatas.set(AMULET, data({ 107: 200, 108: 1000 }));
    await step(600);
    expect(uses()).toHaveLength(1);
    // Dead: nothing (the dead check reads only that now).
    host.sent.length = 0;
    host.me.dead = true;
    host.appraisalDatas.set(STONE, data({ 107: 3000 }));
    await step(6000);
    expect(uses()).toEqual([]);
  });

  it('a paused run steps its upkeep at the step cadence, reads the pack once a step, and still tops up at once', async () => {
    const p = profile(900, { settings: { EnableNav: true } });
    api.routine.start(p);
    api.routine.pause();
    await step(1000);
    reads = 0;
    await step(2000);
    expect(reads).toBeLessThanOrEqual(4);
    host.appraisalDatas.set(AMULET, data({ 107: 100, 108: 1000 }));
    await step(600);
    expect(uses()).toHaveLength(1);
  });

  it('the observation of you reads the pack once (trade notes and each side pack\'s name), and says the same', () => {
    host.inv = [
      { guid: 0x70000001, name: 'Sack', where: 'pack slots' },
      { guid: 0x70000002, name: 'Bag', where: 'pack slots' },
      { guid: 0x70000003, name: 'Trade Note (10,000)', where: 'main pack', type: 'Misc', value: 10000 },
    ] as never;
    (host as unknown as Record<string, unknown>).packs = () => [
      { slot: 0, guid: host.me.guid, capacity: 102, count: 1 }, { slot: 1, guid: 0x70000001, capacity: 24, count: 0 }, { slot: 2, guid: 0x70000002, capacity: 24, count: 20 },
    ];
    reads = 0;
    const me = api.self()!;
    expect(reads).toBe(1);
    expect(me.packSlots).toEqual({ packs: [{ name: 'main pack', used: 1, capacity: 102, main: true }, { name: 'Sack', used: 0, capacity: 24, main: false, guid: 0x70000001 }, { name: 'Bag', used: 20, capacity: 24, main: false, guid: 0x70000002 }], free: 101 + 24 + 4 });
    // A read after it is fresh: a pack renamed is seen.
    host.inv = host.inv.map((i) => (i.guid === 0x70000002 ? { ...i, name: 'Pouch' } : i));
    expect(api.self()!.packSlots!.packs[2].name).toBe('Pouch');
    expect(api.selfDead()).toBe(false);
    host.me.dead = true;
    expect(api.selfDead()).toBe(true);
  });

  it('an imported .usd\'s monster rows name their weapons from one read of the pack (the first item carried with the id)', () => {
    const v = emptyVtankData();
    for (let i = 0; i < 40; i++) v.monsters.push({ ...v.monsters[0], name: `M${i}`, weapon: null, offhand: null, vt: { weapon: i % 2 ? 0x70000010 : 0x7f000000 + i, offhand: 0x70000011 } });
    const p = { ...profile(900), vtank: v };
    // Two items with the same id: the first is the one named (as the find it replaced).
    host.inv = [{ guid: 0x70000010, name: 'Fire Axe', where: 'main pack' }, { guid: 0x70000011, name: 'Buckler', where: 'equipped' }, { guid: 0x70000010, name: 'Other Axe', where: 'main pack' }] as never;
    const vt = new VtMacro(api, () => host.t);
    reads = 0;
    const r = api.readScope(() => (vt as unknown as { resolved: (x: VtProfile) => VtProfile }).resolved(p));
    expect(reads).toBe(1);
    expect(r.vtank.monsters.slice(1, 5).map((m) => [m.weapon, m.offhand])).toEqual([[null, 'Buckler'], ['Fire Axe', 'Buckler'], [null, 'Buckler'], ['Fire Axe', 'Buckler']]);
  });
});
