/**
 * DreamWeave fork, auto-play: Patrol's ground markers (design "Patrol"). The next PATROL_MARKERS_SHOWN points of the
 * route the character will run to are drawn as glowing rings lying on the ground; the next one is brighter and larger,
 * and they all go when Patrol stops. Modelled on quests/QuestMarkerOverlay: a pool of meshes in one Group, built once
 * and reused, geometry and materials shared, so an update allocates nothing and a marker costs one draw. Nothing is
 * read from the dats. Points are in render-world axes (x east, y height, z north); main.ts places them, at most every
 * 250 ms.
 */
import * as THREE from 'three';

/** How many upcoming points are shown, the next one first. */
export const PATROL_MARKERS_SHOWN = 3;
/** Opacity of the next point's ring and of the later ones. */
export const PATROL_NEXT_OPACITY = 0.95;
export const PATROL_LATER_OPACITY = 0.35;
const RING_INNER_M = 0.9, RING_OUTER_M = 1.3, NEXT_SCALE = 1.35, LIFT_M = 0.12;
const COLOR_NEXT = 0x7fe9ff, COLOR_LATER = 0x3aa6c8;

export class PatrolMarkerOverlay {
  readonly group = new THREE.Group();
  private readonly geometry = new THREE.RingGeometry(RING_INNER_M, RING_OUTER_M, 28);
  private readonly nextMat = new THREE.MeshBasicMaterial({
    color: COLOR_NEXT, transparent: true, opacity: PATROL_NEXT_OPACITY, depthWrite: false, side: THREE.DoubleSide, fog: false,
  });
  private readonly laterMat = new THREE.MeshBasicMaterial({
    color: COLOR_LATER, transparent: true, opacity: PATROL_LATER_OPACITY, depthWrite: false, side: THREE.DoubleSide, fog: false,
  });
  private readonly pool: THREE.Mesh[] = [];

  constructor(private readonly scene: THREE.Object3D) {
    this.group.name = 'patrol-markers';
    this.group.visible = false;
    for (let i = 0; i < PATROL_MARKERS_SHOWN; i++) {
      const m = new THREE.Mesh(this.geometry, this.laterMat);
      m.rotation.x = -Math.PI / 2; // flat on the ground
      m.renderOrder = 11;
      m.raycast = () => {}; // never under the mouse
      m.visible = false;
      this.pool.push(m);
      this.group.add(m);
    }
  }

  /** Shows the PATROL_MARKERS_SHOWN points from `next` on (wrapping round the route), `next` brightest; no points clears. */
  setPoints(points: ReadonlyArray<{ x: number; y: number; z: number }>, next: number): void {
    const n = points.length;
    if (!n) { this.clear(); return; }
    const shown = Math.min(PATROL_MARKERS_SHOWN, n);
    const start = ((Math.trunc(next) % n) + n) % n;
    for (let i = 0; i < this.pool.length; i++) {
      const mesh = this.pool[i];
      if (i >= shown) { mesh.visible = false; continue; }
      const p = points[(start + i) % n];
      mesh.position.set(p.x, p.y + LIFT_M, p.z);
      mesh.material = i === 0 ? this.nextMat : this.laterMat;
      mesh.scale.setScalar(i === 0 ? NEXT_SCALE : 1);
      mesh.visible = true;
    }
    this.group.visible = true;
    if (!this.group.parent) this.scene.add(this.group);
  }

  clear(): void {
    for (const m of this.pool) m.visible = false;
    this.group.visible = false;
  }

  dispose(): void {
    this.clear();
    this.group.removeFromParent();
    this.geometry.dispose();
    this.nextMat.dispose();
    this.laterMat.dispose();
  }
}
