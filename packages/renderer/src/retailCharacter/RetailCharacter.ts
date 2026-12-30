/**
 * FEATURE.retail-character-prefill — a character as some outside source
 * remembers it, reduced to what character creation can use. The lookup
 * (TreeStatsLookup.ts) makes one; the prefill (ui/ChargenPrefill.ts) reads
 * only this, so another source could feed it without touching the prefill.
 */
import type { AttributeKey } from '../ui/ChargenAttributeSliders.js';

export type SkillTraining = 'specialized' | 'trained';

export interface RetailSkill {
  /** The skill's name in lower case with words joined by _, e.g. `melee_defense`. */
  key: string;
  training: SkillTraining;
  /** The skill's last recorded value: which skills mattered most to the character. */
  base: number;
}

export interface RetailCharacter {
  name: string;
  server: string;
  race: string;
  gender: string;
  /** Null in a bare record: name, race and gender only, no attributes or skills either. */
  level: number | null;
  /** UTC ms; null when not recorded. */
  bornAt: number | null;
  /** When the record was last written (UTC ms); null when not recorded. */
  recordedAt: number | null;
  /** The record was first made in retail but written again after the servers closed. */
  changedAfterShutdown: boolean;
  /** The starting values as last recorded: augmentations raise them (see innateAugmentations). Null when unusable. */
  startingAttributes: Record<AttributeKey, number> | null;
  /** Innate attribute augmentations bought, by attribute; each raised the starting value by 5. */
  innateAugmentations: Partial<Record<AttributeKey, number>>;
  /** Trained and specialized skills only. */
  skills: RetailSkill[];
}
