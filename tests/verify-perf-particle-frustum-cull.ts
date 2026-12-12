/**
 * PERF.particle-frustum-cull — each emitter draw is frustum-tested per render
 * against a sphere around the instances last written, through three's
 * Object3D.intersectsFrustum hook. InstancedMesh.boundingSphere, whose centre
 * three.js 0.186 sorts the transparent list by (WebGLRenderer.projectObject),
 * keeps exactly the value three gave it before.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { ParticleSystem, ParticleDrawMesh, type ParticleFrameSource, type ParticleSpriteOptions } from '../packages/renderer/src/effects/ParticleSystem.js';
import { fallbackParticleGfx, type ParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { resolveEmitterSprite } from '../packages/renderer/src/effects/EmitterSprite.js';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import type { GfxObjLOD } from '../packages/dat-parser/src/file-types/GfxObjDegradeInfo.js';
import { openDat } from './_harness/dat.js';

const PORTAL = 'dat/client_portal.dat';
const hasDat = fs.existsSync(PORTAL);
const FLT_MAX = 3.4028234663852886e38;

function makeInfo(overrides: Partial<ParticleEmitterInfo>): ParticleEmitterInfo {
  return {
    id: 0x32000000, emitterType: 1, particleType: 1, gfxObjId: 0, hwGfxObjId: 0x01000001,
    birthrate: 0, maxParticles: 10, initialParticles: 1, totalParticles: 0, totalSeconds: 0,
    lifespan: 100, lifespanRand: 0, offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0,
    a: { x: 0, y: 0, z: 0 }, minA: 1, maxA: 1, b: { x: 0, y: 0, z: 0 }, minB: 1, maxB: 1,
    c: { x: 0, y: 0, z: 0 }, minC: 1, maxC: 1, startScale: 1, finalScale: 1, scaleRand: 0,
    startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0,
    ...overrides,
  } as ParticleEmitterInfo;
}

const lod = (gfxObjId: number, mode: number, d: number): GfxObjLOD => ({ gfxObjId, degradeMode: mode, minDist: d, idealDist: d, maxDist: d });
function quadSprite(mode: number): ParticleSpriteOptions {
  const base = fallbackParticleGfx(1);
  const degrades = [lod(0x01000001, mode, 64), lod(0, 1, FLT_MAX)];
  const gfx: ParticleGfx = { gfxObjs: base.gfxObjs, degrades, levelGfx: [0, -1], sortCenter: { x: 0, y: 0, z: 0 } };
  return { gfx, map: null, additive: true, sizeScale: 1 };
}

function frameAt(pos: THREE.Vector3, quat = new THREE.Quaternion()): ParticleFrameSource & { pos: THREE.Vector3; quat: THREE.Quaternion } {
  return { pos, quat, offset: { x: 0, y: 0, z: 0 }, getFrame(outPos, outQuat) { outPos.copy(this.pos); outQuat.copy(this.quat); return true; } };
}

/** A spreading fountain: 40 particles a second thrown outwards and up, growing as they age. */
const FOUNTAIN = makeInfo({
  particleType: 2, birthrate: 0.025, maxParticles: 60, initialParticles: 12, lifespan: 2,
  offsetDir: { x: 1, y: 1, z: 0 }, minOffset: 0, maxOffset: 1.5,
  a: { x: 2, y: -1.5, z: 4 }, minA: 0.4, maxA: 1.6, b: { x: 0, y: 0, z: -3 },
  startScale: 0.5, finalScale: 3, scaleRand: 0.3,
});

/** The game camera (mirrored projection) at `eye`, looking towards `target`. */
function frustumLooking(eye: THREE.Vector3, target: THREE.Vector3): THREE.Frustum {
  const cam = mirrorCameraX(new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 4000));
  cam.position.copy(eye);
  cam.lookAt(target);
  cam.updateMatrixWorld(true);
  return new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
}

/** The draw's cull sphere in world space, through the matrix it is drawn with. */
function worldCullSphere(mesh: ParticleDrawMesh): THREE.Sphere {
  return mesh.cullSphere.clone().applyMatrix4(mesh.matrixWorld);
}

/** Every vertex of every written instance of every draw, in world space; asserts each is inside its draw's cull sphere. */
function expectSpheresHoldEveryInstanceVertex(sys: ParticleSystem, scene: THREE.Scene): number {
  scene.updateMatrixWorld(true);
  let vertices = 0;
  const m = new THREE.Matrix4(), v = new THREE.Vector3();
  for (const mesh of sys.meshes as readonly ParticleDrawMesh[]) {
    if (mesh.count === 0) { expect(mesh.cullSphere.radius).toBeLessThan(0); continue; }
    const sphere = worldCullSphere(mesh);
    const pos = mesh.geometry.getAttribute('position');
    let worst = -Infinity;
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, m);
      m.premultiply(mesh.matrixWorld);
      for (let k = 0; k < pos.count; k++) {
        worst = Math.max(worst, v.fromBufferAttribute(pos, k).applyMatrix4(m).distanceTo(sphere.center) - sphere.radius);
        vertices++;
      }
    }
    expect(worst).toBeLessThanOrEqual(1e-4);
  }
  return vertices;
}

const visible = (sys: ParticleSystem, f: THREE.Frustum) => (sys.meshes as readonly ParticleDrawMesh[]).some(m => m.intersectsFrustum(f));

describe('emitter draws: the cull sphere encloses the written instances', () => {
  it('a world-frame fountain, with and without a viewer, across two seconds of updates', () => {
    for (const mode of [1, 2]) { // 1 = drawn in the part frame, 2 = billboard
      const scene = new THREE.Scene();
      const parent = frameAt(new THREE.Vector3(32000, 60, 34000), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.9));
      const sys = new ParticleSystem(FOUNTAIN, 0xffffff, quadSprite(mode), parent);
      scene.add(sys.object3D);
      expect(sys.meshes[0]).toBeInstanceOf(ParticleDrawMesh);
      expect(sys.meshes[0].frustumCulled).toBe(true);
      let checked = expectSpheresHoldEveryInstanceVertex(sys, scene);
      for (let step = 0; step < 40; step++) {
        if (step === 10) sys.setView({ viewer: new THREE.Vector3(32010, 62, 33990) });
        if (step === 25) sys.setView({ viewer: new THREE.Vector3(31996, 61, 34003) }); // the camera moved: billboards turn
        sys.update(0.05);
        checked += expectSpheresHoldEveryInstanceVertex(sys, scene);
      }
      expect(checked).toBeGreaterThan(2000);
      expect(sys.activeCount).toBeGreaterThan(20);
      // A fountain a few metres across has a sphere a few metres across, not a region-sized one.
      expect((sys.meshes[0] as ParticleDrawMesh).cullSphere.radius).toBeLessThan(40);
      sys.dispose();
    }
  });

  it('nothing written (every particle dead, or degraded out): the draw is rejected', () => {
    const scene = new THREE.Scene();
    const sys = new ParticleSystem(makeInfo({ initialParticles: 3, lifespan: 0.5, particleType: 2 }), 0xffffff, quadSprite(2), frameAt(new THREE.Vector3(10, 0, 10)));
    scene.add(sys.object3D);
    scene.updateMatrixWorld(true);
    const f = frustumLooking(new THREE.Vector3(10, 1, 0), new THREE.Vector3(10, 0, 10));
    expect(visible(sys, f)).toBe(true);
    sys.stop(); // no new particles; the live ones play out
    sys.update(1);
    expect(sys.meshes[0].count).toBe(0);
    expect((sys.meshes[0] as ParticleDrawMesh).cullSphere.radius).toBeLessThan(0);
    expect(visible(sys, f)).toBe(false);
    sys.dispose();
  });
});

describe('emitter draws: in view drawn, off screen rejected', () => {
  const eye = new THREE.Vector3(32000, 62, 33980);
  const ahead = new THREE.Vector3(32000, 60, 34000);
  const behind = new THREE.Vector3(32000, 60, 33960);

  it('a world-frame emitter follows its moving parent in and out of view', () => {
    const scene = new THREE.Scene();
    const parent = frameAt(ahead.clone());
    const sys = new ParticleSystem({ ...FOUNTAIN, isParentLocal: 1 } as ParticleEmitterInfo, 0xffffff, quadSprite(2), parent);
    scene.add(sys.object3D);
    sys.setView({ viewer: eye });
    const f = frustumLooking(eye, ahead);
    const step = () => { sys.update(0.05); expectSpheresHoldEveryInstanceVertex(sys, scene); };
    step();
    expect(visible(sys, f)).toBe(true);
    parent.pos.copy(behind); // the parent ran past the camera
    step();
    expect(visible(sys, f)).toBe(false);
    expect(visible(sys, frustumLooking(eye, behind))).toBe(true); // turn round: there it is
    parent.pos.copy(ahead);
    step();
    expect(visible(sys, f)).toBe(true);
    sys.dispose();
  });

  it('particles left behind by a parent that moved on still count: the sphere spans both', () => {
    const scene = new THREE.Scene();
    const parent = frameAt(ahead.clone());
    const sys = new ParticleSystem(FOUNTAIN, 0xffffff, quadSprite(2), parent); // not parent-local: particles stay where emitted
    scene.add(sys.object3D);
    sys.setView({ viewer: eye });
    sys.update(0.05);
    parent.pos.copy(behind);
    sys.update(0.05);
    expectSpheresHoldEveryInstanceVertex(sys, scene);
    // The emitter is behind the camera; its earlier particles are still ahead and drawn.
    expect(visible(sys, frustumLooking(eye, ahead))).toBe(true);
    sys.dispose();
  });

  it('a system attached under a moving object rides that object\'s matrix with no particle update', () => {
    const scene = new THREE.Scene();
    const owner = new THREE.Group();
    owner.position.copy(ahead);
    scene.add(owner);
    const sys = new ParticleSystem(FOUNTAIN, 0xffffff, quadSprite(1)); // no frame source: instances local to the node
    owner.add(sys.object3D);
    sys.update(0.05);
    expectSpheresHoldEveryInstanceVertex(sys, scene);
    const f = frustumLooking(eye, ahead);
    expect(visible(sys, f)).toBe(true);
    owner.position.copy(behind);
    owner.rotation.y = 2;
    expectSpheresHoldEveryInstanceVertex(sys, scene); // updates the world matrices, as a render does
    expect(visible(sys, f)).toBe(false);
    expect(visible(sys, frustumLooking(eye, behind))).toBe(true);
    sys.dispose();
  });

  it('a sky-pass emitter is not frustum-culled (sky objects never are)', () => {
    const sys = new ParticleSystem(FOUNTAIN, 0xffffff, quadSprite(2), frameAt(ahead.clone()));
    sys.setSkyPass({ renderOrder: -90, afterWorld: false, viewScale: 0.25 });
    expect(sys.meshes.every(m => m.frustumCulled === false)).toBe(true);
    sys.dispose();
  });
});

describe('the transparent sort key (InstancedMesh.boundingSphere) is what three made it before', () => {
  it('is computed on the first frustum visit from the instances then written, and never rewritten by the cull', () => {
    const scene = new THREE.Scene();
    const sys = new ParticleSystem(FOUNTAIN, 0xffffff, quadSprite(2), frameAt(new THREE.Vector3(500, 20, 700)));
    scene.add(sys.object3D);
    sys.update(0.05);
    scene.updateMatrixWorld(true);
    const mesh = sys.meshes[0] as ParticleDrawMesh;
    expect(mesh.boundingSphere).toBeNull(); // writing instances and the cull sphere leaves it alone

    // What three's projectObject did on the first visit of an unculled InstancedMesh.
    const plain = new THREE.InstancedMesh(mesh.geometry, mesh.material, mesh.count);
    const m = new THREE.Matrix4();
    for (let i = 0; i < mesh.count; i++) { mesh.getMatrixAt(i, m); plain.setMatrixAt(i, m); }
    plain.computeBoundingSphere();

    // First visit, culled or not: the same sphere.
    const away = frustumLooking(new THREE.Vector3(500, 22, 650), new THREE.Vector3(500, 22, 600));
    expect(mesh.intersectsFrustum(away)).toBe(false);
    expect(mesh.boundingSphere!.center.toArray()).toEqual(plain.boundingSphere!.center.toArray());
    expect(mesh.boundingSphere!.radius).toBe(plain.boundingSphere!.radius);

    // Later frames: particles move, the cull sphere follows, the sort sphere stays.
    const key = mesh.boundingSphere!.clone();
    const cullBefore = mesh.cullSphere.clone();
    for (let i = 0; i < 20; i++) sys.update(0.05);
    scene.updateMatrixWorld(true);
    mesh.intersectsFrustum(away);
    expect(mesh.cullSphere.equals(cullBefore)).toBe(false);
    expect(mesh.boundingSphere!.equals(key)).toBe(true);
    sys.dispose();
  });
});

describe.skipIf(!hasDat)('EoL DAT emitters: spheres hold every drawn vertex while they play', () => {
  let db: import('@ac/dat-parser').DatDatabase;
  let tm: import('../packages/renderer/src/models/TextureManager.js').TextureManager;
  const info: Record<number, ParticleEmitterInfo> = {};
  // The casting-hand glow, the windup swarm, the portal swirl, a cylindrical GR emitter.
  const IDS = [0x32000109, 0x3200011e, 0x320002cd, 0x32000227];

  beforeAll(async () => {
    const { DatReader, ParticleEmitterInfo: PEI } = await import('@ac/dat-parser');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    db = openDat(PORTAL);
    tm = new TextureManager(db);
    for (const id of IDS) info[id] = new PEI(new DatReader(db.getFileData(id)!));
  });

  it('four emitters on a walking, turning parent, viewer 6 m away, three seconds', () => {
    for (const id of IDS) {
      const scene = new THREE.Scene();
      const parent = frameAt(new THREE.Vector3(32500, 80, 34500));
      const sys = new ParticleSystem(info[id], 0xffffff, resolveEmitterSprite(info[id], db, tm)!, parent);
      scene.add(sys.object3D);
      sys.setView({ viewer: new THREE.Vector3(32504, 82, 34496) });
      let checked = 0, drawn = 0;
      for (let step = 0; step < 60; step++) {
        parent.pos.x += 0.15; // 3 m/s
        parent.quat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), step * 0.05);
        sys.update(0.05);
        checked += expectSpheresHoldEveryInstanceVertex(sys, scene);
        if (visible(sys, frustumLooking(new THREE.Vector3(32504, 82, 34496), parent.pos))) drawn++;
      }
      expect(checked, `0x${id.toString(16)}`).toBeGreaterThan(0);
      // Looking at the parent, an emitter with live particles is drawn.
      expect(drawn, `0x${id.toString(16)}`).toBeGreaterThan(0);
      sys.dispose();
    }
  });
});
