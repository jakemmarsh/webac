/**
 * The creator's view-model: what each region shows, derived from a `Creator` (onboarding/creatorState.ts) and
 * nothing else. No credit, cost or edit rule lives here: every number comes from the catalog through creatorState
 * (`skillCreditsLeft`, `canStepSkill`, `skillCostOf`, ...), so the screen cannot drift from what the server accepts.
 */
import { SkillAdvancementClass } from '@ac/shared';
import type { ChargenSkill } from '../../onboarding/catalog.js';
import { skinShadeOf, type SwatchRef } from '../preview/swatches.js';
import {
  canEditAppearance, canStepSkill, colorIdsFor, fieldCount, genderRow, heritageRow, NO_HEADGEAR, setAppearanceIndex, setShade,
  skillCostOf, skillLevel, type AppearanceIndexField, type Creator,
} from '../../onboarding/creatorState.js';
import { CREATOR_FD_COPY as C, fill } from '../copy.js';
import { skillDescription } from '../skillCopy.js';

// -- skills ----------------------------------------------------------------

export type SkillGroupId = 'specialized' | 'trained' | 'untrained';
export interface SkillRowVm {
  id: number; name: string; group: SkillGroupId;
  /** The next-step label: "Train 6", "Train free", "Spec +6" or "Max". */
  next: string;
  canUp: boolean; canDown: boolean;
  trainCost: number; specializeCost: number;
  description: string;
}
export interface SkillGroupVm { id: SkillGroupId; title: string; note: string; rows: SkillRowVm[] }

const GROUPS: ReadonlyArray<{ id: SkillGroupId; level: SkillAdvancementClass; title: string; note: string }> = [
  { id: 'specialized', level: SkillAdvancementClass.Specialized, title: C.groupSpecialized, note: C.noteSpecialized },
  { id: 'trained', level: SkillAdvancementClass.Trained, title: C.groupTrained, note: C.noteTrained },
  { id: 'untrained', level: SkillAdvancementClass.Untrained, title: C.groupUntrained, note: C.noteUntrained },
];

/** The skills the creator lists: trainable ones the chosen heritage has a cost row for. */
export function listedSkills(c: Creator): ChargenSkill[] {
  const h = heritageRow(c);
  return c.catalog.rules.skills.filter((s) => s.trainable && skillCostOf(h, s.id));
}

export function skillRow(c: Creator, s: ChargenSkill): SkillRowVm | null {
  const level = skillLevel(c, s.id);
  const group = GROUPS.find((g) => g.level === level);
  const cost = skillCostOf(heritageRow(c), s.id);
  if (!group || !cost) return null;
  const next = level === SkillAdvancementClass.Untrained
    ? (cost.trained === 0 ? C.trainFree : fill(C.train, { n: cost.trained }))
    : level === SkillAdvancementClass.Trained && s.specializable ? fill(C.spec, { n: cost.specialize }) : C.max;
  return {
    id: s.id, name: s.name, group: group.id, next,
    canUp: canStepSkill(c, s.id, 'up'), canDown: canStepSkill(c, s.id, 'down'),
    trainCost: cost.trained, specializeCost: cost.specialize,
    description: skillDescription(s.id, s.name),
  };
}

/** The popover sentence: the description, then the costs when the skill has any. */
export function popoverText(row: SkillRowVm): string {
  return row.description + (row.trainCost > 0 ? fill(C.popoverCosts, { train: row.trainCost, spec: row.specializeCost }) : '');
}

/** Specialized / Trained / Untrained groups (empty ones left out) of the skills whose name contains `query` (any case). */
export function skillGroups(c: Creator, query: string): { groups: SkillGroupVm[]; anyListed: boolean } {
  const q = query.trim().toLowerCase();
  const rows = listedSkills(c)
    .filter((s) => q === '' || s.name.toLowerCase().includes(q))
    .map((s) => skillRow(c, s))
    .filter((r): r is SkillRowVm => r !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
  const groups = GROUPS.map((g) => ({ id: g.id, title: g.title, note: g.note, rows: rows.filter((r) => r.group === g.id) })).filter((g) => g.rows.length > 0);
  return { groups, anyListed: rows.length > 0 };
}

// -- the look column -------------------------------------------------------

export type LookTab = 'face' | 'hair' | 'clothes';

interface RowSpec {
  key: string; label: string; swatchLabel?: string;
  /** The style field (an index list) or 'skin' (a shade, offered as `skin_shades` discrete tones). */
  style: AppearanceIndexField | 'skin';
  color?: AppearanceIndexField;
  /** Headgear: one extra value, none, before the list. */
  allowNone?: boolean;
}
const SPECS: Record<LookTab, RowSpec[]> = {
  face: [
    { key: 'eyes', label: C.rowEyes, swatchLabel: C.swatchEyes, style: 'eyesStrip', color: 'eyeColor' },
    { key: 'nose', label: C.rowNose, style: 'noseStyle' },
    { key: 'mouth', label: C.rowMouth, style: 'mouthStyle' },
    { key: 'skin', label: C.rowSkin, swatchLabel: C.swatchSkin, style: 'skin' },
  ],
  hair: [{ key: 'hair', label: C.rowHair, swatchLabel: C.swatchHair, style: 'hairStyle', color: 'hairColor' }],
  clothes: [
    { key: 'headgear', label: C.rowHeadgear, swatchLabel: C.swatchHeadgear, style: 'headgearStyle', color: 'headgearColor', allowNone: true },
    { key: 'shirt', label: C.rowShirt, swatchLabel: C.swatchShirt, style: 'shirtStyle', color: 'shirtColor' },
    { key: 'pants', label: C.rowTrousers, swatchLabel: C.swatchTrousers, style: 'pantsStyle', color: 'pantsColor' },
    { key: 'footwear', label: C.rowFootwear, swatchLabel: C.swatchFootwear, style: 'footwearStyle', color: 'footwearColor' },
  ],
};

export interface LookRowVm {
  key: string; label: string; swatchLabel: string;
  /** Number of values the stepper cycles through (headgear: the list plus none). */
  values: number;
  /** The shown value, 0-based in the stepper's own order (headgear: 0 = none). */
  index: number;
  valueText: string;
  swatchCount: number; swatchIndex: number;
  canStep: boolean;
}

const skinCount = (c: Creator): number => genderRow(c).counts.skin_shades;
const skinIndex = (c: Creator): number => {
  const n = skinCount(c);
  return n <= 0 ? 0 : Math.max(0, Math.min(n - 1, Math.floor(c.choices.appearance.skinHue * n)));
};

function styleIndex(c: Creator, spec: RowSpec): { values: number; index: number } {
  if (spec.style === 'skin') return { values: skinCount(c), index: skinIndex(c) };
  const n = fieldCount(c, spec.style);
  const v = c.choices.appearance[spec.style] as number;
  return spec.allowNone ? { values: n + 1, index: v === NO_HEADGEAR ? 0 : v + 1 } : { values: n, index: v };
}

export function lookRows(c: Creator, tab: LookTab): LookRowVm[] {
  const out: LookRowVm[] = [];
  for (const spec of SPECS[tab]) {
    const { values, index } = styleIndex(c, spec);
    const listCount = spec.allowNone ? values - 1 : values;
    if (listCount <= 0) continue;
    const swatchCount = spec.style === 'skin' ? skinCount(c) : spec.color ? fieldCount(c, spec.color) : 0;
    const swatchIndex = spec.style === 'skin' ? skinIndex(c) : spec.color ? (c.choices.appearance[spec.color] as number) : -1;
    out.push({
      key: spec.key, label: spec.label, swatchLabel: spec.swatchLabel ?? '', values, index,
      valueText: spec.allowNone && index === 0 ? C.none : fill(C.valueOf, { n: spec.allowNone ? index : index + 1, total: listCount }),
      swatchCount, swatchIndex, canStep: canEditAppearance(c) && values > 1,
    });
  }
  return out;
}

/** The tabs with anything to show (the clothes tab goes for heritages the server gives no clothing). */
export function lookTabs(c: Creator): LookTab[] {
  return (['face', 'hair', 'clothes'] as const).filter((t) => lookRows(c, t).length > 0);
}

const specOf = (tab: LookTab, key: string): RowSpec | undefined => SPECS[tab].find((s) => s.key === key);

/** The appearance field a step or swatch pick would change, with the value it would set (for the intent prefetch), or null. */
export function lookTarget(c: Creator, tab: LookTab, key: string, to: { step: 1 | -1 } | { swatch: number }): { field: string; value: number } | null {
  const spec = specOf(tab, key);
  if (!spec) return null;
  if ('swatch' in to) {
    if (spec.style === 'skin') { const n = skinCount(c); return n > 0 ? { field: 'skinHue', value: skinShadeOf(to.swatch, n) } : null; }
    return spec.color ? { field: spec.color, value: to.swatch } : null;
  }
  const { values, index } = styleIndex(c, spec);
  if (values <= 0) return null;
  const next = (index + to.step + values) % values;
  if (spec.style === 'skin') return { field: 'skinHue', value: skinShadeOf(next, values) };
  return { field: spec.style, value: spec.allowNone ? next - 1 : next };
}

/** Apply a step or a swatch pick through creatorState (which refuses what the preset or the catalog does not allow). */
export function applyLook(c: Creator, tab: LookTab, key: string, to: { step: 1 | -1 } | { swatch: number }): boolean {
  const t = lookTarget(c, tab, key, to);
  if (!t) return false;
  return t.field === 'skinHue' ? setShade(c, 'skinHue', t.value) : setAppearanceIndex(c, t.field as AppearanceIndexField, t.value);
}

/**
 * What the preview kit needs to give swatch `s` of a row its real colour (preview/swatches.ts): the hair or eye colour
 * index, the skin tone's shade, or the clothing garment's style and palette template id (the catalog's own
 * clothing_color_ids entry). Null for a row with no swatches or a swatch the catalog has no entry for.
 */
export function swatchRef(c: Creator, tab: LookTab, key: string, s: number): SwatchRef | null {
  const spec = specOf(tab, key);
  if (!spec) return null;
  if (spec.style === 'skin') { const n = skinCount(c); return n > 0 ? { kind: 'skin', shade: skinShadeOf(s, n) } : null; }
  if (spec.key === 'hair') return { kind: 'hair', index: s };
  if (spec.key === 'eyes') return { kind: 'eyes', index: s };
  const garment = ({ headgear: 'headgear', shirt: 'shirts', pants: 'pants', footwear: 'footwear' } as const)[spec.key as 'headgear'];
  if (!garment) return null;
  const style = c.choices.appearance[spec.style as AppearanceIndexField] as number;
  const template = colorIdsFor(c, garment, style)[s];
  return template === undefined ? null : { kind: 'clothing', garment, style, template };
}
