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

/** What an inventory record (InventoryManager's InventoryItem, filled by buildInventoryEntry) holds of these. */
export interface PublicDescRecord {
  weenieClassId?: number;
  uiEffects?: number;
  materialType?: number;
  structure?: number;
  maxStructure?: number;
  workmanship?: number;
  objectDescFlags?: number;
}

export interface PublicDescFields {
  wcid?: number;
  uiEffects?: number;
  materialType?: number;
  structure?: number;
  workmanship?: number;
  objectDescFlags?: number;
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
  if (rec.structure || (rec.structure === 0 && rec.maxStructure)) out.structure = rec.structure;
  if (rec.workmanship) out.workmanship = rec.workmanship;
  if (rec.objectDescFlags !== undefined) out.objectDescFlags = rec.objectDescFlags;
  return out;
}
