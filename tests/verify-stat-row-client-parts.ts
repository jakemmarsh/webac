/**
 * BUG.stat-row-plain-unbuffed, live-check follow-up — the stat rows compare
 * the retail client's own values, not the server-style ones we display.
 *
 * Local ACE, character "Claude": level 9, no enchantments, vitae 0.92,
 * PropertyInt 326 (Jack of All Trades) = 1. Its sheet (ACE CreatureSkill
 * Current / Base): Dirty Fighting 76 / 77, Heavy Weapons 98 / 101, Melee
 * Defense 89 / 91, Shield 117 / 122, Jump 103 / 106, Arcane Lore 12 / 8,
 * Loyalty 10 / 5, Salvaging 10 / 5, Magic Defense 12 / 8, Healing 44 / 42,
 * Missile Weapons 56 / 55, Run 56 / 55. Every row drew green.
 *
 * Retail, CACQualities::InqSkill @ 00592660: raw 1 is the formula over raw
 * attributes (InqSkillBaseLevel @ 00592140) + ranks + init level + PropertyInt
 * 365 + 10 for a mastery augmentation. Raw 0 runs CEnchantmentRegistry::
 * EnchantSkill @ 005947b0 (vitae, the lists, truncated) and THEN adds 5 when
 * PropertyInt 326 is set and 2 x PropertyInt 344 on a specialized skill.
 * SkillInfoRegion::Update @ 004f1ae0 draws index 1 (green) when raw < current
 * - vitae modifier (GetVitaeModifier @ 004f0fa0, ftol(raw x vitae) - raw).
 *
 * So:
 *  - Jack of All Trades makes every skill row green in retail: it is in the
 *    current value and not in the raw one. "Claude" all green is retail.
 *  - Without it the rows must be plain, with or without vitae. Ours was not:
 *    ACE rounds where the client truncates (77 x 0.92 = 70.84: 71 / 70), so
 *    `effective - vitae modifier - base` was +1 on such skills. The rows now
 *    take the client's own arithmetic (ClientEnchantParts).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import {
  EnchantmentManager, StatModType, VITAE_SPELL_ID, AttributeSystem, AttributeId, SkillSystem, SkillId, SkillAdvancementClass,
  VitalId, PropertyInt,
  clientEnchantParts, getSkillClientParts, getSkillCurrent, getSkillBaseValue, playerStatModsFromIntProps,
  type EnchantmentRegistryEntry, type PlayerStatMods,
} from '@ac/shared';
import type { SkillBase, SkillFormula } from '@ac/dat-parser';
import { PlayerState } from '../packages/renderer/src/player/PlayerState.js';
import { statRowValueColor, skillFooterTitleRuns, skillRowTone, statRowTone1999, vitaeDelta1999 } from '../packages/renderer/src/ui/SkillDisplay.js';

const { SecondAtt, Skill, SingleStat, Multiplicative, Additive, Vitae } = StatModType;
let nextCategory = 5000;
function ench(p: { statModType: number; statModKey: number; statModValue: number; spellId?: number; layer?: number; spellCategory?: number }): EnchantmentRegistryEntry {
  return {
    spellId: p.spellId ?? nextCategory, layer: p.layer ?? 1, spellCategory: p.spellCategory ?? nextCategory++, powerLevel: 100,
    startTime: 0, duration: 1800, casterGuid: 0x50000001,
    statModType: p.statModType, statModKey: p.statModKey, statModValue: Math.fround(p.statModValue), spellSetId: 0,
  };
}
const vitae = (v: number): EnchantmentRegistryEntry =>
  ench({ spellId: VITAE_SPELL_ID, layer: 0, spellCategory: 204, statModType: Vitae | SecondAtt | Skill | Multiplicative, statModKey: 0, statModValue: v });
const NO_MODS: PlayerStatMods = playerStatModsFromIntProps(() => undefined);
const JACK: PlayerStatMods = { ...NO_MODS, augmentationJackOfAllTrades: 1 };

const formula = (attr1: number): SkillFormula => ({ w: 0, x: 1, y: 0, z: 1, attr1, attr2: 0 });
// Run = Quickness / 1, so the raw skill is the Quickness given.
const SKILL_TABLE = new Map<number, SkillBase>([[SkillId.Run, {
  description: '', name: '', iconId: 0, trainedCost: 0, specializedCost: 0, category: 0, chargenUse: 0,
  minLevel: 1, formula: formula(3), upperBound: 0, lowerBound: 0, learnMod: 0,
}]]);
const withRaw = (raw: number): AttributeSystem =>
  new AttributeSystem({ strength: 100, endurance: 100, coordination: 100, quickness: raw, focus: 100, self: 100 });

/** The live character's skills: [name, ACE Current shown, raw]. */
const CLAUDE: Array<[string, number, number]> = [
  ['Dirty Fighting', 76, 77], ['Heavy Weapons', 98, 101], ['Melee Defense', 89, 91], ['Shield', 117, 122], ['Jump', 103, 106],
  ['Arcane Lore', 12, 8], ['Loyalty', 10, 5], ['Salvaging', 10, 5], ['Magic Defense', 12, 8], ['Healing', 44, 42],
  ['Missile Weapons', 56, 55], ['Run', 56, 55],
];
const V = Math.fround(0.92);

describe('the live character, vitae 0.92 and no enchantments', () => {
  const m = new EnchantmentManager();
  m.upsertRegistryEntry(vitae(0.92));
  const s = new SkillSystem(new Map());

  it('the fixture is that character: ACE Current under Jack of All Trades gives the numbers its sheet shows', () => {
    for (const [name, shown, raw] of CLAUDE) {
      expect(getSkillBaseValue(s, SkillId.Run, SKILL_TABLE, withRaw(raw), JACK), name).toBe(raw);
      expect(getSkillCurrent(s, SkillId.Run, SKILL_TABLE, withRaw(raw), m, JACK), name).toBe(shown);
    }
  });

  it('without Jack of All Trades every skill compares equal: delta 0, the row plain', () => {
    for (const [name, , raw] of CLAUDE) {
      const parts = getSkillClientParts(s, SkillId.Run, SKILL_TABLE, withRaw(raw), m, NO_MODS);
      expect(parts.enchantDelta, name).toBe(0);
      expect(parts.vitaeModifier, name).toBe(Math.trunc(Math.fround(raw * V)) - raw);
      const shown = getSkillCurrent(s, SkillId.Run, SKILL_TABLE, withRaw(raw), m, NO_MODS);
      expect(statRowValueColor('eor', { kind: 'skill', value: shown, base: raw, enchanted: false, enchantDelta: parts.enchantDelta }, V), name)
        .toEqual({ colorIndex: 0 });
    }
  });

  it('the displayed (ACE-rounded) numbers alone would mis-tone some of them, which is why the parts decide', () => {
    // 77 x 0.92 = 70.84: ACE shows 71, the client's vitae modifier is 70 - 77.
    expect(getSkillCurrent(s, SkillId.Run, SKILL_TABLE, withRaw(77), m, NO_MODS)).toBe(71);
    expect(skillRowTone(71, 77, V)).toBe('raised');
    expect(getSkillClientParts(s, SkillId.Run, SKILL_TABLE, withRaw(77), m, NO_MODS).enchantDelta).toBe(0);
  });

  it('with Jack of All Trades (the character as it is) retail draws every one green: +5 is in the current value only (00592660)', () => {
    for (const [name, shown, raw] of CLAUDE) {
      const parts = getSkillClientParts(s, SkillId.Run, SKILL_TABLE, withRaw(raw), m, JACK);
      expect(parts.enchantDelta, name).toBe(5);
      expect(statRowValueColor('eor', { kind: 'skill', value: shown, base: raw, enchanted: false, enchantDelta: parts.enchantDelta }, V), name)
        .toEqual({ colorIndex: 1 });
    }
    // The line: "Shield: 117 (-10) (+5)".
    const parts = getSkillClientParts(s, SkillId.Run, SKILL_TABLE, withRaw(122), m, JACK);
    expect(skillFooterTitleRuns('Shield', 117, 122, V, parts)).toEqual([
      { text: 'Shield: 117', colorIndex: 0 }, { text: ' (-10)', colorIndex: 3 }, { text: ' (+5)', colorIndex: 1 },
    ]);
  });

  it('no vitae: plain without the augmentation, +5 with it', () => {
    const none = new EnchantmentManager();
    for (const [name, , raw] of CLAUDE) {
      expect(getSkillClientParts(s, SkillId.Run, SKILL_TABLE, withRaw(raw), none, NO_MODS), name).toEqual({ vitaeModifier: 0, enchantDelta: 0 });
      expect(getSkillClientParts(s, SkillId.Run, SKILL_TABLE, withRaw(raw), none, JACK).enchantDelta, name).toBe(5);
    }
  });
});

describe('real buffs and debuffs still tone the row, with and without vitae', () => {
  const s = new SkillSystem(new Map());
  const cases: Array<[string, EnchantmentRegistryEntry, 1 | 2]> = [
    ['an additive skill buff', ench({ statModType: Skill | SingleStat | Additive, statModKey: SkillId.Run, statModValue: 10 }), 1],
    ['an additive skill debuff', ench({ statModType: Skill | SingleStat | Additive, statModKey: SkillId.Run, statModValue: -10 }), 2],
    ['an attribute buff feeding the formula', ench({ statModType: StatModType.Attribute | SingleStat | Additive, statModKey: AttributeId.Quickness, statModValue: 15 }), 1],
    ['an attribute debuff feeding the formula', ench({ statModType: StatModType.Attribute | SingleStat | Additive, statModKey: AttributeId.Quickness, statModValue: -15 }), 2],
  ];
  for (const withVitae of [false, true]) {
    for (const [what, e, index] of cases) {
      it(`${what}${withVitae ? ' under vitae' : ''}: index ${index}`, () => {
        const m = new EnchantmentManager();
        if (withVitae) m.upsertRegistryEntry(vitae(0.92));
        m.upsertRegistryEntry(e);
        for (const raw of [55, 77, 101, 122]) {
          const d = getSkillClientParts(s, SkillId.Run, SKILL_TABLE, withRaw(raw), m, NO_MODS).enchantDelta;
          expect(statRowValueColor('eor', { kind: 'skill', value: 0, base: raw, enchanted: true, enchantDelta: d }, 1), String(raw)).toEqual({ colorIndex: index });
        }
      });
    }
  }
  it('the specialization aura (PropertyInt 344) is in the current value only, like Jack of All Trades', () => {
    const spec = new SkillSystem(new Map());
    spec.setSkill(SkillId.Run, SkillAdvancementClass.Specialized, 0, 0);
    const mods = { ...NO_MODS, lumAugSkilledSpec: 3 };
    expect(getSkillClientParts(spec, SkillId.Run, SKILL_TABLE, withRaw(100), new EnchantmentManager(), mods).enchantDelta).toBe(6);
  });
  it('PropertyInt 365 and a mastery augmentation are in the raw value too, so they colour nothing', () => {
    const mods = { ...NO_MODS, lumAugAllSkills: 4, enlightenment: 2 };
    const m = new EnchantmentManager();
    m.upsertRegistryEntry(vitae(0.92));
    for (const raw of [55, 77, 101]) expect(getSkillClientParts(s, SkillId.Run, SKILL_TABLE, withRaw(raw), m, mods).enchantDelta, String(raw)).toBe(0);
  });
});

describe('clientEnchantParts', () => {
  it('truncates as the client does and keeps the vitae step in float32', () => {
    // 20 x 0.95f is 18.9999998 in double and 19.0 in float32.
    expect(clientEnchantParts(20, 20, Math.fround(0.95), 1, 0)).toEqual({ vitaeModifier: -1, enchantDelta: 0 });
    expect(clientEnchantParts(77, 77, V, 1, 0)).toEqual({ vitaeModifier: -7, enchantDelta: 0 });
  });
  it('a value at or under 0.5 is 0 (005947b0); a vital floors at 5', () => {
    expect(clientEnchantParts(10, 10, 1, 1, -30).enchantDelta).toBe(-10);
    expect(clientEnchantParts(40, 40, 1, 1, -100, 0, 5).enchantDelta).toBe(-35);
  });
});

describe('vital maximums (Attribute2ndInfoRegion::Update @ 004f19e0)', () => {
  function player(endurance: number): PlayerState {
    const ps = new PlayerState();
    ps.attributes.setInnate(AttributeId.Endurance, endurance);
    return ps;
  }
  it('vitae alone compares equal for every maximum, whatever ACE rounds the shown number to', () => {
    for (const end of [40, 55, 77, 80, 101, 122, 200]) {
      const ps = player(end);
      ps.enchantments.upsertRegistryEntry(vitae(0.92));
      for (const id of [VitalId.Health, VitalId.Stamina, VitalId.Mana]) {
        expect(ps.getVitalRowParts(id).enchantDelta, `End ${end} vital ${id}`).toBe(0);
      }
    }
  });
  it('a max-health buff is green, a debuff red, under vitae too; Enlightenment and gear health colour nothing', () => {
    for (const withVitae of [false, true]) {
      const ps = player(80);
      ps.serverIntProps.set(PropertyInt.Enlightenment, 2);
      ps.serverIntProps.set(PropertyInt.GearMaxHealth, 3);
      if (withVitae) ps.enchantments.upsertRegistryEntry(vitae(0.92));
      expect(ps.getVitalRowParts(VitalId.Health).enchantDelta).toBe(0);
      const buff = ench({ statModType: SecondAtt | SingleStat | Additive, statModKey: 1, statModValue: 25 });
      ps.enchantments.upsertRegistryEntry(buff);
      expect(ps.getVitalRowParts(VitalId.Health).enchantDelta).toBe(25);
      ps.enchantments.loadRegistry([...(withVitae ? [vitae(0.92)] : []), ench({ statModType: SecondAtt | SingleStat | Additive, statModKey: 1, statModValue: -8 })]);
      expect(ps.getVitalRowParts(VitalId.Health).enchantDelta).toBe(-8);
    }
  });
  it('PlayerState.getSkillRowParts is the same client arithmetic', () => {
    const ps = player(80);
    ps.attributes.setInnate(AttributeId.Quickness, 77);
    ps.enchantments.upsertRegistryEntry(vitae(0.92));
    expect(ps.getSkillRowParts(SkillId.Run, SKILL_TABLE)).toEqual({ vitaeModifier: -7, enchantDelta: 0 });
    ps.serverIntProps.set(PropertyInt.AugmentationJackOfAllTrades, 1);
    expect(ps.getSkillRowParts(SkillId.Run, SKILL_TABLE).enchantDelta).toBe(5);
  });
});

describe('the 1999 row under vitae: the vitae part in float32, as the value is computed', () => {
  it('an unenchanted skill stays plain for every raw value at the live vitae steps', () => {
    for (const v of [0.95, 0.92, 0.9, 0.85, 0.6]) {
      const m = new EnchantmentManager();
      m.upsertRegistryEntry(vitae(v));
      const s = new SkillSystem(new Map());
      for (let raw = 1; raw <= 400; raw++) {
        const shown = getSkillCurrent(s, SkillId.Run, SKILL_TABLE, withRaw(raw), m, NO_MODS);
        expect(statRowTone1999({ kind: 'skill', value: shown, base: raw, enchanted: false }, Math.fround(v)), `raw ${raw} vitae ${v}`).toBe(0);
      }
    }
  });
  it('10 x 0.95f: 9.5 in float32, so the vitae part is 10 - 10 = 0 as the value rounds to 10', () => {
    expect(vitaeDelta1999({ kind: 'skill', base: 10 }, Math.fround(0.95))).toBe(0);
  });
});

describe('the shared panel, fed by the real PlayerState (behavioral)', () => {
  let H: GameUIFixture;
  beforeAll(async () => { H = await mountGameUI(); H.ui.skillTable = { skills: SKILL_TABLE }; }, 60_000);
  afterAll(() => H?.teardown());
  const norm = (c: string): string => { const el = H.win.document.createElement('span'); el.style.color = c; return el.style.color; };

  /** The Run row's value colour and the footer line for a character with this raw Run. */
  function run(raw: number, jack: boolean, extra: EnchantmentRegistryEntry[] = []): { shown: number; colour: string; line: string } {
    const ps = new PlayerState();
    ps.attributes.setInnate(AttributeId.Quickness, raw);
    ps.enchantments.loadRegistry([vitae(0.92), ...extra]);
    if (jack) ps.serverIntProps.set(PropertyInt.AugmentationJackOfAllTrades, 1);
    H.ui.lastVitaeMultiplier = ps.enchantments.getVitae();
    H.ui.syncFromPlayerState(ps);
    const skill = H.ui.charInfo.skills.find((sk: { id: number }) => sk.id === SkillId.Run);
    const list = H.win.document.createElement('div');
    H.ui.renderSkillsTab(list);
    const span = ([...list.querySelectorAll('span')] as HTMLElement[]).find((e) => e.textContent === `${skill.effective}`)!;
    return {
      shown: skill.effective, colour: span.style.color,
      line: skillFooterTitleRuns('Run', skill.effective, skill.base, H.ui.lastVitaeMultiplier, skill.parts).map((r) => r.text).join(''),
    };
  }

  it('vitae 0.92, no enchantments, no augmentation: every one of the live character\'s raw values draws white', () => {
    for (const [name, , raw] of CLAUDE) {
      const r = run(raw, false);
      expect(r.colour, name).toBe(norm('#ffffff'));
      expect(r.line, name).not.toMatch(/\(\+/);
    }
  });
  it('the same character with Jack of All Trades: the sheet\'s numbers, green, " (+5)" (retail, 00592660)', () => {
    for (const [name, shown, raw] of CLAUDE) {
      const r = run(raw, true);
      expect(r.shown, name).toBe(shown);
      expect(r.colour, name).toBe(norm('#00ff00'));
      expect(r.line, name).toMatch(/ \(\+5\)$/);
    }
  });
  it('a debuff under vitae draws red', () => {
    const r = run(77, false, [ench({ statModType: Skill | SingleStat | Additive, statModKey: SkillId.Run, statModValue: -10 })]);
    expect(r.colour).toBe(norm('#ff0000'));
    expect(r.line).toMatch(/ \(-10\)$/);
  });
});
