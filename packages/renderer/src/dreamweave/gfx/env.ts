/**
 * Enhanced Graphics (Wave B seam): the world state effects may read, behind one interface so the phases
 * never import main.ts's closures. main.ts builds it once with createGfxWorldEnv; tests use NULL_ENV or
 * a plain object. Sealed-interior and sun state are read only through here.
 */
import type * as THREE from 'three';
import type { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import type { ServerObject } from '../../world/ServerObjectManager.js';

/**
 * One loaded landblock's terrain as the water field reads it (structural: TerrainManager's LandblockMesh).
 * The block is file id `id`: blockX = (id >> 24) & 0xff, blockY = (id >> 16) & 0xff, world offset
 * (blockX * 192, 0, blockY * 192). Vertex (col, row) of the 9x9 grid is index col * 9 + row; cell (col, row) of
 * the 8x8 grid is index col * 8 + row.
 */
export interface GfxTerrainBlock {
  /** Per-cell BASE terrain type (64 entries, TexMerge's base pick): what the cell's base material is. */
  readonly cellTerrainTypes: readonly number[];
  /** Per-cell corner terrain types (256 entries, cell * 4 + corner, corners SW, SE, NE, NW). */
  readonly cellCornerTerrainTypes: readonly number[];
  /** Block-local vertex positions (81 * 3): x = col * 24, y = height, z = row * 24. */
  readonly geometry: { readonly positions: Float32Array };
}

/** The retail fallback sky gradient's colours as SkyboxRenderer stores them (the fog colour, and the dimmed zenith). */
export interface GfxSkyColors {
  /** SkyboxRenderer.horizonColor: the fog colour. */
  readonly horizon: THREE.Color;
  /** SkyboxRenderer.skyColor: the fog colour times (0.35 + sun brightness * 0.5). */
  readonly zenith: THREE.Color;
}

/** What the High water mirror may draw (water/mirror.ts filters out the water roles by material). */
export interface GfxReflectables {
  /** Changes whenever the set of meshes below changes (not when a mesh's geometry is rebuilt in place). */
  readonly version: number;
  /** TerrainRenderer.poolMeshes(): every base and overlay pool mesh in the scene, fine and coarse. */
  readonly terrain: readonly THREE.Mesh[];
  /** The pooled building-exterior InstancedMeshes (main.ts pooledBuildingMeshes). */
  readonly buildings: readonly THREE.Object3D[];
}

export interface GfxWorldEnv {
  /** The world sun (SkyboxRenderer.directionalLight), or null when there is none. */
  sun(): THREE.DirectionalLight | null;
  /** The viewer is in a sealed interior (SkyboxRenderer.isSealedInterior): no landscape, no sky. */
  sealedInterior(): boolean;
  /** A Setup's model (SetupModelRenderer.loadSetupModel), or null. */
  loadSetupModel(id: number): SetupModel | null;
  /** Every server object known now (ServerObjectManager.getAllObjects), or none before login. */
  serverObjects(): Iterable<ServerObject>;
  /** The local player's model root, or null before it exists. */
  playerRoot(): THREE.Object3D | null;
  /** UiEffects of an item the player has equipped, from the player's own equipment list. */
  ownItemUiEffects(guid: number): number | undefined;
  /** The sky-object group (SkyboxRenderer.skyObjectsGroup) holding the retail star dome, or null before the sky exists. */
  skyObjects(): THREE.Object3D | null;
  /** The in-game time of day, 0 = midnight, 0.5 = noon (SkyboxRenderer.currentTimeOfDay). */
  timeOfDay(): number;
  /** Seconds of retail cloud scroll (SkyboxRenderer.cloudTime; held by freezeTimeOfDay), 0 before the sky exists. */
  cloudTime(): number;
  /** The indoor-view multipass is drawing (SceneManager.indoorView is non-null), including its outside backdrop pass. */
  indoorView(): boolean;
  /** The world ambient light (SkyboxRenderer.ambient), or null when there is none. */
  ambient(): THREE.AmbientLight | null;
  /** The fallback sky gradient's colours, or null before the sky exists. */
  skyColors(): GfxSkyColors | null;
  /** Every loaded landblock's terrain by file id (TerrainManager.getLoadedMeshes), or none before the world loads. */
  terrainBlocks(): ReadonlyMap<number, GfxTerrainBlock>;
  /** The streamed terrain radius R in landblocks (TerrainManager.getLoadRadius; the grid is (2R+1)^2 blocks), 0 before the world loads. */
  terrainLoadRadius(): number;
  /** The meshes the High water mirror may draw. */
  reflectables(): GfxReflectables;
}

const EMPTY_BLOCKS: ReadonlyMap<number, GfxTerrainBlock> = new Map();
const EMPTY_REFLECTABLES: GfxReflectables = Object.freeze({ version: 0, terrain: Object.freeze([]), buildings: Object.freeze([]) });

/** The env with nothing in it: no sun, outdoors, no models, no objects. */
export const NULL_ENV: GfxWorldEnv = Object.freeze({
  sun: () => null,
  sealedInterior: () => false,
  loadSetupModel: () => null,
  serverObjects: () => [],
  playerRoot: () => null,
  ownItemUiEffects: () => undefined,
  skyObjects: () => null,
  timeOfDay: () => 0.5,
  cloudTime: () => 0,
  indoorView: () => false,
  ambient: () => null,
  skyColors: () => null,
  terrainBlocks: () => EMPTY_BLOCKS,
  terrainLoadRadius: () => 0,
  reflectables: () => EMPTY_REFLECTABLES,
});

/** The main.ts objects the env reads (structural, so tests pass plain objects). Getters for the ones main creates late. */
export interface GfxWorldEnvSources {
  skybox: { readonly directionalLight: THREE.DirectionalLight | null; readonly isSealedInterior: boolean;
    readonly skyObjectsGroup?: THREE.Object3D | null; readonly currentTimeOfDay?: number; readonly cloudTime?: number;
    readonly ambient?: THREE.AmbientLight | null; readonly horizonColor?: THREE.Color; readonly skyColor?: THREE.Color };
  setupModels: { loadSetupModel(id: number): SetupModel | null };
  serverObjects: () => { getAllObjects(): Map<number, ServerObject> } | null | undefined;
  playerRoot: () => THREE.Object3D | null | undefined;
  equipment: () => { getAll(): ReadonlyArray<{ id: number; uiEffects?: number }> } | null | undefined;
  /** SceneManager (its indoorView field). Absent: never indoors. */
  indoorView?: () => unknown;
  /** TerrainManager. Absent: no blocks. */
  terrain?: () => { getLoadedMeshes(): ReadonlyMap<number, GfxTerrainBlock>; getLoadRadius(): number } | null | undefined;
  /** The mirror's sources. Absent: nothing to reflect. */
  reflectables?: () => GfxReflectables;
}

export function createGfxWorldEnv(src: GfxWorldEnvSources): GfxWorldEnv {
  return {
    sun: () => src.skybox.directionalLight ?? null,
    sealedInterior: () => src.skybox.isSealedInterior,
    loadSetupModel: (id) => src.setupModels.loadSetupModel(id),
    serverObjects: () => src.serverObjects()?.getAllObjects().values() ?? [],
    playerRoot: () => src.playerRoot() ?? null,
    skyObjects: () => src.skybox.skyObjectsGroup ?? null,
    timeOfDay: () => src.skybox.currentTimeOfDay ?? 0.5,
    cloudTime: () => src.skybox.cloudTime ?? 0,
    ownItemUiEffects: (guid) => src.equipment()?.getAll().find((e) => e.id === guid)?.uiEffects,
    indoorView: () => src.indoorView?.() != null,
    ambient: () => src.skybox.ambient ?? null,
    skyColors: () => (src.skybox.horizonColor && src.skybox.skyColor
      ? { horizon: src.skybox.horizonColor, zenith: src.skybox.skyColor } : null),
    terrainBlocks: () => src.terrain?.()?.getLoadedMeshes() ?? EMPTY_BLOCKS,
    terrainLoadRadius: () => src.terrain?.()?.getLoadRadius() ?? 0,
    reflectables: () => src.reflectables?.() ?? EMPTY_REFLECTABLES,
  };
}

/**
 * The mirror's source for main.ts: rebuilds its arrays, and bumps `version`, only when the terrain pool's set or the
 * building pool's version changed; otherwise every call returns the same object.
 */
export function createReflectablesSource(
  terrain: { poolMeshes(): THREE.Mesh[]; readonly poolVersion: number },
  buildings: { readonly meshes: Iterable<THREE.Object3D>; readonly version: number },
): () => GfxReflectables {
  let cached: GfxReflectables = EMPTY_REFLECTABLES;
  let terrainVersion = -1, buildingsVersion = -1;
  return () => {
    const tv = terrain.poolVersion, bv = buildings.version;
    if (tv !== terrainVersion || bv !== buildingsVersion) {
      terrainVersion = tv; buildingsVersion = bv;
      cached = Object.freeze({
        version: cached.version + 1,
        terrain: Object.freeze(terrain.poolMeshes()),
        buildings: Object.freeze([...buildings.meshes]),
      });
    }
    return cached;
  };
}
