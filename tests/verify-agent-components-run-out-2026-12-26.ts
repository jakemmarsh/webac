/**
 * BUG.agent-components-run-out-unnamed (2026-12-26): an agent's mage on an ACE world burned 209 Prismatic Tapers down to
 * 1 in a routine and nothing said so. No supplies-low, no components in the supplies line, then the routine stood idle
 * under seven monsters ("the macro has nothing it can attack with"), 440 kit charges in the pack and no heal.
 *
 * The causes, each driven here through the shipped PlayerState / AgentApi / RoutineEngine / VtMacro over the fake host,
 * with each era's own spell and component tables:
 *  - ACE never sends SpellComponentsRequired when it charges components (the property is stored inverted), and the
 *    client's retail reading of an absent bool (false) reached the agent as "this server charges none";
 *  - the macro dropped the spells the pack could not pay for without keeping why;
 *  - VirindiTank's MinimumHealKitSuccessChance left every kit unused once the heal spell could not be paid for.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_MODULES_OFF, PropertyBool, emptyVtankData } from '../packages/shared/src/index.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { SupplyWatch, type SupplyInput } from '../packages/renderer/src/agent/supplies.ts';
import { PlayerState } from '../packages/renderer/src/player/PlayerState.ts';
import type { AgentItem } from '../packages/renderer/src/agent/types.ts';
import { BOLT, BUFFS, HEAL, KIT, ME, PORTALS, loadEra, mage, needs, profile, taper, type Era, type EraName, type MageOptions } from './_harness/componentMage.ts';
import { DAT_PATHS } from './_harness/dat.ts';


beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
let m: ReturnType<typeof mage> | null = null;
afterEach(() => { m?.api.routine.stop(); m = null; vi.useRealTimers(); vi.restoreAllMocks(); });

for (const eraName of Object.keys(PORTALS) as EraName[]) describe.skipIf(!existsSync(PORTALS[eraName]))(`${eraName}: a mage in a routine runs out of components`, () => {
  let era: Era;
  beforeAll(async () => { era = await loadEra(eraName); });
  // The AC1999 server says true for every player and has no foci; ACE and ClassicACE say nothing.
  const server: MageOptions = eraName === 'AC1999' ? { word: true, foci: false } : { word: 'silent', foci: true };

  it('a login: no components line until the server has had its say, then the server\'s word', async () => {
    m = mage(era, { ...server });
    m.set(taper(m), 0);
    m.host.screenName = 'portal-space';
    await m.step(1000);
    m.host.screenName = 'world';
    await m.step(1000);
    // AC1999's word came with the login itself; ACE says "none charged" only after the portal space, so nothing is claimed yet.
    if (server.word === true) expect(m.supplies()).toMatch(/OUT/);
    else expect(m.supplies()).not.toMatch(/components/);
    await m.step(AgentApi.COMPONENTS_WORD_MS);
    expect(m.supplies()).toMatch(new RegExp(`${taper(m)} 0 OUT`));
    // Known already, so not raised as news.
    expect(m.events('supplies-low')).toEqual([]);
    m.player.applyServerBool(PropertyBool.SpellComponentsRequired, false);
    await m.step(1000);
    expect(m.supplies()).not.toMatch(/components/);
  });

  it('a refusal is newer than the server\'s "none charged" at login: the kits are reached, no cast is repeated', async () => {
    m = mage(era, { ...server, word: false, kits: { chanceSkill: 300 } });
    m.set(taper(m), 0);
    m.set(taper(m, HEAL), 0);
    m.host.me.health.current = 60;
    m.fight();
    m.api.routine.start(profile({}, { modules: { ...ALL_MODULES_OFF, vitals: true, combat: true } }));
    await m.step(20_000);
    expect(m.casts().length, m.log()).toBeLessThanOrEqual(3);
    expect(m.log()).toMatch(/Healing Kit/);
    expect(m.supplies()).toMatch(/components .* 0 OUT/);
    // It says so again after charging was on in between: its word counts once more.
    m.api.routine.stop();
    m.player.applyServerBool(PropertyBool.SpellComponentsRequired, true);
    await m.step(4000);
    m.player.applyServerBool(PropertyBool.SpellComponentsRequired, false);
    await m.step(4000);
    expect(m.supplies()).not.toMatch(/components/);
  });

  it('the supplies line counts them, and supplies-low comes before they are gone', async () => {
    m = mage(era, { ...server, kits: { chanceSkill: 300 } });
    const t = taper(m);
    m.set(t, 80);
    m.fight();
    m.api.routine.start(profile({}, { modules: { ...ALL_MODULES_OFF, vitals: true, combat: true } }));
    await m.step(6000);
    expect(m.supplies()).toMatch(new RegExp(`components .*${t} \\d+`));
    const left = (): number => Math.floor(m!.count(t) / needs(m!, BOLT, t));
    for (let i = 0; i < 400 && left() > 0 && !m.events('supplies-low').some((e) => e.includes(t)); i++) await m.step(500);
    expect(m.events('supplies-low').join('\n')).toMatch(new RegExp(`component ${t} LOW: \\d+ left`));
    expect(left()).toBeGreaterThan(0);
  });

  it('out of them under attack: a danger that wakes any wait at once, the component named, said once until they are back', async () => {
    m = mage(era, { ...server, know: [BOLT, HEAL, 'Flame Bolt V'] });
    // Earlier in the run the best bolt's scarab ran out: the macro learned the server charges, and leaves spells out from then on.
    m.host.inv = m.host.inv.filter((i) => i.name !== m!.formula('Flame Bolt V')[0]);
    m.fight();
    m.api.routine.start(profile());
    await m.step(8000, m.blows);
    const before = m.events('supplies-low').length;
    let woke: string[] | null = null;
    void m.api.waitFor({ types: ['task-done'] }, 120_000).then((e) => { woke = e.map((x) => x.text); });
    for (const s of [BOLT, HEAL]) m.set(taper(m, s), needs(m, s, taper(m, s)) - 1);
    await m.step(4000, m.blows);
    const t = taper(m);
    expect(woke, m.log()).toEqual([expect.stringMatching(new RegExp(`^your routine "Mage" can neither attack nor heal by spell, with 1 on you\\. .*out of ${t} \\(.* left, Flame Bolt III needs \\d\\)`))]);
    const chat = () => m!.reports.filter((r) => /out of/.test(r));
    expect(chat()).toHaveLength(1);
    expect(chat()[0]).not.toMatch(/nothing it can attack with/);
    await m.step(90_000, m.blows);
    expect(chat()).toHaveLength(1);
    expect(m.events('supplies-low').filter((e) => /can neither/.test(e))).toHaveLength(1);
    expect(m.events('supplies-low').length - before).toBeLessThanOrEqual(4);
    expect(m.events('routine')).toEqual([]);
    // Bought more: it fights again, and running out again is said again.
    for (const s of [BOLT, HEAL]) m.set(taper(m, s), 60);
    m.host.sent.length = 0;
    await m.step(5000, m.blows);
    expect(m.casts()).toContain(BOLT);
    for (const s of [BOLT, HEAL]) m.set(taper(m, s), needs(m, s, taper(m, s)) - 1);
    await m.step(5000, m.blows);
    expect(chat()).toHaveLength(2);
  });

  it('standing without components makes no ghost of the monster: it is fought again once they are back', async () => {
    m = mage(era, { ...server });
    (m.host as unknown as { monsterTable: () => Promise<unknown[]> }).monsterTable = async () => [['Tumerok Gladiator', 't', 223]];
    m.fight();
    m.api.routine.start(profile());
    await m.step(6000);
    for (const s of [BOLT, HEAL]) m.set(taper(m, s), 0);
    await m.step(60_000);
    expect(m.log()).not.toMatch(/set aside/);
    for (const s of [BOLT, HEAL]) m.set(taper(m, s), 60);
    m.host.sent.length = 0;
    await m.step(5000);
    expect(m.casts()).toContain(BOLT);
  });

  it('a kit under MinimumHealKitSuccessChance is used when the heal spell has no components', async () => {
    m = mage(era, { ...server, kits: { chanceSkill: 60 }, know: [BOLT, HEAL, 'Flame Bolt V'] });
    m.host.inv = m.host.inv.filter((i) => i.name !== m!.formula('Flame Bolt V')[0]);
    m.fight();
    m.api.routine.start(profile());
    await m.step(8000);
    for (const s of [BOLT, HEAL]) m.set(taper(m, s), needs(m, s, taper(m, s)) - 1);
    await m.step(3000, m.blows);
    m.host.me.health.current = 104;
    await m.step(4000, m.blows);
    expect(m.host.sent.filter((x) => x === `usewith ${KIT.toString(16)} ${ME.toString(16)}`).length, m.log()).toBeGreaterThan(0);
  });

  it('a server that charges none: no component line, no event, whatever the pack holds', async () => {
    m = mage(era, { ...server, word: eraName === 'AC1999' ? 'silent' : false, charges: false });
    m.host.inv = m.host.inv.filter((i) => i.itemType !== 0x1000);
    m.fight();
    m.api.routine.start(profile());
    await m.step(60_000, m.blows);
    expect(m.casts().length).toBeGreaterThan(5);
    expect(m.supplies()).not.toMatch(/components/);
    expect(m.events('supplies-low')).toEqual([]);
    expect(m.reports).toEqual([]);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('components and the rest of a fighter (end of retail)', () => {
  let era: Era;
  beforeAll(async () => { era = await loadEra('end of retail'); });

  it("fewer tapers than one round of the profile's buffs is low, and says so", async () => {
    m = mage(era, { know: [BOLT, HEAL, ...BUFFS] });
    m.api.routine.start(profile());
    await m.step(20_000);
    expect(m.casts()).toEqual(expect.arrayContaining(BUFFS));
    const pass = BUFFS.reduce((n, b) => n + needs(m!, b, 'Prismatic Taper'), 0);
    m.set('Prismatic Taper', pass + 100);
    await m.step(4000);
    expect(m.events('supplies-low')).toEqual([]);
    m.set('Prismatic Taper', pass - 1);
    await m.step(4000);
    expect(m.events('supplies-low')).toEqual([expect.stringContaining(`and one pass of your routine's buffs takes ${pass}`)]);
    await m.step(30_000);
    expect(m.events('supplies-low')).toHaveLength(1);
  });

  it('side packs and split stacks count as one', async () => {
    m = mage(era);
    m.set('Prismatic Taper', 100);
    m.host.inv.push({ guid: 0x80002000, name: 'Prismatic Tapers', where: 'Sack', stack: 60, itemType: 0x1000 } as AgentItem);
    await m.step(4000);
    expect(m.supplies()).toContain('Prismatic Taper 160');
  });

  it('charged components: a hand cast refused names them, and no hint offers the heal it cannot pay for', async () => {
    m = mage(era, { kits: { chanceSkill: 200 } });
    m.set('Prismatic Taper', 1);
    let r = '';
    void m.api.cast(HEAL, 'self').then((x) => { r = x.message; });
    await m.step(12_000);
    expect(r).toContain('out of Prismatic Taper (1 left, Heal Self III needs 3)');
    const o = m.api.restoreOptions('health');
    expect(o.spell).toBeNull();
    expect(o.kit).toMatch(/ac_heal/);
    expect(o.text).toContain('out of Prismatic Taper');
  });

  it('heals still payable while no attack is: named after the idle delay, no danger', async () => {
    m = mage(era, { know: ['Flame Bolt V', HEAL] });
    m.fight();
    m.api.routine.start(profile());
    await m.step(4000);
    m.host.inv = m.host.inv.filter((i) => i.name !== m!.formula('Flame Bolt V')[0]);
    await m.step(15_000, m.blows);
    expect(m.events('routine')).toEqual([]);
    await m.step(20_000, m.blows);
    expect(m.events('routine')).toEqual([expect.stringMatching(/out of Gold Scarab \(none left, Flame Bolt V needs 1\)/)]);
    expect(m.events('supplies-low').filter((e) => /can neither/.test(e))).toEqual([]);
  });

  it('nothing it could cast with components either: the reason stays the plain one', async () => {
    m = mage(era, { know: [HEAL, 'Strength Self III'] });
    m.set('Copper Scarab', 1);
    m.fight();
    m.api.routine.start(profile({}, { modules: { ...ALL_MODULES_OFF, combat: true, vitals: true } }));
    await m.step(25_000, m.blows);
    expect(m.reports).toEqual([expect.stringContaining('the macro has nothing it can attack with')]);
  });

  it('a melee fighter carrying a few tapers hears nothing of components', () => {
    const w = new SupplyWatch();
    const input: SupplyInput = {
      now: 0, trained: (s) => s === 'Heavy Weapons', strongest: () => [{ id: 1, name: BOLT, components: ['Prismatic Taper'] }], booster: () => undefined,
      items: [{ guid: 1, name: 'Tachi', where: 'equipped', mask: 0x100000, itemType: 1 }, { guid: 2, name: 'Prismatic Taper', where: 'main pack', stack: 3 }] as AgentItem[],
    };
    expect(w.look(input).lines.filter((l) => l.kind === 'components')).toEqual([]);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('the other supplies a routine runs out of', () => {
  let era: Era;
  beforeAll(async () => { era = await loadEra('end of retail'); });
  const archer = (arrows: AgentItem[]): NonNullable<typeof m> => {
    const a = mage(era, { know: [HEAL] });
    a.host.spells = () => [];
    Object.assign(a.host, { skillList: () => [{ id: 47, name: 'Missile Weapons', training: 'trained', base: 200, buffed: 200 }] });
    a.host.me.combatMode = 'missile';
    a.host.inv = [{ guid: 0x80003000, name: 'Yumi', where: 'equipped', slot: 'MissileWeapon', mask: 0x400000, itemType: 0x100, ammoType: 1 } as AgentItem, ...arrows];
    a.host.attack = () => { a.host.sent.push('attack'); if (!a.host.inv.some((i) => i.slot === 'MissileAmmo')) a.api.pushChat('You are out of ammunition!', 0); };
    a.fight();
    a.api.routine.start(profile({}, { modules: { ...ALL_MODULES_OFF, combat: true } }));
    return a;
  };

  it('a bow with nothing to fire: no attack order over and over, and the reason names the ammunition', async () => {
    // A second bow in the pack takes the same arrows and is none.
    m = archer([{ guid: 0x80003002, name: 'Shouyumi', where: 'main pack', fits: 'MissileWeapon', validLocations: 0x400000, itemType: 0x100, ammoType: 1 } as AgentItem]);
    await m.step(60_000, m.blows);
    expect(m.host.sent.filter((x) => x === 'attack')).toEqual([]);
    expect(m.reports).toEqual([expect.stringContaining('your Yumi is out of ammunition: nothing you carry fits it')]);
  });

  it.each([['on the string', { where: 'equipped', slot: 'MissileAmmo', mask: 0x800000 }], ['on the string, its kind not known', { where: 'equipped', slot: 'MissileAmmo', mask: 0x800000, ammoType: undefined }],
    ['in the pack, their kind not known', { where: 'main pack', fits: 'MissileAmmo', validLocations: 0x800000, ammoType: undefined }],
    ['in a side pack', { where: 'Sack', fits: 'MissileAmmo', validLocations: 0x800000 }]])('the inverse: arrows %s are shot (or wielded)', async (_w, o) => {
    m = archer([{ guid: 0x80003001, name: 'Arrow', itemType: 0x100, ammoType: 1, stack: 50, ...o } as AgentItem]);
    await m.step(4000, m.blows);
    expect(m.host.sent.some((x) => x === 'attack' || x === `wield ${(0x80003001).toString(16)}`), m.log()).toBe(true);
  });

  it('mana stones the profile lists and none left: said once; a profile that lists none hears nothing', async () => {
    for (const listed of [true, false]) {
      m?.api.routine.stop();
      m = mage(era);
      const ring = { guid: 0x80004000, name: 'Ring', where: 'equipped', itemType: 0x8 } as AgentItem;
      m.host.inv.push(ring);
      m.host.appraised.push(ring.guid);
      m.host.appraisalDatas.set(ring.guid, { int: { 107: 10, 108: 1000 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
      m.api.routine.start(profile({}, { vtank: { ...emptyVtankData(), consumables: listed ? ['Major Mana Stone'] : [] } }));
      await m.step(20_000);
      expect(m.events('routine')).toEqual(listed ? [expect.stringMatching(/^out of mana charges: Ring is at or below 33% of its mana/)] : []);
    }
  });
});

describe('what the server said of components (PlayerState)', () => {
  it("retail's own reading stays (absent = false) while the agent's word is unknown until the server speaks", () => {
    const p = new PlayerState();
    p.seedSpellComponentsRequired(undefined);
    expect([p.spellComponentsRequired, p.spellComponentsSaid]).toEqual([false, undefined]);
    p.applyServerBool(PropertyBool.SpellComponentsRequired, false);
    expect(p.spellComponentsSaid).toBe(false);
    p.applyServerBool(PropertyBool.SpellComponentsRequired, true);
    expect([p.spellComponentsRequired, p.spellComponentsSaid]).toEqual([true, true]);
    p.endCharacterSession();
    expect(p.spellComponentsSaid).toBeUndefined();
  });
});
