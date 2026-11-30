/**
 * DreamWeave onboarding (plan r2 step 8): the creator's choices, and the rules on changing them.
 *
 * Everything the player can change goes through a function here, which refuses (returns false) what the
 * chosen preset's `editable` block does not allow and what the catalog `rules` bound: attribute values and
 * credits, skill credits and trainability, appearance indices below their `counts`, clothing colours inside
 * the chosen garment's `clothing_color_ids`. The server's own CharacterCreate validation stays authoritative;
 * this keeps the creator from sending what it would refuse, and from sending what the owner's preset
 * forbids (the UI only shows controls these functions allow).
 *
 * Dat-free: no table, palette or name list is read from game files. All data comes from the catalog.
 */
import { SkillAdvancementClass } from '@ac/shared';
import type { AppearanceState } from '../../ui/CharacterCreate.js';
import {
  randomizeAppearance, randomizeClothing, defaultRandomSource, type AppearanceRollLists, type ChargenRandomSource, type ClothingSlot,
} from '../../ui/ChargenRandomize.js';
import {
  ATTRIBUTE_KEYS, genderOf, heritageOf, ignoresClothing, isOlthoi, presetHeritages,
  type ChargenAttributes, type ChargenCatalog, type ChargenGender, type ChargenHeritage, type ChargenPreset, type ClothingColorIds,
} from './catalog.js';

/** -1 = no headgear (retail's "none"; the wire carries it as the maximum uint). */
export const NO_HEADGEAR = -1;

export interface CreatorChoices {
  presetId: string;
  heritage: number;
  gender: number;
  attributes: ChargenAttributes;
  /** Skill id -> Trained / Specialized / Untrained (explicit picks; every other skill takes the rules' default). */
  skills: Map<number, SkillAdvancementClass>;
  appearance: AppearanceState;
  startArea: number;
  name: string;
  /** The player picked "Custom" on purpose (front door); `isCustom` is also true once attributes or skills differ from the preset's. */
  custom?: boolean;
}

export interface Creator {
  readonly catalog: ChargenCatalog;
  readonly preset: ChargenPreset;
  readonly choices: CreatorChoices;
  /**
   * Front door: the preset's `editable` locks have no effect, so attributes and skills are always adjustable (still
   * bounded by the rules and the credits, and still off for the Olthoi heritages). Absent = the preset's locks apply.
   */
  readonly unlocked?: boolean;
}

export interface StartCreatorOptions { unlocked?: boolean }

const emptyAppearance = (): AppearanceState => ({
  hairStyle: 0, hairColor: 0, eyesStrip: 0, eyeColor: 0, skinColor: 0, noseStyle: 0, mouthStyle: 0,
  headgearStyle: NO_HEADGEAR, headgearColor: 0, shirtStyle: 0, shirtColor: 0, pantsStyle: 0, pantsColor: 0,
  footwearStyle: 0, footwearColor: 0, skinHue: 0.5, hairHue: 0.5, headgearHue: 0.5, shirtHue: 0.5, pantsHue: 0.5, footwearHue: 0.5,
});

export const heritageRow = (c: Creator): ChargenHeritage => heritageOf(c.catalog, c.choices.heritage)!;
export const genderRow = (c: Creator): ChargenGender => genderOf(heritageRow(c), c.choices.gender)!;

/** The preset's own skills as the explicit picks. */
function presetSkills(preset: ChargenPreset): Map<number, SkillAdvancementClass> {
  const m = new Map<number, SkillAdvancementClass>();
  for (const s of preset.skills.trained) m.set(s, SkillAdvancementClass.Trained);
  for (const s of preset.skills.specialized) m.set(s, SkillAdvancementClass.Specialized);
  return m;
}

/** The start areas a heritage may be given: its primary, then its secondary ones. */
export function startAreasFor(h: ChargenHeritage): number[] {
  return [...h.primary_start_areas, ...h.secondary_start_areas.filter((a) => !h.primary_start_areas.includes(a))];
}

function defaultStartArea(preset: ChargenPreset, h: ChargenHeritage): number {
  if (preset.start_area !== 'choose') return preset.start_area;
  return startAreasFor(h)[0] ?? 0;
}

/** A new creator for a preset card. Null when the preset has no heritage that can be made right now. */
export function startCreator(catalog: ChargenCatalog, presetId: string, src?: ChargenRandomSource, opts: StartCreatorOptions = {}): Creator | null {
  const preset = catalog.presets.find((p) => p.id === presetId);
  if (!preset) return null;
  const h = presetHeritages(catalog, preset)[0];
  if (!h) return null;
  const g = h.genders.find((x) => preset.genders.includes(x.id))!;
  const c: Creator = {
    catalog, preset,
    choices: {
      presetId, heritage: h.id, gender: g.id, attributes: { ...preset.attributes }, skills: presetSkills(preset),
      appearance: emptyAppearance(), startArea: defaultStartArea(preset, h), name: '',
    },
    ...(opts.unlocked ? { unlocked: true } : {}),
  };
  // A fresh look for every new character, editable or not (a preset that locks appearance still gets a varied one).
  randomizeLook(c, src);
  return c;
}

// -- heritage and gender --------------------------------------------------

export function allowedHeritages(c: Creator): ChargenHeritage[] { return presetHeritages(c.catalog, c.preset); }
export function allowedGenders(c: Creator): ChargenGender[] { return heritageRow(c).genders.filter((g) => c.preset.genders.includes(g.id)); }

/**
 * Switch heritage. The attributes and skills go back to the preset's when the player's edits no longer fit the
 * new heritage's credits (the preset itself was validated for every heritage it allows); the appearance is held
 * inside the new lists; a fixed start area stays, a chosen one is kept only if the new heritage offers it.
 */
export function setHeritage(c: Creator, heritage: number): boolean {
  const h = allowedHeritages(c).find((x) => x.id === heritage);
  if (!h) return false;
  c.choices.heritage = h.id;
  if (!h.genders.some((g) => g.id === c.choices.gender && c.preset.genders.includes(g.id))) {
    c.choices.gender = h.genders.find((g) => c.preset.genders.includes(g.id))!.id;
  }
  if (attributeTotal(c.choices.attributes) > h.attribute_credits) c.choices.attributes = { ...c.preset.attributes };
  if (skillCreditsUsed(c) > h.skill_credits || [...c.choices.skills.keys()].some((s) => !skillCostOf(h, s))) c.choices.skills = presetSkills(c.preset);
  if (c.preset.start_area === 'choose' && !startAreasFor(h).includes(c.choices.startArea)) c.choices.startArea = defaultStartArea(c.preset, h);
  constrainLook(c);
  return true;
}

export function setGender(c: Creator, gender: number): boolean {
  if (!allowedGenders(c).some((g) => g.id === gender)) return false;
  c.choices.gender = gender;
  constrainLook(c);
  return true;
}

// -- attributes -----------------------------------------------------------

export const attributeTotal = (a: ChargenAttributes): number => ATTRIBUTE_KEYS.reduce((n, k) => n + a[k], 0);
/** Template, attributes and skills are not offered for the Olthoi heritages: the server ignores them. */
export const offersProfession = (c: Creator): boolean => !isOlthoi(c.choices.heritage);
export const canEditAttributes = (c: Creator): boolean => (c.unlocked === true || c.preset.editable.attributes) && offersProfession(c);
export const attributeCreditsLeft = (c: Creator): number => heritageRow(c).attribute_credits - attributeTotal(c.choices.attributes);

/** Set one attribute. Refused when the preset locks attributes, the value is out of the rules' range, or the credits would be overspent. */
export function setAttribute(c: Creator, key: keyof ChargenAttributes, value: number): boolean {
  if (!canEditAttributes(c) || !ATTRIBUTE_KEYS.includes(key) || !Number.isInteger(value)) return false;
  const r = c.catalog.rules;
  if (value < r.attribute_min || value > r.attribute_max) return false;
  const next = { ...c.choices.attributes, [key]: value };
  if (attributeTotal(next) > heritageRow(c).attribute_credits) return false;
  c.choices.attributes = next;
  return true;
}

// -- skills ---------------------------------------------------------------

export function skillCostOf(h: ChargenHeritage, skill: number): { trained: number; specialize: number } | undefined {
  return h.skill_costs.find((k) => k.skill === skill);
}

/** The credits a level costs (ACE PlayerFactory: trained cost; trained + specialize for Specialized). */
export function levelCost(h: ChargenHeritage, skill: number, level: SkillAdvancementClass): number {
  const k = skillCostOf(h, skill);
  if (!k) return 0;
  if (level === SkillAdvancementClass.Specialized) return k.trained + k.specialize;
  if (level === SkillAdvancementClass.Trained) return k.trained;
  return 0;
}

export function skillCreditsUsed(c: Creator): number {
  const h = heritageRow(c);
  let n = 0;
  for (const [s, level] of c.choices.skills) n += levelCost(h, s, level);
  return n;
}
export const skillCreditsLeft = (c: Creator): number => heritageRow(c).skill_credits - skillCreditsUsed(c);
export const skillEditMode = (c: Creator): 'none' | 'add_trained' | 'full' => (!offersProfession(c) ? 'none' : c.unlocked === true ? 'full' : c.preset.editable.skills);

/** The level a skill is at now: an explicit pick, else Trained for a free skill, Untrained for a trainable one, Inactive otherwise. */
export function skillLevel(c: Creator, skill: number): SkillAdvancementClass {
  const picked = c.choices.skills.get(skill);
  if (picked !== undefined) return picked;
  const cost = skillCostOf(heritageRow(c), skill);
  const row = c.catalog.rules.skills.find((s) => s.id === skill);
  if (!row?.trainable || !cost) return SkillAdvancementClass.Inactive;
  return cost.trained < 1 ? SkillAdvancementClass.Trained : SkillAdvancementClass.Untrained;
}

const presetLevel = (p: ChargenPreset, skill: number): SkillAdvancementClass | undefined =>
  p.skills.specialized.includes(skill) ? SkillAdvancementClass.Specialized
    : p.skills.trained.includes(skill) ? SkillAdvancementClass.Trained : undefined;

/**
 * Whether the player may put `skill` at `level`, per the preset's `editable.skills`:
 *  - none: nothing changes;
 *  - add_trained: a skill the preset does not list may be trained or put back; the preset's own skills are fixed,
 *    and nothing is specialized;
 *  - full: any trainable skill at any level it takes (Specialized only when specializable).
 * Always within the heritage's skill credits, and never a skill the rules do not offer (it stays Inactive).
 */
export function canSetSkill(c: Creator, skill: number, level: SkillAdvancementClass): boolean {
  const mode = skillEditMode(c);
  if (mode === 'none') return false;
  const h = heritageRow(c);
  const row = c.catalog.rules.skills.find((s) => s.id === skill);
  if (!row?.trainable || !skillCostOf(h, skill)) return false;
  if (level !== SkillAdvancementClass.Untrained && level !== SkillAdvancementClass.Trained && level !== SkillAdvancementClass.Specialized) return false;
  if (level === SkillAdvancementClass.Specialized && !row.specializable) return false;
  if (mode === 'add_trained') {
    if (presetLevel(c.preset, skill) !== undefined) return false;
    if (level === SkillAdvancementClass.Specialized) return false;
    // Adding only: a skill that is free to train (and so Trained by default) is never taken away.
    if (level === SkillAdvancementClass.Untrained && (skillCostOf(h, skill)?.trained ?? 1) < 1) return false;
  }
  const current = c.choices.skills.get(skill);
  const without = skillCreditsUsed(c) - (current === undefined ? 0 : levelCost(h, skill, current));
  return without + levelCost(h, skill, level) <= h.skill_credits;
}

export function setSkill(c: Creator, skill: number, level: SkillAdvancementClass): boolean {
  if (!canSetSkill(c, skill, level)) return false;
  // Back to the default: drop the explicit pick so the rules' default (free skills Trained) applies.
  const free = (skillCostOf(heritageRow(c), skill)?.trained ?? 1) < 1;
  const isDefault = level === (free ? SkillAdvancementClass.Trained : SkillAdvancementClass.Untrained);
  if (isDefault && presetLevel(c.preset, skill) === undefined) c.choices.skills.delete(skill);
  else c.choices.skills.set(skill, level);
  return true;
}

// -- start area -----------------------------------------------------------

export const choosesStartArea = (c: Creator): boolean => c.preset.start_area === 'choose' && offersProfession(c);
export function setStartArea(c: Creator, area: number): boolean {
  if (!choosesStartArea(c) || !startAreasFor(heritageRow(c)).includes(area)) return false;
  c.choices.startArea = area;
  return true;
}

// -- appearance -----------------------------------------------------------

export type AppearanceIndexField =
  | 'hairStyle' | 'hairColor' | 'eyesStrip' | 'eyeColor' | 'noseStyle' | 'mouthStyle'
  | 'headgearStyle' | 'headgearColor' | 'shirtStyle' | 'shirtColor' | 'pantsStyle' | 'pantsColor' | 'footwearStyle' | 'footwearColor';
export type AppearanceShadeField = 'skinHue' | 'hairHue' | 'headgearHue' | 'shirtHue' | 'pantsHue' | 'footwearHue';

const COUNT_OF: Partial<Record<AppearanceIndexField, keyof ChargenGender['counts']>> = {
  hairStyle: 'hair_styles', hairColor: 'hair_colors', eyesStrip: 'eyes', eyeColor: 'eye_colors', noseStyle: 'noses', mouthStyle: 'mouths',
  headgearStyle: 'headgear', shirtStyle: 'shirts', pantsStyle: 'pants', footwearStyle: 'footwear',
};
const COLOR_OF: Partial<Record<AppearanceIndexField, { style: AppearanceIndexField; garment: keyof ClothingColorIds }>> = {
  headgearColor: { style: 'headgearStyle', garment: 'headgear' },
  shirtColor: { style: 'shirtStyle', garment: 'shirts' },
  pantsColor: { style: 'pantsStyle', garment: 'pants' },
  footwearColor: { style: 'footwearStyle', garment: 'footwear' },
};
const CLOTHING_FIELDS: readonly AppearanceIndexField[] = ['headgearStyle', 'headgearColor', 'shirtStyle', 'shirtColor', 'pantsStyle', 'pantsColor', 'footwearStyle', 'footwearColor'];
const CLOTHING_SHADES: readonly AppearanceShadeField[] = ['headgearHue', 'shirtHue', 'pantsHue', 'footwearHue'];

/** The garment's colour ids for the style chosen now ([] for no style or no catalog list). */
export function colorIdsFor(c: Creator, garment: keyof ClothingColorIds, style: number): number[] {
  if (ignoresClothing(c.choices.heritage) || style < 0) return [];
  return genderRow(c).clothing_color_ids[garment][style] ?? [];
}

/** How many values an index field takes now (0 = not offered). Headgear's "none" is extra (NO_HEADGEAR). */
export function fieldCount(c: Creator, field: AppearanceIndexField): number {
  if (ignoresClothing(c.choices.heritage) && CLOTHING_FIELDS.includes(field)) return 0;
  const color = COLOR_OF[field];
  if (color) return colorIdsFor(c, color.garment, c.choices.appearance[color.style] as number).length;
  return genderRow(c).counts[COUNT_OF[field]!];
}

export const canEditAppearance = (c: Creator): boolean => c.preset.editable.appearance;
export const offersShade = (c: Creator, field: AppearanceShadeField): boolean =>
  !(ignoresClothing(c.choices.heritage) && CLOTHING_SHADES.includes(field))
  && (field !== 'headgearHue' || c.choices.appearance.headgearStyle !== NO_HEADGEAR);

/** Set an appearance index. Refused unless the preset allows appearance edits and the value is inside the catalog's bounds. */
export function setAppearanceIndex(c: Creator, field: AppearanceIndexField, value: number): boolean {
  if (!canEditAppearance(c) || !Number.isInteger(value)) return false;
  const n = fieldCount(c, field);
  const ok = field === 'headgearStyle' ? value === NO_HEADGEAR || (value >= 0 && value < n) : value >= 0 && value < n;
  if (!ok) return false;
  (c.choices.appearance[field] as number) = value;
  constrainLook(c);
  return true;
}

export function setShade(c: Creator, field: AppearanceShadeField, value: number): boolean {
  if (!canEditAppearance(c) || !offersShade(c, field) || !Number.isFinite(value) || value < 0 || value > 1) return false;
  c.choices.appearance[field] = value;
  return true;
}

/** The roll lists webAC's own Randomize reads, from the catalog's counts and colour lists. */
export function rollLists(c: Creator): AppearanceRollLists {
  const n = genderRow(c).counts;
  const clothing = !ignoresClothing(c.choices.heritage);
  const garmentOf: Record<ClothingSlot, keyof ClothingColorIds> = { headgear: 'headgear', shirt: 'shirts', pants: 'pants', footwear: 'footwear' };
  const styleOf: Record<ClothingSlot, keyof AppearanceState> = { headgear: 'headgearStyle', shirt: 'shirtStyle', pants: 'pantsStyle', footwear: 'footwearStyle' };
  return {
    hairStyleCount: n.hair_styles, hairColorCount: n.hair_colors, eyeStripCount: n.eyes, eyeColorCount: n.eye_colors,
    noseStripCount: n.noses, mouthStripCount: n.mouths,
    headgearCount: clothing ? n.headgear : 0, shirtCount: clothing ? n.shirts : 0, pantsCount: clothing ? n.pants : 0, footwearCount: clothing ? n.footwear : 0,
    clothingColorCount: 0,
    itemColorCount: (slot, a) => colorIdsFor(c, garmentOf[slot], a[styleOf[slot]] as number).length,
  };
}

/** Every index inside its list, every colour inside its garment's list (retail ConstrainAllByGender + Set<Slot>Style). */
export function constrainLook(c: Creator): void {
  const a = c.choices.appearance;
  for (const f of Object.keys(COUNT_OF) as AppearanceIndexField[]) {
    const n = fieldCount(c, f);
    const v = a[f] as number;
    if (f === 'headgearStyle') { if (v !== NO_HEADGEAR && (n === 0 || v >= n || v < 0)) (a[f] as number) = n === 0 ? NO_HEADGEAR : n - 1; continue; }
    if (n === 0) (a[f] as number) = 0;
    else if (v >= n) (a[f] as number) = n - 1;
    else if (v < 0) (a[f] as number) = 0;
  }
  for (const f of Object.keys(COLOR_OF) as AppearanceIndexField[]) {
    const n = fieldCount(c, f);
    const v = a[f] as number;
    (a[f] as number) = n === 0 ? 0 : Math.max(0, Math.min(n - 1, v));
  }
  for (const f of ['skinHue', 'hairHue', 'headgearHue', 'shirtHue', 'pantsHue', 'footwearHue'] as AppearanceShadeField[]) {
    if (!(a[f] >= 0 && a[f] <= 1)) a[f] = 0.5;
  }
}

/** Randomize: webAC's own face and clothing rolls, bounded by the catalog. No-op when the preset locks appearance (except at creation). */
function randomizeLook(c: Creator, src: ChargenRandomSource = cryptoRandomSource()): void {
  const lists = rollLists(c);
  const a = c.choices.appearance;
  randomizeAppearance(src, a, lists);
  randomizeClothing(src, a, lists, false);
  constrainLook(c);
}

export function randomize(c: Creator, src?: ChargenRandomSource): boolean {
  if (!canEditAppearance(c)) return false;
  randomizeLook(c, src);
  return true;
}

/** A ChargenRandomSource over crypto.getRandomValues (webAC's default source where it is missing: appearance only, never credentials). */
export function cryptoRandomSource(): ChargenRandomSource {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (!c?.getRandomValues) return defaultRandomSource();
  const buf = new Uint32Array(1);
  return defaultRandomSource(() => { c.getRandomValues(buf); return buf[0] / 0x1_0000_0000; });
}

// -- name -----------------------------------------------------------------

/**
 * The dat-free name check the creator runs before asking the server: 2 to 32 characters, letters with single
 * spaces, apostrophes or hyphens between them, starting with a letter. The server's taboo and creature-name
 * checks stay authoritative (NameBanned).
 */
export function nameAcceptable(name: string): boolean {
  return /^[A-Za-z](?:[A-Za-z]|[ '-](?=[A-Za-z])){1,31}$/.test(name);
}

export function setName(c: Creator, name: string): void { c.choices.name = name.trim().replace(/\s+/g, ' '); }

// -- front door additions (additive: nothing above changed) -----------------

/** The skill picks the preset itself makes (a copy: callers may edit it). */
export function presetSkillPicks(preset: ChargenPreset): Map<number, SkillAdvancementClass> { return presetSkills(preset); }

/**
 * Apply another preset to a creator already in progress (the front door's "starting style" cards): the preset's
 * attributes, skills and template replace the current ones, and the player's heritage, gender, look and name are
 * kept where the new preset allows them (else the first heritage / gender it allows, with the look held inside
 * that list). Returns a NEW creator, or null when the preset is unknown or no heritage can be made with it; the
 * input creator is never changed.
 */
export function switchPreset(c: Creator, presetId: string): Creator | null {
  const preset = c.catalog.presets.find((p) => p.id === presetId);
  if (!preset) return null;
  const heritages = presetHeritages(c.catalog, preset);
  const h = heritages.find((x) => x.id === c.choices.heritage) ?? heritages[0];
  if (!h) return null;
  const genders = h.genders.filter((g) => preset.genders.includes(g.id));
  const g = genders.find((x) => x.id === c.choices.gender) ?? genders[0];
  const next: Creator = {
    catalog: c.catalog, preset,
    choices: {
      presetId, heritage: h.id, gender: g.id, attributes: { ...preset.attributes }, skills: presetSkills(preset),
      appearance: { ...c.choices.appearance }, startArea: defaultStartArea(preset, h), name: c.choices.name,
    },
    ...(c.unlocked ? { unlocked: true } : {}),
  };
  constrainLook(next);
  return next;
}

/**
 * Whether the player has changed the preset's attributes or skills (the "(edited)" mark). Heritage, body, look and
 * name do not count: they are not part of what a starting style sets.
 */
export function isEdited(c: Creator): boolean {
  const a = c.choices.attributes, p = c.preset.attributes;
  if (ATTRIBUTE_KEYS.some((k) => a[k] !== p[k])) return true;
  const base = presetSkills(c.preset);
  if (base.size !== c.choices.skills.size) return true;
  for (const [s, level] of c.choices.skills) if (base.get(s) !== level) return true;
  return false;
}

/** The level one arrow step up (Untrained -> Trained -> Specialized) or down from `skill`'s level, or null at the end. */
export function adjacentSkillLevel(c: Creator, skill: number, dir: 'up' | 'down'): SkillAdvancementClass | null {
  const level = skillLevel(c, skill);
  const row = c.catalog.rules.skills.find((s) => s.id === skill);
  if (dir === 'up') {
    if (level === SkillAdvancementClass.Untrained) return SkillAdvancementClass.Trained;
    if (level === SkillAdvancementClass.Trained && row?.specializable) return SkillAdvancementClass.Specialized;
    return null;
  }
  if (level === SkillAdvancementClass.Specialized) return SkillAdvancementClass.Trained;
  if (level === SkillAdvancementClass.Trained) return SkillAdvancementClass.Untrained;
  return null;
}

/** Whether the arrow can be pressed now (the next level exists and `canSetSkill` accepts it: edit mode, credits). */
export function canStepSkill(c: Creator, skill: number, dir: 'up' | 'down'): boolean {
  const to = adjacentSkillLevel(c, skill, dir);
  return to !== null && canSetSkill(c, skill, to);
}

/** Press an arrow: the same refusal rules as `setSkill`. */
export function stepSkill(c: Creator, skill: number, dir: 'up' | 'down'): boolean {
  const to = adjacentSkillLevel(c, skill, dir);
  return to !== null && setSkill(c, skill, to);
}

/**
 * A slider drag: the value the player asked for, held to what the credits and the rules' range allow, then set through
 * `setAttribute` (so a preset that locks attributes still refuses). Returns false when nothing was set.
 */
export function setAttributeClamped(c: Creator, key: keyof ChargenAttributes, wanted: number): boolean {
  if (!Number.isFinite(wanted)) return false;
  const r = c.catalog.rules;
  const cap = c.choices.attributes[key] + attributeCreditsLeft(c);
  return setAttribute(c, key, Math.max(r.attribute_min, Math.min(r.attribute_max, cap, Math.round(wanted))));
}

/**
 * Front door: whether the build is the player's own rather than the chosen starting style's. True once any attribute
 * or skill differs from the preset's (`isEdited`), or after `markCustom` (the player clicked the Custom chip). Picking
 * a style again (`switchPreset`) gives a new creator that is not custom. The preset stays the LAST CHOSEN style, so
 * its template option is what CharacterCreate carries for a custom build.
 */
export const isCustom = (c: Creator): boolean => offersProfession(c) && (c.choices.custom === true || isEdited(c));

/** The Custom chip pressed on purpose: only the flag changes, never an attribute or a skill. */
export function markCustom(c: Creator): void { c.choices.custom = true; }
