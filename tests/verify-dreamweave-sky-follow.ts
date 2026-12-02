/**
 * DreamWeave: the sky follows the viewer smoothly (dreamweave/world/skyFollow.ts; owner ruling 2026-12-02).
 *
 * Retail anchors every non-weather sky object at (0, 0, 0) of the viewer's landblock, so crossing a landblock line moved
 * the cloud layers 192 m in one frame. In the DreamWeave edition the sky objects follow the viewer horizontally and
 * the cloud layers counter-scroll their texture so the clouds stay fixed over the world. These tests read what the
 * renderer actually hands the GPU: the sky meshes' world positions and the texel a ray from the camera hits.
 *
 * The cloud dome below is the EoL cloud dome GfxObj (0x01004C35 / 0x01004C36 / 0x01004C37 / 0x01004C38 share it):
 * 9 vertices, 12 triangles, positions and UVs copied from client_portal.dat (dumped with a GfxObj probe, 2026-12-02).
 * Its UVs are the planar projection u = 0.0002 x + 2.5, v = -0.0002 y + 2.5 (AC axes), fitted from those vertices.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { fitPlanarUv, followViewerFrame, wrapUnit } from '../packages/renderer/src/dreamweave/world/skyFollow.js';
import { makeSkyEmitterFrameSource } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';

afterEach(() => { resetEdition(); });

const DW = () => setEdition({ edition: 'dreamweave', features: { automation: false } });

/** The EoL cloud dome: AC-axes vertex (x, y, z) and its uv, from client_portal.dat. */
const DOME_VERTS: ReadonlyArray<[number, number, number, number, number]> = [
  [5044.6, -5044.6, 487.5, 3.5089, 3.5089],
  [-5044.6, -5044.6, 487.5, 1.4911, 3.5089],
  [0, 0, 780, 2.5, 2.5],
  [10087.7, -10087.7, -400, 4.5175, 4.5175],
  [-10087.7, -10087.7, -400, 0.4825, 4.5175],
  [5044.6, 5044.6, 487.5, 3.5089, 1.4911],
  [10087.7, 10087.7, -400, 4.5175, 0.4825],
  [-5044.6, 5044.6, 487.5, 1.4911, 1.4911],
  [-10087.7, 10087.7, -400, 0.4825, 0.4825],
];
const DOME_TRIS = [[0, 1, 2], [3, 4, 1], [1, 0, 3], [5, 6, 3], [3, 0, 5], [5, 0, 2], [7, 8, 6], [6, 5, 7], [7, 5, 2], [1, 4, 8], [8, 7, 1], [1, 7, 2]];

/** The dome as GfxObjMesh builds it: AC (x, y, z) -> three (x, z, y), uv unchanged. */
function domeGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(DOME_VERTS.flatMap(([x, y, z]) => [x, z, y]), 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(DOME_VERTS.flatMap(([, , , u, v]) => [u, v]), 2));
  g.setIndex(DOME_TRIS.flat());
  return g;
}

interface ObjDef { gfx: number; velX: number; velY: number; properties: number }

function skyWith(objs: ObjDef[]): SkyboxRenderer {
  const sky = new SkyboxRenderer({
    tickSize: 30, lightTickSize: 30,
    dayGroups: [{
      chanceOfOccur: 5, dayName: 'Test',
      skyObjects: objs.map((o) => ({
        beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: o.velX, texVelocityY: o.velY,
        defaultGFXObjectId: o.gfx, defaultPESObjectId: 0, properties: o.properties,
      })),
      skyTime: [0, 0.5].map((begin) => ({
        begin, dirBright: 0.25, dirHeading: 90, dirPitch: 0.9, dirColor: 0xffdcdcdc,
        ambBright: 0.4, ambColor: 0xffc864ff, minWorldFog: 0, maxWorldFog: 400,
        worldFogColor: 0xff171728, worldFog: 1, skyObjReplace: [],
      })),
    }],
  } as never);
  sky.initSkyObjects({
    createMesh: () => {
      const map = new THREE.DataTexture(new Uint8Array(4 * 4), 2, 2);
      return new THREE.Group().add(new THREE.Mesh(domeGeometry(), new THREE.MeshLambertMaterial({ map, side: THREE.DoubleSide })));
    },
    getSurface: () => null,
  } as never);
  return sky;
}

const CLOUD: ObjDef = { gfx: 0x01004c35, velX: 0.005, velY: -0.0073, properties: 2 };
const STAR_DOME: ObjDef = { gfx: 0x010015ef, velX: 0, velY: 0, properties: 0 };
const WEATHER: ObjDef = { gfx: 0x01004c42, velX: 0, velY: -2, properties: 0x4 };

type Entry = { mesh: THREE.Object3D; litMaterials: Array<{ material: THREE.MeshLambertMaterial }> };
const entries = (sky: SkyboxRenderer): Entry[] => (sky as unknown as { skyObjectEntries: Entry[] }).skyObjectEntries;

function meshWorldPos(sky: SkyboxRenderer, i: number): THREE.Vector3 {
  sky.skyObjectsGroup!.updateMatrixWorld(true);
  return entries(sky)[i].mesh.getWorldPosition(new THREE.Vector3());
}

/** The sky set is drawn at 1/4 about the camera (SkyboxRenderer SKY_OBJ_SCALE). */
const S = 1 / 4;

/** The texel (uv + the map's offset, repeat 1) a ray from the camera hits on the cloud dome, and the hit's world point. */
function texelAlong(sky: SkyboxRenderer, cam: THREE.Vector3, dir: THREE.Vector3): { texel: THREE.Vector2; world: THREE.Vector3 } {
  const group = sky.skyObjectsGroup!;
  group.updateMatrixWorld(true);
  const e = entries(sky)[0];
  const hits = new THREE.Raycaster(cam, dir.clone().normalize(), 0, 1e7).intersectObject(e.mesh, true);
  expect(hits.length).toBeGreaterThan(0);
  const h = hits[0];
  const map = e.litMaterials[0].material.map!;
  expect(map.repeat.x).toBe(1);
  expect(map.repeat.y).toBe(1);
  const eps = group.position.clone().sub(cam);
  // A scene point S = cam + eps + (W - cam) / 4 stands for the unscaled world point W (the sky set's 1/4 scale about the camera).
  const world = h.point.clone().sub(cam).sub(eps).divideScalar(S).add(cam);
  return { texel: new THREE.Vector2(h.uv!.x + map.offset.x, h.uv!.y + map.offset.y), world };
}

/** The direction from `cam` to the scene point that stands for world point `w`. */
function dirToWorld(sky: SkyboxRenderer, cam: THREE.Vector3, w: THREE.Vector3): THREE.Vector3 {
  const eps = sky.skyObjectsGroup!.position.clone().sub(cam);
  return w.clone().sub(cam).multiplyScalar(S).add(eps);
}

/** Wrapped texel difference in (-0.5, 0.5]. */
const wrapDiff = (a: number, b: number): number => { const d = wrapUnit(a - b); return d > 0.5 ? d - 1 : d; };

describe('DreamWeave sky follow: positions are continuous across a landblock line', () => {
  it('every non-weather sky mesh moves with the viewer, not 48 units at x = 192', () => {
    DW();
    const sky = skyWith([CLOUD, STAR_DOME]);
    for (const i of [0, 1]) {
      sky.updateSkyObjectPositions(new THREE.Vector3(191.9, 60, 500));
      const a = meshWorldPos(sky, i);
      sky.updateSkyObjectPositions(new THREE.Vector3(192.1, 60, 500));
      const b = meshWorldPos(sky, i);
      expect(b.x - a.x).toBeCloseTo(0.2, 5);
      expect(b.y - a.y).toBeCloseTo(0, 5);
      expect(b.z - a.z).toBeCloseTo(0, 5);
    }
  });

  it('the anchor stays at world height 0: a high viewer still looks down at the dome rim', () => {
    DW();
    const sky = skyWith([CLOUD]);
    const cam = new THREE.Vector3(500, 200, 700);
    sky.updateSkyObjectPositions(cam);
    const p = meshWorldPos(sky, 0);
    // camera + the group's epsilon (1.13, 0, 0.61) + (anchor - camera) / 4, anchor = (500, 0, 700).
    expect(p.x).toBeCloseTo(500 + 1.13, 5);
    expect(p.y).toBeCloseTo(200 - 200 / 4, 5);
    expect(p.z).toBeCloseTo(700 + 0.61, 5);
  });

  it('a weather object keeps its retail frame (on the viewer at z -120)', () => {
    DW();
    const sky = skyWith([WEATHER]);
    sky.updateSkyObjectPositions(new THREE.Vector3(500, 200, 700));
    const p = meshWorldPos(sky, 0);
    expect(p.x).toBeCloseTo(500 + 1.13, 5);
    expect(p.y).toBeCloseTo(200 + (-120 - 200) / 4, 5);
    expect(p.z).toBeCloseTo(700 + 0.61, 5);
  });

  it('a Setup sky object\'s emitter frame follows the viewer too (its new particles are born around the viewer)', () => {
    DW();
    const sky = skyWith([{ gfx: 0x02000714, velX: 0, velY: 0, properties: 0 }]);
    const setups = (sky as unknown as { setupSkyEntries: Array<{ anchor: THREE.Object3D }> }).setupSkyEntries;
    const frame = setups[0].anchor.userData.skyFrame as { local: THREE.Vector3; cell: THREE.Vector3 };
    sky.updateSkyObjectPositions(new THREE.Vector3(191.9, 60, 500));
    const a = frame.cell.clone().add(frame.local);
    sky.updateSkyObjectPositions(new THREE.Vector3(192.1, 60, 500));
    const b = frame.cell.clone().add(frame.local);
    expect(b.x - a.x).toBeCloseTo(0.2, 5);
    expect(b.y).toBe(0);
  });

  it('the emitter frame source a Setup sky object\'s particles ride follows the viewer', () => {
    DW();
    const sky = skyWith([{ gfx: 0x02000714, velX: 0, velY: 0, properties: 0 }]);
    const anchor = (sky as unknown as { setupSkyEntries: Array<{ anchor: THREE.Object3D }> }).setupSkyEntries[0].anchor;
    const src = makeSkyEmitterFrameSource(anchor, anchor.userData.skyFrame, { x: 0, y: 0, z: 250 });
    const origin = (): THREE.Vector3 => {
      const pos = new THREE.Vector3(); const cell = new THREE.Vector3();
      expect(src.getFrame(pos, new THREE.Quaternion())).toBe(true);
      src.cellOrigin!(cell);
      return pos.add(cell);
    };
    for (const x of [191.9, 192.1, 32532]) {
      sky.updateSkyObjectPositions(new THREE.Vector3(x, 60, 500));
      expect(origin().toArray()).toEqual([x, 0, 500]);
    }
  });

  it('followViewerFrame leaves a weather frame alone and centres the rest', () => {
    const f = { local: new THREE.Vector3(1, 2, 3), cell: new THREE.Vector3(4, 5, 6) };
    followViewerFrame(0x4, new THREE.Vector3(10, 20, 30), f);
    expect([f.local.toArray(), f.cell.toArray()]).toEqual([[1, 2, 3], [4, 5, 6]]);
    followViewerFrame(0x2, new THREE.Vector3(10, 20, 30), f);
    expect([f.local.toArray(), f.cell.toArray()]).toEqual([[0, 0, 0], [10, 0, 30]]);
  });
});

describe('DreamWeave sky follow: the clouds stay fixed over the world', () => {
  it('the dome UVs fit a planar projection of 1/5000 per metre (the derived mapping)', () => {
    const f = fitPlanarUv(domeGeometry())!;
    expect(f.maxResidual).toBeLessThan(1e-3);
    // three x = AC x, three z = AC y: u grows east, v grows south.
    expect(f.ux).toBeCloseTo(0.0002, 7);
    expect(f.uz).toBeCloseTo(0, 7);
    expect(f.vx).toBeCloseTo(0, 7);
    expect(f.vz).toBeCloseTo(-0.0002, 7);
  });

  for (const [label, cam1] of [['near the origin', new THREE.Vector3(100, 60, 120)], ['at Holtburg', new THREE.Vector3(32532, 94, 34461)]] as const) {
    it(`the texel over a fixed world point does not change when the viewer walks 50 m on each axis (${label})`, () => {
      DW();
      const sky = skyWith([CLOUD]);
      sky.updateSkyObjectPositions(cam1);
      const first = texelAlong(sky, cam1, new THREE.Vector3(0, 1, 0)); // the zenith texel
      for (const d of [new THREE.Vector3(50, 0, 0), new THREE.Vector3(0, 0, 50), new THREE.Vector3(-50, 0, 50)]) {
        const cam2 = cam1.clone().add(d);
        sky.updateSkyObjectPositions(cam2);
        const again = texelAlong(sky, cam2, dirToWorld(sky, cam2, first.world));
        // The ray found (about) the same world point...
        expect(Math.hypot(again.world.x - first.world.x, again.world.z - first.world.z)).toBeLessThan(1);
        // ...and the same texel there (1e-4 texture units = 0.5 m; without the parallax it is off by 0.01 = 50 m).
        expect(Math.abs(wrapDiff(again.texel.x, first.texel.x))).toBeLessThan(1e-4);
        expect(Math.abs(wrapDiff(again.texel.y, first.texel.y))).toBeLessThan(1e-4);
      }
    });
  }

  it('the scroll and the parallax compose: after update(37.3) the offset is wrap(scroll + parallax), and a frozen clock leaves only the parallax', () => {
    DW();
    const sky = skyWith([CLOUD]);
    const cam = new THREE.Vector3(32532, 94, 34461);
    sky.updateSkyObjectPositions(cam);
    // The parallax term from the dome's own fit (about u += x / 5000, v -= z / 5000, three axes; the fixture's UVs
    // are rounded to 4 places, so use the fitted slopes, not the round number).
    const fit = fitPlanarUv(domeGeometry())!;
    const pu = fit.ux * cam.x + fit.uz * cam.z, pv = fit.vx * cam.x + fit.vz * cam.z;
    const map = entries(sky)[0].litMaterials[0].material.map!;
    sky.update(37.3);
    expect(map.offset.x).toBeCloseTo(wrapUnit((37.3 * CLOUD.velX) % 1 + pu), 6);
    expect(map.offset.y).toBeCloseTo(wrapUnit((37.3 * CLOUD.velY) % 1 + pv), 6);
    sky.freezeTimeOfDay(0.5);
    sky.update(5);
    sky.update(5);
    expect(map.offset.x).toBeCloseTo(wrapUnit(pu), 6);
    expect(map.offset.y).toBeCloseTo(wrapUnit(pv), 6);
    expect(sky.cloudTime).toBe(0);
  });

  it('the offset handed to the GPU stays in [0, 1) far from the origin', () => {
    DW();
    const sky = skyWith([CLOUD]);
    sky.updateSkyObjectPositions(new THREE.Vector3(48000, 0, 48000));
    const o = entries(sky)[0].litMaterials[0].material.map!.offset;
    for (const c of [o.x, o.y]) { expect(c).toBeGreaterThanOrEqual(0); expect(c).toBeLessThan(1); }
  });

  it('the star dome gets no parallax (it is at infinity)', () => {
    DW();
    const sky = skyWith([STAR_DOME]);
    sky.updateSkyObjectPositions(new THREE.Vector3(32532, 94, 34461));
    const o = entries(sky)[0].litMaterials[0].material.map!.offset;
    expect([o.x, o.y]).toEqual([0, 0]);
  });
});

describe('upstream edition: retail landblock anchoring is unchanged', () => {
  it('the sky meshes still snap 192 m (48 scene units) at the landblock line', () => {
    const sky = skyWith([CLOUD]);
    sky.updateSkyObjectPositions(new THREE.Vector3(191.9, 60, 500));
    const a = meshWorldPos(sky, 0);
    sky.updateSkyObjectPositions(new THREE.Vector3(192.1, 60, 500));
    const b = meshWorldPos(sky, 0);
    // world = camera * 3/4 + epsilon + landblock corner / 4: 0.2 * 3/4 of walking plus the 192 / 4 jump.
    expect(b.x - a.x).toBeCloseTo(0.2 * 0.75 + 192 / 4, 5);
  });

  it('no cloud parallax: the texture offset is the retail scroll alone', () => {
    const sky = skyWith([CLOUD]);
    sky.updateSkyObjectPositions(new THREE.Vector3(32532, 94, 34461));
    const o = entries(sky)[0].litMaterials[0].material.map!.offset;
    expect([o.x, o.y]).toEqual([0, 0]);
  });
});
