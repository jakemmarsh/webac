/**
 * CharacterCreation — the chargen wizard's CharacterCreate payload shape and
 * the client-side name/attribute checks the wizard runs before submitting.
 *
 * The character itself is built server-side (ACE.Server/Factories/
 * PlayerFactory.cs); the client only validates what retail's chargen UI
 * validates locally.
 */

import { Heritage, Gender, SkillAdvancementClass } from './Heritage.js';
import { ATTRIBUTE_MIN, ATTRIBUTE_MAX } from './StartingAttributes.js';

/** Character creation input from the UI/client */
export interface CharacterCreateInfo {
  name: string;
  heritage: Heritage;
  gender: Gender;
  attributes: {
    strength: number;
    endurance: number;
    coordination: number;
    quickness: number;
    focus: number;
    self: number;
  };
  /** Map of skill ID → advancement class (Trained/Specialized/Untrained) */
  skills: Map<number, SkillAdvancementClass>;
  appearance: AppearanceInfo;
  templateIndex: number;
  startArea: number;
}

export interface AppearanceInfo {
  hairStyle: number;
  hairColor: number;
  /** BUG.chargen-eyes-strip-sent-as-eye-colour — the eyes STRIP index into
   *  Sex_CG.eyeStripList (retail CharGenState::eyesStrip; the wire's
   *  Appearance.Eyes, ACE PlayerFactory.cs:77 GetEyeTexture). */
  eyesStrip: number;
  /** The eye-colour PALETTE index into Sex_CG.eyeColorList (retail
   *  CharGenState::eyeColor; the wire's Appearance.EyeColor, ACE
   *  PlayerFactory.cs:100 sex.EyeColorList[EyeColor]). */
  eyeColor: number;
  skinColor: number;
  noseStyle: number;
  mouthStyle: number;
  headgearStyle: number;
  headgearColor: number;
  shirtStyle: number;
  shirtColor: number;
  pantsStyle: number;
  pantsColor: number;
  footwearStyle: number;
  footwearColor: number;
  /** VISUAL.156 — shade doubles (0..1), the ACE CharacterCreate wire's six
   *  float64 hue fields. Each selects a palette within the part's
   *  PaletteSet (gmCGAppearancePage SetShade / gradient disk). Optional so
   *  pre-wheel appearance blobs (default 0) keep working. */
  skinHue?: number;
  hairHue?: number;
  headgearHue?: number;
  shirtHue?: number;
  pantsHue?: number;
  footwearHue?: number;
}

export enum CreateResult {
  Success = 0,
  TooManySkillCreditsUsed = 1,
  InvalidSkillRequested = 2,
  FailedToTrainSkill = 3,
  FailedToSpecializeSkill = 4,
  ClientServerSkillsMismatch = 5,
  InvalidHeritageGroup = 6,
  InvalidGender = 7,
  InvalidName = 8,
  InvalidAppearance = 9,
  InvalidStartArea = 10,
}

/** Whole-name check against the TabooTable (0x0E00001E); a function, so this package needs no DAT parser. */
export type TabooPredicate = (input: string) => boolean;

/**
 * A character name FINISH may send: 1-32 characters, no space at either end,
 * only what retail's name box takes (NameInputFilter @ 004663b0: letters,
 * apostrophe, space, hyphen), and no banned word (ACE's own taboo_table check).
 *
 * The NameFilterTable (0x0E000020: letter repeats, vowel runs, an EMPTY list of
 * extra characters) is not applied: the retail client loads it and nothing reads
 * it, and 45 of 296 real retail names break it (BUG.chargen-refuses-apostrophe).
 */
export function validateName(name: string, tabooCheck: TabooPredicate | null = null): CreateResult {
  if (name.length > 32 || name !== name.trim() || !/^[A-Za-z' -]+$/.test(name)) return CreateResult.InvalidName;
  if (tabooCheck?.(name)) return CreateResult.InvalidName;
  return CreateResult.Success;
}

/**
 * Validate attribute allocation: each 10-100, total ≤ heritage's attributeCredits.
 */
export function validateAttributes(
  attributes: CharacterCreateInfo['attributes'],
  maxCredits: number,
): CreateResult {
  const values = [
    attributes.strength,
    attributes.endurance,
    attributes.coordination,
    attributes.quickness,
    attributes.focus,
    attributes.self,
  ];

  for (const val of values) {
    if (!Number.isInteger(val) || val < ATTRIBUTE_MIN || val > ATTRIBUTE_MAX) {
      return CreateResult.InvalidSkillRequested;
    }
  }

  const total = values.reduce((a, b) => a + b, 0);
  if (total > maxCredits) {
    return CreateResult.TooManySkillCreditsUsed;
  }

  return CreateResult.Success;
}
