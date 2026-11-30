/**
 * DreamWeave perf (worker-drawn portal tunnel): record the DAT files one
 * tunnel build reads on the main thread, and replay exactly those in the
 * worker, so the worker builds the tunnel with the same code over the same
 * bytes instead of receiving three.js objects.
 *
 * Both sides are real DatDatabase instances over a DatResidentSource, so the
 * whole build chain (SetupModelRenderer -> ModelRenderer -> MaterialFactory ->
 * TextureManager) takes them unchanged. The recording wraps the source's
 * getFileData / hasFile, which already apply its overlay (server patches, era
 * translation), so the worker replays the bytes the main thread would draw.
 *
 * A replay answers only what was recorded. Anything else is a MISS: it answers
 * absent and is reported, so the worker can refuse to draw (and the main
 * thread falls back) instead of drawing a tunnel with a texture missing.
 */
import { DatDatabase, type DatResidentSource } from '@ac/dat-parser/DatDatabase.js';

/** The four header fields a resident DatDatabase exposes. */
export interface DatRecordingHeader {
  blockSize: number;
  dataSet: number;
  dataSubset: number;
  masterMapId: number;
}

/** What one build read from one DAT, as plain data (postable). */
export interface DatRecording {
  header: DatRecordingHeader;
  /** Every getFileData answer: [id, bytes], bytes null when the file was absent. */
  files: Array<[number, ArrayBuffer | null]>;
  /** Every hasFile answer: [id, exists]. */
  has: Array<[number, boolean]>;
}

const copy = (b: ArrayBuffer): ArrayBuffer => b.slice(0);

/** Wraps a DAT and records every file read and existence check made through `db`. */
export class RecordingDatSource {
  readonly db: DatDatabase;
  private readonly files = new Map<number, ArrayBuffer | null>();
  private readonly has = new Map<number, boolean>();
  private readonly header: DatRecordingHeader;

  constructor(private readonly src: DatDatabase) {
    this.header = { blockSize: src.blockSize, dataSet: src.dataSet, dataSubset: src.dataSubset, masterMapId: src.masterMapId };
    const source: DatResidentSource = {
      kind: 'resident',
      header: this.header,
      get: (id) => {
        const bytes = this.src.getFileData(id);
        this.files.set(id >>> 0, bytes ? copy(bytes) : null);
        return bytes;
      },
      has: (id) => {
        const v = this.src.hasFile(id);
        this.has.set(id >>> 0, v);
        return v;
      },
      listIds: (prefix) => this.src.listFileIds(prefix),
      get count() { return src.fileCount; },
      sizeOf: (id) => this.src.getFileEntry(id)?.fileSize ?? -1,
    };
    this.db = new DatDatabase(source);
  }

  /** The ids read so far (getFileData), in first-read order. */
  get readIds(): number[] { return [...this.files.keys()]; }

  /** The recording as plain data (copies of the bytes; safe to post or keep). */
  recording(): DatRecording {
    return {
      header: { ...this.header },
      files: [...this.files].map(([id, b]) => [id, b ? copy(b) : null]),
      has: [...this.has],
    };
  }
}

/** One replay miss: a read the recording cannot answer. */
export interface ReplayMiss { id: number; op: 'get' | 'has' | 'list' | 'size' }

/** Serves a recording as a DAT; every unrecorded read is a miss (reported, answered absent). */
export class ReplayDatSource {
  readonly db: DatDatabase;
  readonly misses: ReplayMiss[] = [];
  private readonly files: Map<number, ArrayBuffer | null>;
  private readonly has: Map<number, boolean>;

  constructor(rec: DatRecording, private readonly onMiss: (miss: ReplayMiss) => void = () => {}) {
    this.files = new Map(rec.files);
    this.has = new Map(rec.has);
    const miss = (m: ReplayMiss): void => { this.misses.push(m); this.onMiss(m); };
    const source: DatResidentSource = {
      kind: 'resident',
      header: { ...rec.header },
      get: (id) => {
        const k = id >>> 0;
        if (!this.files.has(k)) { miss({ id: k, op: 'get' }); return null; }
        const b = this.files.get(k)!;
        return b ? copy(b) : null;
      },
      has: (id) => {
        const k = id >>> 0;
        const v = this.has.get(k);
        if (v !== undefined) return v;
        if (this.files.has(k)) return this.files.get(k) !== null;
        miss({ id: k, op: 'has' });
        return false;
      },
      listIds: (prefix) => {
        // The tunnel build never lists a DAT; a listing could only be partial here.
        miss({ id: prefix ?? -1, op: 'list' });
        return [];
      },
      get count() { return 0; },
      sizeOf: (id) => {
        const b = this.files.get(id >>> 0);
        if (b === undefined) { miss({ id: id >>> 0, op: 'size' }); return -1; }
        return b ? b.byteLength : -1;
      },
    };
    this.db = new DatDatabase(source);
  }
}

/** A miss as text (logs and the worker's `failed` reason). */
export function describeMiss(m: ReplayMiss): string {
  return `${m.op} 0x${(m.id >>> 0).toString(16).padStart(8, '0')}`;
}
