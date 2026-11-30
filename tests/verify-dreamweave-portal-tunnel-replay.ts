/**
 * DreamWeave perf: the recorded DAT source the worker-drawn tunnel builds
 * from (dreamweave/perf/RecordedDatSource.ts). The main thread records every
 * getFileData / hasFile answer one tunnel build gets; the worker replays
 * exactly those, and anything else is a loud MISS (answered absent, reported),
 * never a silent hole. Synthetic DATs here; the real tunnel build over real
 * DATs is tests/verify-dreamweave-portal-tunnel-dats.ts.
 */
import { describe, it, expect } from 'vitest';
import { DatDatabase, type DatResidentSource } from '../packages/dat-parser/src/DatDatabase.js';
import { RecordingDatSource, ReplayDatSource, describeMiss, type ReplayMiss } from '../packages/renderer/src/dreamweave/perf/RecordedDatSource.js';
import { TunnelWorkerCore } from '../packages/renderer/src/dreamweave/perf/PortalTunnelWorkerCore.js';
import type { WorkerToMain } from '../packages/renderer/src/dreamweave/perf/PortalTunnelProtocol.js';

const bytes = (...v: number[]): ArrayBuffer => new Uint8Array(v).buffer;

/** An in-memory DAT: these files exist; 0x0600DEAD exists but is not resident (get answers null). */
function memDat(files: Record<number, ArrayBuffer>): { db: DatDatabase; gets: number[] } {
  const gets: number[] = [];
  const src: DatResidentSource = {
    kind: 'resident',
    header: { blockSize: 0x400, dataSet: 1, dataSubset: 0, masterMapId: 0 },
    get: (id) => { gets.push(id); return files[id] ? files[id].slice(0) : null; },
    has: (id) => id in files || id === 0x0600dead,
    listIds: () => Object.keys(files).map(Number),
    count: Object.keys(files).length,
    sizeOf: (id) => files[id]?.byteLength ?? -1,
  };
  return { db: new DatDatabase(src), gets };
}

describe('RecordingDatSource / ReplayDatSource', () => {
  it('records exactly what was read (bytes, absent files, existence checks) and replays it', () => {
    const { db } = memDat({ 0x01000001: bytes(1, 2, 3), 0x06000002: bytes(9) });
    const rec = new RecordingDatSource(db);
    expect(new Uint8Array(rec.db.getFileData(0x01000001)!)).toEqual(new Uint8Array([1, 2, 3]));
    expect(rec.db.getFileData(0x0600dead)).toBeNull();
    expect(rec.db.hasFile(0x06000002)).toBe(true);
    expect(rec.db.hasFile(0x06000003)).toBe(false);
    const r = rec.recording();
    expect(r.files.map(([id, b]) => [id, b ? [...new Uint8Array(b)] : null])).toEqual([[0x01000001, [1, 2, 3]], [0x0600dead, null]]);
    expect(r.has).toEqual([[0x06000002, true], [0x06000003, false]]);
    expect(r.header).toEqual({ blockSize: 0x400, dataSet: 1, dataSubset: 0, masterMapId: 0 });

    // Through postMessage's structured clone, as the worker receives it.
    const misses: ReplayMiss[] = [];
    const rp = new ReplayDatSource(structuredClone(r), (m) => misses.push(m));
    expect(new Uint8Array(rp.db.getFileData(0x01000001)!)).toEqual(new Uint8Array([1, 2, 3]));
    expect(rp.db.getFileData(0x0600dead)).toBeNull(); // recorded as absent: not a miss
    expect(rp.db.hasFile(0x06000002)).toBe(true);
    expect(rp.db.hasFile(0x06000003)).toBe(false);
    expect(rp.db.hasFile(0x01000001)).toBe(true); // answered from a recorded read
    expect(misses).toEqual([]);
  });

  it('every unrecorded read is a miss: answered absent and reported, never served', () => {
    const { db } = memDat({ 0x01000001: bytes(1), 0x06000002: bytes(2) });
    const rec = new RecordingDatSource(db);
    rec.db.getFileData(0x01000001);
    const misses: ReplayMiss[] = [];
    const rp = new ReplayDatSource(rec.recording(), (m) => misses.push(m));
    expect(rp.db.getFileData(0x06000002)).toBeNull();
    expect(rp.db.hasFile(0x06000099)).toBe(false);
    expect(rp.db.listFileIds()).toEqual([]);
    expect(misses).toEqual([{ id: 0x06000002, op: 'get' }, { id: 0x06000099, op: 'has' }, { id: -1, op: 'list' }]);
    expect(rp.misses).toEqual(misses);
    expect(describeMiss(misses[0])).toBe('get 0x06000002');
  });

  it('records the bytes the DAT serves after its overlay (server patches, era translation)', () => {
    const { db } = memDat({ 0x01000001: bytes(1, 1) });
    db.setOverlay({
      get: (id, base) => (id === 0x01000001 ? bytes(7, 7, 7) : base(id)),
      has: (id, baseHas) => baseHas(id),
      extraIds: () => [],
    });
    const rec = new RecordingDatSource(db);
    rec.db.getFileData(0x01000001);
    const rp = new ReplayDatSource(rec.recording());
    expect([...new Uint8Array(rp.db.getFileData(0x01000001)!)]).toEqual([7, 7, 7]);
  });

  it('a recording is a copy: later changes to what the caller got do not reach the replay', () => {
    const { db } = memDat({ 0x01000001: bytes(1, 2) });
    const rec = new RecordingDatSource(db);
    const got = rec.db.getFileData(0x01000001)!;
    new Uint8Array(got)[0] = 99;
    const rp = new ReplayDatSource(rec.recording());
    const a = rp.db.getFileData(0x01000001)!;
    new Uint8Array(a)[1] = 42; // nor does a reader's change reach the next read
    expect([...new Uint8Array(rp.db.getFileData(0x01000001)!)]).toEqual([1, 2]);
  });

  it('a miss in the worker\'s build fails the worker (failed, never ready): the main thread falls back', () => {
    const out: WorkerToMain[] = [];
    const misses: ReplayMiss[] = [];
    let rendered = 0;
    const core = new TunnelWorkerCore({
      post: (m) => out.push(m), now: () => 0, timeOrigin: 0,
      requestFrame: () => 1, cancelFrame: () => {},
      applyRenderState: () => {}, applySampler: () => {}, setObjectAmbientScale: () => {},
      build: (_init, assets) => {
        const rp = new ReplayDatSource(assets.portal, (m) => misses.push(m));
        rp.db.getFileData(0x0600beef); // the build reads a file the recording lacks
        return {
          target: { clock: () => 0, startAnimation() {}, setGameFov() {}, setAmbientScale() {}, setView() {}, render() { rendered++; }, resize() {}, dispose() {} },
          misses: () => misses,
        };
      },
      clearToBlack: () => {}, close: () => {},
    });
    core.handle({ type: 'init', canvas: {} as OffscreenCanvas, mainTimeOrigin: 0, cssW: 1, cssH: 1, dpr: 1,
      state: {} as never });
    core.handle({ type: 'assets', assets: { portal: { header: { blockSize: 0, dataSet: 0, dataSubset: 0, masterMapId: 0 }, files: [], has: [] }, highRes: null } });
    expect(out).toEqual([{ type: 'failed', reason: 'asset miss: get 0x0600beef' }]);
    expect(rendered).toBe(0); // not even the warm draw
    core.handle({ type: 'begin', animStartMs: 0, gameFovDeg: undefined, ambientScaleAtMount: 1, cssW: 1, cssH: 1, clock: { kind: 'live' } });
    expect(core.drawing).toBe(false);
  });
});
