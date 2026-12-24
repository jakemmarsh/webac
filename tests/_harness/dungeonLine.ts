/**
 * The bolt line of fire for a DungeonHost, offline: the shipped ServerObjectManager.lineOfFire / openLineSpot over the
 * dungeon's real collision, with the walking body as the caster, wired as main.ts wires the live host. Call once per host,
 * then `place` the creature the walk goes to.
 */
import * as THREE from 'three';
import { ItemType } from '@ac/shared';
import type { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { SetupModel } from '../../packages/dat-parser/src/file-types/SetupModel.js';
import { ServerObjectManager, type ServerObject } from '../../packages/renderer/src/world/ServerObjectManager.js';
import type { DungeonHost } from './dungeonWalk.ts';
import type { DungeonNav } from './dungeonNav.ts';

export interface LineCreature { guid: number; name: string; cell: number; x: number; y: number; z: number; setupId: number; scale?: number; level?: number }

export function lineOfFireOf(host: DungeonHost, nav: DungeonNav, portal: DatDatabase, landblock: number): { som: ServerObjectManager; place: (c: LineCreature) => void } {
  const bx = (landblock >>> 24) * 192, by = ((landblock >>> 16) & 0xff) * 192;
  const setup = (id: number): SetupModel => new SetupModel(new DatReader(portal.getFileData(id)!));
  const human = setup(0x02000001);
  const som = new ServerObjectManager({ loadSetupModel: setup } as never, {} as never, new THREE.Scene());
  type V = { x: number; y: number; z: number };
  const flip = (v: V): V => ({ x: v.x, y: v.z, z: v.y });
  som.missileEnvironmentSweep = (from, to, radius) => {
    const h = nav.col.sweepSphere(flip(from), flip(to), radius);
    return h ? { t: h.t, normal: flip(h.normal) } : null;
  };
  som.missileObjectSweep = () => null;
  som.missileLocalPlayer = () => ({ x: bx + host.me.x, y: by + host.me.y, z: host.me.z, radius: human.radius, height: human.height, physicsRadius: human.spheres[0]?.radius ?? 0.48 });
  host.lineOfFire = (g) => som.lineOfFire(g);
  host.lineOfFireOpenSpot = (g) => som.openLineSpot(g);
  return {
    som,
    place: (c) => {
      const s = setup(c.setupId), scale = c.scale ?? 1;
      const mesh = new THREE.Group();
      mesh.scale.setScalar(scale);
      (som as unknown as { objects: Map<number, ServerObject> }).objects.set(c.guid, {
        guid: c.guid, name: c.name, itemType: ItemType.Creature, physicsState: 0, mesh, setupId: c.setupId,
        worldX: bx + c.x, worldZ: by + c.y, worldY: c.z, collisionRadius: s.radius * scale, collisionHeight: s.height * scale,
      } as unknown as ServerObject);
      host.add({ guid: c.guid, name: c.name, cell: c.cell, x: c.x, y: c.y, z: c.z, itemType: ItemType.Creature, objectDescFlags: 0x10, level: c.level ?? 60 });
    },
  };
}
