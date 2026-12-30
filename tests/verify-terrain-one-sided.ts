/**
 * BUG.terrain-underside-drawn (Jake, 2026-12-29, the quarry west of Yanshi, 0xB070): walking up the
 * ramp out of a pit, the ground lay across the exit instead of the sky. Retail draws a land polygon
 * only from its upper side (ACRender::landPolysDraw @ 006b7040); ours drew both.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { TerrainRenderer, LANDSCAPE_SIDE, type OverlayQuadBucket } from '../packages/renderer/src/terrain/TerrainRenderer.js';
import { LandblockMesh, buildLandblockLod, BlockDirection } from '../packages/renderer/src/terrain/LandblockMesh.js';

/** Hits from straight above and straight below over a grid of points, for a mesh with the terrain's side. */
function hits(positions: ArrayLike<number>, indices: ArrayLike<number>, size: number): { above: number; below: number; points: number } {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(Array.from(positions), 3));
  geom.setIndex(Array.from(indices));
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({ side: LANDSCAPE_SIDE }));
  const ray = new THREE.Raycaster();
  let above = 0, below = 0, points = 0;
  for (let x = 1.3; x < size; x += size / 11) for (let z = 1.7; z < size; z += size / 11) {
    points++;
    ray.set(new THREE.Vector3(x, 5000, z), new THREE.Vector3(0, -1, 0));
    if (ray.intersectObject(mesh).length > 0) above++;
    ray.set(new THREE.Vector3(x, -5000, z), new THREE.Vector3(0, 1, 0));
    if (ray.intersectObject(mesh).length > 0) below++;
  }
  return { above, below, points };
}

/** Uneven ground, so both cell splits and steep faces are covered. */
const HEIGHTS = Array.from({ length: 81 }, (_, i) => (i * 37 + ((i * i) % 11) * 13) % 97);

function blockGeometry(sideCells: number) {
  const data = { blockX: 0xb0, blockY: 0x70, terrain: Array<number>(81).fill(0), heights: HEIGHTS } as never;
  return sideCells === 8
    ? new LandblockMesh(data).geometry
    : buildLandblockLod(data, { sideCells, dir: BlockDirection.NORTH_OF_VIEWER } as never).geometry;
}

describe('the ground is drawn from above only', () => {
  it('road and blend overlay quads face up, for both cell splits', () => {
    for (const split of [true, false]) {
      const b: OverlayQuadBucket = { verts: [], uvs: [], indices: [], quadCount: 0, material: new THREE.MeshBasicMaterial(), layer: 0 };
      TerrainRenderer.appendOverlayQuad(b, 0, 0, 24, 3, 11, 0, 7, 0, split);
      expect(hits(b.verts, b.indices, 24)).toEqual({ above: 121, below: 0, points: 121 });
    }
  });
  it.each([8, 4, 2, 1])('a landblock at %i cells a side faces up everywhere', (sideCells) => {
    const g = blockGeometry(sideCells);
    const h = hits(g.positions, g.indices, 192);
    expect(h.above).toBe(h.points);
    expect(h.below).toBe(0);
  });
  it('the renderer\'s own material is one-sided', () => {
    const r = new TerrainRenderer(new THREE.Scene(), {} as never);
    expect((r as unknown as { material: THREE.Material }).material.side).toBe(THREE.FrontSide);
  });
});
