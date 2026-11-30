/**
 * DreamWeave quest status feed v1: wire parser and store.
 * Golden bytes come from tests/fixtures/dreamweave-quest-status-v1-golden.hex (copied from the ACE contract doc).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  QUEST_STATUS_SUBSCRIBE, QUEST_STATUS_UPDATE, QuestStatus, buildSubscribe, parseQuestStatusUpdate,
  type QuestStatusUpdate,
} from '../packages/renderer/src/dreamweave/quests/questStatus.js';
import { QuestStatusStore } from '../packages/renderer/src/dreamweave/quests/questStatusStore.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-quest-status-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) GOLDEN[m[1]] = fromHex(m[2]);
}
const NOW = 1795000000;

const ok = (b: Uint8Array): QuestStatusUpdate => {
  const r = parseQuestStatusUpdate(b);
  if (!r.ok) throw new Error(`${r.error.reason}: ${r.error.detail}`);
  return r.msg;
};
/** Builds a message from raw entries: [guid, status, flags, ...extra bytes]. */
const u32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const header = (kind: number, count: number, now = NOW): number[] => [1, 0, 0, 0, kind, 0, count & 255, count >> 8, ...u32(now)];
const entry = (guid: number, status: number, flags = 0, extra: number[] = [], trailing: number[] = []): number[] => {
  const body = [...u32(guid), status, flags, ...extra, ...trailing];
  return [body.length & 255, body.length >> 8, ...body];
};

describe('quest status v1: constants and subscribe', () => {
  it('opcodes and the subscribe body', () => {
    expect(QUEST_STATUS_SUBSCRIBE).toBe(0x44570003);
    expect(QUEST_STATUS_UPDATE).toBe(0x44570004);
    expect(Array.from(buildSubscribe())).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(Array.from(buildSubscribe(7))).toEqual([7, 0, 0, 0, 0, 0, 0, 0]);
  });
});

describe('quest status v1: golden parse', () => {
  it('snapshot: every field of the three entries', () => {
    const m = ok(GOLDEN.snapshot);
    expect(m).toMatchObject({ version: 1, kind: 'snapshot', serverNowUnix: NOW });
    expect(m.entries).toEqual([
      { guid: 0x50000001, status: QuestStatus.Available, flip: null, title: null, hint: null },
      { guid: 0x50000002, status: QuestStatus.InProgress, flip: { atUnix: NOW + 600, status: QuestStatus.TurnIn }, title: null, hint: null },
      {
        guid: 0x50000003, status: QuestStatus.TurnIn, flip: { atUnix: NOW + 3600, status: QuestStatus.Available },
        title: 'Séance Keeper', hint: 'Bring 10 Obsidian Hearts',
      },
    ]);
  });
  it('delta removes 0x50000002 (status None)', () => {
    const m = ok(GOLDEN.delta);
    expect(m).toMatchObject({ kind: 'delta', serverNowUnix: NOW });
    expect(m.entries).toEqual([{ guid: 0x50000002, status: QuestStatus.None, flip: null, title: null, hint: null }]);
  });
  it('disabled has no entries', () => {
    expect(ok(GOLDEN.disabled)).toEqual({ version: 1, kind: 'disabled', serverNowUnix: NOW, entries: [] });
  });
});

describe('quest status v1: parser edge cases', () => {
  it('skips unknown trailing bytes inside an entry', () => {
    const m = ok(Uint8Array.from([...header(0, 2), ...entry(10, 1, 0, [], [9, 9, 9]), ...entry(11, 3)]));
    expect(m.entries.map((e) => [e.guid, e.status])).toEqual([[10, 1], [11, 3]]);
  });
  it('skips trailing bytes after a FLIP+TEXT entry too', () => {
    const text = [1, 0, 0x41, 0, 0];
    const m = ok(Uint8Array.from([...header(0, 2), ...entry(10, 2, 3, [...u32(5), 3, ...text], [7, 7]), ...entry(11, 1)]));
    expect(m.entries[0]).toMatchObject({ guid: 10, flip: { atUnix: 5, status: 3 }, title: 'A', hint: '' });
    expect(m.entries[1].guid).toBe(11);
  });
  it('unknown status reads as None', () => {
    expect(ok(Uint8Array.from([...header(0, 1), ...entry(10, 200)])).entries[0].status).toBe(QuestStatus.None);
    const flipUnknown = ok(Uint8Array.from([...header(0, 1), ...entry(10, 1, 1, [...u32(5), 99])])).entries[0];
    expect(flipUnknown.flip).toEqual({ atUnix: 5, status: QuestStatus.None });
  });
  it('guid 0x80000000 stays unsigned', () => {
    const m = ok(Uint8Array.from([...header(0, 3), ...entry(0x7fffffff, 1), ...entry(0x80000000, 2), ...entry(0xffffffff, 3)]));
    expect(m.entries.map((e) => e.guid)).toEqual([0x7fffffff, 0x80000000, 0xffffffff]);
    expect(m.entries[1].guid).toBeGreaterThan(0);
  });
  it('a version other than 1 is a typed error', () => {
    const b = Uint8Array.from(GOLDEN.snapshot);
    b[0] = 2;
    expect(parseQuestStatusUpdate(b)).toEqual({ ok: false, error: { reason: 'version', detail: expect.any(String) } });
  });
  it('an unknown kind, an oversized count and a short entry length are typed errors', () => {
    const reason = (b: number[]) => { const r = parseQuestStatusUpdate(Uint8Array.from(b)); return r.ok ? 'ok' : r.error.reason; };
    expect(reason(header(9, 0))).toBe('kind');
    expect(reason(header(0, 1025))).toBe('count');
    expect(reason([...header(0, 1), 5, 0, 1, 2, 3, 4, 5])).toBe('entry');
  });
  it('a FLIP or TEXT block that overruns its entry is a typed error', () => {
    const reason = (b: number[]) => { const r = parseQuestStatusUpdate(Uint8Array.from(b)); return r.ok ? 'ok' : r.error.reason; };
    expect(reason([...header(0, 1), ...entry(10, 1, 1, [1, 2])])).toBe('entry');
    expect(reason([...header(0, 1), ...entry(10, 1, 2, [50, 0, 0x41])])).toBe('entry');
  });
  it('invalid UTF-8 is a typed error', () => {
    const r = parseQuestStatusUpdate(Uint8Array.from([...header(0, 1), ...entry(10, 1, 2, [1, 0, 0xff, 0, 0])]));
    expect(r).toMatchObject({ ok: false, error: { reason: 'utf8' } });
  });
  it('a Disabled message ignores any entries and its count', () => {
    const m = ok(Uint8Array.from([...header(2, 3), ...entry(10, 1)]));
    expect(m.kind).toBe('disabled');
    expect(m.entries).toEqual([]);
  });
  it('garbage input is an error, never a throw', () => {
    expect(parseQuestStatusUpdate(new Uint8Array(0)).ok).toBe(false);
    expect(parseQuestStatusUpdate(new Uint8Array(11)).ok).toBe(false);
    expect(parseQuestStatusUpdate(new Uint8Array(64).fill(0xff)).ok).toBe(false);
    expect(parseQuestStatusUpdate(undefined as unknown as Uint8Array).ok).toBe(false);
    let seed = 12345;
    for (let n = 0; n < 500; n++) {
      const b = new Uint8Array(40);
      for (let i = 0; i < b.length; i++) { seed = (seed * 1103515245 + 12345) >>> 0; b[i] = seed >>> 24; }
      b[0] = 1; b[1] = b[2] = b[3] = 0; b[4] %= 2;
      expect(() => parseQuestStatusUpdate(b)).not.toThrow();
    }
  });
  it('a view with a non-zero byteOffset parses the same', () => {
    const src = GOLDEN.snapshot;
    const buf = new Uint8Array(src.length + 5);
    buf.set(src, 5);
    expect(ok(buf.subarray(5))).toEqual(ok(src));
  });
  it('every truncation of the snapshot is a typed error and never throws', () => {
    const full = GOLDEN.snapshot;
    for (let n = 0; n < full.length; n++) {
      let r: ReturnType<typeof parseQuestStatusUpdate> | undefined;
      expect(() => { r = parseQuestStatusUpdate(full.subarray(0, n)); }, `length ${n}`).not.toThrow();
      expect(r!.ok, `length ${n}`).toBe(false);
    }
    expect(parseQuestStatusUpdate(full).ok).toBe(true);
  });
});

describe('quest status v1: store', () => {
  const rig = (localMs = 1_000_000) => {
    let t = localMs;
    const store = new QuestStatusStore(() => t);
    return { store, set: (ms: number) => { t = ms; } };
  };
  const G1 = 0x50000001, G2 = 0x50000002, G3 = 0x50000003;

  it('a snapshot populates and a later snapshot replaces', () => {
    const { store } = rig();
    store.apply(ok(GOLDEN.snapshot));
    expect(store.size).toBe(3);
    expect(store.markerFor(G1, 1_000_000)).toBe(QuestStatus.Available);
    expect(store.infoFor(G3, 1_000_000)).toEqual({ status: QuestStatus.TurnIn, title: 'Séance Keeper', hint: 'Bring 10 Obsidian Hearts' });
    store.apply({ version: 1, kind: 'snapshot', serverNowUnix: NOW, entries: [{ guid: 99, status: 2, flip: null, title: null, hint: null }] });
    expect(store.guids()).toEqual([99]);
    expect(store.markerFor(G1, 1_000_000)).toBe(QuestStatus.None);
  });
  it('a delta merges and status None removes', () => {
    const { store } = rig();
    store.apply(ok(GOLDEN.snapshot));
    store.apply(ok(GOLDEN.delta));
    expect(store.guids().sort()).toEqual([G1, G3]);
    expect(store.markerFor(G2, 1_000_000)).toBe(QuestStatus.None);
    store.apply({ version: 1, kind: 'delta', serverNowUnix: NOW, entries: [{ guid: G1, status: 3, flip: null, title: null, hint: null }] });
    expect(store.markerFor(G1, 1_000_000)).toBe(QuestStatus.TurnIn);
    expect(store.size).toBe(2);
  });
  it('disabled clears', () => {
    const { store } = rig();
    store.apply(ok(GOLDEN.snapshot));
    store.apply(ok(GOLDEN.disabled));
    expect(store.size).toBe(0);
  });
  it('forget drops one guid, compared unsigned', () => {
    const { store } = rig();
    store.apply({ version: 1, kind: 'snapshot', serverNowUnix: NOW, entries: [{ guid: 0x80000000, status: 1, flip: null, title: null, hint: null }, { guid: 5, status: 1, flip: null, title: null, hint: null }] });
    store.forget(-0x80000000); // the signed spelling of 0x80000000
    expect(store.guids()).toEqual([5]);
  });
  it('flip applies on the server clock, corrected for a skewed local clock', () => {
    // Local clock is 7 hours behind the server: it reads 1 000 000 s while the server says NOW.
    const { store } = rig(1_000_000_000);
    store.apply(ok(GOLDEN.snapshot));
    const localAtReceive = 1_000_000_000;
    // G2 flips to TurnIn at NOW + 600: 599 s after receipt it has not, at 600 s it has.
    expect(store.markerFor(G2, localAtReceive + 599_000)).toBe(QuestStatus.InProgress);
    expect(store.markerFor(G2, localAtReceive + 600_000)).toBe(QuestStatus.TurnIn);
    // G3 flips to Available at NOW + 3600.
    expect(store.markerFor(G3, localAtReceive + 3599_000)).toBe(QuestStatus.TurnIn);
    expect(store.markerFor(G3, localAtReceive + 3600_000)).toBe(QuestStatus.Available);
  });
  it('flip with a local clock AHEAD of the server also corrects', () => {
    const { store } = rig(NOW * 1000 + 86_400_000);
    store.apply(ok(GOLDEN.snapshot));
    const t0 = NOW * 1000 + 86_400_000;
    expect(store.markerFor(G2, t0)).toBe(QuestStatus.InProgress);
    expect(store.markerFor(G2, t0 + 600_000)).toBe(QuestStatus.TurnIn);
  });
  it('an unchanged store keeps its state when the caller gets a parse error', () => {
    const { store } = rig();
    store.apply(ok(GOLDEN.snapshot));
    const bad = parseQuestStatusUpdate(GOLDEN.snapshot.subarray(0, 20));
    expect(bad.ok).toBe(false);
    if (bad.ok) store.apply(bad.msg);
    expect(store.size).toBe(3);
  });
});

describe('quest status v1: boundary pins', () => {
  const reason = (b: number[]): string => { const r = parseQuestStatusUpdate(Uint8Array.from(b)); return r.ok ? 'ok' : r.error.reason; };
  const NEXT = entry(11, 1); // a following entry, so overrunning bytes exist in the buffer

  it('keeps a leading BOM in a title (ignoreBOM)', () => {
    const m = ok(Uint8Array.from([...header(0, 1), ...entry(10, 1, 2, [4, 0, 0xef, 0xbb, 0xbf, 0x41, 0, 0])]));
    expect(m.entries[0].title).toBe('\ufeffA');
  });
  it('checks the version before the header length when 4 bytes are readable', () => {
    expect(reason([2, 0, 0, 0, 0])).toBe('version');
    expect(reason([1, 0, 0])).toBe('too_short');
    expect(reason([1, 0, 0, 0, 0])).toBe('too_short');
  });
  it('an 11-byte input is too_short', () => {
    expect(reason(header(0, 0).slice(0, 11))).toBe('too_short');
  });
  it('status 4 (the first unknown value) reads as None; 3 is still TurnIn', () => {
    expect(ok(Uint8Array.from([...header(0, 1), ...entry(10, 4)])).entries[0].status).toBe(QuestStatus.None);
    expect(ok(Uint8Array.from([...header(0, 1), ...entry(10, 3)])).entries[0].status).toBe(QuestStatus.TurnIn);
  });
  it('entryLength 5 in a longer buffer is an entry error from the length guard', () => {
    // 5 declared bytes, then padding that a loosened guard would read as the missing flags byte.
    expect(reason([...header(0, 1), 5, 0, 1, 2, 3, 4, 5, 0, 0, 0, 0])).toBe('entry');
    expect(reason([...header(0, 1), ...entry(10, 1), 0, 0, 0, 0])).toBe('ok');
  });
  it('a FLIP block overrunning its entry by exactly one byte is an entry error', () => {
    expect(reason([...header(0, 2), ...entry(10, 1, 1, [1, 2, 3, 4]), ...NEXT])).toBe('entry');
    expect(reason([...header(0, 2), ...entry(10, 1, 1, [1, 2, 3, 4, 5]), ...NEXT])).toBe('ok');
  });
  it('a TEXT length prefix overrunning its entry by exactly one byte is an entry error', () => {
    // A loosened prefix guard is still caught by the string guard with the same reason, so pin the detail too.
    const detail = (b: number[]): string => { const r = parseQuestStatusUpdate(Uint8Array.from(b)); return r.ok ? 'ok' : r.error.detail; };
    expect(reason([...header(0, 2), ...entry(10, 1, 2, [1]), ...NEXT])).toBe('entry');
    expect(detail([...header(0, 2), ...entry(10, 1, 2, [1]), ...NEXT])).toContain('TEXT length');
    expect(reason([...header(0, 2), ...entry(10, 1, 2, [0, 0, 1]), ...NEXT])).toBe('entry');
    expect(detail([...header(0, 2), ...entry(10, 1, 2, [0, 0, 1]), ...NEXT])).toContain('TEXT length');
    expect(reason([...header(0, 2), ...entry(10, 1, 2, [0, 0, 0, 0]), ...NEXT])).toBe('ok');
  });
  it('a TEXT string overrunning its entry by exactly one byte is an entry error', () => {
    expect(reason([...header(0, 2), ...entry(10, 1, 2, [2, 0, 0x41]), ...NEXT])).toBe('entry');
    expect(reason([...header(0, 2), ...entry(10, 1, 2, [1, 0, 0x41, 2, 0, 0x42]), ...NEXT])).toBe('entry');
    expect(reason([...header(0, 2), ...entry(10, 1, 2, [1, 0, 0x41, 1, 0, 0x42]), ...NEXT])).toBe('ok');
  });
  it('store.apply normalises a signed guid to unsigned', () => {
    const t = 1_000_000;
    const store = new QuestStatusStore(() => t);
    store.apply({ version: 1, kind: 'snapshot', serverNowUnix: NOW, entries: [{ guid: -1, status: QuestStatus.Available, flip: null, title: null, hint: null }] });
    expect(store.guids()).toEqual([0xffffffff]);
    expect(store.markerFor(0xffffffff, t)).toBe(QuestStatus.Available);
  });
});
