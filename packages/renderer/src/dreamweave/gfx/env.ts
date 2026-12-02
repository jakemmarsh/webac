/**
 * Enhanced Graphics (Wave B seam): the world state effects may read, behind one interface so the phases
 * never import main.ts's closures. main.ts builds it once with createGfxWorldEnv; tests use NULL_ENV or
 * a plain object. Sealed-interior and sun state are read only through here.
 */
import type * as THREE from 'three';
import type { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import type { ServerObject } from '../../world/ServerObjectManager.js';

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
}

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
});

/** The main.ts objects the env reads (structural, so tests pass plain objects). Getters for the ones main creates late. */
export interface GfxWorldEnvSources {
  skybox: { readonly directionalLight: THREE.DirectionalLight | null; readonly isSealedInterior: boolean;
    readonly skyObjectsGroup?: THREE.Object3D | null; readonly currentTimeOfDay?: number; readonly cloudTime?: number };
  setupModels: { loadSetupModel(id: number): SetupModel | null };
  serverObjects: () => { getAllObjects(): Map<number, ServerObject> } | null | undefined;
  playerRoot: () => THREE.Object3D | null | undefined;
  equipment: () => { getAll(): ReadonlyArray<{ id: number; uiEffects?: number }> } | null | undefined;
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
  };
}
