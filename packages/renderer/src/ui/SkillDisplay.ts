/**
 * How retail shows a skill's value (BUG.skill-values-red-under-vitae) —
 * vitae is NEVER shown as a debuff:
 *
 *  - SkillInfoRegion::GetVitaeModifier @ 004f0fa0: with a vitae enchantment
 *    below 1.0, the modifier is ftol(raw × vitae) − raw (raw = the
 *    unenchanted skill, InqSkill(…, 1)) — negative.
 *  - The list row, SkillInfoRegion::Update @ 004f1ae0: ONE number ("%d",
 *    .rdata 0x7a0184) by SetTextWithFont(text, 0, index), the index into the
 *    row value's p27 (0x21000045:0x10000248:0x1000012b: white, green, red):
 *    0 by default, 1 when the raw skill is below the current value WITHOUT
 *    the vitae modifier, 2 when that is below the raw skill. An unenchanted
 *    skill is white, and so is one under vitae alone. (Until 2026-12-18 this
 *    read "green unless lowered" from reference/images/hud/
 *    character-panel-skills.jpg, a buffed character: BUG.stat-row-plain-unbuffed.)
 *    The two values are the client's own: CACQualities::InqSkill @ 00592660
 *    raw 1 (no enchantment, no vitae) and raw 0, which truncates
 *    (CEnchantmentRegistry::EnchantSkill @ 005947b0) and then adds Jack of
 *    All Trades' +5 and the specialization aura. Those two are not in the raw
 *    value, so retail draws every skill of such a character green (the
 *    screenshot's character, most likely). The numbers we display are ACE's
 *    (rounded), so the row and the line take the client's arithmetic from
 *    @ac/shared ClientEnchantParts (StatEnchantParts below) when it is known.
 *    Attribute rows compare the same way without vitae (AttributeInfoRegion::
 *    Update @ 004f1910), vital rows on the maximum with its own vitae modifier
 *    (Attribute2ndInfoRegion::Update @ 004f19e0, GetVitaeModifier @ 004f1130).
 *  - The footer title, gmSkillUI::DisplaySelectionFooter_Trained @ 0049b860
 *    (formats read from acclient.exe .rdata): "%s: %d" (0x7a7854) — the name
 *    and the current value, colour 0 — then, with vitae, " (%d)" (0x7a7848)
 *    the vitae modifier in colour 3, then the enchantment delta (current −
 *    vitae modifier − raw), when non-zero, " (%s%d)" (0x7a7834) with "+"
 *    (0x7a7844) in colour 1 when positive, colour 2 when negative.
 *    0x21000045:0x1000024e p27 = white, green, red, 0xFF7FFFFF.
 */
export const FOOTER_TITLE_COLORS = [0xffffffff, 0xff00ff00, 0xffff0000, 0xff7fffff] as const;

/** GetVitaeModifier: ftol(raw × vitae) − raw, 0 without (a below-1.0) vitae. */
export function skillVitaeModifier(raw: number, vitae: number): number {
  if (!(vitae < 1)) return 0;
  return Math.trunc(raw * vitae) - raw;
}

/**
 * The row value's p27 (0x21000045:0x10000248:0x1000012b, read from the DAT in
 * tests/verify-ac1999-stat-row-colour.ts): plain, raised, lowered. The DAT-less
 * fallback colours of the stat rows.
 */
export const STAT_ROW_VALUE_COLORS = [0xffffffff, 0xff00ff00, 0xffff0000] as const;

/**
 * The list row's colour (SkillInfoRegion::Update @ 004f1ae0; a vital's maximum
 * the same way, Attribute2ndInfoRegion::Update @ 004f19e0): the current value
 * with the vitae modifier taken out, against the raw one: above it 'raised'
 * (green), below it 'lowered' (red), equal 'plain' (white).
 */
export function skillRowTone(current: number, raw: number, vitae: number): 'plain' | 'raised' | 'lowered' {
  const unvitaed = current - skillVitaeModifier(raw, vitae);
  return unvitaed > raw ? 'raised' : unvitaed < raw ? 'lowered' : 'plain';
}

export interface TextRun { text: string; colorIndex: 0 | 1 | 2 | 3 }

/**
 * The retail client's own measure of a stat's enchantments (@ac/shared
 * ClientEnchantParts: PlayerState.getSkillRowParts / getVitalRowParts). The
 * value we display is the server's (ACE rounds where the client truncates), so
 * `current - vitae modifier - raw` over displayed numbers can be off by one
 * under vitae; when these are known they decide the tone and the line.
 */
export interface StatEnchantParts { vitaeModifier: number; enchantDelta: number }

/** The selected-skill footer title runs. `parts`: the client's own vitae modifier and enchantment delta, when known. */
export function skillFooterTitleRuns(name: string, current: number, raw: number, vitae: number, parts?: StatEnchantParts): TextRun[] {
  return footerRuns(`${name}: ${current}`, current, raw, vitae, parts);
}

/**
 * A selected attribute's title (gmAttributeUI::DisplaySelectionFooter_Attribute @ 0049d280): "%s: %d" the enchanted value,
 * then " (%s%d)" the enchantments' part of it. Vitae never touches an attribute.
 */
export function attributeFooterTitleRuns(name: string, buffed: number, base: number): TextRun[] {
  return footerRuns(`${name}: ${buffed}`, buffed, base, 1);
}

/** A selected vital's (_Vital @ 0049d6b0): "%s: %d/%d" (0x7a7f60) now and the most, then the vitae and the enchantments' parts of the most. */
export function vitalFooterTitleRuns(name: string, current: number, max: number, baseMax: number, vitae: number, parts?: StatEnchantParts): TextRun[] {
  return footerRuns(`${name}: ${current}/${max}`, max, baseMax, vitae, parts);
}

function footerRuns(text: string, current: number, raw: number, vitae: number, parts?: StatEnchantParts): TextRun[] {
  const runs: TextRun[] = [{ text, colorIndex: 0 }];
  const vitaeMod = parts ? parts.vitaeModifier : skillVitaeModifier(raw, vitae);
  if (vitaeMod < 0) runs.push({ text: ` (${vitaeMod})`, colorIndex: 3 });
  const delta = parts ? parts.enchantDelta : current - vitaeMod - raw;
  if (delta !== 0) runs.push({ text: ` (${delta > 0 ? '+' : ''}${delta})`, colorIndex: delta > 0 ? 1 : 2 });
  return runs;
}

/**
 * A stat as the 1999 client's InfoBox::SetBase reads it (REVERT.ac1999-forked-panels:
 * the 1999 wording in the shared footer; eraClientRules().statLineText 'ac1999').
 */
export interface StatLine1999 {
  kind: 'attribute' | 'vital' | 'skill';
  name: string;
  /** Attribute / skill: the enchanted value. Vital: the current value. */
  value: number;
  /** Vital: the enchanted maximum. */
  max?: number;
  /** The unenchanted value (attribute / skill), or a vital's unenchanted maximum without vitae. */
  base: number;
  /** An enchantment (not vitae) touches it: SetBase's " (+0)" when they cancel out. */
  enchanted: boolean;
}

/**
 * The 1999 vitae part of a value (0x005b2b90): none for an attribute (vitae
 * never touched primaries) or without vitae, else round(base × multiplier) −
 * base, the float floored at 0 below 0.5.
 */
export function vitaeDelta1999(stat: Pick<StatLine1999, 'kind' | 'base'>, vitaeMultiplier: number): number {
  if (stat.kind === 'attribute' || !(vitaeMultiplier < 1)) return 0;
  // float32, as the client's Enchantment::Enchant and as the value's own vitae step (CreatureStats).
  let v = Math.fround(Math.fround(stat.base) * vitaeMultiplier);
  if (v <= 0.5) v = 0;
  return Math.floor(v + 0.5) - stat.base;
}

/** The 1999 enchantments' part (0x005b2ca0): the enchanted value less vitae, less the base. */
export function enchantDelta1999(stat: Pick<StatLine1999, 'kind' | 'value' | 'max' | 'base'>, vitaeMultiplier: number): number {
  const value = stat.kind === 'vital' ? (stat.max ?? 0) : stat.value;
  return value - vitaeDelta1999(stat, vitaeMultiplier) - stat.base;
}

/** " (Must be trained)" (1999 client.exe .rdata 0x608e04). */
export const MUST_BE_TRAINED_1999 = ' (Must be trained)';

/**
 * The 1999 client's stat line, InfoBox::SetBase @ 0x00544a70, as the shared
 * footer title's runs: "Name value" ("cur/max" for a vital, " (Must be
 * trained)" for a skill at 0) in colour 0, then the vitae " (-n)" (UI+0x198,
 * (0x80,0xff,0xff): colour 3), then the enchantments " (+n)" green (UI+0x1a4,
 * colour 1) / " (-n)" red (UI+0x1a0, colour 2), " (+0)" green when they
 * cancel out. A Strength of 65 with a +15 buff reads "Strength 80 (+15)".
 */
export function statLineRuns1999(stat: StatLine1999, vitaeMultiplier: number): TextRun[] {
  const max = stat.kind === 'vital' ? (stat.max ?? 0) : 0;
  let text = `${stat.name} `;
  if (stat.value === 0 && max === 0) text += MUST_BE_TRAINED_1999;
  else text += max > 0 ? `${stat.value}/${max}` : `${stat.value}`;
  const runs: TextRun[] = [{ text, colorIndex: 0 }];
  const vitae = vitaeDelta1999(stat, vitaeMultiplier);
  if (vitae !== 0) runs.push({ text: ` (${vitae > 0 ? '+' : ''}${vitae})`, colorIndex: 3 });
  const ench = enchantDelta1999(stat, vitaeMultiplier);
  if (ench > 0) runs.push({ text: ` (+${ench})`, colorIndex: 1 });
  else if (ench < 0) runs.push({ text: ` (${ench})`, colorIndex: 2 });
  else if (stat.enchanted) runs.push({ text: ' (+0)', colorIndex: 1 });
  return runs;
}

/**
 * The 1999 client's stat row value styles (BUG.ac1999-stat-row-colour), from its
 * UI constructor @ 0x004c4af0: [0] the value text's own style UI+0x1a8
 * (0xd2, 0xd2, 0xc8; made at 0x004c5c49, given to the row's value text by the
 * row constructor @ 0x005b24c0), [1] UI+0x1a4 (0, 0xff, 0; 0x004c59eb), [2]
 * UI+0x1a0 (0xff, 0, 0; 0x004c5a21).
 */
export const STAT_ROW_COLORS_1999 = [0xffd2d2c8, 0xff00ff00, 0xffff0000] as const;

/**
 * A stat as a list row reads it: StatLine1999 without the name. `enchantDelta`
 * (end of retail's rule only) is the retail client's own enchantment delta
 * (StatEnchantParts) when the caller has it.
 */
export type StatRow1999 = Pick<StatLine1999, 'kind' | 'value' | 'max' | 'base' | 'enchanted'> & { enchantDelta?: number };

/**
 * Which style a 1999 list row draws its value in (the one row class of the
 * Attributes and Skills lists, value setters @ 0x005b2930 and, for a vital's
 * "cur/max", 0x005b2a60): by the enchantments' part of the value (0x005b2ca0,
 * vitae taken out first), 2 red below 0, 1 green above 0, and at 0 green only
 * when an enchantment touches the stat (0x005b2d30), else 0: the text's own
 * colour. So an unenchanted value, and one under vitae alone, is never green.
 */
export function statRowTone1999(stat: StatRow1999, vitaeMultiplier: number): 0 | 1 | 2 {
  const ench = enchantDelta1999(stat, vitaeMultiplier);
  if (ench < 0) return 2;
  return ench > 0 || stat.enchanted ? 1 : 0;
}

/**
 * The 1999 rows' and stat line's "an enchantment touches this stat" test
 * (0x0052b420, over the registry's multiplicative and additive lists; vitae is
 * held apart from both): the statmod type has the stat's bit (1 attribute, 2
 * vital, 0x10 skill) and either names this key or is a multiple-stat mod (0x2000,
 * 0x0052aaf0).
 */
export function statEnchanted1999(
  enchantments: Iterable<{ isCooldown?: boolean; isVitae?: boolean; statModType?: number; statModKey?: number }>,
  statType: number, key: number,
): boolean {
  for (const e of enchantments) {
    if (e.isCooldown || e.isVitae) continue;
    const type = e.statModType ?? 0;
    if ((type & 0x800000) !== 0) continue;
    if ((type & statType) && ((type & 0x2000) !== 0 || (e.statModKey ?? -1) === key)) return true;
  }
  return false;
}

/**
 * The character panel's list row value colour by era rule
 * (eraClientRules().statRowColours): `colorIndex` is the entry of the row
 * template's value desc p27 (0x21000045:0x1000012b: white, green, red), and
 * `argb`, when set, replaces that entry's colour.
 *  - 'eor' (end of retail, Dark Majesty): white, green when raised, red when
 *    lowered: a skill and a vital's maximum with the vitae modifier taken out
 *    (SkillInfoRegion::Update @ 004f1ae0, Attribute2ndInfoRegion::Update @
 *    004f19e0), by `stat.enchantDelta` (the client's own arithmetic) when given,
 *    else skillRowTone over the values; an attribute against its raw value
 *    (AttributeInfoRegion::Update @ 004f1910). A character with Jack of All
 *    Trades or a specialization aura has every such skill green: retail adds
 *    those to the current value only (CACQualities::InqSkill @ 00592660).
 *  - 'ac1999': statRowTone1999 in the 1999 client's own colours.
 */
export function statRowValueColor(
  rule: 'eor' | 'ac1999', stat: StatRow1999, vitaeMultiplier: number,
): { colorIndex: 0 | 1 | 2; argb?: number } {
  if (rule === 'ac1999') {
    const tone = statRowTone1999(stat, vitaeMultiplier);
    return { colorIndex: tone, argb: STAT_ROW_COLORS_1999[tone] };
  }
  if (stat.kind === 'attribute') return { colorIndex: stat.value > stat.base ? 1 : stat.value < stat.base ? 2 : 0 };
  if (stat.enchantDelta !== undefined) return { colorIndex: stat.enchantDelta > 0 ? 1 : stat.enchantDelta < 0 ? 2 : 0 };
  const tone = skillRowTone(stat.kind === 'vital' ? (stat.max ?? 0) : stat.value, stat.base, vitaeMultiplier);
  return { colorIndex: tone === 'raised' ? 1 : tone === 'lowered' ? 2 : 0 };
}

export const argbToCss = (argb: number): string => `#${((argb >>> 0) & 0xffffff).toString(16).padStart(6, '0')}`;

/**
 * The skills the character panel lists (webac#28): exactly the era's SkillTable
 * (0x0E000004), never a server skill record the table lacks. Both clients build
 * the list by walking the SkillTable hash and asking the qualities for each key:
 * end of retail gmSkillUI::RebuildSkillList @ 0x0049c3a0 (PackableHashTable<
 * SkillBase>::begin, InqSkill per key), and 1999 SkillListPanel::
 * UpdateSkillsFromPlayerDesc @ 0x00547470 (SkillTable_Get, one row slot per
 * table entry, rows from the table's hash iterator 0x0054a930). A record for a
 * skill outside the table is never shown: the AC1999 server stores a record
 * for every slot of chargen's skill array (CACQualities::SetSkillAdvancementClass,
 * even Inactive ones), so it sends Sling 8, Spellcraft 17, Awareness 25 and
 * Arms and Armor Repair 26, none of which the 1999 SkillTable has. With no table loaded, the server's records are all we have.
 */
export function skillPanelCensusIds(table: ReadonlyMap<number, unknown> | null | undefined, recordIds: Iterable<number>): number[] {
  return table ? [...table.keys()] : [...recordIds];
}
