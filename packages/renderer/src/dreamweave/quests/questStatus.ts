/**
 * DreamWeave quest status feed, v1 wire (browser side, no UI).
 *
 * The contract is frozen in the ACE repo at Docs/WebClient/quest-status-v1.md:
 *  - C2S 0x44570003 QuestStatusSubscribe: u32 version, u32 flags (0);
 *  - S2C 0x44570004 QuestStatusUpdate: a 12-byte header, then `count` length-prefixed entries.
 * ClientConnection delivers every message it does not know as a generic 'message' event
 * ({ type: 'direct', opcode, payload } with the opcode consumed), so this module takes the payload only.
 *
 * The payload is untrusted: every failure is a typed result, never a throw. Pure: no DOM, no network, no clock.
 * Guids are UNSIGNED 32-bit everywhere (`>>> 0`).
 */

export const QUEST_STATUS_SUBSCRIBE = 0x44570003;
export const QUEST_STATUS_UPDATE = 0x44570004;
export const QUEST_STATUS_VERSION = 1;

const HEADER_BYTES = 12;
const MIN_ENTRY_BYTES = 6;
const MAX_ENTRIES = 1024;
const FLAG_FLIP = 1;
const FLAG_TEXT = 2;

export enum QuestStatus { None = 0, Available = 1, InProgress = 2, TurnIn = 3 }
export type QuestUpdateKind = 'snapshot' | 'delta' | 'disabled';

export interface QuestEntry {
  /** Unsigned 32-bit object guid. */
  guid: number;
  status: QuestStatus;
  /** Present only when the FLIP flag was set. */
  flip: { atUnix: number; status: QuestStatus } | null;
  /** Present only when the TEXT flag was set (both are then present, possibly empty). */
  title: string | null;
  hint: string | null;
}
export interface QuestStatusUpdate { version: 1; kind: QuestUpdateKind; serverNowUnix: number; entries: QuestEntry[] }

export type QuestStatusErrorReason = 'too_short' | 'version' | 'kind' | 'count' | 'truncated' | 'entry' | 'utf8';
export interface QuestStatusError { reason: QuestStatusErrorReason; detail: string }
export type QuestStatusParse = { ok: true; msg: QuestStatusUpdate } | { ok: false; error: QuestStatusError };

/** The C2S body (without the opcode): u32 version, u32 flags 0, little-endian. */
export function buildSubscribe(version = QUEST_STATUS_VERSION): Uint8Array {
  const b = new Uint8Array(8);
  const v = new DataView(b.buffer);
  v.setUint32(0, version >>> 0, true);
  v.setUint32(4, 0, true);
  return b;
}

const bad = (reason: QuestStatusErrorReason, detail: string): { ok: false; error: QuestStatusError } => ({ ok: false, error: { reason, detail } });
const toStatus = (n: number): QuestStatus => (n >= 1 && n <= 3 ? (n as QuestStatus) : QuestStatus.None);
const KINDS: QuestUpdateKind[] = ['snapshot', 'delta', 'disabled'];

/** Parses an S2C QuestStatusUpdate body (the bytes after the opcode). Never throws. */
export function parseQuestStatusUpdate(bytes: Uint8Array): QuestStatusParse {
  try {
    return parse(bytes);
  } catch (e) {
    return bad('entry', `unexpected: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function parse(bytes: Uint8Array): QuestStatusParse {
  if (!(bytes instanceof Uint8Array)) return bad('too_short', 'not a byte array');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The version is checked first whenever it is readable, so a future-version message that is shorter than
  // the v1 header still reports 'version' rather than 'too_short'.
  if (bytes.length >= 4) {
    const version = dv.getUint32(0, true);
    if (version !== QUEST_STATUS_VERSION) return bad('version', `unsupported version ${version}`);
  }
  if (bytes.length < HEADER_BYTES) return bad('too_short', `header needs ${HEADER_BYTES} bytes`);
  const kind = KINDS[dv.getUint8(4)];
  if (!kind) return bad('kind', `unknown kind ${dv.getUint8(4)}`);
  const count = dv.getUint16(6, true);
  const serverNowUnix = dv.getUint32(8, true);
  if (kind === 'disabled') return { ok: true, msg: { version: 1, kind, serverNowUnix, entries: [] } };
  if (count > MAX_ENTRIES) return bad('count', `count ${count} exceeds ${MAX_ENTRIES}`);

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const entries: QuestEntry[] = [];
  let pos = HEADER_BYTES;
  for (let i = 0; i < count; i++) {
    if (pos + 2 > bytes.length) return bad('truncated', `entry ${i}: missing length`);
    const len = dv.getUint16(pos, true);
    const start = pos + 2;
    const end = start + len;
    if (len < MIN_ENTRY_BYTES) return bad('entry', `entry ${i}: length ${len} below ${MIN_ENTRY_BYTES}`);
    if (end > bytes.length) return bad('truncated', `entry ${i}: needs ${len} bytes, ${bytes.length - start} remain`);
    const guid = dv.getUint32(start, true) >>> 0;
    const status = toStatus(dv.getUint8(start + 4));
    const flags = dv.getUint8(start + 5);
    let p = start + 6;
    let flip: QuestEntry['flip'] = null;
    let title: string | null = null;
    let hint: string | null = null;
    if (flags & FLAG_FLIP) {
      if (p + 5 > end) return bad('entry', `entry ${i}: FLIP fields exceed entry`);
      flip = { atUnix: dv.getUint32(p, true), status: toStatus(dv.getUint8(p + 4)) };
      p += 5;
    }
    if (flags & FLAG_TEXT) {
      const strs: string[] = [];
      for (let s = 0; s < 2; s++) {
        if (p + 2 > end) return bad('entry', `entry ${i}: TEXT length exceeds entry`);
        const n = dv.getUint16(p, true);
        p += 2;
        if (p + n > end) return bad('entry', `entry ${i}: TEXT string exceeds entry`);
        try {
          strs.push(decoder.decode(bytes.subarray(p, p + n)));
        } catch {
          return bad('utf8', `entry ${i}: invalid UTF-8`);
        }
        p += n;
      }
      [title, hint] = strs;
    }
    entries.push({ guid, status, flip, title, hint });
    pos = end; // skips any unknown trailing bytes inside the entry
  }
  return { ok: true, msg: { version: 1, kind, serverNowUnix, entries } };
}
