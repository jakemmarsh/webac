/**
 * BUG.lod-double-draw-after-unhide — a part's translucency going back under
 * 1 (the UnHide after a login or a portal: CPhysicsPart::SetTranslucency
 * @ 0x0050e670 clears the part's no-draw bit) made every mesh of the part
 * visible, including the level-0 base meshes the degrade system had swapped
 * out for a lower level (CPhysicsPart draws only gfxobj[deg_level]): the
 * detailed and the low-detail body drew at once. The other way round, a
 * degrade swap back to level 0 showed the base meshes of a part still at
 * translucency 1.
 *
 * The two hides are separate: the part's no-draw bit and the level swap. A
 * base mesh draws only when neither hides it.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { DegradeLod, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { drawAllParts, setObjectTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';

const GFX = 0x01003769;
const L0 = 0x0100376d;
const L1 = 0x0100376e;
const chainOf = (level0: number): DegradeChain => ({
  infoId: 0x11000000,
  degrades: [
    { gfxObjId: level0, degradeMode: 1, minDist: 10, idealDist: 25, maxDist: 50 },
    { gfxObjId: L1, degradeMode: 1, minDist: 25, idealDist: 50, maxDist: 1e38 },
  ],
  levelIds: [level0, L1],
  sortCenter: new THREE.Vector3(),
});

function setup(level0 = GFX) {
  const lod = new DegradeLod(null);
  lod.setChain(GFX, chainOf(level0));
  const scene = new THREE.Scene();
  const obj = new THREE.Group();
  const part = new THREE.Group();
  part.name = 'part_0';
  const base = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial());
  base.name = 'base';
  part.add(base);
  obj.add(part);
  scene.add(obj);
  const build = (id: number) => {
    const g = new THREE.Group();
    const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial());
    m.name = `gfx_${id.toString(16)}`;
    g.add(m);
    return g;
  };
  lod.attachPart(part, GFX, build, obj);
  /** Move the object so the degrade system picks `level` (0: 5 m, 1: 100 m). */
  const toLevel = (level: 0 | 1) => {
    obj.position.set(level === 0 ? 5 : 100, 0, 0);
    scene.updateMatrixWorld(true);
    lod.updateParts(new THREE.Vector3());
    expect(part.userData.acDegrade.level).toBe(level);
  };
  return { lod, obj, part, toLevel };
}

/** The names of the meshes under `root` that would draw (every node from the mesh up to the root visible). */
function drawn(root: THREE.Object3D): string[] {
  const out: string[] = [];
  const walk = (n: THREE.Object3D): void => {
    if (!n.visible) return;
    if ((n as THREE.Mesh).isMesh) out.push(n.name);
    for (const c of n.children) walk(c);
  };
  walk(root);
  return out.sort();
}

const LOW = [`gfx_${L1.toString(16)}`];

describe('BUG.lod-double-draw-after-unhide', () => {
  it('UnHide of a part drawing a lower level shows that level alone', () => {
    const { obj, toLevel } = setup();
    toLevel(1);
    expect(drawn(obj)).toEqual(LOW);
    setObjectTranslucency(obj, 1);
    expect(drawn(obj)).toEqual([]);
    setObjectTranslucency(obj, 0);
    expect(drawn(obj)).toEqual(LOW);
  });

  it('a part hidden at level 0 and swapped to a lower level while hidden shows that level alone', () => {
    const { obj, toLevel } = setup();
    setObjectTranslucency(obj, 1);
    toLevel(1);
    expect(drawn(obj)).toEqual([]);
    setObjectTranslucency(obj, 0.5);
    expect(drawn(obj)).toEqual(LOW);
  });

  it('a swap back to level 0 does not draw a part still at translucency 1; UnHide then shows the base', () => {
    const { obj, toLevel } = setup();
    toLevel(1);
    setObjectTranslucency(obj, 1);
    toLevel(0);
    expect(drawn(obj)).toEqual([]);
    setObjectTranslucency(obj, 0);
    expect(drawn(obj)).toEqual(['base']);
  });

  it('nothing stays hidden: hide and UnHide at level 0, and a swap out and back', () => {
    const { obj, toLevel } = setup();
    setObjectTranslucency(obj, 1);
    expect(drawn(obj)).toEqual([]);
    setObjectTranslucency(obj, 0);
    expect(drawn(obj)).toEqual(['base']);
    toLevel(1);
    expect(drawn(obj)).toEqual(LOW);
    toLevel(0);
    expect(drawn(obj)).toEqual(['base']);
    // Hidden across a whole out-and-back swap.
    setObjectTranslucency(obj, 1);
    toLevel(1);
    toLevel(0);
    expect(drawn(obj)).toEqual([]);
    setObjectTranslucency(obj, 0);
    expect(drawn(obj)).toEqual(['base']);
  });

  it('a part whose level 0 is another GfxObj never shows its base meshes again', () => {
    const { obj, toLevel } = setup(L0);
    const level0 = [`gfx_${L0.toString(16)}`];
    expect(drawn(obj)).toEqual(level0);
    setObjectTranslucency(obj, 1);
    expect(drawn(obj)).toEqual([]);
    setObjectTranslucency(obj, 0);
    expect(drawn(obj)).toEqual(level0);
    toLevel(1);
    setObjectTranslucency(obj, 1);
    setObjectTranslucency(obj, 0);
    expect(drawn(obj)).toEqual(LOW);
  });

  // The paperdoll (gmPaperDollUI::RedressCreature @ 0x004a3bc0) and the examine figure
  // (CPhysicsObj::MorphToExistingObject @ 0x0050fab0) are fresh objects in a close-up viewport:
  // their parts draw gfxobj[0], whatever level the world object is at.
  describe('a whole-object copy (paperdoll, examine) draws level 0', () => {
    const visibleHolders = (root: THREE.Object3D): string[] => {
      const out: string[] = [];
      root.traverse((o) => { if (/^lod_\d+$/.test(o.name) && o.visible) out.push(o.name); });
      return out.sort();
    };
    const flags = (root: THREE.Object3D): string => {
      const out: string[] = [];
      root.traverse((o) => out.push(`${o.name}:${o.visible}:${JSON.stringify(o.userData)}`));
      return out.join('|');
    };

    for (const hidden of [false, true]) {
      it(`of a part swapped to a lower level${hidden ? ' and at translucency 1' : ''}: the base meshes alone, the world part untouched`, () => {
        const { obj, toLevel } = setup();
        toLevel(1);
        if (hidden) setObjectTranslucency(obj, 1);
        const before = flags(obj);
        const copy = obj.clone(true);
        drawAllParts(copy);
        expect(drawn(copy)).toEqual(['base']);
        expect(visibleHolders(copy)).toEqual([]);
        // The world part keeps its level and draws that level alone, now and after its next frame.
        expect(flags(obj)).toBe(before);
        expect(drawn(obj)).toEqual(hidden ? [] : LOW);
        toLevel(1);
        if (hidden) setObjectTranslucency(obj, 0);
        expect(drawn(obj)).toEqual(LOW);
        toLevel(0);
        expect(drawn(obj)).toEqual(['base']);
      });
    }

    it('of a part whose level 0 is another GfxObj: that GfxObj alone, never the base meshes', () => {
      const { obj, toLevel } = setup(L0);
      toLevel(1);
      setObjectTranslucency(obj, 1);
      const copy = obj.clone(true);
      drawAllParts(copy);
      expect(drawn(copy)).toEqual([`gfx_${L0.toString(16)}`]);
      expect(visibleHolders(copy)).toEqual(['lod_0']);
      expect(drawn(obj)).toEqual([]);
    });

    it('of a part at level 0: unchanged', () => {
      const { obj } = setup();
      const copy = obj.clone(true);
      drawAllParts(copy);
      expect(drawn(copy)).toEqual(['base']);
      const other = setup(L0);
      const copy2 = other.obj.clone(true);
      drawAllParts(copy2);
      expect(drawn(copy2)).toEqual([`gfx_${L0.toString(16)}`]);
    });
  });
});
