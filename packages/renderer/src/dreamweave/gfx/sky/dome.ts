/**
 * Reads the retail star dome's state from the sky-object group so the Veil can stand in for it with the
 * dome's own opacity and draw order. The dome pivot is tagged in SkyboxRenderer (userData.skyStaticOverlay,
 * userData.skyGfxId); an untagged or absent dome reads as null and the retail dome keeps drawing.
 */
import type * as THREE from 'three';
import { REPLACED_GFX_IDS } from './constants.js';

export interface DomeState {
  /** The dome's pivot (the object the Veil hides while it draws). */
  readonly pivot: THREE.Object3D;
  /** The pivot's own visibility (false while translucency is 1, or by any other rule). */
  readonly visible: boolean;
  /** The dome material's driven opacity (1 - translucency). */
  readonly opacity: number;
  readonly renderOrder: number;
  /** The server fog override is on for the dome (its materials are fogged): the Veil stands down. */
  readonly fogged: boolean;
}

export function readDome(group: THREE.Object3D | null | undefined): DomeState | null {
  if (!group) return null;
  for (const pivot of group.children) {
    const ud = pivot.userData as { skyStaticOverlay?: unknown; skyGfxId?: unknown };
    if (ud.skyStaticOverlay !== true) continue;
    if (typeof ud.skyGfxId !== 'number' || !REPLACED_GFX_IDS.includes(ud.skyGfxId)) continue;
    let opacity = 1;
    let fogged = false;
    let found = false;
    pivot.traverse((o) => {
      const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!mat) return;
      for (const m of Array.isArray(mat) ? mat : [mat]) {
        if (!found) { opacity = m.opacity; found = true; }
        if ((m as THREE.Material & { fog?: boolean }).fog === true) fogged = true;
      }
    });
    return { pivot, visible: pivot.visible, opacity, renderOrder: pivot.renderOrder, fogged };
  }
  return null;
}
