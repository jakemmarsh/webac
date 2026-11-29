/**
 * DreamWeave character-creation preview set: the wire format, shared by the
 * build tool (tools/build-chargen-set.ts, which writes it) and the browser
 * client (which reads it). No Node-only APIs: SHA-256 is the pure-TS one from
 * the game-files module, gzip goes through the platform's DecompressionStream.
 *
 * The set hosts ONLY the portal.dat entries the character creator's paper doll
 * reads (see the doctrine in dreamweave-web#10). It is generated from the
 * player-independent pinned portal.dat, lives outside git, and is fetched on
 * demand. Layout, relative to a base URL the deployer chooses:
 *
 *   chargen/v1/pointer.json        no-cache; names the current set
 *   chargen/v1/p/<sha256>          one pack per heritage + sex (gzip of an ACPK)
 *   chargen/v1/o/<sha256>          one BIG file each, shared by every pack (gzip)
 *
 * Every name is the lower-case hex SHA-256 of the UNCOMPRESSED payload; every
 * stored object is gzip. The reader inflates and checks the hash before using a
 * byte (a mismatch is a ChargenSetError, never a silent use).
 *
 * A pack is an ACPK (the same container the streamed DAT set uses, parsed by
 * parsePack) holding, for one heritage + sex:
 *   - every file the id computation itself reads (CharGen, palette sets,
 *     clothing tables, setups, the chargen DidMapper), of any size;
 *   - every other reachable file whose gzip size is under SMALL_GZIP_LIMIT;
 *   - the INDEX, as UTF-8 JSON, under the reserved file id INDEX_FILE_ID.
 * The index maps file id -> { hash, size, big?, deps? } for every reachable
 * file of that heritage + sex, big ones included. A BIG file (gzip size at or
 * above SMALL_GZIP_LIMIT) is not in the pack: it is fetched from o/<hash>.
 * `deps` lists the BIG files that id's closure needs (itself excluded), so a
 * click's whole need is: for each root id the click reads, the root itself if
 * it is big, plus its deps - fetchable in one parallel batch (bigFilesNeeded).
 */
import { parsePack } from '@ac/dat-parser/streaming/DatSetFormat.js';
import { sha256Hex } from '../files/sha256.js';

export const CHARGEN_SET_VERSION = 1;
/** A file whose gzip (level 6) size is at or above this is a big file: stored once as o/<hash>. */
export const SMALL_GZIP_LIMIT = 4096;
/** Sanity ceiling on any size a pointer declares (the real packs are ~3 MB): bounds the inflate cap a hostile pointer could ask for. */
export const MAX_DECLARED_BYTES = 256 * 1024 * 1024;
/** ACPK file id carrying the pack's index JSON. Never a real DAT id. */
export const INDEX_FILE_ID = 0xffffffff;
/** The CharGen file every pack's ids are computed from. */
export const CHARGEN_FILE_ID = 0x0e000002;
/**
 * The DAT file types (id >>> 24) a chargen set may carry: exactly those the
 * pinned build reaches (every pack index dumped and checked). The build tool
 * refuses to write any other type and readPack refuses an index naming one, so
 * the set cannot grow into world data (Scene 0x12, Region 0x13, ...) unnoticed.
 */
export const CHARGEN_ALLOWED_TYPES: ReadonlySet<number> = new Set([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x08, 0x0e, 0x0f, 0x10, 0x11, 0x25, 0x32, 0x33]);
export const isAllowedChargenId = (id: number): boolean => CHARGEN_ALLOWED_TYPES.has((id >>> 24) & 0xff);

export class ChargenSetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChargenSetError';
  }
}

/** One heritage + sex's pack, as the pointer names it. */
export interface PointerPack {
  heritage: number;
  gender: number;
  /** sha256 of the uncompressed ACPK. */
  hash: string;
  /** Uncompressed ACPK bytes. */
  size: number;
  /** Stored (gzip) bytes. */
  stored: number;
}

export interface ChargenPointer {
  v: typeof CHARGEN_SET_VERSION;
  /** sha256 of this pointer's canonical JSON with `set` empty: changes whenever any pack changes. */
  set: string;
  /** DAT_PINS.portal.sha256 of the portal.dat the set was built from. */
  portal: string;
  /** sha256 of the CharGen file (0x0E000002) payload. */
  chargen: string;
  /** Sorted by heritage, then gender. */
  packs: PointerPack[];
}

export interface IndexEntry {
  /** sha256 of the file's uncompressed payload. */
  hash: string;
  /** Uncompressed payload bytes. */
  size: number;
  /** Present (true) when the file is big: not in the pack, fetched from o/<hash>. */
  big?: true;
  /** Ascending ids of the BIG files this file's closure needs (itself excluded). Absent when none. */
  deps?: number[];
}

export interface ChargenPackIndex {
  v: typeof CHARGEN_SET_VERSION;
  heritage: number;
  gender: number;
  /** Decimal file id -> entry. */
  files: Record<string, IndexEntry>;
}

// ── URLs ────────────────────────────────────────────────────────────────────

const HEX64 = /^[0-9a-f]{64}$/;
const withSlash = (base: string): string => (base === '' || base.endsWith('/') ? base : `${base}/`);
const checkHash = (hash: string): string => {
  if (!HEX64.test(hash)) throw new ChargenSetError(`bad hash "${hash}"`);
  return hash;
};
export const CHARGEN_SET_ROOT = `chargen/v${CHARGEN_SET_VERSION}`;
export const pointerPath = (): string => `${CHARGEN_SET_ROOT}/pointer.json`;
export const packPath = (hash: string): string => `${CHARGEN_SET_ROOT}/p/${checkHash(hash)}`;
export const objectPath = (hash: string): string => `${CHARGEN_SET_ROOT}/o/${checkHash(hash)}`;
export const pointerUrl = (base = ''): string => withSlash(base) + pointerPath();
export const packUrl = (hash: string, base = ''): string => withSlash(base) + packPath(hash);
export const objectUrl = (hash: string, base = ''): string => withSlash(base) + objectPath(hash);

// ── hash / gzip ─────────────────────────────────────────────────────────────

export const hashBytes = (bytes: Uint8Array): string => sha256Hex(bytes);

/** Throw unless sha256(bytes) is `hash` (and, when given, the length is `size`). */
export function verifyHash(bytes: Uint8Array, hash: string, size?: number, what = 'object'): void {
  if (size !== undefined && bytes.byteLength !== size) throw new ChargenSetError(`${what}: ${bytes.byteLength} bytes, expected ${size}`);
  const got = sha256Hex(bytes);
  if (got !== hash) throw new ChargenSetError(`${what}: hash ${got} does not match ${hash}`);
}

/**
 * Inflate gzip bytes with the platform's DecompressionStream. With `maxBytes`
 * the output is read as a stream and the read is cancelled, with a
 * ChargenSetError, the moment it passes the cap (a gzip bomb never inflates
 * fully). Callers pass the size the pointer / index declared. Called WITHOUT
 * maxBytes the output is uncapped: only for input the caller already trusts.
 */
export async function gunzip(stored: Uint8Array, maxBytes?: number): Promise<Uint8Array> {
  const ds = new DecompressionStream('gzip');
  const reader = new Blob([stored as BlobPart]).stream().pipeThrough(ds).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (maxBytes !== undefined && total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ChargenSetError(`inflated past the declared ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/** Inflate a stored object (output capped at `size` when given) and verify it against its content hash. */
export async function openObject(stored: Uint8Array, hash: string, size?: number, what = 'object'): Promise<Uint8Array> {
  let bytes: Uint8Array;
  try { bytes = await gunzip(stored, size); } catch (e) {
    if (e instanceof ChargenSetError) throw new ChargenSetError(`${what}: ${e.message}`);
    throw new ChargenSetError(`${what}: not valid gzip (${e instanceof Error ? e.message : String(e)})`);
  }
  verifyHash(bytes, hash, size, what);
  return bytes;
}

// ── pointer ─────────────────────────────────────────────────────────────────

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

/** The set id of a pointer: sha256 of its JSON with `set` empty. Deterministic. */
export function setIdOf(p: Omit<ChargenPointer, 'set'>): string {
  return sha256Hex(enc.encode(JSON.stringify({ v: p.v, set: '', portal: p.portal, chargen: p.chargen, packs: p.packs })));
}

/** Pointer JSON bytes (stable key order); `set` is filled in. */
export function writePointer(p: Omit<ChargenPointer, 'set' | 'v'>): { pointer: ChargenPointer; bytes: Uint8Array } {
  const packs = [...p.packs].sort((a, b) => a.heritage - b.heritage || a.gender - b.gender);
  const base = { v: CHARGEN_SET_VERSION, portal: p.portal, chargen: p.chargen, packs } as const;
  const pointer: ChargenPointer = { v: base.v, set: setIdOf(base), portal: base.portal, chargen: base.chargen, packs: base.packs };
  return { pointer, bytes: enc.encode(JSON.stringify(pointer) + '\n') };
}

export function parsePointer(bytes: Uint8Array): ChargenPointer {
  let j: ChargenPointer;
  try { j = JSON.parse(dec.decode(bytes)) as ChargenPointer; } catch { throw new ChargenSetError('pointer: not JSON'); }
  if (!j || j.v !== CHARGEN_SET_VERSION) throw new ChargenSetError(`pointer: unsupported version ${String(j?.v)}`);
  if (![j.set, j.portal, j.chargen].every((h) => typeof h === 'string' && HEX64.test(h))) throw new ChargenSetError('pointer: bad hash field');
  if (!Array.isArray(j.packs)) throw new ChargenSetError('pointer: no packs');
  for (const k of j.packs) {
    if (!Number.isInteger(k.heritage) || !Number.isInteger(k.gender) || !HEX64.test(k.hash) || !Number.isInteger(k.size) || !Number.isInteger(k.stored)) {
      throw new ChargenSetError('pointer: bad pack entry');
    }
    if (k.size < 0 || k.stored < 0 || k.size > MAX_DECLARED_BYTES || k.stored > MAX_DECLARED_BYTES) throw new ChargenSetError('pointer: declared size out of range');
  }
  const { set, ...rest } = j;
  if (setIdOf(rest) !== set) throw new ChargenSetError('pointer: set id does not match its content');
  return j;
}

export const packFor = (p: ChargenPointer, heritage: number, gender: number): PointerPack | undefined =>
  p.packs.find((k) => k.heritage === heritage && k.gender === gender);

// ── pack ────────────────────────────────────────────────────────────────────

/** An ACPK: "ACPK", u32 count, count x (u32 id, u32 offset, u32 size), then the payloads. Sorted by id. */
export function writeAcpk(files: ReadonlyArray<{ id: number; data: Uint8Array }>): Uint8Array {
  const sorted = [...files].sort((a, b) => a.id - b.id);
  for (let i = 1; i < sorted.length; i++) if (sorted[i].id === sorted[i - 1].id) throw new ChargenSetError(`pack: duplicate id ${sorted[i].id}`);
  const indexBytes = 8 + sorted.length * 12;
  const out = new Uint8Array(indexBytes + sorted.reduce((s, f) => s + f.data.length, 0));
  const dv = new DataView(out.buffer);
  out.set([0x41, 0x43, 0x50, 0x4b], 0);
  dv.setUint32(4, sorted.length, true);
  let off = 0;
  sorted.forEach((f, i) => {
    dv.setUint32(8 + i * 12, f.id >>> 0, true);
    dv.setUint32(12 + i * 12, off, true);
    dv.setUint32(16 + i * 12, f.data.length, true);
    out.set(f.data, indexBytes + off);
    off += f.data.length;
  });
  return out;
}

export function indexBytesOf(index: ChargenPackIndex): Uint8Array {
  // Stable: ids ascending (an integer-like key order), fields in a fixed order.
  const files: Record<string, IndexEntry> = {};
  for (const k of Object.keys(index.files).map(Number).sort((a, b) => a - b)) {
    const e = index.files[String(k)];
    const o: IndexEntry = { hash: e.hash, size: e.size };
    if (e.big) o.big = true;
    if (e.deps?.length) o.deps = [...e.deps].sort((a, b) => a - b);
    files[String(k)] = o;
  }
  return enc.encode(JSON.stringify({ v: index.v, heritage: index.heritage, gender: index.gender, files }));
}

/** The uncompressed pack bytes: the in-pack files plus the index under INDEX_FILE_ID. */
export function writePack(index: ChargenPackIndex, files: ReadonlyArray<{ id: number; data: Uint8Array }>): Uint8Array {
  return writeAcpk([...files, { id: INDEX_FILE_ID, data: indexBytesOf(index) }]);
}

export interface ChargenPack {
  index: ChargenPackIndex;
  /** id -> payload of every in-pack file (each verified against the index hash). */
  files: Map<number, Uint8Array>;
}

const DEC = /^\d+$/;

/** Ids of an ACPK in file order, read straight from its header (parsePack's Map would hide a duplicate). */
function acpkIds(bytes: Uint8Array): number[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = dv.getUint32(4, true);
  const ids: number[] = [];
  for (let i = 0; i < count; i++) ids.push(dv.getUint32(8 + i * 12, true));
  return ids;
}

/** Validate an index as untrusted input. */
function checkIndex(index: ChargenPackIndex): void {
  if (!index || index.v !== CHARGEN_SET_VERSION || typeof index.files !== 'object' || index.files === null || Array.isArray(index.files)) throw new ChargenSetError('pack: bad index');
  if (!Number.isInteger(index.heritage) || !Number.isInteger(index.gender)) throw new ChargenSetError('pack: bad index heritage / gender');
  const entries = Object.entries(index.files);
  for (const [k, e] of entries) {
    if (!DEC.test(k) || Number(k) > 0xfffffffe || String(Number(k)) !== k) throw new ChargenSetError(`pack: bad index key "${k}"`);
    if (!isAllowedChargenId(Number(k))) throw new ChargenSetError(`pack: index names 0x${Number(k).toString(16)}, a file type a chargen set never carries`);
    if (typeof e !== 'object' || e === null || typeof e.hash !== 'string' || !HEX64.test(e.hash)) throw new ChargenSetError(`pack: bad hash for ${k}`);
    if (!Number.isInteger(e.size) || e.size < 0) throw new ChargenSetError(`pack: bad size for ${k}`);
    if (e.big !== undefined && e.big !== true) throw new ChargenSetError(`pack: bad big flag for ${k}`);
    if (e.deps !== undefined) {
      if (!Array.isArray(e.deps) || e.deps.length === 0) throw new ChargenSetError(`pack: bad deps for ${k}`);
      let prev = -1;
      for (const d of e.deps) {
        if (!Number.isInteger(d) || d <= prev) throw new ChargenSetError(`pack: deps of ${k} are not a sorted list of ids`);
        prev = d;
        if (index.files[String(d)]?.big !== true) throw new ChargenSetError(`pack: dep ${d} of ${k} is not a big file in this index`);
      }
    }
  }
}

/** Parse an UNCOMPRESSED pack: split the index off, validate it, verify every payload against it. */
export function readPack(bytes: Uint8Array): ChargenPack {
  let parsed;
  try { parsed = parsePack(bytes); } catch (e) { throw new ChargenSetError(`pack: ${e instanceof Error ? e.message : String(e)}`); }
  const ids = acpkIds(bytes);
  if (new Set(ids).size !== ids.length) throw new ChargenSetError('pack: duplicate file id');
  const raw = parsed.files.get(INDEX_FILE_ID);
  if (!raw) throw new ChargenSetError('pack: no index');
  let index: ChargenPackIndex;
  try { index = JSON.parse(dec.decode(raw)) as ChargenPackIndex; } catch { throw new ChargenSetError('pack: index is not JSON'); }
  checkIndex(index);
  const files = new Map<number, Uint8Array>();
  for (const [id, data] of parsed.files) {
    if (id === INDEX_FILE_ID) continue;
    const e = index.files[String(id)];
    if (!e) throw new ChargenSetError(`pack: file 0x${id.toString(16)} is not in the index`);
    if (e.big) throw new ChargenSetError(`pack: big file 0x${id.toString(16)} must not be in a pack`);
    verifyHash(data, e.hash, e.size, `pack file 0x${id.toString(16)}`);
    files.set(id, data);
  }
  for (const [k, e] of Object.entries(index.files)) {
    if (!e.big && !files.has(Number(k))) throw new ChargenSetError(`pack: small file ${k} is indexed but missing`);
  }
  return { index, files };
}

/** Inflate a stored pack, verify it against its pointer entry, and read it. */
export async function openPack(stored: Uint8Array, entry: PointerPack): Promise<ChargenPack> {
  const bytes = await openObject(stored, entry.hash, entry.size, `pack ${entry.heritage}:${entry.gender}`); // output capped at the pointer's size
  const pack = readPack(bytes);
  if (pack.index.heritage !== entry.heritage || pack.index.gender !== entry.gender) throw new ChargenSetError('pack: index is for another heritage + sex');
  return pack;
}

/**
 * The big files a read of `roots` needs and `have` does not yet hold: each
 * root's own big file plus its deps, ascending, de-duplicated. A root the index
 * does not name is skipped (the file does not exist in the DAT).
 */
export function bigFilesNeeded(index: ChargenPackIndex, roots: Iterable<number>, have: ReadonlySet<number> = new Set()): number[] {
  const out = new Set<number>();
  for (const r of roots) {
    const e = index.files[String(r >>> 0)];
    if (!e) continue;
    if (e.big) out.add(r >>> 0);
    for (const d of e.deps ?? []) out.add(d);
  }
  return [...out].filter((id) => !have.has(id)).sort((a, b) => a - b);
}
