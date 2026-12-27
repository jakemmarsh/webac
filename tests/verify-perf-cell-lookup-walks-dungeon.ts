/**
 * PERF.cell-lookup-walks-dungeon — findCellContaining asked for a point no cell holds walked every portal-joined
 * cell of the dungeon first (40 % of the page's busy time on a local walk through 0x03A1, 2026-12-27). It now reads
 * the cells that hold the point from the grid and walks the portals only to choose between several. The answer must
 * stay the portal walk's own (`spatialIndex: false`), overlapping cells included.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; };
}

describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('findCellContaining: grid answer === portal walk', () => {
  type Built = { indexed: DungeonCollision; linear: DungeonCollision; ids: number[]; centres: { x: number; y: number; z: number }[] };
  let build: (block: number) => Built;
  beforeAll(async () => {
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { LandblockInfo } = await import('../packages/dat-parser/src/file-types/LandblockInfo.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const portalDb = openDat(DAT_PATHS.portal), cellDb = openDat(DAT_PATHS.cell);
    const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const mr = new ModelRenderer(portalDb, mf);
    const ecr = new EnvCellRenderer(portalDb, cellDb, mf, new SetupModelRenderer(portalDb, mr), mr);
    build = (block) => {
      const out: Built = { indexed: new DungeonCollision(), linear: new DungeonCollision({ spatialIndex: false }), ids: [], centres: [] };
      const info = new LandblockInfo(new DatReader(cellDb.getFileData(((block << 16) | 0xfffe) >>> 0)!));
      for (let i = 0; i < info.numCells; i++) {
        const id = ((block << 16) | (0x100 + i)) >>> 0;
        const cd = ecr.getCellCollisionData(id);
        if (!cd) continue;
        for (const dc of [out.indexed, out.linear]) dc.addCell(id, cd.cellStruct, cd.position, cd.outsidePortalPolygonIds, cd.neighborCellIds);
        out.ids.push(id);
        const o = cd.position.origin;
        out.centres.push({ x: (block >>> 8) * 192 + o.x, y: (block & 0xff) * 192 + o.y, z: o.z });
      }
      return out;
    };
  }, 60_000);

  // 0x03A1: a 400-room dungeon; 0xC4B5 and 0xCE94: rooms that overlap with no portal path between them.
  for (const block of [0x03a1, 0xc4b5, 0xce94]) {
    it(`0x${block.toString(16).padStart(4, '0')}: the same cell for any point and any preferred cell`, () => {
      const { indexed, linear, ids, centres } = build(block);
      const r = rng(block);
      let found = 0, none = 0, depends = 0;
      for (let i = 0; i < 4000; i++) {
        const c = centres[Math.floor(r() * centres.length)];
        const x = c.x + (r() - 0.5) * 16, y = c.y + (r() - 0.5) * 16, z = c.z + (r() - 0.4) * 12;
        const answers = new Set<number>();
        for (const from of [0, ids[Math.floor(r() * ids.length)], ids[Math.floor(r() * ids.length)]]) {
          const want = linear.findCellContaining(x, y, z, from);
          expect(indexed.findCellContaining(x, y, z, from)).toBe(want);
          answers.add(want);
          if (want) found++; else none++;
        }
        if (answers.size > 1) depends++;
      }
      expect(found).toBeGreaterThan(200);
      expect(none).toBeGreaterThan(200);
      // The overlapping rooms really were met: which one answers hangs on the preferred cell.
      if (block !== 0x03a1) expect(depends).toBeGreaterThan(0);
    }, 60_000);
  }

  it('a point in no cell does not visit the dungeon', () => {
    const { indexed, linear, ids, centres } = build(0x03a1);
    const gets = (dc: DungeonCollision): number => {
      const cells = (dc as unknown as { envCells: Map<number, unknown> }).envCells;
      const real = cells.get.bind(cells);
      let n = 0;
      cells.get = (id: number) => { n++; return real(id); };
      expect(dc.findCellContaining(centres[0].x, centres[0].y, 500, ids[0])).toBe(0);
      cells.get = real;
      return n;
    };
    expect(gets(linear)).toBeGreaterThan(200);
    expect(gets(indexed)).toBeLessThan(40);
  }, 60_000);
});
