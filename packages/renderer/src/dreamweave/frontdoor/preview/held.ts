/**
 * DreamWeave front door preview: the items a character holds (look.held, additive to summaries contract v1), hung on
 * the select doll's figure the way the world hangs the local player's wielded items (main.ts attachWieldedToPlayer):
 * the figure Setup's HoldingLocations entry for the item's ParentLocation names the part and the holding frame, the
 * item is built from its OWN setup, Placement, scale and ObjDesc (models/WieldedItemVisual.ts buildWieldedItemMesh),
 * and attachHeldChild hangs it on that part as `wielded_<loc>`.
 *
 * Held pieces come only from the player's own portal.dat (figure.ts prepareLook reads them through the local
 * overlay; the hosted set never carries them and is never asked). Every held item is best effort: one that is not
 * fully resolved, whose figure has no holding location for it, or whose build throws or reads a file that is not
 * there is skipped on its own. The body never depends on it, and it never counts toward the look's status.
 */
import type * as THREE from 'three';
import type { LocationType } from '@ac/dat-parser/file-types/SetupModel.js';
import { attachHeldChild, rescaleHeldCopiesForHolder, type ItemVisualDesc } from '../../../models/WieldedItemVisual.js';

/** One held item, as the summary carries it (select/summaries.ts HeldItem; sub-palette offset / length in WIRE bytes). */
export interface HeldItemLook {
  loc: number;
  placement: number;
  setup: number;
  scale: number;
  palette: number;
  sub_palettes: ReadonlyArray<{ id: number; offset: number; length: number }>;
  texture_changes: ReadonlyArray<{ part: number; old: number; new: number }>;
  anim_parts: ReadonlyArray<{ part: number; model: number }>;
}

/** Wire sub-palette bytes -> webAC's parsed colour units (figure.ts SUBPALETTE_WIRE_SCALE). */
const WIRE_SCALE = 8;

/** The root ids a build of one held item reads (its setup's closure carries its parts). Zero ids are left out. */
export function heldRoots(item: HeldItemLook): number[] {
  const out = new Set<number>();
  const add = (id: number): void => { if (id) out.add(id >>> 0); };
  add(item.setup);
  add(item.palette);
  for (const s of item.sub_palettes) add(s.id);
  for (const t of item.texture_changes) add(t.new);
  for (const a of item.anim_parts) add(a.model);
  return [...out];
}

/** A held item as the wielded-item builder's visual desc (its CreateObject's slice). */
export function heldVisual(item: HeldItemLook): ItemVisualDesc {
  return {
    setupId: item.setup >>> 0,
    objScale: Number.isFinite(item.scale) && item.scale > 0 ? item.scale : 1,
    translucency: 0,
    physicsState: 0,
    peTableId: 0,
    placement: item.placement,
    basePalette: item.palette,
    subPalettes: item.sub_palettes.map((s) => ({ paletteId: s.id, offset: s.offset * WIRE_SCALE, length: s.length * WIRE_SCALE })),
    textureChanges: item.texture_changes.map((t) => ({ partIndex: t.part, oldTexture: t.old, newTexture: t.new })),
    animPartChanges: item.anim_parts.map((a) => ({ partIndex: a.part, partId: a.model })),
  };
}

/** Put a held mesh at its holding frame (AC Z-up to Three.js Y-up), as main.ts attachWieldedToPlayer does. */
export function placeAtHoldingFrame(mesh: THREE.Object3D, frame: LocationType['frame']): void {
  mesh.position.set(frame.origin.x, frame.origin.z, frame.origin.y);
  mesh.quaternion.set(-frame.orientation.x, -frame.orientation.z, -frame.orientation.y, frame.orientation.w);
}

/** What hanging the items needs (PreviewFigures supplies the real stack; tests pass fakes). */
export interface HeldAttachDeps {
  /** The figure Setup's holding location for a ParentLocation, or null. */
  holdingLocation(figureSetup: number, loc: number): LocationType | null;
  /** Build one item's mesh (null: it does not build). May throw. */
  build(item: HeldItemLook): THREE.Object3D | null;
  /** Whether the last build read a file that was not there (the item is then incomplete). Called right after build. */
  buildMissed(): boolean;
  /** Free a mesh that was built but not attached. */
  discard?(mesh: THREE.Object3D): void;
}

/** One item's outcome (probes, tests). */
export type HeldOutcome = 'attached' | 'no-location' | 'no-part' | 'no-mesh' | 'missed' | 'threw';

/**
 * Hang each item on `root` (the built figure, at ObjScale 1: the view scales it by `objScale` afterwards). An item
 * whose holding location, part or mesh is missing, whose build read a missing file, or whose build throws is
 * skipped alone. Never throws. Returns each item's outcome, in order.
 */
export function attachHeldItems(root: THREE.Object3D, figureSetup: number, items: readonly HeldItemLook[], deps: HeldAttachDeps, objScale = 1): HeldOutcome[] {
  const out: HeldOutcome[] = [];
  items.forEach((item, i) => {
    let mesh: THREE.Object3D | null = null;
    try {
      const loc = deps.holdingLocation(figureSetup, item.loc);
      if (!loc) { out.push('no-location'); return; }
      const part = root.getObjectByName(`part_${loc.partId}`);
      if (!part) { out.push('no-part'); return; }
      mesh = deps.build(item);
      const missed = deps.buildMissed();
      if (!mesh) { out.push('no-mesh'); return; }
      if (missed) { deps.discard?.(mesh); out.push('missed'); return; }
      placeAtHoldingFrame(mesh, loc.frame);
      // A synthetic per-figure guid (the doll has no item objects): the copy is still found by heldCopiesUnder.
      attachHeldChild(root, part, mesh, item.loc, i + 1);
      out.push('attached');
    } catch {
      if (mesh) { mesh.parent?.remove(mesh); try { deps.discard?.(mesh); } catch { /* already gone */ } }
      out.push('threw');
    }
  });
  // The world draws the player at ObjScale BEFORE it hangs an item, and attachHeldChild divides the holder's scale
  // back out of the copy (cancelHolderScale): the view scales this figure only when it shows it, so do the same now.
  if (objScale > 0 && objScale !== 1 && out.includes('attached')) {
    try { rescaleHeldCopiesForHolder(root, objScale); } catch { /* the copies keep scale 1 */ }
  }
  return out;
}
