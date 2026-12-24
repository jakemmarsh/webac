/**
 * AGENT.connector-feedback (2026-12-24): what a player's AI asked for after days on the hosted connector, made for every
 * way of fighting. Each part runs for a swordsman with a shield, an archer and a mage:
 *
 * 1. one supplies line (components / ammunition / kits / drinks), LOW with how long it lasts, and the supplies-low event
 *    once per fall; a routine's cast refused for want of components said as an event;
 * 2. ac_routine action=watch: asleep until it needs a decision, then why, then the status;
 * 3. the preset hunts, fitted to what is in hand (a shield is never taken off), and the document checks;
 * 4. the hosted observe on one screen, with every danger kept;
 * 6. a walk walled in names the closed door; a stop says who asked.
 * (5, the sale's reasons grouped, is in verify-agent-sell-all.ts.)
 *
 * The real API, engine and tool table over the fake host.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXAMPLE_HUNT_PROFILE, PRESET_NAMES, presetName, presetProfile, routineWarnings, ROUTINE_SCHEMA_VERSION, validateRoutineDoc, type RoutineProfile } from '@ac/shared';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { SupplyWatch, type SupplyInput } from '../packages/renderer/src/agent/supplies.ts';
import { fitPreset, pickPreset, type PresetGear } from '../packages/renderer/src/agent/routinePreset.ts';
import { formatObservation, suppliesText } from '../packages/renderer/src/agent/format.ts';
import type { AgentItem, AgentObservation, AgentResult, AgentSpell } from '../packages/renderer/src/agent/types.ts';
import { TOOL_BY_NAME, TOOL_CALLER, waitFilter, type ToolCaller, type ToolOutput } from '../tools/ac-agent/tools.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { openDat } from './_harness/dat.js';

const PORTAL = resolve(__dirname, '../dat/client_portal.dat');

const EM = { melee: 0x00100000, shield: 0x00200000, missile: 0x00400000, ammo: 0x00800000, held: 0x01000000 };
const HEALER = 0x00010000;
type Kind = 'melee' | 'missile' | 'caster';
const skill = (id: number, name: string, training: 'untrained' | 'trained' | 'specialized' = 'trained') => ({ id, name, training, base: 200, buffed: 220 });
const it0 = (o: Partial<AgentItem> & { guid: number; name: string }): AgentItem => ({ where: 'main pack', ...o }) as AgentItem;

const KIT = it0({ guid: 0x80000010, name: 'Adept Healing Kit', itemType: 0x80, objectDescFlags: HEALER, structure: 34 });
const STAM = it0({ guid: 0x80000011, name: 'Stamina Potion', itemType: 0x20, stack: 6 });
const MANA = it0({ guid: 0x80000012, name: 'Mana Potion', itemType: 0x20, stack: 9 });
const SWORD = it0({ guid: 0x80000001, name: 'Tachi', where: 'equipped', mask: EM.melee, itemType: 0x1 });
const SHIELD = it0({ guid: 0x80000002, name: 'Tower Shield', where: 'equipped', mask: EM.shield, itemType: 0x2 });
const BOW = it0({ guid: 0x80000003, name: 'Yumi', where: 'equipped', mask: EM.missile, itemType: 0x100, ammoType: 1 });
const ARROWS = it0({ guid: 0x80000004, name: 'Arrow', where: 'equipped', mask: EM.ammo, itemType: 0x100, ammoType: 1, stack: 40 });
const SPARE = it0({ guid: 0x80000005, name: 'Arrow', itemType: 0x100, ammoType: 1, validLocations: EM.ammo, stack: 100 });
const WAND = it0({ guid: 0x80000006, name: 'Ash Wand', where: 'equipped', mask: EM.held, itemType: 0x8000 });
const SCARAB = it0({ guid: 0x80000007, name: 'Iron Scarab', itemType: 0x1000, stack: 40 });
const TAPER = it0({ guid: 0x80000008, name: 'Prismatic Tapers', itemType: 0x1000, stack: 200 });

const GEAR: Record<Kind, () => AgentItem[]> = {
  melee: () => [SWORD, SHIELD, KIT, STAM].map((i) => ({ ...i })),
  missile: () => [BOW, ARROWS, SPARE, KIT, STAM].map((i) => ({ ...i })),
  caster: () => [WAND, SCARAB, TAPER, MANA].map((i) => ({ ...i })),
};
const SKILLS: Record<Kind, ReturnType<typeof skill>[]> = {
  melee: [skill(44, 'Heavy Weapons'), skill(21, 'Healing'), skill(34, 'War Magic', 'untrained')],
  missile: [skill(47, 'Missile Weapons'), skill(21, 'Healing'), skill(34, 'War Magic', 'untrained')],
  caster: [skill(34, 'War Magic'), skill(33, 'Life Magic'), skill(44, 'Heavy Weapons', 'untrained')],
};
const FORMULA: Record<number, string[]> = { 27: ['Iron Scarab', 'Prismatic Taper'], 6: ['Iron Scarab', 'Prismatic Taper', 'Prismatic Taper'] };

let host: FakeHost, api: AgentApi, S: Record<string, (...a: any[]) => any>;
function dress(kind: Kind): void {
  host = new FakeHost();
  host.inv = GEAR[kind]();
  host.me.burden = '40%';
  host.me.xpTotal = 100_000;
  const h = host as unknown as Record<string, unknown>;
  h.skillList = () => SKILLS[kind];
  h.spellComponents = (id: number) => FORMULA[id] ?? [];
  const names = kind === 'caster' ? [{ id: 27, name: 'Flame Bolt I', school: 'War', level: 1 }, { id: 6, name: 'Heal Self I', school: 'Life', level: 1, self: true }] : [];
  host.spells = () => names as AgentSpell[];
  api = new AgentApi(host);
  S = api.surface() as typeof S;
  run(api, host, 200);
}
const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
/** Take from a stack by name, then let the API look. */
const spend = (name: string, n: number): void => { const i = host.inv.find((x) => x.name === name)!; host.inv = host.inv.map((x) => (x === i ? { ...x, ...(x.structure !== undefined ? { structure: x.structure - n } : { stack: (x.stack ?? 1) - n }) } : x)); };
const eventsOf = (type: string): string[] => api.eventsSince(0).filter((e) => e.type === type).map((e) => e.text);

/** A tool call as the hosted connector makes it: the real tool, the real surface, one minute at most per wait. */
async function tool(name: string, args: Record<string, unknown>, hosted = true, each?: (t: number) => void, override?: (m: string) => unknown): Promise<ToolOutput> {
  const caller: ToolCaller = {
    notice: null, maxWaitMs: 50_000,
    connection: () => ({ account: 'acct' }) as never,
    call: async <T,>(m: string, a: unknown[] = []): Promise<T> => {
      const o = override?.(m);
      if (o !== undefined) { if (o instanceof Error) throw o; return o as T; }
      if (typeof S[m] !== 'function') throw new Error(`unknown method ${m}`);
      return JSON.parse(JSON.stringify((await S[m](...a)) ?? null)) as T;
    },
  };
  let out: ToolOutput | undefined, err: unknown;
  const go = () => TOOL_BY_NAME.get(name)!.run(args).then((r) => { out = r; }, (e) => { err = e; });
  if (!hosted) throw new Error('hosted only here');
  void TOOL_CALLER.run(caller, go);
  for (let t = 0; t < 70_000 && !out && !err; t += 100) { await flush(); if (out || err) break; each?.(t); run(api, host, 100); await flush(); }
  if (err) throw err;
  return out!;
}

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('1. supplies: one line for what this way of fighting uses', () => {
  const line = async (kind: Kind): Promise<string> => { dress(kind); return (await tool('ac_routine', { action: 'status' })).text; };
  it('a swordsman hears of kits and stamina drinks, never components or ammunition', async () => {
    const t = await line('melee');
    expect(t).toContain('supplies: healing kits 34 charges; stamina drinks 6');
    expect(t).not.toMatch(/component|ammunition/);
  });
  it('an archer hears of ammunition across the slot and the pack, and kits', async () => {
    const t = await line('missile');
    expect(t).toContain('supplies: ammunition 140 Arrow (40 on your Yumi, the rest in your pack); healing kits 34 charges; stamina drinks 6');
    expect(t).not.toContain('component');
  });
  it('a mage hears of the components its strongest spells use, plural stacks counted, and mana drinks', async () => {
    const t = await line('caster');
    expect(t).toContain('supplies: components Iron Scarab 40, Prismatic Taper 200; mana drinks 9');
    expect(t).not.toMatch(/ammunition|kits/);
  });

  it.each([['melee', 'Adept Healing Kit', 3, /^healing kits LOW: \d+ left, about \d+ min at [\d.]+\/min$/], ['missile', 'Arrow', 8, /^ammunition Arrow LOW: \d+ left, about \d+ min at \d+\/min$/],
    ['caster', 'Iron Scarab', 3, /^component Iron Scarab LOW: \d+ left, about \d+ min at \d+\/min$/]] as Array<[Kind, string, number, RegExp]>)('%s: supplies-low once, with the time left', (kind, name, per, want) => {
    dress(kind);
    if (kind === 'missile') host.inv = host.inv.filter((i) => i.guid !== SPARE.guid).map((i) => (i.name === 'Arrow' ? { ...i, stack: 120 } : i));
    for (let k = 0; k < 9; k++) { spend(name, per); run(api, host, 15_000); }
    const said = eventsOf('supplies-low');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(want);
    // Gone altogether: said once more, as out.
    host.inv = host.inv.filter((i) => i.name !== name);
    run(api, host, 12_000);
    expect(eventsOf('supplies-low')).toHaveLength(2);
    expect(eventsOf('supplies-low')[1]).toMatch(/^OUT OF /);
    // Restocked, then low again: news again.
    host.inv = [...host.inv, { ...GEAR[kind]().find((i) => i.name === name)!, stack: 900, ...(name.includes('Kit') ? { stack: 1, structure: 900 } : {}) }];
    run(api, host, 6_000);
    host.inv = host.inv.map((i) => (i.name === name ? { ...i, stack: name.includes('Kit') ? 1 : 2, ...(name.includes('Kit') ? { structure: 2 } : {}) } : i));
    run(api, host, 6_000);
    expect(eventsOf('supplies-low')).toHaveLength(3);
  });

  it('what was already low when it began is on the line and is no event', () => {
    dress('melee');
    host.inv = host.inv.map((i) => (i.name === KIT.name ? { ...i, structure: 2 } : i));
    api = new AgentApi(host);
    run(api, host, 10_000);
    expect(eventsOf('supplies-low')).toEqual([]);
    expect(suppliesText(api.observe().supplies)).toContain('healing kits 2 charges LOW');
  });

  it('no agent attached: the pack is not read for it', () => {
    dress('missile');
    (host as unknown as Record<string, unknown>).agentAttached = () => false;
    let reads = 0;
    const inv = host.inventory;
    host.inventory = () => { reads++; return inv(); };
    run(api, host, 30_000);
    expect(reads).toBe(0);
  });

  it('selling a stack is no use: no burn rate from it', () => {
    dress('missile');
    host.inv = host.inv.filter((i) => i.guid !== SPARE.guid);
    host.inv = host.inv.map((i) => (i.name === 'Arrow' ? { ...i, stack: 400 } : i));
    for (let k = 0; k < 4; k++) { run(api, host, 20_000); spend('Arrow', 60); }
    run(api, host, 6_000);
    expect(suppliesText(api.observe().supplies)).toContain('ammunition 160 Arrow');
    expect(suppliesText(api.observe().supplies)).not.toMatch(/min at/);
  });

  it('the wait: supplies-low, and the words a mage or an archer would try', () => {
    expect(waitFilter({ types: 'components-low' }).types).toEqual(['supplies-low']);
    expect(waitFilter({ types: 'ammo-low,death' }).types).toEqual(['supplies-low', 'death']);
  });

  const input = (o: Partial<SupplyInput>): SupplyInput => ({ now: 0, items: GEAR.caster(), trained: (s) => /Magic/.test(s), strongest: () => [{ id: 27, name: 'Flame Bolt I', components: FORMULA[27] }], booster: () => undefined, ...o });
  it('a server that charges no components: none are listed, by its own word or by a cast that went out without them', () => {
    const w = new SupplyWatch();
    expect(w.look(input({ componentsRequired: false })).lines.map((l) => l.kind)).toEqual(['mana drinks']);
    const v = new SupplyWatch();
    v.noteCast({ id: 27, name: 'Flame Bolt I', components: FORMULA[27] }, 0, false);
    expect(v.look(input({ items: [WAND, MANA] })).lines.map((l) => l.kind)).toEqual(['mana drinks']);
    v.noteRefused({ id: 27, name: 'Flame Bolt I', components: FORMULA[27] }, 1);
    expect(v.look(input({ items: [WAND, MANA], now: 2 })).lines[0]).toMatchObject({ kind: 'components', level: 'out' });
  });
  it('a hybrid: a swordsman who casts hears of both', () => {
    const w = new SupplyWatch();
    w.noteCast({ id: 6, name: 'Heal Self I', components: FORMULA[6] }, 0, true);
    const kinds = w.look(input({ items: [...GEAR.melee(), SCARAB, TAPER] })).lines.map((l) => l.kind);
    expect(kinds).toEqual(['components', 'healing kits', 'stamina drinks']);
  });

  it("a routine's cast refused for want of components is an event that names the spell and what is missing", async () => {
    dress('caster');
    host.inv = host.inv.filter((i) => i.name !== 'Iron Scarab');
    host.me.combatMode = 'magic';
    host.cast = (id: number) => { host.sent.push(`cast ${id}`); api.pushChat("You don't have all the components for this spell.", 0); return true; };
    api.routine.start({ ...presetProfile('mage-hunt'), macro: false, name: 'Mage' });
    const p = api.cast('Heal Self I', 'self');
    let r: AgentResult | undefined;
    void p.then((x) => { r = x; });
    for (let t = 0; t < 12_000 && !r; t += 100) { run(api, host, 100); await flush(); }
    expect(r?.ok).toBe(false);
    expect(eventsOf('supplies-low')).toEqual([expect.stringMatching(/^your routine "Mage" can't cast Heal Self I: out of Iron Scarab\. It goes on without/)]);
  });
});

describe('2. ac_routine action=watch', () => {
  const start = (): void => { api.routine.start({ ...presetProfile('melee-hunt'), name: 'Hunt' }); };
  it('sleeps to the timeout, then the status: time, XP an hour, pack, burden, supplies', async () => {
    dress('melee'); start();
    const r = await tool('ac_routine', { action: 'watch', timeout_s: 45 }, true, (t) => { if (t === 20_000) host.me.xpTotal = 101_000; });
    expect(r.text).toMatch(/^nothing needed you in 45 s: watch again/);
    run(api, host, 75_000);
    const s = (await tool('ac_routine', { action: 'status' })).text;
    expect(s).toMatch(/running "Hunt" in state "Hunt"/);
    expect(s).toMatch(/this run: 2 min, 0 kills, 0 deaths, 1,000 XP \([\d,]+ an hour\)/);
    expect(s).toContain('pack: 50 slots free, burden 30%');
  });
  it.each([
    ['level-up', () => { host.me.level = 6; }, /level-up: you are now level 6/],
    ['pack-full', () => { host.freeSlots = 0; }, /pack-full: no free item slot/],
    ['dialog', () => { host.dialogList = [{ text: 'Join?', buttons: ['Yes', 'No'] }]; }, /dialog: \[Yes\/No\] Join\?/],
    ['a tell', () => { api.pushChat('Someone tells you, "hi"', 3); }, /tells you, "hi"/],
    ['worn gear out of mana', () => { api.pushChat('Your Tower Shield is out of Mana.', 0); }, /gear: your Tower Shield .* is out of mana/],
    ['the weapon gone from the hand', () => { host.inv = host.inv.filter((i) => i.name !== 'Tachi'); }, /gear: no weapon in your hand: your Tachi is gone from your pack too/],
    ['its own stop', () => { api.routine.stop('stopped by its own rule', 'rule'); }, /routine: your routine "Hunt" stopped by its own rule/],
    ['a pause', () => { api.routine.pause(); }, /routine: your routine "Hunt" is paused: the player took control or paused it/],
    ['blows that do nothing', () => { (api as unknown as { push(t: string, x: string): void }).push('chat', '(system) [Agent] your Slash damage does no damage to Golem (4 hits in a row for 0)'); }, /does no damage to Golem/],
    ['death', () => { host.me.dead = true; }, /death:/],
  ] as Array<[string, () => void, RegExp]>)('wakes on %s', async (_n, act, want) => {
    dress('melee'); start();
    run(api, host, 3500);
    const r = await tool('ac_routine', { action: 'watch' }, true, (t) => { if (t === 5000) act(); });
    expect(r.text).toMatch(/^woke:/);
    expect(r.text).toMatch(want);
  });
  it('health: its own mark only, and always the critical line', async () => {
    dress('melee'); start();
    let r = await tool('ac_routine', { action: 'watch' }, true, (t) => { if (t === 5000) host.me.health.current = 28; if (t === 8000) host.me.health.current = 50; });
    expect(r.text).toMatch(/^nothing needed you/);
    r = await tool('ac_routine', { action: 'watch', vitals_below: 57 }, true, (t) => { if (t === 5000) host.me.health.current = 28; });
    expect(r.text).toMatch(/^woke:[\s\S]*vitals-low: health .*28\/50/);
    host.me.health.current = 50; run(api, host, 500);
    r = await tool('ac_routine', { action: 'watch' }, true, (t) => { if (t === 5000) host.me.health.current = 15; });
    expect(r.text).toMatch(/CRITICAL/);
  });
  it('the player taking control answers with that and the status, not an error', async () => {
    dress('melee'); start();
    const r = await tool('ac_routine', { action: 'watch' }, true, undefined, (m) => (m === 'wait' ? new Error('the player has taken control (2 s ago); wait until they have been idle') : undefined));
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^woke: the player has taken control[\s\S]*running "Hunt"/);
  });
  it.each([['melee', KIT.name, 1], ['missile', 'Arrow', 2], ['caster', 'Iron Scarab', 1]] as Array<[Kind, string, number]>)('two minutes of a preset hunt, as status puts it: %s', async (kind, uses, per) => {
    dress(kind);
    host.appraisalDatas.set(host.inv[0].guid, { int: { 48: 44 } } as never);
    await tool('ac_routine', { action: 'run', preset: 'auto' });
    for (let k = 0; k < 6; k++) { spend(uses, per); host.me.xpTotal! += 4000; run(api, host, 20_000); await flush(); }
    const text = (await tool('ac_routine', { action: 'status' })).text;
    expect(text).toMatch(/^running "(melee|archer|mage)-hunt" in state "Hunt"\n {2}this run: 2 min, 0 kills, 0 deaths, 24,000 XP \(720,000 an hour\)/);
    expect(text).toMatch({
      melee: /supplies: healing kits 28 charges LOW, about 8 min at 3\.6\/min; stamina drinks 6$/m,
      missile: /supplies: ammunition 128 Arrow \(28 on your Yumi, the rest in your pack\), about 18 min at 7\.3\/min; healing kits 34 charges; stamina drinks 6$/m,
      caster: /supplies: components Iron Scarab 34 LOW, about 9 min at 3\.6\/min, Prismatic Taper 200; mana drinks 9$/m,
    }[kind]);
  });
  it('nothing running: said at once', async () => {
    dress('melee');
    expect((await tool('ac_routine', { action: 'watch' })).text).toMatch(/^nothing to watch: no routine running/);
  });
  it("a stopped run's figures stand as of its end; the agent's own stop is no event", () => {
    dress('melee'); start();
    run(api, host, 120_000);
    S.routineStop();
    host.me.xpTotal = 500_000;
    run(api, host, 600_000);
    expect(S.routineStats()).toMatchObject({ elapsedMs: 120_000, xpGained: 0, xpPerHour: 0 });
    expect(eventsOf('routine')).toEqual([]);
  });
});

describe('3. preset hunts', () => {
  const gear = (kind: Kind, items = GEAR[kind](), knowsBuffs = kind === 'caster', extra: ReturnType<typeof skill>[] = []): PresetGear => ({ items, skills: [...SKILLS[kind], ...extra], knowsBuffs, examined: () => undefined });
  const doc = (p: unknown) => ({ schemaVersion: ROUTINE_SCHEMA_VERSION, account: 'a', server: 's', updatedAt: '', profiles: [p] });
  const fit = (name: typeof PRESET_NAMES[number], g: PresetGear, set = {}) => { const f = fitPreset(presetProfile(name), name, g, set); if ('refused' in f) throw new Error(f.refused); return f; };

  it.each([...PRESET_NAMES])('%s is a valid profile that acts, as printed and as fitted', async (name) => {
    dress('melee');
    const printed = JSON.parse((await tool('ac_routines', { action: 'example', preset: name })).text) as RoutineProfile;
    expect(validateRoutineDoc(doc(printed))).toEqual([]);
    expect(routineWarnings(printed)).toEqual([]);
    const kind = ({ 'melee-hunt': 'melee', 'archer-hunt': 'missile', 'mage-hunt': 'caster' } as const)[name];
    const f = fit(name, gear(kind));
    expect(validateRoutineDoc(doc(f.profile))).toEqual([]);
    expect(routineWarnings(f.profile)).toEqual([]);
    expect(f.profile.vtank!.monsters[0].weaponId).toBe(GEAR[kind]()[0].guid);
  });
  it('melee keeps the shield; closes in; buffs only for one who can', () => {
    const f = fit('melee-hunt', gear('melee'));
    expect(f.profile.vtank!.monsters[0]).toMatchObject({ weapon: 'Tachi', offhand: 'Tower Shield', offhandId: SHIELD.guid });
    expect(f.profile.vtank!.consumables).toContain('Adept Healing Kit');
    expect(f.profile.settings!.EnableBuffing).toBe(false);
    const hybrid = fit('melee-hunt', gear('melee', [...GEAR.melee(), { ...WAND, where: 'main pack', mask: undefined, validLocations: EM.held }], true, [skill(31, 'Creature Enchantment')]));
    expect(hybrid.profile.settings!.EnableBuffing).toBe(true);
    expect(hybrid.profile.vtank!.items.map((i) => i.name)).toEqual(['Tachi', 'Tower Shield', 'Ash Wand']);
    expect(hybrid.profile.vtank!.monsters[0].weapon).toBe('Tachi');
  });
  it('dual wield: the second weapon stays', () => {
    const off = it0({ guid: 0x80000009, name: 'Jitte', where: 'equipped', mask: EM.shield, itemType: 0x1 });
    expect(fit('melee-hunt', gear('melee', [SWORD, off])).profile.vtank!.monsters[0]).toMatchObject({ weapon: 'Tachi', offhand: 'Jitte' });
  });
  it('archer stops out of ammunition; a thrown weapon gets its own shorter range; set= wins', () => {
    const f = fit('archer-hunt', gear('missile'));
    expect(f.profile.states[0].rules[0]).toMatchObject({ when: [{ kind: 'item-count-below', item: 'Arrow', count: 1 }], do: [{ kind: 'stop' }] });
    expect(f.said.join(' ')).toContain('140 Arrow to shoot');
    const dagger = it0({ guid: 0x8000000a, name: 'Throwing Dagger', where: 'equipped', mask: EM.missile, itemType: 0x100, stack: 80 });
    const t = fit('archer-hunt', gear('missile', [dagger]));
    expect(t.profile.settings!.AttackDistance).toBe(18);
    expect(t.said.join(' ')).toContain('80 Throwing Dagger to shoot');
    expect(fit('archer-hunt', gear('missile', [dagger]), { AttackDistance: 12 }).profile.settings!.AttackDistance).toBe(12);
    const none = fitPreset(presetProfile('archer-hunt'), 'archer', gear('missile', [BOW]));
    expect(none).toEqual({ refused: expect.stringContaining('nothing in your pack fits Yumi') });
  });
  it('the wrong preset for what you hold is refused, naming the right one', () => {
    expect(fitPreset(presetProfile('mage-hunt'), 'mage-hunt', gear('melee'))).toEqual({ refused: expect.stringContaining('try preset=melee-hunt (you hold Tachi)') });
  });
  it('picks by the weapon in hand, then the pack and the trained skills', () => {
    expect(pickPreset(gear('melee'))?.preset).toBe('melee-hunt');
    expect(pickPreset(gear('missile'))?.preset).toBe('archer-hunt');
    expect(pickPreset(gear('caster'))?.preset).toBe('mage-hunt');
    // A swordsman holding a buffing wand, no attack magic trained: the sword in the pack.
    expect(pickPreset(gear('melee', [WAND, { ...SWORD, where: 'main pack', mask: undefined, validLocations: EM.melee }]))).toEqual({ preset: 'melee-hunt', why: 'you hold Ash Wand with no attack magic trained, and Tachi is in your pack' });
    expect(pickPreset(gear('melee', []))).toBeNull();
    expect(presetName('Mage')).toBe('mage-hunt');
  });

  it.each([['melee', 'melee-hunt', 5, /^attack 70000001/], ['missile', 'archer-hunt', 20, /^attack 70000001/]] as Array<[Kind, string, number, RegExp]>)('%s: run with nothing named picks %s and it attacks', async (kind, name, dist, want) => {
    dress(kind);
    host.me.combatMode = kind as 'melee' | 'missile';
    // Loaded, with nothing in it this character casts.
    (host as unknown as Record<string, unknown>).spellTableData = () => ({ spells: new Map() });
    host.appraisalDatas.set(host.inv[0].guid, { int: { 48: kind === 'melee' ? 44 : 47 } } as never);
    const r = await tool('ac_routine', { action: 'run' }, true, undefined, (m) => (m === 'routinesLoad' ? { ok: true, doc: { schemaVersion: ROUTINE_SCHEMA_VERSION, account: 'acct', server: 's', updatedAt: '', profiles: [] } } : undefined));
    expect(r.text).toContain(`picked ${name}: you hold ${host.inv[0].name}`);
    expect(r.text).toContain(`running "${name}"`);
    host.add({ guid: 0x70000001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 20 + dist, z: 94 });
    for (let t = 0; t < 15_000 && !host.sent.some((x) => want.test(x)); t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    expect(host.sent.some((x) => want.test(x)), JSON.stringify([host.sent, api.routine.status()])).toBe(true);
    // Nothing worn was taken off or swapped.
    expect(host.sent.filter((x) => /^(wield|unwield|pickup)/.test(x))).toEqual([]);
    expect(eventsOf('routine')).toEqual([]);
  });
  it('archer: the run ends by itself, and says so, when the last arrow is gone', async () => {
    dress('missile');
    const r = await tool('ac_routine', { action: 'run', preset: 'archer-hunt' });
    expect(r.isError).toBeFalsy();
    run(api, host, 2000); await flush();
    host.inv = host.inv.filter((i) => i.name !== 'Arrow');
    for (let t = 0; t < 5000; t += 100) { run(api, host, 100); await flush(); }
    expect(api.routine.status().running).toBe(false);
    expect(eventsOf('routine')).toEqual(['your routine "archer-hunt" stopped by its own rule ("Out of ammunition")']);
  });
  it('a preset waiting for monsters is not called stuck', async () => {
    dress('melee');
    await tool('ac_routine', { action: 'run', preset: 'melee' });
    for (let t = 0; t < 60_000; t += 500) { run(api, host, 500); await flush(); }
    expect(eventsOf('routine')).toEqual([]);
  });

  it('the document check: every problem at once, a bare profile told to be wrapped', () => {
    const bad = { ...EXAMPLE_HUNT_PROFILE, name: '', initialState: 'Nowhere', loot: [{ action: 'eat', match: {} }] };
    const issues = validateRoutineDoc({ schemaVersion: 99, profiles: [bad] });
    expect(issues.length).toBeGreaterThanOrEqual(6);
    const bare = validateRoutineDoc(bad);
    expect(bare.find((i) => i.path === 'profiles')?.message).toContain('wrap it as');
    expect(bare.some((i) => i.path.startsWith('profiles[0].'))).toBe(true);
  });
  it('a profile in which nothing acts gets a warning, a working one none', async () => {
    dress('melee');
    const idle = { ...EXAMPLE_HUNT_PROFILE, states: [{ name: 'Hunt', rules: [] }], macro: false } as RoutineProfile;
    expect(routineWarnings(idle)[0]).toContain('does nothing when it runs');
    expect(routineWarnings(EXAMPLE_HUNT_PROFILE)).toEqual([]);
    expect(routineWarnings({ ...idle, macro: true })[0]).toContain('without a "vtank" block');
    const v = await tool('ac_routines', { action: 'validate', doc: JSON.stringify(doc(idle)) });
    expect(v.text).toMatch(/^valid\nWARNING: "Hunt drudges near Holtburg" does nothing/);
  });
});

describe.skipIf(!existsSync(PORTAL))('3b. mage-hunt over the real spell table (needs DAT files)', () => {
  type Row = { name: string; desc: string; category: number; school: number; bitfield: number; power: number; duration?: number };
  let table: { spells: Map<number, Row> };
  beforeAll(async () => {
    const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    table = new SpellTable(new DatReader(openDat(PORTAL).getFileData(0x0e00000e)!)) as unknown as typeof table;
  });
  it('picked for a wand and War Magic: it bolts the monster, heals itself when hurt, and keeps the wand', async () => {
    dress('caster');
    host.me.combatMode = 'magic';
    host.me.mana = { current: 200, max: 200 };
    const SCHOOLS: Record<number, string> = { 1: 'War', 2: 'Life', 3: 'Item', 4: 'Creature', 5: 'Void' };
    const known = ['Heal Self I', 'Flame Bolt I'].map((n) => [...table.spells].find(([, x]) => x.name === n)!);
    host.spells = () => known.map(([id, x]) => ({ id, name: x.name, school: SCHOOLS[x.school], level: 1, category: x.category, power: x.power, duration: x.duration ?? 0, desc: x.desc, ...((x.bitfield & 0x8) ? { self: true } : {}) })) as unknown as AgentSpell[];
    (host as unknown as Record<string, unknown>).spellTableData = () => table;
    const r = await tool('ac_routine', { action: 'run', preset: 'auto' });
    expect(r.text).toContain('picked mage-hunt: you hold Ash Wand');
    const until = async (want: string): Promise<boolean> => { for (let t = 0; t < 20_000 && !host.sent.includes(want); t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } return host.sent.includes(want); };
    host.add({ guid: 0x70000001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 38, z: 94 });
    expect(await until(`cast ${known[1][0]} 70000001`), host.sent.join('; ')).toBe(true);
    host.me.health.current = 20;
    expect(await until(`cast ${known[0][0]} self`), host.sent.join('; ')).toBe(true);
    expect(host.sent.filter((x) => /^(wield|unwield)/.test(x))).toEqual([]);
  });
});

describe('4. the hosted observe on one screen', () => {
  const crowd = (n: number): void => { for (let i = 0; i < n; i++) host.add({ guid: 0x71000000 + i, name: `Rock ${i}`, itemType: 0x80, x: 80, y: 21 + i * 0.5, z: 94 }); };
  it('cuts the lists with a count; full=true has them; a tell and a dialog are never cut', async () => {
    dress('melee');
    crowd(30);
    api.pushChat('Someone tells you, "behind you"', 3);
    for (let i = 0; i < 25; i++) api.pushChat(`line ${i}`, 0);
    host.dialogList = [{ text: 'Join?', buttons: ['Yes', 'No'] }];
    const t = (await tool('ac_observe', {})).text;
    expect(t).toContain('nearby (12 of 30, nearest first)');
    expect(t).toMatch(/\(13 earlier lines left out: ac_wait types=chat since_seq=(\d+) reads them\)/);
    expect(t).toContain('behind you');
    expect(t).toContain('DIALOG 0 [Yes / No]');
    expect(t).toContain('weapon: Tachi (melee)');
    expect(t).toContain('supplies: healing kits 34 charges');
    // The pointer works: the lines left out are still there.
    const seq = Number(/since_seq=(\d+)/.exec(t)![1]);
    expect((await tool('ac_wait', { types: 'chat', since_seq: seq })).text).toContain('line 0');
    const f = (await tool('ac_observe', { full: true, radius: 60 })).text;
    expect(f).toContain('nearby (25 of 30, nearest first)');
  });
  const base = (): AgentObservation => { dress('missile'); return api.observe(); };
  it('what is after you is listed however far down the list it stands', () => {
    const obs = base();
    const o = (i: number, extra = {}) => ({ guid: 0x72000000 + i, name: `Thing ${i}`, kind: 'monster', dist: i, dz: 0, bearing: 0, relBearing: 0, ...extra }) as unknown as AgentObservation['nearby'][number];
    obs.nearby = [...Array.from({ length: 20 }, (_, i) => o(i)), o(20, { attackingYou: 2 }), o(21, { comingAtYou: 'COMING AT YOU' }), o(22, { castingAtYou: 'casting at you' }), o(23)];
    obs.nearbyTotal = 24;
    const t = formatObservation(obs, { short: true });
    for (const n of [20, 21, 22]) expect(t).toContain(`Thing ${n} `);
    expect(t).not.toContain('Thing 23 ');
    expect(t).toContain('nearby (15 of 24');
    expect(t).toContain('under attack by: Thing 20');
  });
  it('buffs not up: a fighter hears of them only when it could cast them', () => {
    const obs = base();
    obs.buffsMissing = ['Armor Self I', 'Strength Self VI (only 9% to cast: your skill is too low)'];
    obs.casterGap = 'no wand';
    expect(formatObservation(obs, { short: true })).not.toContain("aren't up");
    delete obs.casterGap;
    expect(formatObservation(obs, { short: true })).toMatch(/aren't up: Armor Self I$/m);
  });
  it('an ammunition slot nearly empty and the total are one line', () => {
    dress('missile');
    host.me.combatMode = 'missile';
    host.inv = host.inv.map((i) => (i.guid === ARROWS.guid ? { ...i, stack: 3 } : i));
    const t = formatObservation(api.observe());
    expect(t).toMatch(/AMMUNITION LOW: 3 Arrow left on your Yumi.*In all: ammunition 103 Arrow/);
    expect(t.match(/ammunition 103/g)).toHaveLength(1);
    expect(t).toMatch(/^supplies: healing kits/m);
  });
});

describe('6. walks that end short', () => {
  it('walled in: the nearest closed door in view, with distance; none, and nothing is claimed', async () => {
    dress('melee');
    // A closed box round the goal.
    host.wall = (x, y) => Math.abs(y - 40) < 3.4 && Math.abs(x - 80) < 3.4 && !(Math.abs(y - 40) < 2.6 && Math.abs(x - 80) < 2.6);
    host.add({ guid: 0x73000001, name: 'Monroe', x: 80, y: 40 });
    const walk = async (): Promise<string> => {
      let r: AgentResult | undefined;
      void Promise.resolve(S.walkTo(0x73000001, { timeoutMs: 90_000 })).then((x: AgentResult) => { r = x; });
      for (let t = 0; t < 95_000 && !r; t += 100) { run(api, host, 100, { physics: true }); await flush(); }
      return r!.message;
    };
    const without = await walk();
    expect(without).toMatch(/walls all round/);
    expect(without).not.toContain('closed door');
    host.add({ guid: 0x73000002, name: 'Iron Gate', itemType: 0x80, objectDescFlags: 0x1000, physicsState: 0, x: 80, y: 2, z: 94 });
    expect(await walk()).toMatch(/the nearest closed door in view is Iron Gate #73000002, \d+ m \w+ of you: open it \(ac_use\) and walk again/);
  });
  it.each([['player', 'stopped: the player took control'], [undefined, 'stopped: a stop_moving call, or the player took control']])('a stop says who asked (%s)', async (by, want) => {
    dress('melee');
    host.add({ guid: 0x73000001, name: 'Monroe', itemType: 0x10, x: 80, y: 120, z: 94 });
    let r: AgentResult | undefined;
    void Promise.resolve(S.walkTo(0x73000001)).then((x: AgentResult) => { r = x; });
    run(api, host, 500); await flush();
    S.stopMoving(by);
    await flush();
    expect(r!.message).toContain(`interrupted (${want})`);
  });
  it("a routine's own pause says the routine", async () => {
    dress('melee');
    api.routine.start({ ...presetProfile('melee-hunt'), macro: false });
    host.add({ guid: 0x73000001, name: 'Monroe', itemType: 0x10, x: 80, y: 120, z: 94 });
    let r: AgentResult | undefined;
    void api.walkTo(0x73000001).then((x) => { r = x; });
    run(api, host, 500); await flush();
    api.routine.pause();
    await flush();
    expect(r!.message).toContain('interrupted (stopped by the running routine)');
  });
});
