/**
 * Enhanced water: the terrain material registry (plan 3.3, "Material registry"). main.ts points
 * TerrainRenderer.terrainMaterialHooks.created at recordTerrainMaterial in DreamWeave builds, so every base and
 * terrain-blend material the renderer creates, fine and coarse, is recorded here with its role. Recording does nothing
 * else: no patch, no uniform, no listener runs, so Classic and upstream draw exactly as before. The patch
 * (materials.ts) reads the records and patches the water roles; the mirror reads them to keep water out of its image.
 */
import type * as THREE from 'three';
import { RUNNING_WATER_TYPE, waterRoleOf, type WaterRole } from './contract.js';

/** One recorded terrain material. */
export interface WaterMaterialRecord {
  readonly material: THREE.Material;
  readonly terrainType: number;
  readonly kind: 'base' | 'blend';
  readonly coarse: boolean;
  /** waterRoleOf the above: 0 for materials the patch never touches. */
  readonly role: WaterRole;
  /** The material draws running water (type 0x10): it compiles with DW_WA_RUNNING. */
  readonly running: boolean;
}

export interface WaterMaterialRegistry {
  /** Bumps on every new record, so a reader can tell it has something new to look at. */
  readonly version: number;
  /** Every record whose material is still alive, in creation order (a fresh array; dead entries are pruned). */
  records(): readonly WaterMaterialRecord[];
  /** The record of a material, or undefined if it was never recorded. */
  get(material: THREE.Material): WaterMaterialRecord | undefined;
}

/**
 * Held weakly: the registry never keeps a material alive (TerrainRenderer.clear() disposes and drops its materials). A
 * record is the value of its material's WeakMap entry, so it lives exactly as long as the material; the creation-order
 * list holds WeakRefs to the records and drops dead ones as it is read. No dispose listener is added (plan section 7).
 */
let byMaterial = new WeakMap<THREE.Material, WaterMaterialRecord>();
let ordered: WeakRef<WaterMaterialRecord>[] = [];
let version = 0;

/**
 * TerrainRenderer.terrainMaterialHooks.created in DreamWeave builds. A material reported twice keeps its first record.
 * TerrainRenderer.clear() disposes its materials and builds new ones on reuse; the old records go when their materials
 * are collected.
 */
export function recordTerrainMaterial(material: THREE.Material, info: { terrainType: number; role: 'base' | 'blend'; coarse: boolean }): void {
  if (byMaterial.has(material)) return;
  const rec: WaterMaterialRecord = Object.freeze({
    material, terrainType: info.terrainType, kind: info.role, coarse: info.coarse,
    role: waterRoleOf(info), running: info.terrainType === RUNNING_WATER_TYPE,
  });
  byMaterial.set(material, rec);
  ordered.push(new WeakRef(rec));
  version++;
}

export const waterMaterials: WaterMaterialRegistry = {
  get version() { return version; },
  records: () => {
    const out: WaterMaterialRecord[] = [];
    let w = 0;
    for (const ref of ordered) {
      const rec = ref.deref();
      if (rec) { out.push(rec); ordered[w++] = ref; }
    }
    ordered.length = w;
    return out;
  },
  get: (m) => byMaterial.get(m),
};

/** Tests only: forget every record. */
export function resetWaterMaterialsForTests(): void {
  byMaterial = new WeakMap();
  ordered = [];
  version++;
}
