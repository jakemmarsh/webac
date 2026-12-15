/**
 * A small software depth-buffer rasteriser for visibility sweeps: which
 * object owns each pixel of a view, by the renderer's own rules (front faces
 * only unless the material is double-sided, see-through materials occlude
 * nothing). Float64 depth, so no depth fighting: what it reports hidden is
 * hidden by geometry.
 */
import * as THREE from 'three';

export interface RasterObject {
  id: number;
  /** World-space triangles, 9 numbers each, wound as drawn (front = counter-clockwise). */
  solid: Float64Array;
  /** Triangles of double-sided solid materials. */
  solidDouble: Float64Array;
  /** Triangles of see-through materials (transparent or alpha-tested): drawn, never occluding. */
  soft: Float64Array;
}

const va = new THREE.Vector3();
const im = new THREE.Matrix4();
const wm = new THREE.Matrix4();

/** Bake every mesh under `root` (instanced meshes too) into world-space triangles. */
export function bakeObject(root: THREE.Object3D, id: number): RasterObject {
  const solid: number[] = [], solidDouble: number[] = [], soft: number[] = [];
  root.updateWorldMatrix(true, true);
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || !m.geometry) return;
    const pos = m.geometry.getAttribute('position');
    if (!pos) return;
    const idx = m.geometry.getIndex();
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    const total = idx ? idx.count : pos.count;
    const groups = m.geometry.groups.length ? m.geometry.groups : [{ start: 0, count: total, materialIndex: 0 }];
    const inst = m as unknown as THREE.InstancedMesh;
    const copies = inst.isInstancedMesh ? inst.count : 1;
    for (let c = 0; c < copies; c++) {
      if (inst.isInstancedMesh) { inst.getMatrixAt(c, im); wm.multiplyMatrices(m.matrixWorld, im); } else wm.copy(m.matrixWorld);
      const flip = wm.determinant() < 0;
      for (const g of groups) {
        const mat = mats[g.materialIndex ?? 0] as THREE.Material | undefined;
        if (!mat || mat.visible === false) continue;
        const seeThrough = mat.transparent || mat.alphaTest > 0;
        const out = seeThrough ? soft : mat.side === THREE.DoubleSide ? solidDouble : solid;
        const back = mat.side === THREE.BackSide;
        const end = Math.min(g.start + g.count, total);
        for (let i = g.start; i + 2 < end; i += 3) {
          const order = flip !== back ? [0, 2, 1] : [0, 1, 2];
          for (const k of order) {
            va.fromBufferAttribute(pos, idx ? idx.getX(i + k) : i + k).applyMatrix4(wm);
            out.push(va.x, va.y, va.z);
          }
        }
      }
    }
  });
  return { id, solid: new Float64Array(solid), solidDouble: new Float64Array(solidDouble), soft: new Float64Array(soft) };
}

const W_CLIP = 0.05;

export class SoftRaster {
  readonly ids: Int32Array;
  /** 1 / clip w of the nearest surface (0 = nothing). */
  readonly depth: Float64Array;
  private e = new Float64Array(16);
  private eye = [0, 0, 0];
  private readonly cx = new Float64Array(8);
  private readonly cy = new Float64Array(8);
  private readonly cw = new Float64Array(8);
  private readonly tx = new Float64Array(8);
  private readonly ty = new Float64Array(8);
  private readonly tw = new Float64Array(8);

  constructor(readonly width: number, readonly height: number) {
    this.ids = new Int32Array(width * height);
    this.depth = new Float64Array(width * height);
  }

  begin(camera: THREE.Camera, empty = -1): void {
    camera.updateMatrixWorld(true);
    const vp = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.e.set(vp.elements);
    const p = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
    this.eye = [p.x, p.y, p.z];
    this.ids.fill(empty);
    this.depth.fill(0);
  }

  /** Draw an object's solid triangles with depth. */
  draw(o: RasterObject): void {
    this.tris(o.solid, o.id, false, 0, null);
    this.tris(o.solidDouble, o.id, true, 0, null);
  }

  /**
   * Pixels where `o` (its see-through triangles, or all of them with `all`) would pass the depth
   * test against what is drawn, without drawing. `slack` counts a surface this much behind (as a
   * fraction of its depth) as passing.
   */
  passing(o: RasterObject, all = false, slack = 0): number {
    const count = { n: 0 };
    this.tris(o.soft, o.id, true, slack, count);
    if (all) { this.tris(o.solid, o.id, false, slack, count); this.tris(o.solidDouble, o.id, true, slack, count); }
    return count.n;
  }

  /**
   * The portal punch: where the polygon (three world coordinates) is in front of what is drawn
   * and that is `owner`'s, the pixel goes back to empty (far depth).
   */
  erase(poly: readonly THREE.Vector3[], owner: number, empty = -1): void {
    const t = new Float64Array(9);
    for (let i = 1; i + 1 < poly.length; i++) {
      t.set([poly[0].x, poly[0].y, poly[0].z, poly[i].x, poly[i].y, poly[i].z, poly[i + 1].x, poly[i + 1].y, poly[i + 1].z]);
      this.tris(t, empty, true, 0, null, owner);
    }
  }

  private tris(t: Float64Array, id: number, doubleSided: boolean, slack: number, count: { n: number } | null, eraseOwner?: number): void {
    const e = this.e, W = this.width, H = this.height;
    const [ex, ey, ez] = this.eye;
    const { cx, cy, cw, tx, ty, tw } = this;
    for (let i = 0; i < t.length; i += 9) {
      if (!doubleSided) {
        // front-facing to the eye?
        const ax = t[i], ay = t[i + 1], az = t[i + 2];
        const ux = t[i + 3] - ax, uy = t[i + 4] - ay, uz = t[i + 5] - az;
        const vx = t[i + 6] - ax, vy = t[i + 7] - ay, vz = t[i + 8] - az;
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        if (nx * (ex - ax) + ny * (ey - ay) + nz * (ez - az) <= 0) continue;
      }
      let n = 0;
      for (let k = 0; k < 3; k++) {
        const x = t[i + k * 3], y = t[i + k * 3 + 1], z = t[i + k * 3 + 2];
        tx[k] = e[0] * x + e[4] * y + e[8] * z + e[12];
        ty[k] = e[1] * x + e[5] * y + e[9] * z + e[13];
        tw[k] = e[3] * x + e[7] * y + e[11] * z + e[15];
      }
      if (tw[0] < W_CLIP && tw[1] < W_CLIP && tw[2] < W_CLIP) continue;
      // clip to w >= W_CLIP
      for (let k = 0; k < 3; k++) {
        const j = (k + 1) % 3;
        const ina = tw[k] >= W_CLIP, inb = tw[j] >= W_CLIP;
        if (ina) { cx[n] = tx[k]; cy[n] = ty[k]; cw[n] = tw[k]; n++; }
        if (ina !== inb) {
          const s = (W_CLIP - tw[k]) / (tw[j] - tw[k]);
          cx[n] = tx[k] + (tx[j] - tx[k]) * s; cy[n] = ty[k] + (ty[j] - ty[k]) * s; cw[n] = W_CLIP; n++;
        }
      }
      if (n < 3) continue;
      // to pixels
      for (let k = 0; k < n; k++) {
        const iw = 1 / cw[k];
        cx[k] = (cx[k] * iw * 0.5 + 0.5) * W;
        cy[k] = (0.5 - cy[k] * iw * 0.5) * H;
        cw[k] = iw;
      }
      for (let f = 1; f + 1 < n; f++) {
        const x0 = cx[0], y0 = cy[0], x1 = cx[f], y1 = cy[f], x2 = cx[f + 1], y2 = cy[f + 1];
        const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
        if (area === 0 || !Number.isFinite(area)) continue;
        const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2))), maxX = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
        const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2))), maxY = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
        if (minX > maxX || minY > maxY) continue;
        const inv = 1 / area;
        for (let py = minY; py <= maxY; py++) {
          const sy = py + 0.5;
          for (let px = minX; px <= maxX; px++) {
            const sx = px + 0.5;
            const b0 = ((x1 - sx) * (y2 - sy) - (x2 - sx) * (y1 - sy)) * inv;
            const b1 = ((x2 - sx) * (y0 - sy) - (x0 - sx) * (y2 - sy)) * inv;
            const b2 = 1 - b0 - b1;
            if (b0 < 0 || b1 < 0 || b2 < 0) continue;
            const d = b0 * cw[0] + b1 * cw[f] + b2 * cw[f + 1];
            const at = py * W + px;
            if (eraseOwner !== undefined) {
              if (this.ids[at] === eraseOwner && d > this.depth[at]) { this.ids[at] = id; this.depth[at] = 0; }
            } else if (count) {
              if (d * (1 + slack) > this.depth[at]) count.n++;
            } else if (d > this.depth[at]) {
              this.depth[at] = d; this.ids[at] = id;
            }
          }
        }
      }
    }
  }
}
