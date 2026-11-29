/**
 * DreamWeave onboarding (plan r2 step 8): the creator's choices as a CharacterCreate (0xF656).
 *
 * Invariant 7, ONE CharacterCreate encoder: the bytes come from `buildCharacterCreate` (@ac/network), the
 * encoder webAC's own wizard uses. Up to it, the creator produces the SAME intermediate the wizard does
 * (`CharacterCreateInfo`, what `CharacterCreateWizard.getCharacterInfo()` returns) and composes the message
 * through `characterCreateParamsFromInfo` (ui/CharacterCreate.ts), the composition main.ts's `onCharacterCreated` calls:
 *  - the skill array is `defaultChargenSkillClasses` (webAC's ResetSkillLevels port) with the explicit picks
 *    laid over it. Its SkillTable input is built from the catalog: a trainable skill with its resolved costs, every
 *    other index with a negative cost, so it comes out Inactive (the catalog's rule; ids absent from the dat's
 *    SkillTable and the retired skills);
 *  - the appearance is `characterCreateAppearance` with the clothing colours as palette template ids, from the
 *    catalog's `clothing_color_ids` instead of the dat's ClothingTables;
 *  - characterSlot 0, classId 1, startArea as chosen.
 * tests/verify-dreamweave-onboarding.ts drives the real wizard and main.ts's composition to the same bytes.
 */
import { buildCharacterCreate } from '@ac/network';
import type { CharacterCreateInfo, AppearanceInfo } from '@ac/shared';
import { characterCreateParamsFromInfo } from '../../ui/CharacterCreate.js';
import { defaultChargenSkillClasses, type ChargenSkillCosts } from '../../ui/chargenSkillDefaults.js';
import type { ChargenClothingColors, ClothingColorChoices } from '../../models/ChargenClothingColors.js';
import { heritageOf, ignoresClothing, type ChargenCatalog, type ChargenHeritage } from './catalog.js';
import { colorIdsFor, type Creator } from './creatorState.js';

/** webAC's CharacterCreateInfo for the creator's choices (the wizard's getCharacterInfo() shape). */
export function creatorCharacterInfo(c: Creator): CharacterCreateInfo {
  const ch = c.choices;
  return {
    name: ch.name,
    heritage: ch.heritage,
    gender: ch.gender,
    attributes: { ...ch.attributes },
    skills: new Map(ch.skills),
    appearance: { ...ch.appearance } as AppearanceInfo,
    templateIndex: c.preset.template_option,
    startArea: ch.startArea,
  };
}

/** The SkillTable shape `defaultChargenSkillClasses` reads, from the catalog: 0..skill_slots-1, negative cost = Inactive. */
export function catalogSkillTable(catalog: ChargenCatalog, heritage: ChargenHeritage): Map<number, ChargenSkillCosts> {
  const table = new Map<number, ChargenSkillCosts>();
  for (let id = 0; id < catalog.rules.skill_slots; id++) {
    const row = catalog.rules.skills.find((s) => s.id === id);
    const cost = row?.trainable ? heritage.skill_costs.find((k) => k.skill === id) : undefined;
    table.set(id, cost ? { trainedCost: cost.trained, specializedCost: cost.trained + cost.specialize } : { trainedCost: -1, specializedCost: -1 });
  }
  return table;
}

/** The default skill array for a heritage (main.ts: gameUI.defaultChargenSkillClasses(heritage)). */
export function catalogDefaultSkills(catalog: ChargenCatalog, heritageId: number): number[] {
  const h = heritageOf(catalog, heritageId);
  if (!h) throw new Error(`heritage ${heritageId} is not in the catalog`);
  return defaultChargenSkillClasses(catalogSkillTable(catalog, h), null);
}

const choices = (ids: number[]): ClothingColorChoices => ({ templateIds: ids, palSetIds: [] });

/** The four garments' colour choices for the chosen styles (main.ts: characterModelBuilder.getChargenClothingColors). */
export function catalogClothingColors(c: Creator): ChargenClothingColors {
  const a = c.choices.appearance;
  if (ignoresClothing(c.choices.heritage)) return { headgear: choices([]), shirt: choices([]), pants: choices([]), footwear: choices([]) };
  return {
    headgear: choices(colorIdsFor(c, 'headgear', a.headgearStyle)),
    shirt: choices(colorIdsFor(c, 'shirts', a.shirtStyle)),
    pants: choices(colorIdsFor(c, 'pants', a.pantsStyle)),
    footwear: choices(colorIdsFor(c, 'footwear', a.footwearStyle)),
  };
}

/** The CharacterCreate bytes for the creator's choices, through webAC's one encoder. */
export function creatorCharacterCreate(c: Creator, accountName: string): Uint8Array {
  return buildCharacterCreate(characterCreateParamsFromInfo(
    creatorCharacterInfo(c), accountName, catalogDefaultSkills(c.catalog, c.choices.heritage), catalogClothingColors(c),
  ));
}
