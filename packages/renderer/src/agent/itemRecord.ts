/**
 * The automation's record of an examined object: one property table per kind, keyed by ACE property id, as
 * Decal's WorldObject gave plugins (VTank, Mag-Tools, UB). The examination's tables carry only what the server
 * puts in them (ACE: [AssessmentProperty] ids, @ac/shared aceDeliveredProperties.ts); main.ts folds the
 * Weapon / ArmorProfile numbers in (foldAppraisalProfiles), and this adds the object's public description
 * (CreateObject weenie header, kept current by the server's updates) where the tables have nothing:
 * ItemType 1, ClothingPriority 4, ValidLocations 9, CurrentWieldedLocation 10, StackSize 12, ItemUseable 16,
 * AmmoType 50, Spell data id 28, Icon 8 / IconOverlay 50 / IconUnderlay 52 …
 *
 * Before 2026-11-17 the record was the bare tables, so on ACE every reader of those ids saw nothing: the loot
 * rules' Decal keys Type / Coverage / EquipableSlots / StackCount / Icon* read 0, kits and wielded-use items
 * never read ItemUseable (mustWield), and casters, gems and potions had no Spell id (BUG.agent-undelivered-
 * property-reads). The tables win where they have a value (GDLE-family servers send most of these there).
 */

import { currentBurden, STACK_FIGURE_INTS } from '@ac/shared';
import type { AuraMod } from './ownFigures.ts';

/** One examined object as the automation reads it. */
export interface AgentAppraisal {
  int: Record<number, number>;
  float: Record<number, number>;
  string: Record<number, string>;
  bool: Record<number, boolean>;
  did: Record<number, number>;
  /** Its spells' names. */
  spells: string[];
  /** The item's own spells (its spell book), by id. */
  spellIds: number[];
  /** The enchantments on it now (sent with 0x80000000, AppraiseInfo.EnchantmentMask). */
  activeSpellIds: number[];
  /**
   * Which of its figures the server says are enchanted (the highlight masks: ACE ArmorMask, WeaponMask, ResistMask). A
   * mask of 0 is "none"; one that did not come is absent. GDL and the AC1999 server send these and never the
   * enchantments themselves (ownFigures.ts).
   */
  enchanted?: { armor?: number; weapon?: number; resist?: number };
  /** Your own enchantments that were in a wielded weapon's figures when it was appraised (ownFigures.weaponAuras). */
  auras?: AuraMod[];
  /** Its figures by property id, as last seen with no spell on them (ownFigures.rememberOwn). */
  own?: Record<number, number>;
  /** The object's count when it was appraised: the count its Value and EncumbranceVal are for. */
  stack?: number;
  /** When it arrived (performance.now()). */
  at?: number;
  /** A weapon's WeaponProfile MaxVelocity (a launcher's MaximumVelocity, a thrown weapon's from your Strength): its range. */
  maxVelocity?: number;
  /** A creature's vitals as its assessment gave them (creatureVitals). */
  creature?: AssessedVitals;
  /**
   * The server answered the appraisal as failed (IdentifyResponse success 0: the AC1999 server's skill roll, which
   * then sends the item with its numbers stripped). What it lacks is unknown, not absent: no armor level here is no
   * "armor level 0", and food with no boost here is not "restores nothing".
   */
  failed?: boolean;
}

/**
 * What an Assess Creature answer says of a creature's vitals: the examine panel's Health row always (ACE
 * CreatureProfile writes Health / HealthMax even when the skill roll fails), Stamina and Mana only from a successful
 * one (CreatureProfileFlags.ShowAttributes 0x8). The AC1999 adapter builds the same profile (Inventory1999.ts).
 */
export interface AssessedVitals { health: number; healthMax: number; stamina?: number; staminaMax?: number; mana?: number; manaMax?: number }

/** The vitals of an IdentifyObjectResponse's creature profile (ServerMessageHandler IdentifyResponseData.creatureProfile); undefined: no profile. */
export function creatureVitals(p: { health: number; healthMax: number; attributes?: { stamina: number; mana: number; staminaMax: number; manaMax: number } } | null | undefined): AssessedVitals | undefined {
  if (!p) return undefined;
  const a = p.attributes;
  return { health: p.health, healthMax: p.healthMax, ...(a ? { stamina: a.stamina, staminaMax: a.staminaMax, mana: a.mana, manaMax: a.manaMax } : {}) };
}

/**
 * An assessed creature's line for the agent's lists: "max health 40" (any assessment), ", stamina 60, mana 30" (their
 * maximums, a successful one). Maximums only: the current values were true when it was assessed, and a list printed
 * minutes later would pass them off as now. Null: no profile, or one with no health (an NPC that looks like an object).
 */
export function assessedText(v: AssessedVitals | null | undefined): string | null {
  if (!v || !(v.healthMax > 0)) return null;
  return `max health ${v.healthMax}${v.staminaMax !== undefined && v.manaMax !== undefined ? `, stamina ${v.staminaMax}, mana ${v.manaMax}` : ''}`;
}

/**
 * An object's public description (its CreateObject weenie header and the server's later updates of it), as the
 * client keeps it for a carried item (InventoryItem) or a world object (ServerObject). A field the header did not
 * carry is undefined or 0.
 */
export interface PublicDescription {
  itemType?: number; usable?: number; validLocations?: number; currentWieldedLocation?: number; clothingPriority?: number;
  stackSize?: number; maxStackSize?: number; itemsCapacity?: number; containersCapacity?: number; ammoType?: number;
  uiEffects?: number; combatUse?: number; targetType?: number; value?: number; burden?: number; burdenStack?: number; structure?: number;
  maxStructure?: number; materialType?: number; cooldownId?: number; cooldownDuration?: number; spellDid?: number;
  iconDid?: number; iconOverlayDid?: number; iconUnderlayDid?: number;
}

/** Header field → PropertyInt (ACE WorldObject_Networking.cs SerializeCreateObject; written only when the object has it). */
const PUBLIC_INTS: Array<[keyof PublicDescription, number]> = [
  ['itemType', 1], ['clothingPriority', 4], ['burden', 5], ['itemsCapacity', 6], ['containersCapacity', 7], ['validLocations', 9],
  ['currentWieldedLocation', 10], ['maxStackSize', 11], ['stackSize', 12], ['usable', 16], ['uiEffects', 18], ['value', 19],
  ['ammoType', 50], ['combatUse', 51], ['maxStructure', 91], ['targetType', 94], ['materialType', 131], ['cooldownId', 280],
];
/** Header field → PropertyDataId (Spell is the header's ushort; the icons its packed DataIDs). */
const PUBLIC_DIDS: Array<[keyof PublicDescription, number]> = [['iconDid', 8], ['spellDid', 28], ['iconOverlayDid', 50], ['iconUnderlayDid', 52]];

/**
 * The record with the public description's fields where the examination's tables have none. A 0 is a field the
 * header left out, except Structure 0 of a MaxStructure (an essence or kit with no uses left).
 *
 * A stack's count, value and burden are the description's even over the tables': the appraisal's were true for the
 * count it had then, and the server keeps the description's current (BUG.agent-stack-burden-stale: 211 tapers
 * appraised, 60 left, a rule still read the burden of 211). AC1999's CreateObject has no burden, so there the
 * appraisal's is scaled to the count now.
 */
export function withPublicDescription(rec: AgentAppraisal, pub: PublicDescription | null | undefined): AgentAppraisal {
  if (!pub) return rec;
  const int = { ...rec.int };
  const did = { ...rec.did };
  const float = { ...rec.float };
  const stackable = (pub.maxStackSize ?? 0) > 1;
  const told = int[5];
  if (stackable && told !== undefined && rec.stack !== undefined) int[5] = currentBurden({ burden: told, burdenStack: Math.max(1, rec.stack), stackSize: pub.stackSize })!;
  for (const [k, id] of PUBLIC_INTS) {
    const v = k === 'burden' ? currentBurden(pub) : pub[k];
    if (v) int[id] = stackable && STACK_FIGURE_INTS.has(id) ? v : int[id] ?? v;
  }
  if (pub.structure !== undefined && (pub.structure || pub.maxStructure)) int[92] ??= pub.structure;
  for (const [k, id] of PUBLIC_DIDS) { const v = pub[k]; if (v) did[id] ??= v; }
  if (pub.cooldownDuration) float[167] ??= pub.cooldownDuration;
  return { ...rec, int, did, float };
}

/**
 * Whether two looks at an item's record are of one and the same examination. Never by object: the page builds a new one
 * on every read ({@link withPublicDescription}), so an "is it a new object" test took a stale examination for the answer
 * just asked for, and worn gear's mana was dated "now" at every look and never read again (BUG.agent-gear-spells-off-unsaid).
 * A record with no arrival time (a host that keeps one object each) is told by the object.
 */
export function sameExam(a: { at?: number } | null | undefined, b: { at?: number } | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.at !== undefined && b.at !== undefined ? a.at === b.at : a === b;
}

/** PropertyInt ItemCurMana, UiEffects and Structure; ItemType ManaStone (ACE PropertyInt.cs, ItemType.cs). */
const ITEM_CUR_MANA = 107, UI_EFFECTS = 18, STRUCTURE = 92, ITEM_TYPE_MANA_STONE = 0x80000;

/**
 * Keep an examination true to a later property update of its item. GDL and the AC1999 server tell an item's new
 * ItemCurMana; ACE tells only a mana stone's glow (ManaStone.SetUiEffect: Magical when it takes a charge, none once it
 * has given it), so a change of glow makes the examined mana of a stone unknown (BUG.agent-mana-stone-state: a stone
 * examined empty, then charged, read EMPTY for half an hour). A kit's, lockpick's or essence's uses left (Structure) are
 * told by every server as they go. True when the record changed.
 */
export function noteStatUpdate(recs: Map<number, AgentAppraisal>, guid: number, key: number, value: number, itemType: number | undefined): boolean {
  const rec = recs.get(guid >>> 0);
  if (!rec) return false;
  const int = { ...rec.int };
  if (key === ITEM_CUR_MANA || (key === STRUCTURE && int[STRUCTURE] !== undefined)) int[key] = value;
  else if (key === UI_EFFECTS && ((itemType ?? 0) & ITEM_TYPE_MANA_STONE)) { delete int[ITEM_CUR_MANA]; if (int[UI_EFFECTS] !== undefined) int[UI_EFFECTS] = value; }
  else return false;
  // In its place: a Map keeps the key's position, so its age order (rememberAppraisal) stands.
  recs.set(guid >>> 0, { ...rec, int });
  return true;
}
