/**
 * The Veil night sky, step 3: the sky's turn about The Anchor, the REF -> three.js conversion, reading the
 * retail star dome's state from the sky-object group, and the two new GfxWorldEnv members.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { ANCHOR_AXIS, celestialAngle, celestialMatrix, refToThree, rotateRef } from '../packages/renderer/src/dreamweave/gfx/sky/rotation.js';
import { readDome } from '../packages/renderer/src/dreamweave/gfx/sky/dome.js';
import { REPLACED_GFX_IDS, T_REF, TURNS_PER_DAY } from '../packages/renderer/src/dreamweave/gfx/sky/constants.js';
import { altOf, azOf, dirAzAlt, dot } from '../packages/renderer/src/dreamweave/gfx/sky/skyMath.js';
import { createGfxWorldEnv, NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';

const close = (a: readonly number[], b: readonly number[], eps = 1e-12) => { for (let i = 0; i < 3; i++) expect(Math.abs(a[i] - b[i])).toBeLessThan(eps); };

describe('Veil rotation', () => {
  it('pins the decided constants: midnight reference, one turn a day', () => {
    expect(T_REF).toBe(0);
    expect(TURNS_PER_DAY).toBe(1);
    expect(REPLACED_GFX_IDS).toEqual([0x010015EF]);
  });

  it('is the identity at T_REF', () => {
    const m = celestialMatrix(T_REF);
    const id = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    for (let i = 0; i < 9; i++) expect(Math.abs(m[i] - id[i])).toBeLessThan(1e-15);
    const v = dirAzAlt(213, 37);
    close(rotateRef(v, T_REF), v, 1e-15);
  });

  it('keeps the pole fixed at every time', () => {
    for (const t of [0, 0.1, 0.25, 0.5, 0.77, 1]) close(rotateRef(ANCHOR_AXIS, t), ANCHOR_AXIS);
    close(ANCHOR_AXIS, dirAzAlt(0, 48), 1e-15);
  });

  it('has a period of one in-game day, and half a turn at half a day', () => {
    const v = dirAzAlt(77, 21);
    close(rotateRef(v, 1), v);
    close(rotateRef(v, 0.3), rotateRef(v, 1.3));
    // half a turn: the component off the axis flips
    const h = rotateRef(v, 0.5);
    const k = dot(ANCHOR_AXIS, v);
    close(h, [2 * k * ANCHOR_AXIS[0] - v[0], 2 * k * ANCHOR_AXIS[1] - v[1], 2 * k * ANCHOR_AXIS[2] - v[2]]);
    expect(celestialAngle(0.25)).toBeCloseTo(-Math.PI / 2, 12);
  });

  it('keeps unit length and angles to the axis', () => {
    const v = dirAzAlt(301, -12);
    for (const t of [0.07, 0.4, 0.93]) {
      const r = rotateRef(v, t);
      expect(Math.hypot(r[0], r[1], r[2])).toBeCloseTo(1, 12);
      expect(dot(r, ANCHOR_AXIS)).toBeCloseTo(dot(v, ANCHOR_AXIS), 12);
    }
  });

  it('matrix columns are the rotated basis vectors (row-major)', () => {
    const t = 0.37, m = celestialMatrix(t);
    const v = dirAzAlt(10, 70);
    const viaM = [0, 1, 2].map((r) => m[r * 3] * v[0] + m[r * 3 + 1] * v[1] + m[r * 3 + 2] * v[2]);
    close(viaM, rotateRef(v, t));
  });

  it('a star on the east horizon rises as time passes', () => {
    const v = dirAzAlt(90, 0);
    expect(altOf(rotateRef(v, 0.01))).toBeGreaterThan(0.5);
    expect(altOf(rotateRef(v, 0.01))).toBeGreaterThan(altOf(rotateRef(v, 0.005)));
  });

  it('a star on the south meridian moves toward the west (az 270)', () => {
    const v = dirAzAlt(180, 30);
    const r = rotateRef(v, 0.01);
    const az = azOf(r);
    expect(az).toBeGreaterThan(180);
    expect(az).toBeLessThan(270);
  });

  it('refToThree maps AC (x east, y north, z up) to three (x, z, y)', () => {
    close(refToThree(dirAzAlt(90, 0)), [1, 0, 0], 1e-15);
    close(refToThree(dirAzAlt(0, 0)), [0, 0, 1], 1e-15);
    close(refToThree([0, 0, 1]), [0, 1, 0], 1e-15);
    close(refToThree([1, 2, 3]), [1, 3, 2], 1e-15);
  });
});

function pivotWith(opts: { tagged?: boolean; gfxId?: number; opacity?: number; fog?: boolean; visible?: boolean; order?: number }): THREE.Group {
  const pivot = new THREE.Group();
  const inner = new THREE.Group();
  inner.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ opacity: opts.opacity ?? 1, fog: opts.fog ?? false, transparent: true })));
  pivot.add(inner);
  if (opts.tagged !== false) { pivot.userData.skyStaticOverlay = true; pivot.userData.skyGfxId = opts.gfxId ?? 0x010015EF; }
  pivot.visible = opts.visible ?? true;
  pivot.renderOrder = opts.order ?? -49;
  return pivot;
}
const groupOf = (...pivots: THREE.Object3D[]) => { const g = new THREE.Group(); for (const p of pivots) g.add(p); return g; };

describe('readDome', () => {
  it('reads a visible, opaque, unfogged dome', () => {
    const p = pivotWith({ order: -49 });
    const d = readDome(groupOf(pivotWith({ tagged: false }), p))!;
    expect(d.pivot).toBe(p);
    expect(d).toMatchObject({ visible: true, opacity: 1, renderOrder: -49, fogged: false });
  });
  it('reports a hidden dome (translucency 1)', () => {
    expect(readDome(groupOf(pivotWith({ visible: false })))!.visible).toBe(false);
  });
  it('reports partial opacity', () => {
    expect(readDome(groupOf(pivotWith({ opacity: 0.35 })))!.opacity).toBeCloseTo(0.35, 6);
  });
  it('reports fog', () => {
    expect(readDome(groupOf(pivotWith({ fog: true })))!.fogged).toBe(true);
  });
  it('ignores untagged pivots and pivots of other gfx objects', () => {
    expect(readDome(groupOf(pivotWith({ tagged: false })))).toBeNull();
    expect(readDome(groupOf(pivotWith({ gfxId: 0x010015EE })))).toBeNull();
    const p = pivotWith({}); p.userData.skyStaticOverlay = false;
    expect(readDome(groupOf(p))).toBeNull();
  });
  it('is null for a null, undefined or empty group', () => {
    expect(readDome(null)).toBeNull();
    expect(readDome(undefined)).toBeNull();
    expect(readDome(new THREE.Group())).toBeNull();
  });
});

describe('GfxWorldEnv sky members', () => {
  it('NULL_ENV has no sky group and reads noon', () => {
    expect(NULL_ENV.skyObjects()).toBeNull();
    expect(NULL_ENV.timeOfDay()).toBe(0.5);
  });
  it('createGfxWorldEnv forwards the skybox group and time of day', () => {
    const group = new THREE.Group();
    const skybox = { directionalLight: null, isSealedInterior: false, skyObjectsGroup: group as THREE.Object3D | null, currentTimeOfDay: 0.25 };
    const env = createGfxWorldEnv({
      skybox, setupModels: { loadSetupModel: () => null }, serverObjects: () => null, playerRoot: () => null, equipment: () => null,
    });
    expect(env.skyObjects()).toBe(group);
    expect(env.timeOfDay()).toBe(0.25);
    skybox.skyObjectsGroup = null; skybox.currentTimeOfDay = 0.75;
    expect(env.skyObjects()).toBeNull();
    expect(env.timeOfDay()).toBe(0.75);
  });
});
