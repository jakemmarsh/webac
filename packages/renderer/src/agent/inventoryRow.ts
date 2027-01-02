/**
 * The public-description fields of one agent inventory row (AgentItem), shared by the worn and the carried rows
 * main.ts's inventory() builds, so the two lists cannot drift apart again.
 *
 * BUG.auto-salvage-no-material (webac#37, Coldeve 2026-12-06): a rewrite of the carried rows' Structure line
 * (d0994b075, 2026-11-17) dropped their MaterialType, so every item in a pack read as having no material and
 * VTank's Salvage action kept them all ("Kept Acid Hatchet unsalvaged: it has no material"), while ACE sends
 * MaterialType in the PublicWeenieDesc whenever it is set (WorldObject_Networking.cs:820) and Workmanship when
 * it is non-zero (:785; ItemWorkmanship / NumItemsInMaterial, WorldObject_Properties.cs:1560).
 */

import { EquipMask, currentBurden } from '@ac/shared';

const SLOT_BITS = Object.entries(EquipMask).filter((e): e is [string, number] => typeof e[1] === 'number' && e[1] !== 0 && (e[1] & (e[1] - 1)) === 0);
/** Each mask's names, worked out once (a pack's items share a few masks; the names never change). */
const slotNamesOf = new Map<number, string>();
/** The EquipMask slots of a mask by name, joined by '+' (an inventory row's `slot` and `fits`). */
export function slotNames(mask: number): string {
  let names = slotNamesOf.get(mask);
  if (names === undefined) slotNamesOf.set(mask, (names = SLOT_BITS.filter(([, v]) => mask & v).map(([k]) => k).join('+')));
  return names;
}

/** How many appraisals the page keeps for the agent tools (main.ts agentAppraisals). */
export const APPRAISALS_KEPT = 500;

/**
 * Keep an appraisal in the page's store, newest last, dropping the oldest once past `cap`: never one `keep` names
 * (what you carry or wear), and an item appraised again counts as new.
 *
 * AGENT.equip-al-not-appraised (AC1999, prod 2026-12-20): ac_equip's swap line read "AL ? (not appraised)" for a coat
 * appraised a moment before and a shirt appraised earlier. The store dropped its first-inserted key on every answer
 * past 500, creatures' quiet level looks included, and a Map keeps a re-set key at its first place: a piece first
 * appraised early in a long session was the next one out as soon as it was appraised again.
 */
export function rememberAppraisal<T>(store: Map<number, T>, guid: number, value: T, keep: (guid: number) => boolean, cap = APPRAISALS_KEPT): void {
  const g = guid >>> 0;
  store.delete(g);
  store.set(g, value);
  if (store.size <= cap) return;
  let drop = store.size - cap;
  for (const k of store.keys()) {
    if (drop <= 0) break;
    if (k === g || keep(k)) continue;
    store.delete(k);
    drop--;
  }
}

/** What an inventory record (InventoryManager's InventoryItem, filled by buildInventoryEntry) holds of these. */
export interface PublicDescRecord {
  weenieClassId?: number;
  uiEffects?: number;
  materialType?: number;
  targetType?: number;
  structure?: number;
  maxStructure?: number;
  workmanship?: number;
  objectDescFlags?: number;
  /** The burden as last told, the count it was told for and the count now (currentBurden). */
  burden?: number;
  burdenStack?: number;
  stackSize?: number;
}

export interface PublicDescFields {
  wcid?: number;
  uiEffects?: number;
  materialType?: number;
  /** What it is used on (a keyring's Key 0x4000). */
  targetType?: number;
  structure?: number;
  workmanship?: number;
  objectDescFlags?: number;
  /** Burden units (the whole stack's as it is now): worn rows carry it as carried rows do, since armor is most of a load. */
  burden?: number;
}

/**
 * The row's public-description fields from its inventory record (`rec`), with `fallback` (a world object's record)
 * for UiEffects. Salvaging (VTank's Salvage action and CombineSalvage) reads MaterialType, Structure (a bag's units),
 * Workmanship (an item's, a bag's average) and the Retained bit; Structure is also uses left (an essence's charges,
 * a kit's uses), as the server last updated it: 0 of a MaxStructure is said, not dropped.
 */
export function publicDescFields(rec: PublicDescRecord | undefined | null, fallback?: { uiEffects?: number } | null): PublicDescFields {
  const out: PublicDescFields = {};
  if (rec?.weenieClassId) out.wcid = rec.weenieClassId;
  const ui = rec?.uiEffects || fallback?.uiEffects;
  if (ui) out.uiEffects = ui;
  if (!rec) return out;
  if (rec.materialType) out.materialType = rec.materialType;
  if (rec.targetType) out.targetType = rec.targetType;
  if (rec.structure || (rec.structure === 0 && rec.maxStructure)) out.structure = rec.structure;
  if (rec.workmanship) out.workmanship = rec.workmanship;
  if (rec.objectDescFlags !== undefined) out.objectDescFlags = rec.objectDescFlags;
  const burden = currentBurden(rec);
  if (burden) out.burden = burden;
  return out;
}
