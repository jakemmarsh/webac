/**
 * BUG.ac1999-stat-row-colour — "why are these all green?" (Jake's level 3
 * AC1999 character, unbuffed: every Skills-tab number drawn green).
 *
 * The shared panel drew a skill row green unless it was lowered, in every era.
 * That was a misreading of end of retail too (BUG.stat-row-plain-unbuffed):
 * SkillInfoRegion::Update @ 004f1ae0 calls SetTextWithFont(text, 0, index) with
 * index 0 by default, 1 when the raw skill is below the value less the vitae
 * modifier, 2 when above; AttributeInfoRegion::Update @ 004f1910 the same
 * without vitae, Attribute2ndInfoRegion::Update @ 004f19e0 on a vital's maximum.
 * The index picks from the row value's p27 (0x21000045:0x10000248:0x1000012b:
 * white, green, red; read from the DAT below).
 *
 * The 1999 client.exe's rows are one class for skills, attributes and
 * vitals (constructor @ 0x005b24c0; value setters @ 0x005b2930 and, for a
 * vital's "cur/max", 0x005b2a60): the value is drawn in the text's own style
 * (UI+0x1a8, (0xd2, 0xd2, 0xc8)) unless the enchantments' part of it
 * (0x005b2ca0, vitae taken out by 0x005b2b90) is above 0 or an enchantment
 * touches the stat (0x005b2d30 → 0x0052b420): green (UI+0x1a4, (0, 0xff, 0));
 * below 0: red (UI+0x1a0, (0xff, 0, 0)). The colours are the UI constructor's
 * @ 0x004c4af0.
 *
 * An era rule (eraClientRules().statRowColours) read by the shared panel.
 * The eras differ in the plain colour (white / 0xd2d2c8) and in 1999 drawing
 * cancelled-out enchantments green.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { parseLayoutDesc, parseMasterProperty, setMasterPropertyTypes, resolveLayoutDesc } from '@ac/dat-parser';
import { textStyleFromDesc } from '../packages/renderer/src/ui/DatTextStyle.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { eraProfile, ERA_PROFILES } from '../packages/renderer/src/era/EraProfiles.js';
import {
  statRowTone1999, statRowValueColor, statEnchanted1999, STAT_ROW_COLORS_1999, STAT_ROW_VALUE_COLORS, argbToCss, type StatRow1999,
} from '../packages/renderer/src/ui/SkillDisplay.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

const skill = (value: number, base: number, enchanted = false): StatRow1999 => ({ kind: 'skill', value, base, enchanted });
const attr = (value: number, base: number, enchanted = false): StatRow1999 => ({ kind: 'attribute', value, base, enchanted });
const vital = (max: number, base: number, enchanted = false): StatRow1999 => ({ kind: 'vital', value: 5, max, base, enchanted });

describe('the 1999 row colours are the 1999 client\'s own', () => {
  it('the text\'s own (0xd2, 0xd2, 0xc8), green (0, 0xff, 0), red (0xff, 0, 0)', () => {
    expect([...STAT_ROW_COLORS_1999]).toEqual([0xffd2d2c8, 0xff00ff00, 0xffff0000]);
  });
});

describe('statRowTone1999 (0x005b2930 / 0x005b2a60)', () => {
  it('an unenchanted skill is plain, never green (Bow 70, Melee Defense 75, Appraise Weapon 46)', () => {
    for (const v of [70, 75, 46]) expect(statRowTone1999(skill(v, v), 1)).toBe(0);
  });
  it('raised by an enchantment: green; lowered: red', () => {
    expect(statRowTone1999(skill(85, 70, true), 1)).toBe(1);
    expect(statRowTone1999(skill(60, 70, true), 1)).toBe(2);
  });
  it('enchantments that cancel out still read green (the enchanted flag at delta 0)', () => {
    expect(statRowTone1999(skill(70, 70, true), 1)).toBe(1);
  });
  it('vitae alone leaves a skill plain: its part is taken out first (0x005b2b90)', () => {
    // 5 % vitae: round(70 x 0.95) = 67.
    expect(statRowTone1999(skill(67, 70), 0.95)).toBe(0);
    // Under vitae and a +10 buff: green; under vitae and a -10 debuff: red.
    expect(statRowTone1999(skill(77, 70, true), 0.95)).toBe(1);
    expect(statRowTone1999(skill(57, 70, true), 0.95)).toBe(2);
  });
  it('attributes follow the same rule (vitae never touches them)', () => {
    expect(statRowTone1999(attr(65, 65), 0.9)).toBe(0);
    expect(statRowTone1999(attr(80, 65, true), 1)).toBe(1);
    expect(statRowTone1999(attr(55, 65, true), 1)).toBe(2);
    expect(statRowTone1999(attr(65, 65, true), 1)).toBe(1);
  });
  it('a vital is toned by its maximum\'s enchantments, vitae taken out', () => {
    expect(statRowTone1999(vital(40, 40), 1)).toBe(0);
    expect(statRowTone1999(vital(38, 40), 0.95)).toBe(0);
    expect(statRowTone1999(vital(50, 40, true), 1)).toBe(1);
    expect(statRowTone1999(vital(30, 40, true), 1)).toBe(2);
  });
});

describe('statEnchanted1999 (0x0052b420)', () => {
  const SKILL = 0x10; const ATTR = 0x1;
  it('needs the stat\'s type bit and this key', () => {
    expect(statEnchanted1999([{ statModType: SKILL | 0x1000, statModKey: 6 }], SKILL, 6)).toBe(true);
    expect(statEnchanted1999([{ statModType: SKILL | 0x1000, statModKey: 7 }], SKILL, 6)).toBe(false);
    expect(statEnchanted1999([{ statModType: ATTR | 0x1000, statModKey: 6 }], SKILL, 6)).toBe(false);
    expect(statEnchanted1999([], SKILL, 6)).toBe(false);
  });
  it('a multiple-stat mod (0x2000) of the type counts for any key', () => {
    expect(statEnchanted1999([{ statModType: SKILL | 0x2000, statModKey: 0 }], SKILL, 6)).toBe(true);
    expect(statEnchanted1999([{ statModType: ATTR | 0x2000, statModKey: 0 }], SKILL, 6)).toBe(false);
  });
  it('vitae and cooldowns are not enchantments of the stat', () => {
    expect(statEnchanted1999([{ isVitae: true, statModType: SKILL | 0x2000 }], SKILL, 6)).toBe(false);
    expect(statEnchanted1999([{ statModType: SKILL | 0x2000 | 0x800000 }], SKILL, 6)).toBe(false);
    expect(statEnchanted1999([{ isCooldown: true, statModType: SKILL, statModKey: 6 }], SKILL, 6)).toBe(false);
  });
});

describe('statRowValueColor by era rule', () => {
  it('ac1999: the tone and the 1999 colour for it', () => {
    expect(statRowValueColor('ac1999', skill(70, 70), 1)).toEqual({ colorIndex: 0, argb: 0xffd2d2c8 });
    expect(statRowValueColor('ac1999', skill(85, 70, true), 1)).toEqual({ colorIndex: 1, argb: 0xff00ff00 });
    expect(statRowValueColor('ac1999', skill(60, 70, true), 1)).toEqual({ colorIndex: 2, argb: 0xffff0000 });
    expect(statRowValueColor('ac1999', skill(67, 70), 0.95)).toEqual({ colorIndex: 0, argb: 0xffd2d2c8 });
  });
  it('eor: a skill is plain unless enchantments move it; vitae is never a debuff (004f1ae0)', () => {
    expect(statRowValueColor('eor', skill(70, 70), 1)).toEqual({ colorIndex: 0 });
    expect(statRowValueColor('eor', skill(85, 70, true), 1)).toEqual({ colorIndex: 1 });
    expect(statRowValueColor('eor', skill(376, 627), 0.6)).toEqual({ colorIndex: 0 });
    expect(statRowValueColor('eor', skill(396, 627, true), 0.6)).toEqual({ colorIndex: 1 });
    expect(statRowValueColor('eor', skill(600, 627, true), 1)).toEqual({ colorIndex: 2 });
    // End of retail has no "enchanted" test: enchantments that cancel out read plain.
    expect(statRowValueColor('eor', skill(70, 70, true), 1)).toEqual({ colorIndex: 0 });
  });
  it('eor: an attribute against its raw value (004f1910)', () => {
    expect(statRowValueColor('eor', attr(65, 65), 1)).toEqual({ colorIndex: 0 });
    expect(statRowValueColor('eor', attr(65, 65, true), 1)).toEqual({ colorIndex: 0 });
    expect(statRowValueColor('eor', attr(80, 65, true), 1)).toEqual({ colorIndex: 1 });
    expect(statRowValueColor('eor', attr(55, 65, true), 1)).toEqual({ colorIndex: 2 });
  });
  it('eor: a vital by its maximum, the vitae modifier taken out, against the raw maximum (004f19e0)', () => {
    expect(statRowValueColor('eor', vital(40, 40), 1)).toEqual({ colorIndex: 0 });
    expect(statRowValueColor('eor', vital(50, 40, true), 1)).toEqual({ colorIndex: 1 });
    expect(statRowValueColor('eor', vital(30, 40, true), 1)).toEqual({ colorIndex: 2 });
    // 5 % vitae alone: ftol(40 x 0.95) = 38.
    expect(statRowValueColor('eor', vital(38, 40), 0.95)).toEqual({ colorIndex: 0 });
    expect(statRowValueColor('eor', vital(48, 40, true), 0.95)).toEqual({ colorIndex: 1 });
  });
  it('the DAT-less row colours are the p27\'s', () => {
    expect([...STAT_ROW_VALUE_COLORS]).toEqual([0xffffffff, 0xff00ff00, 0xffff0000]);
  });
});

const hasEolDats = existsSync(DAT_PATHS.local) && existsSync(DAT_PATHS.portal);
describe.skipIf(!hasEolDats)('DAT ground truth: the row value 0x21000045:0x10000248:0x1000012b', () => {
  let style: ReturnType<typeof textStyleFromDesc>;
  beforeAll(() => {
    const portal = openDat(DAT_PATHS.portal);
    const local = openDat(DAT_PATHS.local);
    setMasterPropertyTypes(parseMasterProperty(portal.getReader(0x39000001)));
    const raw = (id: number) => (local.getFileData(id) ? parseLayoutDesc(local.getReader(id)) : null);
    const layout = resolveLayoutDesc(raw(0x21000045)!, raw as never);
    const row = layout.elements.get(0x10000248)!;
    const value = row.children.get(0x1000012b)!;
    style = textStyleFromDesc(value);
  });
  it('its p27 is white, green, red: the colours of index 0 / 1 / 2', () => {
    expect(style.colorTable.map((c) => c >>> 0)).toEqual([...STAT_ROW_VALUE_COLORS]);
  });
});

describe('the era rule', () => {
  it('only the 1999 profile has the 1999 rows; end of retail and every Dark Majesty profile keep end of retail\'s', () => {
    expect(eraClientRules(null).statRowColours).toBe('eor');
    for (const p of Object.values(ERA_PROFILES)) {
      expect(eraClientRules(p).statRowColours, p.id).toBe(p.login.protocol === 'ac1999' ? 'ac1999' : 'eor');
    }
    expect(eraClientRules(eraProfile('ac1999-retail')).statRowColours).toBe('ac1999');
  });
});

describe('the shared character panel draws its rows by the rule (behavioral)', () => {
  let H: GameUIFixture;
  beforeAll(async () => { H = await mountGameUI(); }, 60_000);
  afterAll(() => H?.teardown());

  const norm = (c: string): string => { const el = H.win.document.createElement('span'); el.style.color = c; return el.style.color; };
  const SKILLS = [
    { id: 2, name: 'Bow', status: 'Trained', effective: 70, base: 70 },
    { id: 6, name: 'Melee Defense', status: 'Trained', effective: 85, base: 75 },
    { id: 7, name: 'Missile Defense', status: 'Trained', effective: 41, base: 51 },
    { id: 3, name: 'Appraise Weapon', status: 'Untrained', effective: 46, base: 46 },
  ];
  const a = (base: number, buffed: number) => ({ base, buffed, ranks: 0, innate: base, xp: 0 });
  /** The colour each value's text is drawn in, by the value's text. */
  function colours(render: (c: HTMLElement) => void, texts: string[]): Record<string, string> {
    const c = H.win.document.createElement('div');
    render(c);
    const out: Record<string, string> = {};
    for (const t of texts) {
      const span = ([...c.querySelectorAll('span')] as HTMLElement[]).find((e) => e.textContent === t);
      expect(span, t).toBeTruthy();
      out[t] = span!.style.color;
    }
    return out;
  }
  function setEra(id: string | null): void {
    H.ui.setClientRules(eraClientRules(id ? eraProfile(id) : null));
    H.ui.charInfo.skills = SKILLS.map((s) => ({ ...s }));
    H.ui.charInfo.attributes = { strength: a(65, 65), endurance: a(40, 55), coordination: a(50, 42), quickness: a(31, 31), focus: a(32, 32), self: a(33, 33) };
    H.ui.charInfo.vitals = {
      health: { current: 20, max: 28, baseMax: 28, raises: 0 },
      stamina: { current: 30, max: 61, baseMax: 51, raises: 0 },
      mana: { current: 9, max: 12, baseMax: 19, raises: 0 },
    };
  }

  it('a 1999 world: unenchanted values plain (0xd2d2c8), raised green, lowered red, in all three lists', () => {
    setEra('ac1999-retail');
    const [plain, green, red] = STAT_ROW_COLORS_1999.map((c) => norm(argbToCss(c)));
    expect(colours((c) => H.ui.renderSkillsTab(c), ['70', '85', '41', '46'])).toEqual({ 70: plain, 85: green, 41: red, 46: plain });
    expect(colours((c) => H.ui.renderAttributesOnly(c), ['65', '55', '42'])).toEqual({ 65: plain, 55: green, 42: red });
    expect(colours((c) => H.ui.renderVitalsOnly(c), ['20/28', '30/61', '9/12'])).toEqual({ '20/28': plain, '30/61': green, '9/12': red });
  });

  for (const id of [null, 'classic-dereth']) {
    it(`${id ?? 'end of retail'}: unenchanted values white, raised green, lowered red, in all three lists`, () => {
      if (id) expect(eraProfile(id), 'a Dark Majesty profile').toBeTruthy();
      setEra(id);
      const [white, green, red] = STAT_ROW_VALUE_COLORS.map((c) => norm(argbToCss(c)));
      expect(colours((c) => H.ui.renderSkillsTab(c), ['70', '85', '41', '46'])).toEqual({ 70: white, 85: green, 41: red, 46: white });
      expect(colours((c) => H.ui.renderAttributesOnly(c), ['65', '55', '42'])).toEqual({ 65: white, 55: green, 42: red });
      expect(colours((c) => H.ui.renderVitalsOnly(c), ['20/28', '30/61', '9/12'])).toEqual({ '20/28': white, '30/61': green, '9/12': red });
      const c = H.win.document.createElement('div');
      H.ui.renderSkillsTab(c);
      expect(c.querySelector('[data-ac-stat-color]')).toBeNull();
    });

    it(`${id ?? 'end of retail'}: vitae alone colours nothing; a vital with no raw maximum stays plain`, () => {
      setEra(id);
      H.ui.lastVitaeMultiplier = 0.95;
      try {
        H.ui.charInfo.skills = [{ id: 2, name: 'Bow', status: 'Trained', effective: 66, base: 70 }];
        H.ui.charInfo.vitals = { health: { current: 20, max: 38, baseMax: 40, raises: 0 }, stamina: { current: 30, max: 57, raises: 0 } };
        const white = norm('#ffffff');
        expect(colours((c) => H.ui.renderSkillsTab(c), ['66'])).toEqual({ 66: white });
        expect(colours((c) => H.ui.renderVitalsOnly(c), ['20/38', '30/57'])).toEqual({ '20/38': white, '30/57': white });
      } finally { H.ui.lastVitaeMultiplier = 1; }
    });
  }
});
