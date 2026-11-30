/**
 * The augmentation each heritage starts with, shown when the player hovers or focuses a heritage chip.
 *
 * The chargen catalog (/api/web/chargen) does not carry this (ACE's WebChargen types have no augmentation field), so
 * it is a static client map until it moves into the catalog. Source of truth, ACE origin/master (bb0ac048e):
 *  - which heritage gets which: `PlayerFactory.SetInnateAugmentations`, Source/ACE.Server/Factories/PlayerFactory.cs
 *    lines 528-571 (called from `Create` at line 209). The heritage ids below are `HeritageGroup`
 *    (Source/ACE.Entity/Enum/HeritageGroup.cs), which is also the catalog's heritage id;
 *  - the player-facing name and effect: the augmentation list the player commands print,
 *    Source/ACE.Server/Command/Handlers/AugmentationCommands.cs `SingleXpAugs`, lines 94-115 (each row's line is
 *    cited beside the entry). The effect text is copied from there.
 * DreamWeave grants nothing else at creation: CharacterHandler.CharacterCreateEx (Source/ACE.Server/Network/Handlers/
 * CharacterHandler.cs) calls only PlayerFactory.Create, and the custom DreamWeave augmentations (Mule Space, Pickup
 * Speed, Spell Duration) are bought, never granted at creation. Olthoi and OlthoiAcid get none (PlayerFactory.cs:564).
 */
export interface HeritageAug { name: string; effect: string }

const JACK: HeritageAug = { name: 'Jack of All Trades', effect: '+5 to all of your skills' }; // AugmentationCommands.cs:115

export const HERITAGE_AUGMENTATIONS: Readonly<Record<number, HeritageAug>> = Object.freeze({
  1: JACK, // Aluvian     PlayerFactory.cs:532
  2: JACK, // Gharundim   :533
  3: JACK, // Sho         :534
  4: JACK, // Viamontian  :535
  5: { name: 'Eye of the Remorseless', effect: '+1 critical hit rating' }, // Shadowbound, PlayerFactory.cs:539 (AugmentationCommands.cs:108)
  6: { name: 'Iron Skin of the Invincible', effect: '+3 damage reduction rating' }, // Gearknight, :544 (AugmentationCommands.cs:114)
  7: { name: 'Hand of the Remorseless', effect: '+3 critical damage rating' }, // Tumerok, :556 (AugmentationCommands.cs:109)
  8: { name: 'Might of the Seventh Mule', effect: '+20% carrying capacity' }, // Lugian, :560 AugmentationIncreasedCarryingCapacity = BurdenLimit (AugmentationCommands.cs:94)
  9: { name: 'Infused Life Magic', effect: 'cast Life Magic without components' }, // Empyrean, :552 (AugmentationCommands.cs:105)
  10: { name: 'Eye of the Remorseless', effect: '+1 critical hit rating' }, // Penumbraen, :540 (AugmentationCommands.cs:108)
  11: { name: 'Critical Protection', effect: 'chance to nullify a critical hit' }, // Undead, :548 (AugmentationCommands.cs:97)
});

/** The augmentation a heritage starts with, or null (Olthoi, or an id this map does not know). */
export function heritageAugmentation(heritage: number): HeritageAug | null {
  return HERITAGE_AUGMENTATIONS[heritage] ?? null;
}
