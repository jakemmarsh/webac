/**
 * Enhanced water: the contract every water track builds against (dreamweave/gfx/water/contract.ts; plan
 * docs/superpowers/plans/2026-12-02-enhanced-water.md, sections 3.1, 3.2, 3.3 and 6). Pins waterLevel()'s implication,
 * the presets' water levels and what a shed does to them, the cache suffix format, the role assignment and the field
 * encoding helpers.
 */
import { describe, expect, it } from 'vitest';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { createGfxSettings, presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import {
  camVertex, decodeShore, encodeFlow, encodeShore, FIELD_STILL, fieldSize, fieldTexelIndex, fieldUv, isWaterType,
  WATER_CACHE_PREFIX, WATER_MATERIAL_UNIFORMS, WATER_ROLE, WATER_UNIFORMS, waterCacheSuffix, waterLevel, waterRoleOf,
  waterUniformDecl,
} from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import { isWaterTerrainType } from '@ac/shared';

const fx = (on: Partial<GfxEffects>): GfxEffects => ({ ...NO_EFFECTS, ...on });

describe('water contract: waterLevel', () => {
  it('is 0 to 3 with implication: a higher flag alone gives its level', () => {
    expect(waterLevel(NO_EFFECTS)).toBe(0);
    expect(waterLevel(fx({ water: true }))).toBe(1);
    expect(waterLevel(fx({ waterdetail: true }))).toBe(2);
    expect(waterLevel(fx({ watermirror: true }))).toBe(3);
    expect(waterLevel(fx({ water: true, waterdetail: true }))).toBe(2);
    expect(waterLevel(fx({ water: true, watermirror: true }))).toBe(3);
    expect(waterLevel(fx({ waterdetail: true, watermirror: true }))).toBe(3);
    expect(waterLevel(fx({ water: true, waterdetail: true, watermirror: true }))).toBe(3);
  });

  it('the presets are Classic 0, Low 1, Medium 2, High 3', () => {
    expect(['classic', 'low', 'medium', 'high'].map((p) => waterLevel(presetEffects(p as 'classic')))).toEqual([0, 1, 2, 3]);
  });

  it('a shed lowers the ACTIVE level and leaves the COMPILED one: High chosen, shed to Medium then Low', () => {
    const c = createGfxSettings({ storage: null });
    c.setPreset('high', { persist: false });
    const levels = () => [waterLevel(c.get().chosenEffects), waterLevel(c.get().effects)];
    expect(levels()).toEqual([3, 3]);
    expect(c.shed()).toBe(true);
    expect(levels()).toEqual([3, 2]);
    expect(c.shed()).toBe(true);
    expect(levels()).toEqual([3, 1]);
    expect(c.shed()).toBe(false); // the floor is Low: water stays on
    expect(c.restore()).toBe(true);
    expect(levels()).toEqual([3, 2]);
  });
});

describe('water contract: the cache suffix and defines', () => {
  it('is |dwWater:<role><tier><r?>', () => {
    expect(WATER_CACHE_PREFIX).toBe('|dwWater:');
    expect(waterCacheSuffix(1, 1, false)).toBe('|dwWater:11');
    expect(waterCacheSuffix(1, 3, true)).toBe('|dwWater:13r');
    expect(waterCacheSuffix(2, 2, true)).toBe('|dwWater:22r');
    expect(waterCacheSuffix(3, 2, false)).toBe('|dwWater:32');
  });

  it('every (role, tier, running) gives a distinct suffix: 18 in all', () => {
    const all = new Set<string>();
    for (const role of [1, 2, 3] as const) for (const tier of [1, 2, 3] as const) for (const r of [false, true]) all.add(waterCacheSuffix(role, tier, r));
    expect(all.size).toBe(18);
  });
});

describe('water contract: roles', () => {
  it('water types are exactly WaterMap\'s (0x10-0x14)', () => {
    for (let t = 0; t < 32; t++) expect(isWaterType(t)).toBe(isWaterTerrainType(t));
  });

  it('water bases are 1, water overlays 2 (fine and coarse), fine land overlays 3, everything else 0', () => {
    expect(WATER_ROLE).toEqual({ none: 0, waterBase: 1, waterOverlay: 2, landOverlay: 3 });
    const r = (terrainType: number, role: 'base' | 'blend', coarse: boolean) => waterRoleOf({ terrainType, role, coarse });
    for (const t of [0x10, 0x11, 0x14]) {
      expect([r(t, 'base', false), r(t, 'base', true), r(t, 'blend', false), r(t, 'blend', true)]).toEqual([1, 1, 2, 2]);
    }
    for (const t of [0x00, 0x01, 0x0f, 0x15]) {
      expect([r(t, 'base', false), r(t, 'base', true), r(t, 'blend', false), r(t, 'blend', true)]).toEqual([0, 0, 3, 0]);
    }
  });
});

describe('water contract: uniforms', () => {
  it('every name starts with dwWa and has a GLSL type; dwWaTint and dwWaFoam are the per-material ones', () => {
    for (const [name, type] of Object.entries(WATER_UNIFORMS)) {
      expect(name.startsWith('dwWa')).toBe(true);
      expect(['float', 'vec2', 'vec3', 'vec4', 'mat4', 'sampler2D']).toContain(type);
    }
    expect(Object.keys(WATER_UNIFORMS)).toHaveLength(19);
    expect(WATER_MATERIAL_UNIFORMS).toEqual(['dwWaTint', 'dwWaFoam']);
    expect(waterUniformDecl('dwWaFieldXf')).toBe('uniform vec4 dwWaFieldXf;');
    expect(waterUniformDecl('dwWaMirrorMat')).toBe('uniform mat4 dwWaMirrorMat;');
  });
});

describe('water contract: the field encoding', () => {
  it('N = 8 * (2R + 3): R = 25 gives 424', () => {
    expect([fieldSize(1), fieldSize(5), fieldSize(25)]).toEqual([40, 104, 424]);
  });

  it('texel index wraps toroidally, negatives included, rows along +Z', () => {
    const n = 40;
    expect(fieldTexelIndex(0, 0, n)).toBe(0);
    expect(fieldTexelIndex(1, 0, n)).toBe(1);
    expect(fieldTexelIndex(0, 1, n)).toBe(n);
    expect(fieldTexelIndex(n + 3, 2 * n + 5, n)).toBe(fieldTexelIndex(3, 5, n));
    expect(fieldTexelIndex(-1, -1, n)).toBe((n - 1) * n + (n - 1));
  });

  it('camVertex is world / 24 mod N, so a whole-N shift of the camera gives the same value', () => {
    const n = 424;
    const [x, z] = camVertex(32 * 1024 + 12, 21 * 1024 + 6, n);
    expect(x).toBeCloseTo(((32 * 1024 + 12) / 24) % n, 9);
    expect(z).toBeCloseTo(((21 * 1024 + 6) / 24) % n, 9);
    const [x2, z2] = camVertex(32 * 1024 + 12 + n * 24, 21 * 1024 + 6 - 2 * n * 24, n);
    expect(x2).toBeCloseTo(x, 9);
    expect(z2).toBeCloseTo(z, 9);
  });

  it('fieldUv: a fragment on vertex i samples the vertex texel centre (i + 0.5) / N and the cell texel i / N', () => {
    const n = 40;
    // Camera exactly on vertex (3, 7); the fragment 48 m east and 24 m north of it is on vertex (5, 8).
    const xf: [number, number, number, number] = [3, 7, 1 / n, 0.5];
    const uv = fieldUv(xf, 48, 24);
    expect(uv.vertex[0]).toBeCloseTo(5.5 / n, 12);
    expect(uv.vertex[1]).toBeCloseTo(8.5 / n, 12);
    expect(uv.cell[0]).toBeCloseTo(5 / n, 12);
    expect(uv.cell[1]).toBeCloseTo(8 / n, 12);
  });

  it('shore distance: G encodes 0..96 m as 0..255, capped', () => {
    expect([encodeShore(0), encodeShore(48), encodeShore(96), encodeShore(500), encodeShore(-3)]).toEqual([0, 128, 255, 255, 0]);
    expect(decodeShore(255)).toBe(96);
  });

  it('flow: (0.5, 0.5) is still; the axis points toward the nearest still water, scaled by speed', () => {
    expect(encodeFlow(1, 0, 0)).toEqual([FIELD_STILL, FIELD_STILL]);
    expect(FIELD_STILL).toBe(128);
    expect(encodeFlow(1, 0, 1)).toEqual([255, 128]);
    expect(encodeFlow(0, -1, 1)).toEqual([128, 0]);
    expect(encodeFlow(-1, 0, 0.5)).toEqual([64, 128]);
  });
});
