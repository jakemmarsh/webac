/**
 * BUG.agent-weaker-spell-unsaid (2026-12-26): a mage out of Pyreal Scarabs went from Force Bolt VI to Force Bolt V in its
 * routine and nothing said so; kills took three bolts, not two. The shipped AgentApi / RoutineEngine / VtMacro here say once
 * per component which spell goes out instead of which and what is missing, and stay silent when components are not the reason.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_MODULES_OFF, emptyVtankData } from '../packages/shared/src/index.ts';
import { PORTALS, loadEra, mage, needs, profile, taper, type Era, type EraName, type MageOptions } from './_harness/componentMage.ts';
import { DAT_PATHS } from './_harness/dat.ts';

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
let m: ReturnType<typeof mage> | null = null;
afterEach(() => { m?.api.routine.stop(); m = null; vi.useRealTimers(); vi.restoreAllMocks(); });

type Mage = ReturnType<typeof mage>;
const HI = 'Flame Bolt V', LO = 'Flame Bolt III', HEAL_HI = 'Heal Self V', HEAL_LO = 'Heal Self III', BUFF_HI = 'Strength Self V', BUFF_LO = 'Strength Self III';
/** The scarab a spell starts with. */
const scarab = (x: Mage, spell: string): string => x.formula(spell)[0];
const told = (x: Mage): string[] => x.events('supplies-low');
const swaps = (x: Mage): string[] => told(x).filter((e) => /instead of|going without/.test(e));
const COMBAT = { modules: { ...ALL_MODULES_OFF, vitals: true, combat: true } };

for (const eraName of Object.keys(PORTALS) as EraName[]) describe.skipIf(!existsSync(PORTALS[eraName]))(`${eraName}: a weaker spell for want of components`, () => {
  let era: Era;
  beforeAll(async () => { era = await loadEra(eraName); });
  const server: MageOptions = eraName === 'AC1999' ? { word: true, foci: false } : { word: 'silent', foci: true };

  it('attack, the server\'s charging learned by the refusal: one event naming both spells and the component', async () => {
    m = mage(era, { ...server, know: [HI, LO, HEAL_LO] });
    m.fight();
    m.api.routine.start(profile({}, COMBAT));
    await m.step(6000);
    expect(m.casts()).toContain(HI);
    expect(told(m)).toEqual([]);
    const s = scarab(m, HI);
    m.set(s, 0);
    m.host.sent.length = 0;
    let woke: string[] | null = null;
    void m.api.waitFor({ types: ['supplies-low'] }, 60_000).then((e) => { woke = e.map((x) => x.text); });
    await m.step(20_000);
    expect(m.casts()).toContain(LO);
    const want = `casting ${LO} instead of ${HI}: out of ${s} (none left, ${HI} needs 1)`;
    // The refusal, the empty stack and the weaker spell are one piece of news.
    expect(told(m), m.log()).toEqual([`your routine "Mage" is ${want}`]);
    expect(woke).toEqual([`your routine "Mage" is ${want}`]);
    expect(m.log().split(want)).toHaveLength(2);
    await m.step(60_000);
    expect(told(m).filter((e) => e.includes(s))).toHaveLength(1);
    expect(m.supplies()).toMatch(new RegExp(`${s} 0 OUT`));
  });

  it('attack, the charging already known, and again after a restock', async () => {
    m = mage(era, { ...server, know: [HI, LO, 'Flame Bolt IV'] });
    m.set(scarab(m, 'Flame Bolt IV'), 0);
    m.set(scarab(m, HI), 0);
    m.fight();
    m.api.routine.start(profile({}, COMBAT));
    await m.step(20_000);
    // Two components, each its own line; the second names the best of what is left out for it alone.
    expect(swaps(m)).toHaveLength(2);
    m.set(scarab(m, HI), 5);
    m.host.sent.length = 0;
    await m.step(6000);
    expect(m.casts()).toContain(HI);
    const before = told(m).length;
    m.set(scarab(m, HI), 0);
    await m.step(40_000);
    expect(told(m).slice(before).filter((e) => !/Taper LOW/.test(e))).toEqual([expect.stringContaining(`casting ${LO} instead of ${HI}: out of ${scarab(m, HI)}`)]);
  });

  it('missing since before the run began, in a second run too', async () => {
    m = mage(era, { ...server, know: [HI, LO] });
    m.set(scarab(m, HI), 0);
    m.fight();
    for (const n of [1, 2]) {
      m.api.routine.start(profile({}, COMBAT));
      await m.step(20_000);
      expect(told(m), `run ${n}\n${m.log()}`).toHaveLength(n);
      expect(told(m)[n - 1]).toContain(`casting ${LO} instead of ${HI}`);
      m.api.routine.stop();
    }
  });

  it('a heal and a buff: the same line', async () => {
    m = mage(era, { ...server, know: [HEAL_HI, HEAL_LO] });
    m.set(scarab(m, HEAL_HI), 0);
    m.host.me.health.current = 100;
    m.api.routine.start(profile({}, COMBAT));
    await m.step(12_000);
    expect(m.casts()).toContain(HEAL_LO);
    expect(told(m), m.log()).toEqual([expect.stringContaining(`casting ${HEAL_LO} instead of ${HEAL_HI}: out of ${scarab(m, HEAL_HI)}`)]);
    m.api.routine.stop();
    m = mage(era, { ...server, know: [BUFF_HI, BUFF_LO] });
    m.set(scarab(m, BUFF_HI), 0);
    m.api.routine.start(profile());
    await m.step(20_000);
    expect(m.casts()).toContain(BUFF_LO);
    expect(told(m), m.log()).toEqual([expect.stringContaining(`casting ${BUFF_LO} instead of ${BUFF_HI}: out of ${scarab(m, BUFF_HI)}`)]);
  });

  it('a server that charges none: nothing', async () => {
    m = mage(era, { ...server, word: eraName === 'AC1999' ? 'silent' : false, charges: false, know: [HI, LO, HEAL_LO] });
    m.host.inv = m.host.inv.filter((i) => i.itemType !== 0x1000);
    m.fight();
    m.api.routine.start(profile({}, COMBAT));
    await m.step(30_000);
    expect(m.casts()).toContain(HI);
    expect(told(m)).toEqual([]);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('what is and is not a component fallback (end of retail)', () => {
  let era: Era;
  beforeAll(async () => { era = await loadEra('end of retail'); });
  /** Knows from the start that the server charges: one spell of another scarab was refused in an earlier run. */
  const knowing = async (o: MageOptions): Promise<Mage> => {
    const x = m = mage(era, { ...o, know: [...o.know!, 'Endurance Self I'] });
    const s = scarab(x, 'Endurance Self I');
    x.set(s, 0);
    x.api.routine.start(profile());
    await x.step(6000);
    x.api.routine.stop();
    x.set(s, 100);
    await x.step(8000);
    x.host.sent.length = 0;
    return x;
  };

  it('a level over your skill, or an Excluded Scarab Type: not said', async () => {
    m = await knowing({ know: ['Flame Bolt VI', LO] });
    const skills = (m.host as unknown as { skillList: () => Array<{ buffed: number }> }).skillList();
    for (const s of skills) s.buffed = 150;
    m.set(scarab(m, 'Flame Bolt VI'), 0);
    m.fight();
    const before = told(m).length;
    m.api.routine.start(profile({}, COMBAT));
    await m.step(40_000);
    expect(m.casts()).toContain(LO);
    expect(told(m).slice(before)).toEqual([]);
    m.api.routine.stop();

    m = await knowing({ know: [HI, LO] });
    const s = scarab(m, HI);
    m.set(s, 0);
    m.fight();
    const n = told(m).length;
    m.api.routine.start(profile({}, { ...COMBAT, vtank: { ...emptyVtankData(), excludedScarabs: [s] } }));
    await m.step(40_000);
    expect(m.casts()).toContain(LO);
    expect(told(m).slice(n)).toEqual([]);
  });

  it('no level of a heal or a buff left to pay for: said that it goes without, or by what else', async () => {
    m = await knowing({ know: [LO, HEAL_HI, BUFF_HI] });
    m.set(scarab(m, HEAL_HI), 0);
    m.host.me.health.current = 100;
    m.fight();
    const n = told(m).length;
    m.api.routine.start(profile({}, COMBAT));
    await m.step(20_000);
    expect(told(m).slice(n), m.log()).toEqual([expect.stringContaining(`is going without ${HEAL_HI}: out of ${scarab(m, HEAL_HI)}`)]);
    m.api.routine.stop();

    m = await knowing({ know: [LO, HEAL_HI], kits: { chanceSkill: 210 } });
    m.set(scarab(m, HEAL_HI), 0);
    m.host.me.health.current = 100;
    const k = told(m).length;
    m.api.routine.start(profile({}, COMBAT));
    await m.step(10_000);
    expect(told(m).slice(k), m.log()).toEqual([expect.stringContaining(`using Healing Kit instead of ${HEAL_HI}`)]);
  });

  it('out for attacks and heals at once, under attack: the danger alone', async () => {
    m = await knowing({ know: [LO, HEAL_LO] });
    m.fight();
    m.host.me.health.current = 100;
    for (const s of [LO, HEAL_LO]) m.set(taper(m, s), needs(m, s, taper(m, s)) - 1);
    const n = told(m).length;
    m.api.routine.start(profile({}, COMBAT));
    await m.step(20_000, m.blows);
    expect(told(m).slice(n), m.log()).toEqual([expect.stringMatching(/can neither attack nor heal by spell/)]);
  });

  it('a weaker spell said, then no spell at all under attack: the danger is still said', async () => {
    m = await knowing({ know: [HI, LO] });
    m.set(scarab(m, HI), 0);
    m.fight();
    m.api.routine.start(profile({}, COMBAT));
    await m.step(10_000);
    expect(swaps(m).at(-1)).toContain(`instead of ${HI}`);
    m.set(scarab(m, LO), 0);
    await m.step(20_000, m.blows);
    expect(told(m).filter((e) => /can neither attack nor heal by spell/.test(e)), m.log()).toHaveLength(1);
  });

  it('a refusal the macro has no other step for is still said', async () => {
    m = mage(era, { know: [HI] });
    m.set(scarab(m, HI), 0);
    m.fight();
    m.api.routine.start(profile({}, COMBAT));
    await m.step(12_000);
    expect(told(m)).toEqual([expect.stringMatching(new RegExp(`can't cast ${HI}: out of ${scarab(m, HI)}`))]);
  });

  it('low components say the casts they are sure to pay for', async () => {
    m = mage(era, { know: [LO] });
    const t = taper(m, LO), per = needs(m, LO, t);
    m.set(t, per * 3 + 1);
    await m.step(4000);
    expect(m.supplies()).toContain(`${t} ${per * 3 + 1} LOW, at least 3 casts`);
    m.set(t, per);
    await m.step(4000);
    expect(m.supplies()).toMatch(new RegExp(`${t} ${per} LOW, at least 1 cast(,|$)`));
    m.set(t, 400);
    await m.step(4000);
    expect(m.supplies()).not.toMatch(/at least/);
  });

  it('a heal hint names the level the pack pays for; ac_cast by family still tries the highest and names what is short', async () => {
    m = await knowing({ know: [HEAL_HI, HEAL_LO] });
    expect(m.api.restoreOptions('health').spell).toContain('spell="Heal Self"');
    m.set(scarab(m, HEAL_HI), 0);
    expect(m.api.restoreOptions('health').spell).toContain(`spell="${HEAL_LO}"`);
    let r = '';
    void m.api.cast('Heal Self', 'self').then((x) => { r = x.message; });
    await m.step(12_000);
    expect(r).toContain(`out of ${scarab(m, HEAL_HI)} (none left, ${HEAL_HI} needs 1)`);
    expect(m.casts()).not.toContain(HEAL_LO);
  });
});
