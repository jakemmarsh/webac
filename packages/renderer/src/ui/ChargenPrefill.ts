/**
 * FEATURE.retail-character-prefill — an old character's record turned into
 * character-creation choices for THIS world's CharGen data, plus what could not
 * come along. The result is an ordinary ChargenWizardSnapshot, put into the
 * wizard by the draft path (ChargenDraft.ts restoreWizardVerdict) and checked by
 * it: no second way into the wizard.
 *
 * Attributes: `creation` is the character's innate value at the end, which the
 * innate attribute augmentations raised by 5 each. Those come off first; what is
 * still over the heritage's credits (points moved between attributes later)
 * comes off the smallest attributes, which keeps the ones the player had maxed.
 *
 * Skills: a finished character has far more than the starting credits buy. The
 * main attack skill is kept as it was; then every other skill is trained,
 * specialized ones first and higher ones before lower ones, as long as credits
 * last; what is left specializes those that were. Skills are matched by the
 * SkillTable's own names, so an era that lacks one (the 2012 weapon skills
 * before end of retail) says so. When the main attack skill is one of those,
 * the price of this era's dearest weapon skill is kept back for the player's pick.
 */
import { ATTRIBUTE_MAX, ATTRIBUTE_MIN, CreateResult, Gender, SkillAdvancementClass, validateName } from '@ac/shared';
import type { TabooPredicate } from '@ac/shared';
import type { RetailCharacter, RetailSkill } from '../retailCharacter/RetailCharacter.js';
import type { AttributeKey } from './ChargenAttributeSliders.js';
import { CreateStep, type AttributeSet, type CharacterCreateWizard, type ChargenRollDeps } from './CharacterCreate.js';
import { snapshotWizard, type ChargenWizardSnapshot } from './ChargenDraft.js';
import type { ChargenRandomSource } from './ChargenRandomize.js';
import { isOlthoiHeritage } from './ChargenRefusal.js';
import { CUSTOM_TEMPLATE, type ChargenSkillCosts } from './ChargenTemplates.js';

const ATTRIBUTE_KEYS: readonly AttributeKey[] = ['strength', 'endurance', 'coordination', 'quickness', 'focus', 'self'];
/** What one innate attribute augmentation added. */
const INNATE_AUGMENTATION_POINTS = 5;

const letters = (s: string): string => s.toLowerCase().replace(/[^a-z]/g, '');

/** Race names, letters only: the DAT's, the heritage page's and the HeritageGroup enum's (ACE HeritageGroup.cs). */
const HERITAGE_BY_RACE: Readonly<Record<string, number>> = {
  aluvian: 1, gharundim: 2, sho: 3, viamontian: 4, umbraen: 5, shadowbound: 5, gear: 6, gearknight: 6,
  tumerok: 7, auntumerok: 7, lugian: 8, empyrean: 9, penumbraen: 10, undead: 11,
  olthoi: 12, olthoisoldier: 12, olthoiacid: 13, olthoispitter: 13,
};
export function heritageForRace(race: string): number | null {
  return HERITAGE_BY_RACE[letters(race)] ?? null;
}

const ATTACK_SKILLS: ReadonlySet<string> = new Set([
  'heavy_weapons', 'light_weapons', 'finesse_weapons', 'two_handed_combat', 'missile_weapons', 'war_magic', 'void_magic',
]);
/** Skill ids 1-13 but the two defenses (6, 7): the weapon skills before the 2012 merge (ACE Skill.cs). */
const OLD_WEAPON_SKILL_IDS: readonly number[] = [1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 13];

/** False for a bare record: name, race and gender only. */
export const hasStats = (c: RetailCharacter): boolean => c.startingAttributes !== null || c.skills.length > 0;

/** Starting attributes that fit `credits`; `trimmed` when points had to come off beyond the augmentations. */
export function fitStartingAttributes(
  recorded: Readonly<Record<AttributeKey, number>>, augmentations: Partial<Record<AttributeKey, number>>, credits: number,
): { attributes: AttributeSet; trimmed: boolean } {
  const out = {} as AttributeSet;
  let over = -credits;
  for (const k of ATTRIBUTE_KEYS) {
    out[k] = Math.max(ATTRIBUTE_MIN, Math.min(ATTRIBUTE_MAX, recorded[k]));
    over += out[k];
  }
  const take = (k: AttributeKey, most: number): void => {
    const n = Math.max(0, Math.min(over, most, out[k] - ATTRIBUTE_MIN));
    out[k] -= n;
    over -= n;
  };
  for (const k of ATTRIBUTE_KEYS) take(k, (augmentations[k] ?? 0) * INNATE_AUGMENTATION_POINTS);
  const trimmed = over > 0;
  for (const k of [...ATTRIBUTE_KEYS].sort((a, b) => out[a] - out[b])) take(k, over);
  return { attributes: out, trimmed };
}

export interface PrefillSkills {
  /** Names as this world's SkillTable has them. Free skills everyone starts with are not listed. */
  specialized: string[];
  trained: string[];
  /** Kept as Trained, though the old character had them specialized. */
  notSpecialized: string[];
  /** The starting credits ran out. */
  unaffordable: string[];
  /** This world has no such skill. */
  missing: string[];
  /** Credits kept back because the main attack skill is one this world lacks (0 = none). */
  weaponCredits: number;
}

export interface PrefillPlan {
  snapshot: ChargenWizardSnapshot;
  /** The heritage filled in, or null when this world doesn't offer the old one. */
  heritage: number | null;
  attributes: AttributeSet | null;
  attributesTrimmed: boolean;
  /** Null for an Olthoi, which has no skills to choose. */
  skills: PrefillSkills | null;
  nameKept: boolean;
  /** False: a bare record. The page's profession stays, with its attributes and skills. */
  statsRecorded: boolean;
}

export type PrefillResult = { ok: true; plan: PrefillPlan } | { ok: false; reason: 'olthoi_not_offered' };

export interface PrefillWorld {
  deps: ChargenRollDeps;
  skillTable: ReadonlyMap<number, { name: string }>;
  random: ChargenRandomSource;
  taboo: TabooPredicate | null;
}

/** The main attack skill: specialized before trained, then the highest. */
function mainAttackSkill(skills: readonly RetailSkill[]): RetailSkill | null {
  return byImportance(skills.filter((s) => ATTACK_SKILLS.has(s.key)))[0] ?? null;
}

function byImportance(skills: readonly RetailSkill[]): RetailSkill[] {
  return [...skills].sort((a, b) =>
    Number(b.training === 'specialized') - Number(a.training === 'specialized') || b.base - a.base || a.key.localeCompare(b.key));
}

/** "two_handed_combat" → "Two Handed Combat", for a skill no table here names. */
const titleOf = (key: string): string => key.split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

function fillSkills(
  w: CharacterCreateWizard, recorded: readonly RetailSkill[], costs: ChargenSkillCosts, skillTable: PrefillWorld['skillTable'],
): PrefillSkills {
  const idByName = new Map<string, number>();
  for (const id of costs.skillIds) {
    const name = skillTable.get(id)?.name;
    if (name && costs.trainedCost(id) >= 0) idByName.set(letters(name), id);
  }
  const main = mainAttackSkill(recorded);
  const ordered = byImportance(recorded).filter((s) => s !== main);
  if (main) ordered.unshift(main);
  const here: { skill: RetailSkill; id: number }[] = [];
  const missing: string[] = [];
  for (const skill of ordered) {
    const id = idByName.get(letters(skill.key));
    if (id === undefined) missing.push(titleOf(skill.key));
    else here.push({ skill, id });
  }
  const mainHere = main !== null && here[0]?.skill === main;
  const weaponCredits = main !== null && !mainHere
    ? Math.max(0, ...OLD_WEAPON_SKILL_IDS.filter((id) => costs.skillIds.includes(id)).map((id) => costs.trainedCost(id)))
    : 0;
  // SetSkillLevel refuses what the credits can't pay; the held-back credits count as spent meanwhile.
  const raise = (id: number, level: SkillAdvancementClass): boolean => {
    const before = w.skillLevel(id);
    if (before >= level) return true;
    if (!w.setSkillLevel(id, level, costs)) return false;
    if (w.skillCreditsRemaining >= weaponCredits) return true;
    w.setSkillLevel(id, before, costs);
    return false;
  };
  if (mainHere && here[0].skill.training === 'specialized') raise(here[0].id, SkillAdvancementClass.Specialized);
  for (const { id } of here) raise(id, SkillAdvancementClass.Trained);
  for (const { skill, id } of here) if (skill.training === 'specialized') raise(id, SkillAdvancementClass.Specialized);

  const out: PrefillSkills = { specialized: [], trained: [], notSpecialized: [], unaffordable: [], missing, weaponCredits };
  for (const { skill, id } of here) {
    const name = skillTable.get(id)?.name ?? titleOf(skill.key);
    const level = w.skillLevel(id);
    if (level === SkillAdvancementClass.Specialized) out.specialized.push(name);
    else if (level !== SkillAdvancementClass.Trained) out.unaffordable.push(name);
    else {
      if (costs.trainedCost(id) > 0) out.trained.push(name);
      if (skill.training === 'specialized') out.notSpecialized.push(name);
    }
  }
  return out;
}

/**
 * The choices `character` gives on this world. `w` is a scratch wizard holding
 * what the page has now (what the record doesn't know, the face above all, stays).
 */
export function planPrefill(character: RetailCharacter, w: CharacterCreateWizard, nameEntered: boolean, world: PrefillWorld): PrefillResult {
  const { deps } = world;
  const offered = (h: number): boolean => deps.heritageGroup(h) !== undefined && (deps.heritageListed?.(h) ?? true);
  const old = heritageForRace(character.race);
  if (isOlthoiHeritage(old) && !offered(old as number)) return { ok: false, reason: 'olthoi_not_offered' };
  const heritage = old !== null && offered(old) ? old : null;
  // An old heritage this world lacks: the one on the page stays (an Olthoi there has no skills to fill).
  const use = heritage ?? (isOlthoiHeritage(w.heritage) ? 1 : w.heritage);

  // The Custom template: every attribute at 10, only the free skills, no locks. A bare record has
  // nothing to put in it: the page's profession stays (unless an earlier lookup filled it: -1).
  const statsRecorded = hasStats(character);
  if (statsRecorded || w.templateIndex < 0) w.setTemplate(CUSTOM_TEMPLATE);
  w.setHeritageGroup(use, deps, world.random);
  const gender = letters(character.gender) === 'female' ? Gender.Female : letters(character.gender) === 'male' ? Gender.Male : w.gender;
  w.setGender(gender, deps);

  let attributes: AttributeSet | null = null;
  let attributesTrimmed = false;
  let skills: PrefillSkills | null = null;
  if (statsRecorded && !isOlthoiHeritage(use)) {
    if (character.startingAttributes) {
      const fit = fitStartingAttributes(character.startingAttributes, character.innateAugmentations, w.attributeCredits);
      attributes = fit.attributes;
      attributesTrimmed = fit.trimmed;
      w.attributes = { ...fit.attributes };
    }
    skills = fillSkills(w, character.skills, deps.costsFor(use), world.skillTable);
    // CharGenState's "no template in force" (-1): the pages fit one when shown, and picking another
    // heritage first keeps the attributes and skills instead of applying Custom's.
    w.setTemplate(-1);
  }

  const nameKept = validateName(character.name, world.taboo) === CreateResult.Success;
  if (nameKept) w.setName(character.name);
  w.currentStep = CreateStep.Heritage;
  return {
    ok: true,
    plan: { snapshot: snapshotWizard(w, nameKept || nameEntered), heritage, attributes, attributesTrimmed, skills, nameKept, statsRecorded },
  };
}
