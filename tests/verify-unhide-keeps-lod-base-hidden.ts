/**
 * A part whose degrades[0] names another GfxObj draws that level, never its
 * base meshes (DegradeLod.attachPart hides them). Hiding the part
 * (translucency 1, a player's login Hidden state) and showing it again must
 * give back only what was drawn: the base meshes used to be marked undrawn
 * with everything else and came back visible on top of the detailed level,
 * so web characters drew the boxy low-poly body over the retail mesh (and
 * the paperdoll, drawAllParts, did the same).
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { DegradeLod, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { drawAllParts, setObjectTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { DAT_ARRIVAL_COALESCE_MS, noteDatMiss, noteDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';

const BASE = 0x010004b9; // Aluvian female chest (Smock), base GfxObj
const DETAIL = 0x01001797; // its degrades[0]: what retail draws up close
const FAR = 0x01000b0b;
const chain: DegradeChain = {
  infoId: 0x110007a0,
  degrades: [
    { gfxObjId: DETAIL, degradeMode: 1, minDist: 0, idealDist: 8, maxDist: 8 },
    { gfxObjId: FAR, degradeMode: 1, minDist: 3, idealDist: 18, maxDist: 18 },
  ],
  levelIds: [DETAIL, FAR],
  sortCenter: new THREE.Vector3(),
};

/** One fresh mesh per level build, named after the level's GfxObj. */
function levelMesh(id: number): THREE.Group {
  const g = new THREE.Group();
  const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial());
  m.name = id === DETAIL ? 'detail' : 'far';
  g.add(m);
  return g;
}

function setup(opts: { player?: boolean; build?: (id: number) => THREE.Object3D | null } = {}) {
  const lod = new DegradeLod(null);
  lod.setChain(BASE, chain);
  const scene = new THREE.Scene();
  const obj = new THREE.Group();
  if (opts.player ?? true) obj.userData[DegradeLod.NO_DEGRADE_KEY] = true; // the player's own model
  const part = new THREE.Group();
  part.name = 'part_9';
  const baseMesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial());
  baseMesh.name = 'base';
  part.add(baseMesh);
  obj.add(part);
  scene.add(obj);
  expect(lod.attachPart(part, BASE, opts.build ?? levelMesh, obj)).toBe(true);
  const tick = () => { scene.updateMatrixWorld(true); lod.updateParts(new THREE.Vector3(0, 0, 3), scene); };
  return { lod, scene, obj, part, tick };
}

/** Names of the meshes that actually draw (every ancestor up to the root visible). */
function drawn(root: THREE.Object3D): string[] {
  const out: string[] = [];
  root.traverse((o) => {
    if (!(o as THREE.Mesh).isMesh) return;
    for (let n: THREE.Object3D | null = o; n && n !== root; n = n.parent) if (!n.visible) return;
    out.push(o.name);
  });
  return out.sort();
}

describe('un-hiding a part keeps the base meshes DegradeLod swapped out', () => {
  it('draws only the detailed level before, during and after a hide', () => {
    const { obj, part, tick } = setup();
    tick();
    expect(drawn(part)).toEqual(['detail']);
    setObjectTranslucency(obj, 1);
    tick();
    expect(drawn(part)).toEqual([]);
    setObjectTranslucency(obj, 0);
    tick();
    expect(drawn(part)).toEqual(['detail']);
  });

  it('a second hide while hidden still restores only the detailed level', () => {
    const { obj, part, tick } = setup();
    setObjectTranslucency(obj, 1);
    setObjectTranslucency(obj, 1);
    setObjectTranslucency(obj, 0);
    tick();
    expect(drawn(part)).toEqual(['detail']);
  });

  it('a level switch while hidden un-hides to the new level only', () => {
    const { lod, obj, part, tick } = setup({ player: false });
    tick();
    expect(drawn(part)).toEqual(['detail']);
    setObjectTranslucency(obj, 1);
    lod.forceLevel = 1;
    tick();
    expect(drawn(part)).toEqual([]);
    setObjectTranslucency(obj, 0);
    tick();
    expect(drawn(part)).toEqual(['far']);
  });

  it('a detailed level whose file arrives while hidden stays undrawn until un-hide', async () => {
    let resident = false;
    const build = (id: number) => {
      if (!resident) { noteDatMiss(); return null; }
      return levelMesh(id);
    };
    const { obj, part, tick } = setup({ build });
    tick();
    expect(drawn(part)).toEqual([]);
    setObjectTranslucency(obj, 1);
    resident = true;
    noteDatMissResolved();
    await new Promise((r) => setTimeout(r, DAT_ARRIVAL_COALESCE_MS * 3));
    tick();
    expect(drawn(part)).toEqual([]);
    setObjectTranslucency(obj, 0);
    tick();
    expect(drawn(part)).toEqual(['detail']);
  });

  it('the paperdoll copy of a hidden figure (drawAllParts) draws the detailed level only', () => {
    const { obj, tick } = setup();
    tick();
    setObjectTranslucency(obj, 1);
    tick();
    const copy = obj.clone(true);
    drawAllParts(copy);
    expect(drawn(copy)).toEqual(['detail']);
  });
});
