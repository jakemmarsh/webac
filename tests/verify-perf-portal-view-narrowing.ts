/**
 * PERF.portal-view-narrowing — outdoors, a building portal's cells (and the
 * objects in them) draw only where the view through its polygon reaches.
 *
 * Retail (decompiled end-of-retail client): PView::DrawPortal @ 0x005a5ab0 →
 * PView::ConstructView (CBldPortal) @ 0x005a59a0 clips the portal polygon to
 * the view (PView::GetClip @ 0x005a4320) and gives what is left to the
 * portal's other cell as a view (Render::copy_view @ 0x0054dfc0);
 * ConstructView (CEnvCell) @ 0x005a57b0 floods on through the cell portals
 * the viewer is on the open side of (PView::InitCell @ 0x005a4b70,
 * PView::ClipPortals @ 0x005a5520), only into the portal's stab_list
 * (PView::add_views @ 0x005a5210). PView::DrawCells @ 0x005a4840 draws the
 * cells that got a view, and each object part in one only when its sphere
 * reaches into a view (RenderDeviceD3D::DrawMesh @ 0x005a0860 →
 * Render::viewconeCheck @ 0x0054c250).
 *
 * Ours bounds each cell's views by one screen rectangle (never less than
 * retail). These tests drive the shipped code: the flood (PortalViewNarrowing
 * through applySurfaceCellVisibility), the object test
 * (ServerObjectManager.updateInteriorVisibility) and, on real buildings of
 * all three eras, a sweep in both directions: every cell a ray through the
 * doorway and the portal chain reaches is drawn where that ray lands (nothing
 * missing), nothing draws that the old rule did not (nothing extra), and an
 * oblique view does hide cells (the change does something).
 *
 * `ACJS_SWEEP_PRINT=1` prints the counts per case.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import {
  buildGateFlood, cameraGateView, cellReachBox, floodIndoorView, GATE_NEAR_MARGIN, PortalViewNarrowing,
  type CellPortalView, type GateFlood,
} from '../packages/renderer/src/scene/IndoorView.js';
import {
  applySurfaceCellVisibility, buildBuildingGates, FULL_VIEW, gateOpen, makeGatePortalPoly, objectCellDrawn,
  portalViewNarrowingApplies, surfaceCellShown, surfaceCellView,
  type BuildingGate, type ClipRect, type SurfaceCellBlock, type SurfaceView, type Vec3,
} from '../packages/renderer/src/world/buildingCells.js';
import { registerCellLights, resolveBuildingGatePolys } from '../packages/renderer/src/world/LandblockObjectStreamer.js';
import { ServerObjectManager, VIEW_SPHERE_PAD, type ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.js';
import { liveCamera, newImageSweepCounts, openSceneLoader, sweepPose, sweepScene, type SceneLoader } from './_harness/building-scene.js';
import { SoftRaster } from './_harness/soft-raster.js';
import { ObjectLightCarrier } from '../packages/renderer/src/effects/ObjectLights.js';
import { attachedAndVisible } from '../packages/renderer/src/effects/DatLightBudget.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { LandblockInfo } from '../packages/dat-parser/src/file-types/LandblockInfo.js';

const REPO = resolve(__dirname, '..');
const PRINT = process.env.ACJS_SWEEP_PRINT === '1';
/** A sample on a rectangle's edge is inside (NDC; float32 projection noise). */
const EDGE = 1e-4;

// ── helpers ────────────────────────────────────────────────────────────────

/** AC (x, y, z up) → three (x, z, y). */
const three = (v: Vec3) => new THREE.Vector3(v.x, v.z, v.y);

/** A production-shaped camera (mirrored projection) at an AC eye looking at an AC point. */
function cameraAt(eye: Vec3, target: Vec3, fov = 60, aspect = 16 / 9): THREE.PerspectiveCamera {
  const cam = mirrorCameraX(new THREE.PerspectiveCamera(fov, aspect, 0.1, 4000));
  cam.position.copy(three(eye));
  cam.lookAt(three(target));
  cam.updateMatrixWorld();
  return cam;
}

function newView(): SurfaceView {
  return { viewpoints: [{ x: 0, y: 0, z: 0 }], frustum: Array.from({ length: 6 }, () => ({ nx: 0, ny: 0, nz: 0, d: 0 })) };
}

const ndcScratch = new THREE.Vector4();
const viewProjScratch = new THREE.Matrix4();
/** A three-space point's NDC (x, y) and clip w for `cam`. */
function ndcOf(p: THREE.Vector3, cam: THREE.Camera): { x: number; y: number; w: number } {
  viewProjScratch.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  ndcScratch.set(p.x, p.y, p.z, 1).applyMatrix4(viewProjScratch);
  return { x: ndcScratch.x / ndcScratch.w, y: ndcScratch.y / ndcScratch.w, w: ndcScratch.w };
}
const inRect = (r: Readonly<ClipRect> | undefined, x: number, y: number): boolean =>
  !!r && x >= r.x0 - EDGE && x <= r.x1 + EDGE && y >= r.y0 - EDGE && y <= r.y1 + EDGE;

/** The ray parameter where `ray` crosses a polygon (three coordinates) at or past tMin, or null. */
function crossPolygon(ray: THREE.Ray, v: readonly THREE.Vector3[], tMin: number): number | null {
  if (v.length < 3) return null;
  const n = new THREE.Vector3();
  for (let i = 0; i < v.length; i++) {
    const a = v[i], b = v[(i + 1) % v.length];
    n.x += (a.y - b.y) * (a.z + b.z);
    n.y += (a.z - b.z) * (a.x + b.x);
    n.z += (a.x - b.x) * (a.y + b.y);
  }
  n.normalize();
  const denom = n.dot(ray.direction);
  if (Math.abs(denom) < 1e-9) return null;
  const t = n.dot(v[0].clone().sub(ray.origin)) / denom;
  if (t < tMin - 1e-6) return null;
  const hit = ray.at(t, new THREE.Vector3());
  const ax = Math.abs(n.x), ay = Math.abs(n.y), az = Math.abs(n.z);
  const [u, w] = ax >= ay && ax >= az ? ['y', 'z'] as const : ay >= az ? ['x', 'z'] as const : ['x', 'y'] as const;
  let inside = false;
  for (let i = 0, j = v.length - 1; i < v.length; j = i++) {
    const vi = v[i], vj = v[j];
    if ((vi[w] > hit[w]) !== (vj[w] > hit[w]) && hit[u] < ((vj[u] - vi[u]) * (hit[w] - vi[w])) / (vj[w] - vi[w]) + vi[u]) inside = !inside;
  }
  return inside ? t : null;
}

/**
 * The reference: the cells a ray that crossed the gate's polygon at `tDoor`
 * reaches by retail's rule, each with the ray parameter it is entered at
 * (the portal chain inside the gate's cells, each portal looked through from
 * its open side with retail's F_EPSILON, no rectangles involved).
 */
function chainCells(ray: THREE.Ray, f: GateFlood, entry: number, tDoor: number, eyeAc: Vec3): Map<number, number> {
  const out = new Map<number, number>([[entry, tDoor]]);
  const walk = (cell: number, t: number, path: Set<number>) => {
    for (const p of f.graph.get(cell) ?? []) {
      if (p.other === 0xffff || !f.graph.has(p.other) || path.has(p.other)) continue;
      if (p.plane) {
        const d = p.plane.nx * eyeAc.x + p.plane.ny * eyeAc.y + p.plane.nz * eyeAc.z + p.plane.d;
        if (p.requirePositive ? d < -0.0002 : d > 0.0002) continue;
      }
      const tc = p.verts.length >= 3 ? crossPolygon(ray, p.verts, t) : t;
      if (tc === null) continue;
      if (!out.has(p.other) || tc < out.get(p.other)!) out.set(p.other, tc);
      path.add(p.other);
      walk(p.other, tc, path);
      path.delete(p.other);
    }
  };
  walk(entry, tDoor, new Set([entry]));
  return out;
}

/** Sample points inside a polygon (three coordinates): a barycentric spread over its triangle fan. */
const BARY: [number, number, number][] = [
  [1 / 3, 1 / 3, 1 / 3], [0.6, 0.2, 0.2], [0.2, 0.6, 0.2], [0.2, 0.2, 0.6], [0.9, 0.05, 0.05], [0.05, 0.9, 0.05], [0.05, 0.05, 0.9],
];
function polygonSamples(v: readonly THREE.Vector3[]): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  for (let i = 1; i + 1 < v.length; i++) {
    for (const [a, b, c] of BARY) {
      out.push(new THREE.Vector3().addScaledVector(v[0], a).addScaledVector(v[i], b).addScaledVector(v[i + 1], c));
    }
  }
  return out;
}

/** One pass of the shipped surface rule for `cam`; `narrow` as main.ts sets it. */
function runRule<M extends { visible: boolean }>(
  registry: Map<number, SurfaceCellBlock<M>>, cam: THREE.Camera, view: SurfaceView, narrow: PortalViewNarrowing | null,
): void {
  cameraGateView(cam, view);
  view.narrow = narrow ? narrow.setCamera(cam) : undefined;
  applySurfaceCellVisibility(registry, -1, new Set(), view);
}
const visibleCells = <M extends { visible: boolean }>(block: SurfaceCellBlock<M>): Set<number> =>
  new Set([...block.meshes].filter(([, m]) => m.visible).map(([idx]) => idx));

// ── a hand-built building ──────────────────────────────────────────────────
//
// AC coordinates. The doorway is the square x = 5, y 0..2, z 0..3; the
// street is at x < 5. Room 0x100 is x 5..10, y -3..5. Its north wall (y = 5)
// has a portal at x 8..10 into room 0x101 (y 5..10), whose north wall (y =
// 10) has a portal at x 5..7 into room 0x102 (y 10..15). Room 0x103 is in the
// gate's cell list with no portal to it.

const BLOCK = 0xa9b4;
const DOOR: Vec3[] = [{ x: 5, y: 0, z: 0 }, { x: 5, y: 2, z: 0 }, { x: 5, y: 2, z: 3 }, { x: 5, y: 0, z: 3 }];
const PORTAL_A: Vec3[] = [{ x: 8, y: 5, z: 0 }, { x: 10, y: 5, z: 0 }, { x: 10, y: 5, z: 3 }, { x: 8, y: 5, z: 3 }];
const PORTAL_B: Vec3[] = [{ x: 5, y: 10, z: 0 }, { x: 7, y: 10, z: 0 }, { x: 7, y: 10, z: 3 }, { x: 5, y: 10, z: 3 }];

/** A cell portal seen from the cell holding `inside` (the open side is that cell's). */
function cellPortal(other: number, verts: Vec3[], inside: Vec3): CellPortalView {
  const g = makeGatePortalPoly(verts, 0)!;
  const d = g.plane.nx * inside.x + g.plane.ny * inside.y + g.plane.nz * inside.z + g.plane.d;
  return { other, plane: g.plane, requirePositive: d > 0, verts: verts.map(three) };
}

function handBuilt(): { gate: BuildingGate; block: SurfaceCellBlock; registry: Map<number, SurfaceCellBlock> } {
  // The street (x < 5) is the negative side of DOOR's winding plane: flags & 2 clear.
  const [gate] = buildBuildingGates([{ flags: 0x1, otherCellId: 0x100, stabList: [0x101, 0x102, 0x103] }], new Map([[0, [DOOR]]]), 4);
  const graph = new Map<number, CellPortalView[]>([
    [0x100, [cellPortal(0xffff, DOOR, { x: 7, y: 1, z: 1 }), cellPortal(0x101, PORTAL_A, { x: 7, y: 1, z: 1 })]],
    [0x101, [cellPortal(0x100, PORTAL_A, { x: 7, y: 7, z: 1 }), cellPortal(0x102, PORTAL_B, { x: 7, y: 7, z: 1 })]],
    [0x102, [cellPortal(0x101, PORTAL_B, { x: 7, y: 12, z: 1 })]],
    [0x103, []],
  ]);
  gate.flood = {
    graph, doorways: gate.polys.map((p) => p.verts!.map(three)), loose: [0x103],
    min: { x: 5, y: -3, z: 0 }, max: { x: 10, y: 15, z: 3 }, boxes: new Map(),
  };
  const block: SurfaceCellBlock = {
    meshes: new Map([0x100, 0x101, 0x102, 0x103].map((c) => [c, { visible: false }])),
    stabSet: new Set([0x100, 0x101, 0x102, 0x103]),
    gates: [gate],
  };
  return { gate, block, registry: new Map([[BLOCK, block]]) };
}

describe('PERF.portal-view-narrowing — the view through a building portal (hand-built rooms)', () => {
  const STREET: Vec3 = { x: -5, y: 1, z: 1.5 };
  const DOOR_MID: Vec3 = { x: 5, y: 1, z: 1.5 };

  it('straight on, the doorway shows its own room and the one next to it; the room round the corner is not drawn', () => {
    const { block, registry } = handBuilt();
    const view = newView();
    runRule(registry, cameraAt(STREET, DOOR_MID), view, new PortalViewNarrowing());
    // 0x103 has no portal chain from the entry cell: it draws whole with the gate, as before.
    // 0x101 is next to the entry cell: it takes the doorway's rectangle whatever its portal shows
    // (a ray in at the doorway's edge can pass beside the inner portal of a thin entry cell).
    expect([...visibleCells(block)].sort()).toEqual([0x100, 0x101, 0x103]);
    const r = surfaceCellView(registry, ((BLOCK << 16) | 0x100) >>> 0)!;
    expect(r.x1 - r.x0).toBeLessThan(0.5); // the doorway's rectangle, not the screen
    expect(surfaceCellView(registry, ((BLOCK << 16) | 0x103) >>> 0)).toBe(FULL_VIEW);
    expect(surfaceCellView(registry, ((BLOCK << 16) | 0x101) >>> 0)).toEqual(r);
    expect(surfaceCellView(registry, ((BLOCK << 16) | 0x102) >>> 0)).toBeUndefined();
  });

  it('from the south-west the second room shows through both openings', () => {
    const { block, registry } = handBuilt();
    runRule(registry, cameraAt({ x: 0, y: -8, z: 1.5 }, DOOR_MID), newView(), new PortalViewNarrowing());
    const vis = visibleCells(block);
    expect(vis.has(0x100)).toBe(true);
    expect(vis.has(0x101)).toBe(true);
  });

  it('a cell portal is looked through only from its open side', () => {
    // From the north-west (y > 10) the eye is on the far side of the 0x101 → 0x102 opening's plane.
    const { block, registry } = handBuilt();
    runRule(registry, cameraAt({ x: -3, y: 12, z: 1.5 }, DOOR_MID), newView(), new PortalViewNarrowing());
    const vis = visibleCells(block);
    expect(vis.has(0x100)).toBe(true);
    expect(vis.has(0x101)).toBe(true);
    expect(vis.has(0x102)).toBe(false);
  });

  it('a cell whose own objects reach out of it draws where its drawn box crosses the doorway', () => {
    // Boxes are three coordinates: minX, minUp, minY, maxX, maxUp, maxY. 0x102's vertices: x 5..10, y 10..15, z 0..3.
    const cellBox = new Float64Array([5, 0, 10, 10, 3, 15]);
    const cam = cameraAt(STREET, DOOR_MID);
    const run = (reach: Float64Array): { drawn: boolean; rect: unknown; door: unknown } => {
      const { gate, block, registry } = handBuilt();
      (gate.flood!.boxes as Map<number, Float64Array>).set(0x102, cellBox);
      block.reach = new Map([[0x102, reach]]);
      runRule(registry, cam, newView(), new PortalViewNarrowing());
      return {
        drawn: visibleCells(block).has(0x102),
        rect: surfaceCellView(registry, ((BLOCK << 16) | 0x102) >>> 0),
        door: surfaceCellView(registry, ((BLOCK << 16) | 0x100) >>> 0),
      };
    };
    // Only its surfaces, lifted 5 cm as cell meshes are: narrowed by its portals alone, so hidden straight on.
    expect(run(new Float64Array([5, 0.05, 10, 10, 3.05, 15])).drawn).toBe(false);
    // An object of its own reaching south to y = 1, behind the doorway: drawn, with the doorway's rectangle.
    const reaching = run(new Float64Array([5, 0.05, 1, 10, 3.05, 15]));
    expect(reaching.drawn).toBe(true);
    expect(reaching.rect).toEqual(reaching.door);
    // One reaching up through the roof, nowhere near what the doorway shows: still hidden.
    expect(run(new Float64Array([5, 0.05, 10, 10, 6, 15])).drawn).toBe(false);
  });

  it('with the switch off (no narrower) the result is the old rule: every cell of the open gate, no views', () => {
    const { block, registry } = handBuilt();
    const cam = cameraAt(STREET, DOOR_MID);
    const view = newView();
    runRule(registry, cam, view, new PortalViewNarrowing());
    expect(block.views!.size).toBeGreaterThan(0);
    runRule(registry, cam, view, null);
    expect([...visibleCells(block)].sort()).toEqual([0x100, 0x101, 0x102, 0x103]);
    expect(block.views!.size).toBe(0); // nothing stale left for the object test
    expect(surfaceCellView(registry, ((BLOCK << 16) | 0x100) >>> 0)).toBeUndefined();
    // ...and equals a registry the narrower never touched.
    const fresh = handBuilt();
    cameraGateView(cam, view);
    view.narrow = undefined;
    applySurfaceCellVisibility(fresh.registry, -1, new Set(), view);
    expect(visibleCells(fresh.block)).toEqual(visibleCells(block));
    // The ungated rule (CORE.14.b.1 off) is untouched too.
    applySurfaceCellVisibility(registry, -1, new Set());
    expect([...visibleCells(block)].sort()).toEqual([0x100, 0x101, 0x102, 0x103]);
  });

  it('a doorway off screen or seen from its closed side draws nothing, as before', () => {
    const { block, registry } = handBuilt();
    const narrow = new PortalViewNarrowing();
    runRule(registry, cameraAt(STREET, { x: -20, y: 1, z: 1.5 }), newView(), narrow); // looking away
    expect(visibleCells(block).size).toBe(0);
    runRule(registry, cameraAt({ x: 30, y: 1, z: 1.5 }, DOOR_MID), newView(), narrow); // from behind the building
    expect(visibleCells(block).size).toBe(0);
  });

  it('a doorway whose bounding sphere touches the screen edge but whose polygon is off it shows no cells', () => {
    const { gate, block, registry } = handBuilt();
    const view = newView();
    // Find a yaw where the old sphere test opens the gate while the polygon itself is off screen.
    let found = false;
    for (let deg = 20; deg < 80 && !found; deg += 0.25) {
      const a = (deg * Math.PI) / 180;
      const cam = cameraAt(STREET, { x: STREET.x + Math.cos(a), y: STREET.y + Math.sin(a), z: 1.5 });
      cameraGateView(cam, view);
      const onScreen = DOOR.some((v) => { const n = ndcOf(three(v), cam); return n.w > 0 && Math.abs(n.x) <= 1 && Math.abs(n.y) <= 1; });
      if (!gateOpen(gate, view) || onScreen) continue;
      // No vertex on screen and, for this tall narrow doorway beside the screen, no edge either.
      runRule(registry, cam, view, new PortalViewNarrowing());
      expect(visibleCells(block).size, `yaw ${deg}`).toBe(0);
      found = true;
    }
    expect(found).toBe(true);
  });

  it('the eye in the doorway plane, or among the gate\'s cells, leaves the gate whole', () => {
    const { block, registry } = handBuilt();
    const narrow = new PortalViewNarrowing();
    // In the plane, 8 m along the wall (outside the cells' box by more than the margin): gateOpen passes it.
    runRule(registry, cameraAt({ x: 5, y: -8 - GATE_NEAR_MARGIN, z: 1.5 }, DOOR_MID), newView(), narrow);
    expect([...visibleCells(block)].sort()).toEqual([0x100, 0x101, 0x102, 0x103]);
    expect(narrow.wholeGates).toBe(1);
    // On the threshold, half a metre outside the door: inside the cells' box grown by the margin.
    runRule(registry, cameraAt({ x: 4.5, y: 1, z: 1.5 }, { x: 9, y: 1, z: 1.5 }), newView(), narrow);
    expect([...visibleCells(block)].sort()).toEqual([0x100, 0x101, 0x102, 0x103]);
    expect(narrow.wholeGates).toBe(1);
    expect(surfaceCellView(registry, ((BLOCK << 16) | 0x102) >>> 0)).toBe(FULL_VIEW);
    // Just past the margin the gate narrows again.
    runRule(registry, cameraAt({ x: 5 - GATE_NEAR_MARGIN - 0.5, y: 1, z: 1.5 }, DOOR_MID), newView(), narrow);
    expect(narrow.narrowedGates).toBe(1);
    expect(visibleCells(block).has(0x102)).toBe(false);
  });

  it('a gate without flood data is never narrowed', () => {
    const { gate, block, registry } = handBuilt();
    gate.flood = null;
    runRule(registry, cameraAt(STREET, DOOR_MID), newView(), new PortalViewNarrowing());
    expect([...visibleCells(block)].sort()).toEqual([0x100, 0x101, 0x102, 0x103]);
  });

  it('a doorway partly behind the eye still opens on what is past it (cut at the eye, not the near plane)', () => {
    // A wide opening the eye stands beside, 2.5 m outside the cells' box: part of the polygon is behind the camera.
    const wide: Vec3[] = [{ x: 5, y: -40, z: 0 }, { x: 5, y: 40, z: 0 }, { x: 5, y: 40, z: 3 }, { x: 5, y: -40, z: 3 }];
    const [gate] = buildBuildingGates([{ flags: 0x1, otherCellId: 0x100, stabList: [] }], new Map([[0, [wide]]]), 1);
    gate.flood = {
      graph: new Map([[0x100, []]]), doorways: gate.polys.map((p) => p.verts!.map(three)), loose: [],
      min: { x: 5, y: -40, z: 0 }, max: { x: 10, y: 40, z: 3 }, boxes: new Map(),
    };
    const block: SurfaceCellBlock = { meshes: new Map([[0x100, { visible: false }]]), stabSet: new Set([0x100]), gates: [gate] };
    const narrow = new PortalViewNarrowing();
    // Looking along the wall: the polygon runs from behind the eye to far ahead.
    runRule(new Map([[BLOCK, block]]), cameraAt({ x: 2.4, y: 0, z: 1.5 }, { x: 3.4, y: 30, z: 1.5 }), newView(), narrow);
    expect(narrow.narrowedGates).toBe(1);
    expect(block.meshes.get(0x100)!.visible).toBe(true);
  });

  it('two gates sharing a cell: the cell takes both views, and one whole gate makes it whole', () => {
    const a = handBuilt();
    // A second doorway into 0x101 from the east (x = 10 side is inside; the street is x > 10).
    const east: Vec3[] = [{ x: 10, y: 6, z: 0 }, { x: 10, y: 8, z: 0 }, { x: 10, y: 8, z: 3 }, { x: 10, y: 6, z: 3 }];
    const [gate2] = buildBuildingGates([{ flags: 0x3, otherCellId: 0x101, stabList: [0x100] }], new Map([[0, [east]]]), 4);
    gate2.flood = { ...a.gate.flood!, doorways: gate2.polys.map((p) => p.verts!.map(three)), loose: [] };
    a.block.gates!.push(gate2);
    const narrow = new PortalViewNarrowing();
    // From the east street only the second gate is open: 0x101 by its view.
    runRule(a.registry, cameraAt({ x: 20, y: 7, z: 1.5 }, { x: 10, y: 7, z: 1.5 }), newView(), narrow);
    expect(visibleCells(a.block).has(0x101)).toBe(true);
    const r = surfaceCellView(a.registry, ((BLOCK << 16) | 0x101) >>> 0)!;
    expect(r).not.toBe(FULL_VIEW);
    // The same view with the first gate's data gone (whole) while it is open too: seen from above both doors.
    a.gate.flood = null;
    const above = cameraAt({ x: -6, y: 25, z: 30 }, { x: 7, y: 5, z: 0 });
    const view = newView();
    cameraGateView(above, view);
    expect(gateOpen(a.gate, view)).toBe(true);
    runRule(a.registry, above, view, narrow);
    expect(surfaceCellView(a.registry, ((BLOCK << 16) | 0x101) >>> 0)).toBe(FULL_VIEW);
  });

  it('reuses its rectangles: a second frame allocates none', () => {
    const { registry, block } = handBuilt();
    const narrow = new PortalViewNarrowing();
    const cam = cameraAt({ x: 0, y: -8, z: 1.5 }, DOOR_MID);
    runRule(registry, cam, newView(), narrow);
    const first = new Map(block.views);
    runRule(registry, cam, newView(), narrow);
    for (const [c, r] of block.views!) expect(r, `cell 0x${c.toString(16)}`).toBe(first.get(c));
  });

  it('never hides a cell a ray through the doorway and the portal chain reaches (poses all round the street)', () => {
    const { gate, block, registry } = handBuilt();
    const narrow = new PortalViewNarrowing();
    const view = newView();
    const samples = polygonSamples(gate.flood!.doorways[0]);
    let rays = 0, hiddenPoses = 0, poses = 0;
    for (let ex = -30; ex <= 2.5; ex += 2.75) for (let ey = -30; ey <= 30; ey += 3) for (const ez of [0.5, 1.6, 9]) {
      for (const aim of [DOOR_MID, { x: 9, y: 5, z: 1.5 }, { x: 5, y: -6, z: 1.5 }]) {
        const eye = { x: ex, y: ey, z: ez };
        const cam = cameraAt(eye, aim);
        runRule(registry, cam, view, narrow);
        poses++;
        const vis = visibleCells(block);
        if (vis.size > 0 && vis.size < 4) hiddenPoses++;
        const origin = three(eye);
        for (const s of samples) {
          const n = ndcOf(s, cam);
          if (n.w <= 0 || Math.abs(n.x) > 1 || Math.abs(n.y) > 1) continue;
          const ray = new THREE.Ray(origin, s.clone().sub(origin).normalize());
          const tDoor = origin.distanceTo(s);
          for (const [cell] of chainCells(ray, gate.flood!, 0x100, tDoor, eye)) {
            rays++;
            expect(inRect(block.views!.get(cell), n.x, n.y), `cell 0x${cell.toString(16)} from ${JSON.stringify(eye)}`).toBe(true);
          }
        }
      }
    }
    expect(rays).toBeGreaterThan(2000);
    expect(hiddenPoses).toBeGreaterThan(poses / 10);
  });
});

describe('PERF.portal-view-narrowing — the sphere test of an object in a narrowed cell', () => {
  const eye: Vec3 = { x: 0, y: 0, z: 1.5 };
  const cam = cameraAt(eye, { x: 10, y: 0, z: 1.5 });
  const narrow = new PortalViewNarrowing().setCamera(cam);
  // The middle of the screen: a sixth of its width and height.
  const rect: ClipRect = { x0: -1 / 6, y0: -1 / 6, x1: 1 / 6, y1: 1 / 6 };
  const at = (v: Vec3, r: number) => { const p = three(v); return narrow.sphereInView(p.x, p.y, p.z, r, rect); };

  it('inside, straddling an edge, outside, and behind the eye', () => {
    expect(at({ x: 10, y: 0, z: 1.5 }, 0.5)).toBe(true); // dead ahead
    // The rectangle's half-width at 10 m: tan(hfov/2)/6·10 with hfov from 60° vertical at 16:9.
    const half = Math.tan(Math.PI / 6) * (16 / 9) * 10 / 6;
    expect(at({ x: 10, y: half + 0.3, z: 1.5 }, 0.5)).toBe(true); // straddles the side
    expect(at({ x: 10, y: -(half + 0.3), z: 1.5 }, 0.5)).toBe(true); // ...either side (mirrored projection)
    expect(at({ x: 10, y: half + 1.5, z: 1.5 }, 0.5)).toBe(false); // wholly outside it
    expect(at({ x: 10, y: -(half + 1.5), z: 1.5 }, 0.5)).toBe(false);
    expect(at({ x: 10, y: 0, z: 1.5 + 6 }, 0.5)).toBe(false); // above
    expect(at({ x: -10, y: 0, z: 1.5 }, 0.5)).toBe(false); // behind the eye
    expect(at({ x: -0.2, y: 0, z: 1.5 }, 0.5)).toBe(true); // behind the eye but reaching round it
    expect(at(eye, 0)).toBe(true); // the eye itself is on every side plane
  });

  it('a whole cell never culls', () => {
    const p = three({ x: -50, y: 80, z: -3 });
    expect(narrow.sphereInView(p.x, p.y, p.z, 0.1, FULL_VIEW)).toBe(true);
  });

  it('never culls a sphere holding a point that projects inside the rectangle (random spheres, cameras, rectangles)', () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000;
    let inside = 0, culled = 0;
    const n2 = new PortalViewNarrowing();
    for (let k = 0; k < 400; k++) {
      const e = { x: rnd() * 40 - 20, y: rnd() * 40 - 20, z: rnd() * 10 };
      const c = cameraAt(e, { x: rnd() * 40 - 20, y: rnd() * 40 - 20, z: rnd() * 6 }, 40 + rnd() * 60, 1 + rnd() * 1.5);
      n2.setCamera(c);
      const x0 = rnd() * 1.6 - 1, y0 = rnd() * 1.6 - 1;
      const r: ClipRect = { x0, y0, x1: x0 + 0.02 + rnd() * (0.98 - x0), y1: y0 + 0.02 + rnd() * (0.98 - y0) };
      for (let j = 0; j < 40; j++) {
        const centre = new THREE.Vector3(rnd() * 60 - 30, rnd() * 12 - 2, rnd() * 60 - 30);
        const radius = rnd() * 3;
        const result = n2.sphereInView(centre.x, centre.y, centre.z, radius, r);
        if (!result) culled++;
        // Points of the sphere: its centre and a shell.
        for (let s = 0; s < 14; s++) {
          const dir = new THREE.Vector3(rnd() - 0.5, rnd() - 0.5, rnd() - 0.5).normalize().multiplyScalar(s === 0 ? 0 : radius * rnd());
          const nd = ndcOf(centre.clone().add(dir), c);
          if (nd.w > 1e-3 && nd.x >= r.x0 && nd.x <= r.x1 && nd.y >= r.y0 && nd.y <= r.y1) {
            inside++;
            expect(result, `sphere ${centre.toArray()} r ${radius}`).toBe(true);
            break;
          }
        }
      }
    }
    expect(inside).toBeGreaterThan(300);
    expect(culled).toBeGreaterThan(500); // ...and it does cull
  });
});

describe('PERF.portal-view-narrowing — ServerObjectManager.updateInteriorVisibility tests the object against its cell\'s view', () => {
  function makeSOM(): ServerObjectManager {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return new ServerObjectManager({} as any, {} as any, { add: () => {}, remove: () => {} } as any);
  }
  function obj(guid: number, objCellId: number, mesh: THREE.Object3D): ServerObject {
    return {
      guid, name: '', weenieClassId: 0, setupId: 0, iconId: 0, itemType: 0,
      physicsState: 0, position: null, worldX: 0, worldY: 0, worldZ: 0,
      radarColor: 0, radarBehavior: 0, usable: 0, targetType: 0, useRadius: 0.6, stackSize: 0,
      mesh: mesh as THREE.Group, basePalette: 0,
      subPalettes: [], textureChanges: [], animPartChanges: [], motionTableId: 0,
      soundTableId: 0, objectDescFlags: 0, wielderId: 0, wieldedLocation: 0,
      parentLocation: 0,
      collisionRadius: 0, blockRadius: 0, collisionHeight: 0,
      cellId: objCellId & 0xffff, objCellId, healthCurrent: 0, healthMax: 0, staminaCurrent: 0,
      staminaMax: 0, manaCurrent: 0, manaMax: 0, lastStateSequence: -1, lastVisualDescSeq: -1,
    };
  }
  /** A 1 × 2 × 1 m body standing on its origin, in the scene root. */
  function body(scene: THREE.Scene, x: number, y: number, z: number): THREE.Mesh {
    const geo = new THREE.BoxGeometry(1, 2, 1);
    geo.translate(0, 1, 0);
    const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    m.position.set(x, y, z);
    scene.add(m);
    return m;
  }
  const CELL = 0xa9b40100;

  it('an object in a drawn cell is culled exactly when the view test says it is outside; its sphere holds the whole mesh', () => {
    const scene = new THREE.Scene();
    const som = makeSOM();
    const o = obj(1, CELL, body(scene, 10, 3, 20));
    som.getAllObjects().set(1, o);
    const calls: number[][] = [];
    som.updateInteriorVisibility(() => true, (cell, x, y, z, r) => { calls.push([cell, x, y, z, r]); return false; });
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 4)).toEqual([CELL, 10, 3, 20]);
    // Farthest box corner from the origin: (0.5, 2, 0.5); half as much again plus the pad.
    expect(calls[0][4]).toBeCloseTo(Math.sqrt(0.25 + 4 + 0.25) * 1.5 + VIEW_SPHERE_PAD, 5);
    expect(o._culledByView).toBe(true);
    expect(o.mesh!.visible).toBe(false);
    som.updateInteriorVisibility(() => true, () => true);
    expect(o._culledByView).toBe(false);
    expect(o.mesh!.visible).toBe(true);
  });

  it('is not asked for a land-cell object, an object whose cell is not drawn, or a mesh parented under another', () => {
    const scene = new THREE.Scene();
    const som = makeSOM();
    const land = obj(1, 0xa9b4001f, body(scene, 0, 0, 0));
    const hiddenCell = obj(2, 0xa9b40101, body(scene, 0, 0, 0));
    const held = obj(3, CELL, body(scene, 0, 0, 0));
    new THREE.Group().add(held.mesh!); // not a scene-root child with a root parent: its position is not its world position
    scene.add(held.mesh!.parent!);
    for (const o of [land, hiddenCell, held]) som.getAllObjects().set(o.guid, o);
    let asked = 0;
    som.updateInteriorVisibility((c) => c !== 0xa9b40101, () => { asked++; return false; });
    expect(asked).toBe(0);
    expect(land.mesh!.visible).toBe(true);
    expect(hiddenCell.mesh!.visible).toBe(false);
    expect(held.mesh!.visible).toBe(true);
  });

  it('without the view test (the switch off) the result is the cell rule alone', () => {
    const scene = new THREE.Scene();
    const som = makeSOM();
    const o = obj(1, CELL, body(scene, 0, 0, 0));
    som.getAllObjects().set(1, o);
    som.updateInteriorVisibility(() => true);
    expect(o._culledByCell).toBe(false);
    som.updateInteriorVisibility(() => false);
    expect(o._culledByCell).toBe(true);
  });

  it('end to end: a shopkeeper beside the door is culled from the street, one in the doorway is drawn', () => {
    const { registry } = handBuilt();
    const narrow = new PortalViewNarrowing();
    runRule(registry, cameraAt({ x: -5, y: 1, z: 1.5 }, { x: 5, y: 1, z: 1.5 }), newView(), narrow);
    const scene = new THREE.Scene();
    const som = makeSOM();
    const cell = ((BLOCK << 16) | 0x100) >>> 0;
    // three (x, up, y): in the doorway's line of sight, and 7 m to the side in the same room (hand-built wide for this).
    const seen = obj(1, cell, body(scene, 7, 0, 1));
    const aside = obj(2, cell, body(scene, 7, 0, -12));
    const loose = obj(3, ((BLOCK << 16) | 0x103) >>> 0, body(scene, 7, 0, -12));
    for (const o of [seen, aside, loose]) som.getAllObjects().set(o.guid, o);
    const inView = (c: number, x: number, y: number, z: number, r: number) => {
      const rect = surfaceCellView(registry, c);
      return !rect || narrow.sphereInView(x, y, z, r, rect);
    };
    som.updateInteriorVisibility((c) => objectCellDrawn(c, null, registry), inView);
    expect(seen.mesh!.visible).toBe(true);
    expect(aside.mesh!.visible).toBe(false);
    expect(loose.mesh!.visible).toBe(true); // a whole cell tests nothing
    // Switch off: both draw with their cell.
    som.updateInteriorVisibility((c) => objectCellDrawn(c, null, registry));
    expect(aside.mesh!.visible).toBe(true);
  });
});

describe('PERF.portal-view-narrowing — when the surface pass narrows (main.ts)', () => {
  it('only with the switch and the gates on, the player outdoors and the camera outdoors', () => {
    expect(portalViewNarrowingApplies(true, true, 0, 0)).toBe(true);
    expect(portalViewNarrowingApplies(false, true, 0, 0)).toBe(false); // the switch
    expect(portalViewNarrowingApplies(true, false, 0, 0)).toBe(false); // CORE.14.b.1 off: nothing to narrow
    // The player in a building cell (third-person camera outside or not): the old frame.
    expect(portalViewNarrowingApplies(true, true, 0xa9b40145, 0)).toBe(false);
    // The camera in a doorway cell while the body is outside (the indoor view draws the frame).
    expect(portalViewNarrowingApplies(true, true, 0, 0xa9b40145)).toBe(false);
    expect(portalViewNarrowingApplies(true, true, 0xa9b40145, 0xa9b40145)).toBe(false);
  });

  it('the indoor flood is unchanged by the shared loop: the viewer cell full-screen, others clipped, fresh rectangles', () => {
    const { gate } = handBuilt();
    const graph = gate.flood!.graph;
    const cam = cameraAt({ x: 7, y: 1, z: 1.5 }, { x: 9, y: 5, z: 1.5 }); // in 0x100 looking at the 0x101 opening
    const a = floodIndoorView(0x100, graph, cam, new Map());
    expect(a.get(0x100)).toEqual({ ...FULL_VIEW });
    expect(a.get(0x100)).not.toBe(FULL_VIEW);
    const r = a.get(0x101)!;
    expect(r.x1 - r.x0).toBeLessThan(2);
    expect(r.x1 - r.x0).toBeGreaterThan(0.05);
    // No padding, no raised copy: the rectangle is exactly the projected opening's bound.
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const v of PORTAL_A.map(three)) { const n = ndcOf(v, cam); x0 = Math.min(x0, n.x); x1 = Math.max(x1, n.x); y0 = Math.min(y0, n.y); y1 = Math.max(y1, n.y); }
    expect(r.x0).toBeCloseTo(Math.max(x0, -1), 5);
    expect(r.x1).toBeCloseTo(Math.min(x1, 1), 5);
    expect(r.y0).toBeCloseTo(Math.max(y0, -1), 5);
    expect(r.y1).toBeCloseTo(Math.min(y1, 1), 5);
    const b = floodIndoorView(0x100, graph, cam, new Map());
    expect(b.get(0x101)).not.toBe(r);
  });
});

// ── real buildings, all three eras ─────────────────────────────────────────

interface RealBlock {
  prefix: number;
  block: SurfaceCellBlock<THREE.Object3D>;
  registry: Map<number, SurfaceCellBlock<THREE.Object3D>>;
  gates: BuildingGate[];
  /** The building shells (what closes a doorway's frame and the walls round it). */
  shells: THREE.Object3D[];
}

async function loadRealBlock(portal: string, cell: string, ac1999: boolean, blockId: number): Promise<RealBlock> {
  const { DatDatabase } = await import('../packages/dat-parser/src/DatDatabase.js');
  const { FileDatBytes } = await import('../packages/dat-parser/src/node/FileDatBytes.js');
  const { ac1999CellOverlay, ac1999PortalOverlay } = await import('../packages/dat-parser/src/era1999/Ac1999Overlay.js');
  const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
  const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
  const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
  const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
  const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
  const portalDb = new DatDatabase(new FileDatBytes(resolve(REPO, portal)));
  const cellDb = new DatDatabase(new FileDatBytes(resolve(REPO, cell)));
  if (ac1999) { portalDb.setOverlay(ac1999PortalOverlay()); cellDb.setOverlay(ac1999CellOverlay()); }
  const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
  const mr = new ModelRenderer(portalDb, mf);
  const sr = new SetupModelRenderer(portalDb, mr);
  const env = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
  const prefix = (blockId << 16) >>> 0;
  const info = new LandblockInfo(new DatReader(cellDb.getFileData((prefix | 0xfffe) >>> 0)!));
  const offX = ((blockId >> 8) & 0xff) * 192, offY = (blockId & 0xff) * 192;
  const gates: BuildingGate[] = [];
  const warn = { warn: () => {} };
  const shells: THREE.Object3D[] = [];
  for (const b of info.buildings) {
    // The shell as the streamer's per-object path places it.
    const shell = ((b.modelId >> 24) & 0xff) === 0x02 ? sr.createSetupMesh(b.modelId, undefined, true) : mr.createMesh(b.modelId, undefined, undefined, true);
    if (shell) {
      shell.position.set(offX + b.frame.origin.x, b.frame.origin.z, offY + b.frame.origin.y);
      shell.quaternion.set(-b.frame.orientation.x, -b.frame.orientation.z, -b.frame.orientation.y, b.frame.orientation.w);
      shell.updateMatrixWorld(true);
      shell.userData.shell = true;
      shells.push(shell);
    }
    // The streamer's own resolution of the shell's portal polygons (LandblockObjectStreamer.loadSteps).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { gatePolys } = resolveBuildingGatePolys(b, offX, offY, { setupModels: sr, models: mr, warn } as any);
    gates.push(...buildBuildingGates(b.portals, gatePolys, info.numCells));
  }
  const cache = new Map<number, CellPortalView[] | null>();
  for (const g of gates) g.flood = buildGateFlood(g, prefix, (id) => env.getCellCollisionData(id), cache);
  const meshes = new Map<number, THREE.Object3D>();
  const reach = new Map<number, Float64Array>();
  const stabSet = new Set<number>();
  for (const g of gates) for (const c of g.cells) stabSet.add(c);
  for (const c of stabSet) {
    const m = env.createCellMesh((prefix | c) >>> 0);
    if (!m) continue;
    m.updateMatrixWorld(true);
    meshes.set(c, m);
    reach.set(c, cellReachBox(m)); // as LandblockObjectStreamer.buildCellMesh registers it
  }
  const block: SurfaceCellBlock<THREE.Object3D> = { meshes, stabSet, gates, reach };
  return { prefix, block, registry: new Map([[blockId, block]]), gates, shells };
}

interface RealCounts {
  gates: number; floodable: number; looseCells: number; multiGateCells: number;
  poses: number; narrowedFloods: number; wholeFloods: number;
  /** Cells visible summed over poses: the old rule, and narrowed. */
  oldCells: number; newCells: number;
  /** Reference rays (a ray × a cell it reaches), and those ours does not draw there. */
  rays: number; missing: number;
  /**
   * Rays whose first surface past the doorway (the gate's cells and the shells) is a cell's: those
   * whose cell ours does not draw at all (a pixel lost), and those whose cell draws but outside its
   * rectangle (the pixel is kept: the whole cell mesh draws; counted for the object test's sake).
   */
  surfaces: number; surfaceMissing: number; surfaceOutsideRect: number;
  /** Cells ours draws that the old rule did not. */
  extra: number;
  /** Object spheres on reference rays the object test would cull. */
  objectMissing: number;
  examples: string[];
}

function sweepRealBlock(rb: RealBlock, counts: RealCounts): void {
  const narrow = new PortalViewNarrowing();
  const view = newView();
  const rc = new THREE.Raycaster();
  const cellOf = (o: THREE.Object3D | null): number => {
    for (; o; o = o.parent) {
      if (o.userData.envCellId !== undefined) return o.userData.envCellId & 0xffff;
      if (o.userData.shell) return -2;
    }
    return -1;
  };
  const owners = new Map<number, number>();
  for (const g of rb.gates) for (const c of g.cells) owners.set(c, (owners.get(c) ?? 0) + 1);
  counts.multiGateCells += [...owners.values()].filter((n) => n > 1).length;
  for (const gate of rb.gates) {
    counts.gates++;
    const f = gate.flood;
    if (!f) continue;
    counts.floodable++;
    counts.looseCells += f.loose.length;
    const gateMeshes = [...gate.cells.map((c) => rb.block.meshes.get(c)).filter((m): m is THREE.Object3D => !!m), ...rb.shells];
    for (let pi = 0; pi < gate.polys.length; pi++) {
      const poly = gate.polys[pi];
      const c = poly.center;
      // Outward: the side the viewer must be on.
      const s = poly.requirePositive ? 1 : -1;
      const n = new THREE.Vector3(poly.plane.nx * s, poly.plane.ny * s, poly.plane.nz * s); // AC
      const u = Math.abs(n.z) < 0.9 ? new THREE.Vector3(-n.y, n.x, 0).normalize() : new THREE.Vector3(1, 0, 0);
      const w = new THREE.Vector3().crossVectors(n, u).normalize();
      const samples = polygonSamples(f.doorways[pi]);
      const eyes: Vec3[] = [];
      // Round the doorway at three distances, straight on to raking, level and from above.
      for (const dist of [3.5, 9, 22]) for (const deg of [-78, -55, -28, 0, 28, 55, 78]) for (const lift of [0, 0.35]) {
        const a = (deg * Math.PI) / 180;
        const dir = n.clone().multiplyScalar(Math.cos(a)).addScaledVector(u, Math.sin(a)).addScaledVector(w, lift).normalize();
        eyes.push({ x: c.x + dir.x * dist, y: c.y + dir.y * dist, z: c.z + dir.z * dist });
      }
      // Walking through the doorway, both ways: from 6 m outside to 4 m inside along its normal.
      for (let d = 6; d >= -4; d -= 0.5) eyes.push({ x: c.x + n.x * d, y: c.y + n.y * d, z: c.z + n.z * d });
      for (const eye of eyes) {
        // Looking at the doorway, past it to one side, and (the walk) straight back out.
        const aims: Vec3[] = [c, { x: c.x + u.x * 2.5, y: c.y + u.y * 2.5, z: c.z + u.z * 2.5 }, { x: eye.x + n.x * 10, y: eye.y + n.y * 10, z: eye.z + n.z * 10 }];
        for (const aim of aims) {
          if (Math.hypot(aim.x - eye.x, aim.y - eye.y, aim.z - eye.z) < 0.05) continue;
          const cam = cameraAt(eye, aim, 60, 16 / 9);
          counts.poses++;
          runRule(rb.registry, cam, view, null);
          const old = visibleCells(rb.block);
          runRule(rb.registry, cam, view, narrow);
          const now = visibleCells(rb.block);
          counts.narrowedFloods += narrow.narrowedGates;
          counts.wholeFloods += narrow.wholeGates;
          counts.oldCells += old.size;
          counts.newCells += now.size;
          for (const cell of now) if (!old.has(cell)) counts.extra++;
          // The eye among this gate's cells (the walk's inner half, the threshold): the gate is as before.
          const among = eye.x >= f.min.x - GATE_NEAR_MARGIN && eye.x <= f.max.x + GATE_NEAR_MARGIN
            && eye.y >= f.min.y - GATE_NEAR_MARGIN && eye.y <= f.max.y + GATE_NEAR_MARGIN
            && eye.z >= f.min.z - GATE_NEAR_MARGIN && eye.z <= f.max.z + GATE_NEAR_MARGIN;
          if (among) {
            for (const cell of gate.cells) {
              if (old.has(cell) && !now.has(cell)) {
                counts.missing++;
                if (counts.examples.length < 8) counts.examples.push(`eye among cells, 0x${cell.toString(16)} hidden, eye ${JSON.stringify(eye)}`);
              }
            }
          }
          // Reference rays through this doorway.
          const d = poly.plane.nx * eye.x + poly.plane.ny * eye.y + poly.plane.nz * eye.z + poly.plane.d;
          if (poly.requirePositive ? d <= 0.0002 : d >= -0.0002) continue;
          const origin = three(eye);
          for (const sp of samples) {
            const nd = ndcOf(sp, cam);
            if (nd.w <= 0 || Math.abs(nd.x) > 1 || Math.abs(nd.y) > 1) continue;
            const ray = new THREE.Ray(origin, sp.clone().sub(origin).normalize());
            const tDoor = origin.distanceTo(sp);
            for (const [cell, t] of chainCells(ray, f, gate.entryCell!, tDoor, eye)) {
              counts.rays++;
              const rect = rb.block.views!.get(cell);
              if (!now.has(cell) || !inRect(rect, nd.x, nd.y)) {
                counts.missing++;
                if (counts.examples.length < 8) counts.examples.push(`missing 0x${cell.toString(16)} via gate 0x${gate.entryCell!.toString(16)} eye ${JSON.stringify(eye)} aim ${JSON.stringify(aim)}`);
                continue;
              }
              // An object standing where the ray enters the cell must pass the object test.
              const p = ray.at(t + 0.5, new THREE.Vector3());
              if (!narrow.sphereInView(p.x, p.y, p.z, 0.3, rect!)) counts.objectMissing++;
            }
            // The first cell surface the ray meets past the doorway (what the pixel shows of this gate's cells).
            rc.set(origin, ray.direction);
            rc.near = tDoor + 0.02;
            rc.far = 400;
            const hit = rc.intersectObjects(gateMeshes, true)[0];
            if (hit) {
              const cell = cellOf(hit.object);
              if (cell >= 0) {
                counts.surfaces++;
                if (now.has(cell) && !inRect(rb.block.views!.get(cell), nd.x, nd.y)) counts.surfaceOutsideRect++;
                if (!now.has(cell)) {
                  counts.surfaceMissing++;
                  if (counts.examples.length < 8) counts.examples.push(`surface 0x${cell.toString(16)} via gate 0x${gate.entryCell!.toString(16)} eye ${JSON.stringify(eye)} aim ${JSON.stringify(aim)} t ${hit.distance.toFixed(2)} door ${tDoor.toFixed(2)}`);
                }
              }
            }
          }
        }
      }
    }
  }
}

interface RealCase { name: string; portal: string[]; cell: string[]; ac1999: boolean; block: number; minHiddenShare: number }
const EOL = { portal: ['dat/client_portal.dat'], cell: ['dat/client_cell_1.dat'], ac1999: false };
const DM = { portal: ['dat/sets/classic-dereth/client_portal.dat'], cell: ['dat/sets/classic-dereth/client_cell_1.dat'], ac1999: false };
const AC99 = { portal: ['dat-sets/ac1999-retail/portal.dat', 'dat/sets/ac1999-retail/portal.dat'], cell: ['dat-sets/ac1999-retail/cell.dat', 'dat/sets/ac1999-retail/cell.dat'], ac1999: true };
const REAL_CASES: RealCase[] = [
  // Holtburg's hillside: 12 houses with cellars and upper floors.
  { name: 'end of retail, Holtburg 0xA9B4', ...EOL, block: 0xa9b4, minHiddenShare: 0.05 },
  { name: 'end of retail, Holtburg 0xA9B3', ...EOL, block: 0xa9b3, minHiddenShare: 0.02 },
  { name: 'end of retail, Holtburg 0xAAB3 (tower)', ...EOL, block: 0xaab3, minHiddenShare: 0 },
  { name: 'end of retail, Cragstone 0xC6A9', ...EOL, block: 0xc6a9, minHiddenShare: 0.02 },
  // Classic Dereth: the same hillside plus the town portal bunkers.
  { name: 'Dark Majesty, Holtburg 0xA9B4 (bunkers)', ...DM, block: 0xa9b4, minHiddenShare: 0.05 },
  { name: 'AC1999, Holtburg 0xA9B4', ...AC99, block: 0xa9b4, minHiddenShare: 0.05 },
];

for (const c of REAL_CASES) {
  const portal = c.portal.find((p) => existsSync(resolve(REPO, p)));
  const cell = c.cell.find((p) => existsSync(resolve(REPO, p)));
  describe.skipIf(!portal || !cell)(`PERF.portal-view-narrowing two-sided sweep — ${c.name}`, () => {
    let rb: RealBlock;
    beforeAll(async () => { rb = await loadRealBlock(portal!, cell!, c.ac1999, c.block); }, 300_000);

    it('nothing a doorway shows is hidden, nothing extra draws, and oblique views hide cells', () => {
      const counts: RealCounts = {
        gates: 0, floodable: 0, looseCells: 0, multiGateCells: 0, poses: 0, narrowedFloods: 0, wholeFloods: 0,
        oldCells: 0, newCells: 0, rays: 0, missing: 0, surfaces: 0, surfaceMissing: 0, surfaceOutsideRect: 0, extra: 0, objectMissing: 0, examples: [],
      };
      sweepRealBlock(rb, counts);
      if (PRINT) process.stderr.write(`[narrowing] ${c.name}: ${JSON.stringify({ ...counts, examples: undefined })}\n  ${counts.examples.join('\n  ')}\n`);
      expect(counts.floodable).toBeGreaterThan(0);
      expect(counts.poses).toBeGreaterThan(100);
      expect(counts.rays).toBeGreaterThan(500);
      expect(counts.narrowedFloods).toBeGreaterThan(counts.poses / 4);
      expect(counts.examples).toEqual([]);
      expect(counts.missing).toBe(0);
      expect(counts.surfaceMissing).toBe(0);
      expect(counts.objectMissing).toBe(0);
      expect(counts.extra).toBe(0);
      expect(counts.newCells).toBeLessThanOrEqual(counts.oldCells);
      expect(1 - counts.newCells / counts.oldCells).toBeGreaterThanOrEqual(c.minHiddenShare);
    }, 900_000);
  });
}

// ── What the narrowed rule changes on screen: the whole picture, not only doorway rays ──────────
//
// The live check (2026-12-13) found cells the narrowing hid with a strip of them on screen. Ours
// draws a cell's polygons one-sided and never clips them to the portal view, so the old rule
// shows a cell's far walls wherever no shell polygon facing the viewer is in front: through a gap
// in the shell that is no portal (Arwic 0xC5A8 0x108, a sunken stair cell beside the door), over
// an eave, through a coarse degrade level. Retail draws a cell only in its portal views
// (PView::DrawCells @ 0x005a4840, one draw per view after CEnvCell::setup_view), so it shows none
// of that; the narrowed rule drops the cells no view reaches and with them those strips. That is
// a change of pixels from the old rule, reviewed and accepted (Jake, 2026-12-14): the switch ships on.
//
// This sweep rasterises the terrain, the portal punch, the shells and the old rule's cells from
// eyes 12-240 m round every building, and counts (pose, cell) pairs where a cell the narrowing
// hid owns a pixel ("leaks": the known difference) and cells drawn that the old rule did not
// ("extra": must be none).

const IMAGE_CASES: { name: string; block: number; distances: number[]; leakCells: number[] }[] = [
  { name: 'Arwic 0xC5A8', block: 0xc5a8, distances: [12, 30, 60, 100, 150, 240], leakCells: [0x108, 0x109] },
  { name: 'Shoushi 0xDB55', block: 0xdb55, distances: [30, 100, 150], leakCells: [] },
];

{
  const portal = EOL.portal.find((p) => existsSync(resolve(REPO, p)));
  const cell = EOL.cell.find((p) => existsSync(resolve(REPO, p)));
  describe.skipIf(!portal || !cell)('PERF.portal-view-narrowing whole-picture sweep (end of retail)', () => {
    let loader: SceneLoader;
    let raster: SoftRaster;
    beforeAll(async () => {
      loader = await openSceneLoader(resolve(REPO, portal!), resolve(REPO, cell!));
      raster = new SoftRaster(1568, 775);
    }, 300_000);

    for (const c of IMAGE_CASES) {
      it(`${c.name}: the narrowed rule draws nothing the old rule did not, and hides only cells no portal view reaches`, () => {
        const scene = loader.load(c.block);
        const counts = newImageSweepCounts();
        sweepScene(scene, raster, counts, c.distances);
        if (PRINT) process.stderr.write(`[narrowing image] ${c.name}: poses ${counts.poses} cells ${counts.oldCells} -> ${counts.newCells} extra ${counts.extra} leaks ${counts.leaks} cells ${[...counts.leakCells.keys()].map((n) => n.toString(16)).join(',')}\n`);
        expect(counts.poses).toBeGreaterThan(40);
        expect(counts.extra).toBe(0);
        expect(counts.newCells).toBeLessThan(counts.oldCells);
        // The known difference from the old rule: these cells show through the shell, not a portal.
        for (const id of c.leakCells) expect(counts.leakCells.has(id), `0x${id.toString(16)} shows where no portal view reaches`).toBe(true);
        if (c.leakCells.length === 0) expect(counts.leaks).toBe(0);
      }, 900_000);
    }

    it('the two live poses at Arwic, 226 m off: 0xC5A8 0x108 shows past the shell\'s coarsest degrade level and no portal view reaches it', () => {
      const scene = loader.load(0xc5a8, 9);
      const narrow = new PortalViewNarrowing();
      const seen = new Set<number>();
      for (const [eye, fwd] of [
        [[38064.75, 44.325, 32454.164], [-0.6773, -0.2873, -0.6773]],
        [[38065.555, 44.325, 32452.219], [-0.9578, -0.2873, 0]],
      ]) {
        const e = new THREE.Vector3(eye[0], eye[1], eye[2]);
        const counts = newImageSweepCounts();
        sweepPose(scene, liveCamera(e, e.clone().add(new THREE.Vector3(fwd[0], fwd[1], fwd[2]))), raster, narrow, counts, 'live pose');
        expect(counts.extra).toBe(0);
        for (const id of counts.leakCells.keys()) seen.add(id);
      }
      expect([...seen]).toContain(0x108);
    }, 300_000);
  });
}


// ── Lights: narrowing stops drawing, it does not put lights out ─────────────────────────────────
//
// The live check (2026-12-14) walked up to a Holtburg door: with the narrowing on, the building's
// front and the ground changed by up to 28,832 px. A lamp's PointLight hangs under its cell, and
// a server object's lights follow the object's visibility: three.js skips a light under a hidden
// node and DatLightBudget drops it from the lists, so hiding the cell put the lamp out for
// everything else it lit.

describe('PERF.portal-view-narrowing — lights are the old rule\'s', () => {
  const STREET: Vec3 = { x: -5, y: 1, z: 1.5 };
  const DOOR_MID: Vec3 = { x: 5, y: 1, z: 1.5 };
  const BEHIND: Vec3 = { x: 20, y: 1, z: 1.5 };

  /** The hand-built rooms as scene nodes, a lamp under the room round the corner (0x102). */
  function litRooms(): { block: SurfaceCellBlock<THREE.Object3D>; registry: Map<number, SurfaceCellBlock<THREE.Object3D>>; lamp: THREE.PointLight; root: THREE.Scene } {
    const { gate } = handBuilt();
    const root = new THREE.Scene();
    const meshes = new Map<number, THREE.Object3D>();
    for (const c of [0x100, 0x101, 0x102, 0x103]) {
      const g = new THREE.Group();
      g.visible = false;
      root.add(g);
      meshes.set(c, g);
    }
    const lamp = new THREE.PointLight(0xffffff, 1, 10);
    const sconce = new THREE.Group();
    sconce.add(lamp);
    meshes.get(0x102)!.add(sconce);
    const block: SurfaceCellBlock<THREE.Object3D> = { meshes, stabSet: new Set(meshes.keys()), gates: [gate] };
    for (const [c, m] of meshes) registerCellLights(block, c, m);
    return { block, registry: new Map([[BLOCK, block]]), lamp, root };
  }

  it('a cell holding a lamp is registered; one without is not', () => {
    const { block } = litRooms();
    expect([...block.lit!]).toEqual([0x102]);
  });

  it('the lamp in a room the doorway does not show stays collected: its cell draws whole, as under the old rule', () => {
    const { block, registry, lamp, root } = litRooms();
    const cam = cameraAt(STREET, DOOR_MID);
    const view = newView();
    // Without the lamp this pose hides 0x102 (the first hand-built test).
    const plain = handBuilt();
    runRule(plain.registry, cam, view, new PortalViewNarrowing());
    expect(plain.block.meshes.get(0x102)!.visible).toBe(false);

    runRule(registry, cam, view, new PortalViewNarrowing());
    expect(attachedAndVisible(lamp, root)).toBe(true);
    expect(block.meshes.get(0x102)!.visible).toBe(true);
    expect(surfaceCellView(registry, ((BLOCK << 16) | 0x102) >>> 0)).toBe(FULL_VIEW); // its objects are not view-tested either
    const narrowed = [...visibleCells(block)].sort();
    runRule(registry, cam, view, null);
    expect(attachedAndVisible(lamp, root)).toBe(true);
    expect([...visibleCells(block)].sort()).toEqual(narrowed); // here the lamp's room was the only one hidden
  });

  it('a closed gate keeps its lamp off under both rules', () => {
    const { block, registry, lamp, root } = litRooms();
    const view = newView();
    for (const narrow of [new PortalViewNarrowing(), null]) {
      runRule(registry, cameraAt(BEHIND, DOOR_MID), view, narrow); // from the doorway's closed side
      expect(block.meshes.get(0x102)!.visible).toBe(false);
      expect(attachedAndVisible(lamp, root)).toBe(false);
      expect(surfaceCellShown(registry, ((BLOCK << 16) | 0x102) >>> 0)).toBe(false);
    }
  });

  it('surfaceCellShown is the old rule\'s set while narrowing, and empty otherwise', () => {
    const { registry } = handBuilt();
    const view = newView();
    const id = (c: number) => ((BLOCK << 16) | c) >>> 0;
    runRule(registry, cameraAt(STREET, DOOR_MID), view, new PortalViewNarrowing());
    expect([0x100, 0x101, 0x102, 0x103].map((c) => surfaceCellShown(registry, id(c)))).toEqual([true, true, true, true]);
    runRule(registry, cameraAt(STREET, DOOR_MID), view, null);
    expect([0x100, 0x101, 0x102, 0x103].map((c) => surfaceCellShown(registry, id(c)))).toEqual([false, false, false, false]);
  });

  it('an object the narrowing alone keeps off screen is not drawn but keeps its lights; one in a cell the old rule hides loses them', () => {
    const scene = new THREE.Scene();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const som = new ServerObjectManager({} as any, {} as any, { add: () => {}, remove: () => {} } as any);
    const mk = (guid: number, cell: number): { o: ServerObject; carrier: ObjectLightCarrier } => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshBasicMaterial());
      scene.add(mesh);
      const carrier = new ObjectLightCarrier(mesh);
      scene.add(carrier);
      const o = { guid, mesh, physicsState: 0, objCellId: cell } as unknown as ServerObject;
      som.getAllObjects().set(guid, o);
      return { o, carrier };
    };
    const NARROWED = 0xa9b40101, VIEWED = 0xa9b40100, CLOSED = 0xa9b40102;
    const away = mk(1, NARROWED);   // its cell is narrowed away, the old rule draws it
    const aside = mk(2, VIEWED);    // its cell draws, it stands outside the view
    const dark = mk(3, CLOSED);     // behind a closed gate
    const seen = mk(4, VIEWED);
    seen.o.mesh!.position.set(5, 0, 0);
    const drawn = (c: number) => c === VIEWED;
    const shown = (c: number) => c !== CLOSED;
    const inView = (_c: number, x: number) => x > 1;
    som.updateInteriorVisibility(drawn, inView, shown);
    for (const k of [away, aside, dark, seen]) k.carrier.sync();
    expect([away, aside, dark, seen].map((k) => k.o.mesh!.visible)).toEqual([false, false, false, true]);
    expect([away, aside, dark, seen].map((k) => k.carrier.visible)).toEqual([true, true, false, true]);
    expect([away.o._culledByView, aside.o._culledByView, dark.o._culledByCell]).toEqual([true, true, true]);
    // The old rule at the same moment: every cell but the closed one draws, no view test.
    som.updateInteriorVisibility(shown);
    for (const k of [away, aside, dark, seen]) k.carrier.sync();
    expect([away, aside, dark, seen].map((k) => k.o.mesh!.visible)).toEqual([true, true, false, true]);
    expect([away, aside, dark, seen].map((k) => k.carrier.visible)).toEqual([true, true, false, true]);
    // A view-culled object that is also Hidden stays lit and undrawn; without the third argument the cell rule stands alone.
    som.updateInteriorVisibility(drawn);
    away.carrier.sync();
    expect(away.o._culledByCell).toBe(true);
    expect(away.carrier.visible).toBe(false);
  });
});

{
  const portal = EOL.portal.find((p) => existsSync(resolve(REPO, p)));
  const cell = EOL.cell.find((p) => existsSync(resolve(REPO, p)));
  describe.skipIf(!portal || !cell)('PERF.portal-view-narrowing — lights over the real-DAT poses (end of retail, Holtburg 0xA9B4)', () => {
    let loader: SceneLoader;
    beforeAll(async () => { loader = await openSceneLoader(resolve(REPO, portal!), resolve(REPO, cell!)); }, 300_000);

    it('at every pose three collects the same cell lights under the narrowed rule as under the old one', () => {
      const scene = loader.load(0xa9b4);
      expect(scene.block.lit?.size ?? 0).toBeGreaterThan(0);
      const counts = newImageSweepCounts();
      // No pixels needed: a raster of one pixel keeps the sweep to the two rules' cell sets.
      sweepScene(scene, new SoftRaster(1, 1), counts, [8, 12, 30, 60, 100, 150]);
      if (PRINT) process.stderr.write(`[narrowing lights] 0xA9B4: poses ${counts.poses} lit cells ${scene.block.lit!.size} lights ${counts.lights} differing ${counts.lightDiff} cells ${counts.oldCells} -> ${counts.newCells}\n`);
      expect(counts.poses).toBeGreaterThan(500);
      expect(counts.lights).toBeGreaterThan(0);
      expect(counts.lightDiff).toBe(0);
      expect(counts.extra).toBe(0);
      expect(counts.newCells).toBeLessThan(counts.oldCells);
    }, 900_000);
  });
}
