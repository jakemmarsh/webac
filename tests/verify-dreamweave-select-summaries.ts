/**
 * DreamWeave character-select, step 2: character summaries (request, parse, order, format, headless fallback).
 *
 * The fixture tests/fixtures/dreamweave-character-summaries-v1-golden.json is the golden JSON of the ACE contract
 * (Docs/WebClient/character-summaries-v1.md, WaffleACE#2419) copied byte for byte from origin/master.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { BinaryWriter, GameMessageGroup, GameMessageOpcode, type ConnectionEvent, type ConnectionListener } from '@ac/network';
import {
  buildSummariesRequest, parseSummariesResponse, parseSummariesJson, sortSummaries, formatOfflineBonus, formatBonusDuration,
  formatDetailLine, formatLastPlayed, HERITAGE_NAMES, OPCODE_SUMMARIES_REQUEST, OPCODE_SUMMARIES_RESPONSE, type CharacterSummary,
} from '../packages/renderer/src/dreamweave/select/summaries.js';
import { listCharactersHeadless, SUMMARIES_WAIT_MS, type HeadlessConnection } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';

const GOLDEN_BYTES = readFileSync(resolve(__dirname, 'fixtures/dreamweave-character-summaries-v1-golden.json'));
const GOLDEN = GOLDEN_BYTES.toString('utf8');

/** The server's wire framing: u32 version, u32 byteLength, UTF-8 JSON. */
function frame(json: string, version = 1, lengthDelta = 0): Uint8Array {
  const body = new TextEncoder().encode(json);
  const out = new Uint8Array(8 + body.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, version, true);
  dv.setUint32(4, body.length + lengthDelta, true);
  out.set(body, 8);
  return out;
}
const must = (p: Uint8Array) => {
  const r = parseSummariesResponse(p);
  if (!r.ok) throw new Error(`expected ok, got ${r.error.reason}: ${r.error.detail}`);
  return r.summaries;
};

// -------------------------------------------------------------------------
describe('the request', () => {
  it('is the bare opcode, little-endian', () => {
    expect(OPCODE_SUMMARIES_REQUEST).toBe(0x44570001);
    expect(OPCODE_SUMMARIES_RESPONSE).toBe(0x44570002);
    expect(Array.from(buildSummariesRequest())).toEqual([0x01, 0x00, 0x57, 0x44]);
  });
});

describe('golden payload', () => {
  it('the fixture is the contract text, unedited (length + sha256)', () => {
    expect(GOLDEN_BYTES.length).toBe(738);
    expect(createHash('sha256').update(GOLDEN_BYTES).digest('hex')).toBe('e103e9e48fdd9678ece9887de1f71c55bdbb9457003cf74ade7ab1d1201ae996');
  });

  it('parses every field of both characters (sorted: level 126 first)', () => {
    const s = must(frame(GOLDEN));
    expect(s.enabled).toBe(true);
    expect(s.characters).toHaveLength(2);
    expect(s.characters[0]).toEqual({
      guid: 1342177281, name: 'Aerin Vale', level: 126, heritage: 1, gender: 1, template: 'Swordsman', town: 'Holtburg', indoors: false,
      last_played_unix: 1794996400,
      offline_bonus: { enabled: true, multiplier: 1, seconds: 4600 },
      look: {
        setup: 33554433, motion: 150994945, palette: 67108990,
        sub_palettes: [{ id: 67113524, offset: 0, length: 24 }, { id: 67131000, offset: 24, length: 8 }],
        texture_changes: [{ part: 0, old: 83886371, new: 83887190 }],
        anim_parts: [{ part: 16, model: 16779964 }],
      },
    });
    expect(s.characters[1]).toEqual({
      guid: 1342177282, name: "Tal'mor", level: 12, heritage: 2, gender: 2, template: null, town: null, indoors: true,
      last_played_unix: null, offline_bonus: { enabled: true, multiplier: 1, seconds: 0 }, look: null,
    });
  });

  it('formats the golden characters', () => {
    const [a, b] = must(frame(GOLDEN)).characters as [CharacterSummary, CharacterSummary];
    expect(formatOfflineBonus(a.offline_bonus)).toBe('+100% XP and Luminance for 1h 16m');
    expect(formatOfflineBonus(b.offline_bonus)).toBe('None banked');
    expect(formatDetailLine(a)).toBe('Level 126 · Aluvian Swordsman · Holtburg');
    expect(formatDetailLine(b)).toBe("Level 12 · Gharu'ndim · Indoors");
    const now = new Date(1795000000 * 1000);
    expect(formatLastPlayed(a.last_played_unix, now)).toBe('today');
    expect(formatLastPlayed(b.last_played_unix, now)).toBe('New');
  });

  it('the disabled body parses to enabled:false with no characters', () => {
    const s = must(frame('{"v":1,"enabled":false,"characters":[]}'));
    expect(s).toEqual({ enabled: false, characters: [] });
  });
});

describe('malformed input is a typed error, never a throw', () => {
  const reason = (p: Uint8Array | undefined) => { const r = parseSummariesResponse(p); return r.ok ? 'ok' : r.error.reason; };
  const withChar = (patch: Record<string, unknown>) => {
    const root = JSON.parse(GOLDEN) as { characters: Record<string, unknown>[] };
    Object.assign(root.characters[0]!, patch);
    return frame(JSON.stringify(root));
  };

  it('wire framing', () => {
    expect(reason(undefined)).toBe('too_short');
    expect(reason(new Uint8Array(7))).toBe('too_short');
    expect(reason(frame(GOLDEN, 2))).toBe('version');
    expect(reason(frame(GOLDEN, 1, 5))).toBe('length'); // declares more than it carries
    expect(reason(frame(GOLDEN, 1, -5))).toBe('length'); // carries more than it declares
    const huge = frame(GOLDEN); new DataView(huge.buffer).setUint32(4, 0xFFFFFFFF, true);
    expect(reason(huge)).toBe('length');
    const badUtf8 = frame('{}'); badUtf8[8] = 0xFF;
    expect(reason(badUtf8)).toBe('json');
  });

  it('JSON and top-level shape fail the whole answer', () => {
    expect(reason(frame('{not json'))).toBe('json');
    expect(reason(frame('[]'))).toBe('shape');
    expect(reason(frame('null'))).toBe('shape');
    expect(reason(frame('{"v":2,"enabled":true,"characters":[]}'))).toBe('version');
    expect(reason(frame('{"v":1,"enabled":"yes","characters":[]}'))).toBe('shape');
    expect(reason(frame('{"v":1,"enabled":true,"characters":{}}'))).toBe('shape');
    expect(parseSummariesJson(GOLDEN).ok).toBe(true);
  });

  it('a malformed CHARACTER row is skipped, the other row survives', () => {
    const bads: Array<Record<string, unknown>> = [
      { guid: '1' }, { guid: -1 }, { name: '' }, { level: 1.5 }, { level: 1e300 }, { level: -1 }, { heritage: 1e7 }, { gender: 'x' },
      { indoors: 0 }, { town: 5 }, { template: 7 }, { last_played_unix: 'x' }, { last_played_unix: 9e15 }, { last_played_unix: 8.65e9 },
      { offline_bonus: null }, { offline_bonus: { enabled: true, multiplier: 'a', seconds: 1 } },
      { offline_bonus: { enabled: true, multiplier: 1e308, seconds: 1 } }, { offline_bonus: { enabled: true, multiplier: 1, seconds: 1e300 } },
      { offline_bonus: { enabled: true, multiplier: 1, seconds: -1 } }, { look: { setup: 1 } }, { look: 'x' },
      { look: { setup: 1, motion: 2, palette: 3, sub_palettes: [{ id: 1, offset: 'a', length: 2 }], texture_changes: [], anim_parts: [] } },
      { look: { setup: 1, motion: 2, palette: 3, sub_palettes: [], texture_changes: [{ part: 0, old: 1 }], anim_parts: [] } },
      { look: { setup: 1, motion: 2, palette: 3, sub_palettes: [], texture_changes: [], anim_parts: [null] } },
      { look: { setup: 1, motion: 2, palette: 3, sub_palettes: [], texture_changes: [], anim_parts: {} } },
    ];
    for (const patch of bads) {
      const s = must(withChar(patch));
      expect(s.characters.map((c) => c.guid), JSON.stringify(patch)).toEqual([1342177282]);
    }
    expect(must(frame('{"v":1,"enabled":true,"characters":[7,null]}')).characters).toEqual([]);
  });

  it('list caps: more than 255 entries in a look list drops the row; more than 1000 characters fails the answer', () => {
    const entries = Array.from({ length: 256 }, () => ({ part: 0, model: 1 }));
    const root = JSON.parse(GOLDEN) as { characters: Array<{ look: { anim_parts: unknown[] } }> };
    root.characters[0]!.look.anim_parts = entries;
    expect(must(frame(JSON.stringify(root))).characters.map((c) => c.guid)).toEqual([1342177282]);
    root.characters[0]!.look.anim_parts = entries.slice(0, 255);
    expect(must(frame(JSON.stringify(root))).characters).toHaveLength(2);
    const many = Array.from({ length: 1001 }, () => root.characters[1]);
    expect(reason(frame(JSON.stringify({ v: 1, enabled: true, characters: many })))).toBe('shape');
    const ok = Array.from({ length: 1000 }, (_, i) => ({ ...(root.characters[1] as object), guid: i + 1 }));
    expect(must(frame(JSON.stringify({ v: 1, enabled: true, characters: ok }))).characters).toHaveLength(1000);
  });

  it('a __proto__ key is inert, and a repeated guid keeps only the first row', () => {
    const text = GOLDEN.replace('{"v":1,', '{"__proto__":{"polluted":true},"v":1,').replace('"name":"Aerin Vale",', '"__proto__":{"level":1},"name":"Aerin Vale",');
    const s = must(frame(text));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(s.characters[0])).toBe(Object.prototype);
    expect(s.characters[0]!.level).toBe(126);
    const root = JSON.parse(GOLDEN) as { characters: Array<Record<string, unknown>> };
    root.characters.push({ ...root.characters[0]!, name: 'Impostor', level: 200 });
    const d = must(frame(JSON.stringify(root)));
    expect(d.characters.map((c) => c.name)).toEqual(['Aerin Vale', "Tal'mor"]);
  });
});

describe('sort order', () => {
  const mk = (name: string, level: number, last: number | null): CharacterSummary => ({
    guid: 1, name, level, heritage: 1, gender: 1, template: null, town: null, indoors: false, last_played_unix: last,
    offline_bonus: { enabled: false, multiplier: 1, seconds: 0 }, look: null,
  });
  it('level descending, then last played descending (never played last), then name', () => {
    const out = sortSummaries([mk('Zed', 10, 100), mk('bram', 50, 5), mk('Cyd', 50, 9), mk('Ann', 10, null), mk('Abe', 10, 100), mk('abe', 10, 100)]);
    expect(out.map((c) => c.name)).toEqual(['Cyd', 'bram', 'Abe', 'abe', 'Zed', 'Ann']);
  });
  it('does not mutate its input', () => {
    const input = [mk('a', 1, null), mk('b', 2, null)];
    sortSummaries(input);
    expect(input.map((c) => c.name)).toEqual(['a', 'b']);
  });
});

describe('formatters', () => {
  it('offline bonus: percent rounding, durations, none banked, hidden when disabled', () => {
    const ob = (multiplier: number, seconds: number, enabled = true) => ({ enabled, multiplier, seconds });
    expect(formatOfflineBonus(ob(1, 4600))).toBe('+100% XP and Luminance for 1h 16m');
    expect(formatOfflineBonus(ob(0.5, 3600))).toBe('+50% XP and Luminance for 1h 0m');
    expect(formatOfflineBonus(ob(0.255, 7200))).toBe('+26% XP and Luminance for 2h 0m');
    expect(formatOfflineBonus(ob(0.125, 7200))).toBe('+12% XP and Luminance for 2h 0m'); // C# Math.Round: half to even, as ACE's own chat line
    expect(formatOfflineBonus(ob(0.135, 7200))).toBe('+14% XP and Luminance for 2h 0m');
    expect(formatOfflineBonus(ob(1e308, 5))).toBe(`+Infinity% XP and Luminance for 5s`); // unreachable via the parser (multiplier is capped at 1e4)
    expect(formatOfflineBonus(ob(1, 0))).toBe('None banked');
    expect(formatOfflineBonus(ob(1, 4600, false))).toBeNull();
    expect(formatOfflineBonus(ob(1, 0, false))).toBeNull();
  });
  it('duration follows ACE FormatOfflineBonusDuration', () => {
    expect(formatBonusDuration(59)).toBe('59s');
    expect(formatBonusDuration(60)).toBe('1m 0s');
    expect(formatBonusDuration(3599)).toBe('59m 59s');
    expect(formatBonusDuration(3600)).toBe('1h 0m');
    expect(formatBonusDuration(90061)).toBe('25h 1m');
  });
  it('detail line: heritage, template, town / Indoors / Somewhere in Dereth', () => {
    const c: CharacterSummary = {
      guid: 1, name: 'x', level: 7, heritage: 3, gender: 1, template: 'Archer', town: null, indoors: false, last_played_unix: null,
      offline_bonus: { enabled: true, multiplier: 1, seconds: 0 }, look: null,
    };
    expect(formatDetailLine(c)).toBe('Level 7 · Sho Archer · Somewhere in Dereth');
    expect(formatDetailLine({ ...c, indoors: true })).toBe('Level 7 · Sho Archer · Indoors');
    expect(formatDetailLine({ ...c, town: 'Arwic' })).toBe('Level 7 · Sho Archer · Arwic');
    expect(formatDetailLine({ ...c, template: null })).toBe('Level 7 · Sho · Somewhere in Dereth');
    expect(formatDetailLine({ ...c, heritage: 0, template: null })).toBe('Level 7 · Somewhere in Dereth');
    expect(formatDetailLine({ ...c, heritage: 6 }, (id) => (id === 6 ? 'Gear' : undefined))).toBe('Level 7 · Gear Archer · Somewhere in Dereth');
    expect(formatDetailLine({ ...c, heritage: 5, template: null, town: 'Yaraq' })).toBe('Level 7 · Umbraen · Yaraq');
    expect(HERITAGE_NAMES[2]).toBe("Gharu'ndim");
  });
  it('last played: today, yesterday, N days ago, last week, a date', () => {
    const now = new Date(2026, 10, 29, 15, 0, 0);
    const at = (y: number, mo: number, d: number, h = 9) => Math.floor(new Date(y, mo, d, h).getTime() / 1000);
    expect(formatLastPlayed(at(2026, 10, 29, 0), now)).toBe('today');
    expect(formatLastPlayed(at(2026, 10, 29, 23), now)).toBe('today'); // a future stamp
    expect(formatLastPlayed(at(2026, 10, 28, 23), now)).toBe('yesterday');
    expect(formatLastPlayed(at(2026, 10, 27), now)).toBe('2 days ago');
    expect(formatLastPlayed(at(2026, 10, 23), now)).toBe('6 days ago');
    expect(formatLastPlayed(at(2026, 10, 22), now)).toBe('last week');
    expect(formatLastPlayed(at(2026, 10, 16), now)).toBe('last week');
    expect(formatLastPlayed(at(2026, 10, 15), now)).toBe('2026-11-15');
    expect(formatLastPlayed(at(2025, 0, 5), now)).toBe('2025-01-05');
    expect(formatLastPlayed(null, now)).toBe('New');
    expect(formatLastPlayed(9e15, now)).toBe('unknown'); // an unusable date never throws
    expect(formatLastPlayed(Number.NaN, now)).toBe('unknown');
  });
  it('every formatter output is ASCII apart from the middle dot', () => {
    const s = must(frame(GOLDEN));
    const all = s.characters.flatMap((c) => [formatDetailLine(c), formatOfflineBonus(c.offline_bonus) ?? '', formatLastPlayed(c.last_played_unix)]).join('');
    expect(all.replace(/·/g, '')).toMatch(/^[\x20-\x7E]*$/);
  });
});

// -------------------------------------------------------------------------
describe('listCharactersHeadless withSummaries', () => {
  class FakeConn implements HeadlessConnection {
    datIterations = { portal: 0, cell: 0, language: 0 };
    listeners: ConnectionListener[] = [];
    sent: Array<{ bytes: Uint8Array; queue?: GameMessageGroup }> = [];
    disconnects = 0;
    constructor(private readonly script: (c: FakeConn) => void = () => undefined, private readonly sendThrows = false) {}
    on(l: ConnectionListener): void { this.listeners.push(l); }
    off(l: ConnectionListener): void { this.listeners = this.listeners.filter((x) => x !== l); }
    connect(): void { queueMicrotask(() => this.script(this)); }
    disconnect(): void { this.disconnects++; }
    sendMessage(bytes: Uint8Array, queue?: GameMessageGroup): void { if (this.sendThrows) throw new Error('boom'); this.sent.push({ bytes, queue }); }
    emit(e: ConnectionEvent): void { for (const l of [...this.listeners]) l(e); }
  }
  const charList = (): Uint8Array => {
    const w = new BinaryWriter(256);
    w.writeUInt32(0); w.writeUInt32(2);
    w.writeUInt32(1342177281); w.writeString16('Aerin Vale'); w.writeUInt32(0);
    w.writeUInt32(1342177282); w.writeString16("Tal'mor"); w.writeUInt32(0);
    w.writeUInt32(0); w.writeUInt32(11); w.writeString16('lanternrunner'); w.writeUInt32(1); w.writeUInt32(1);
    return w.toBuffer();
  };
  const direct = (opcode: number, payload: Uint8Array = new Uint8Array(0)): ConnectionEvent => ({ type: 'message', data: { type: 'direct', opcode, payload } });
  const listedScript = (after?: (c: FakeConn) => void) => (c: FakeConn) => {
    c.emit({ type: 'connected' });
    c.emit({ type: 'characterList', data: charList() });
    after?.(c);
  };
  const run = (conn: FakeConn, withSummaries = true, summariesMs?: number) => listCharactersHeadless({
    url: 'wss://relay.test/relay', username: 'lanternrunner', password: 'hunter2hunter2', makeConnection: () => conn,
    withSummaries, ...(summariesMs ? { timeouts: { summariesMs } } : {}),
  });
  const slots = [{ guid: 1342177281, name: 'Aerin Vale', deleted: false }, { guid: 1342177282, name: "Tal'mor", deleted: false }];

  it('sends the request once on the UI queue after the CharacterList and returns the parsed answer', async () => {
    const conn = new FakeConn(listedScript((c) => c.emit(direct(OPCODE_SUMMARIES_RESPONSE, frame(GOLDEN)))));
    const o = await run(conn);
    expect(o.kind).toBe('listed');
    if (o.kind !== 'listed') return;
    expect(o.characters).toEqual(slots);
    expect(o.summaries?.characters.map((c) => c.guid)).toEqual([1342177281, 1342177282]);
    expect(conn.sent).toHaveLength(1);
    expect(Array.from(conn.sent[0]!.bytes)).toEqual(Array.from(buildSummariesRequest()));
    expect(conn.sent[0]!.queue).toBe(GameMessageGroup.UIQueue);
    expect(conn.disconnects).toBe(1);
    expect(conn.listeners).toHaveLength(0);
  });

  it('without the flag nothing is sent and the outcome has no summaries key', async () => {
    const conn = new FakeConn(listedScript());
    const o = await run(conn, false);
    expect(o).toEqual({ kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: slots });
    expect('summaries' in o).toBe(false);
    expect(conn.sent).toHaveLength(0);
  });

  it('no reply within the wait: summaries null, slots kept, one disconnect', async () => {
    vi.useFakeTimers();
    try {
      const conn = new FakeConn(listedScript());
      const p = run(conn);
      await vi.advanceTimersByTimeAsync(SUMMARIES_WAIT_MS - 100);
      expect(conn.disconnects).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(await p).toEqual({ kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: slots, summaries: null });
      expect(conn.disconnects).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it('an unrelated message (DDD_Interrogation) during the wait does not end it', async () => {
    const conn = new FakeConn(listedScript((c) => {
      c.emit(direct(GameMessageOpcode.DDD_Interrogation));
      c.emit(direct(0x12345678));
      setTimeout(() => c.emit(direct(OPCODE_SUMMARIES_RESPONSE, frame(GOLDEN))), 20);
    }));
    const o = await run(conn);
    expect(o).toMatchObject({ kind: 'listed' });
    expect(o.kind === 'listed' && o.summaries?.characters).toHaveLength(2);
  });

  it('a disabled, malformed or wrong-version reply is null, and a late good reply changes nothing', async () => {
    for (const payload of [frame('{"v":1,"enabled":false,"characters":[]}'), frame('{oops'), frame(GOLDEN, 9), new Uint8Array(3)]) {
      const conn = new FakeConn(listedScript((c) => c.emit(direct(OPCODE_SUMMARIES_RESPONSE, payload))));
      const o = await run(conn);
      expect(o).toEqual({ kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: slots, summaries: null });
      conn.emit(direct(OPCODE_SUMMARIES_RESPONSE, frame(GOLDEN)));
      expect(conn.disconnects).toBe(1);
    }
  });

  it('a drop, a boot, an error or a throwing send while waiting still returns the slots (never fails the sign-in)', async () => {
    const events: ConnectionEvent[] = [
      { type: 'disconnected', everOpened: true } as ConnectionEvent, { type: 'serverTimeout' } as ConnectionEvent,
      { type: 'error', error: 'x' } as ConnectionEvent, direct(GameMessageOpcode.AccountBoot),
    ];
    for (const ev of events) {
      const o = await run(new FakeConn(listedScript((c) => c.emit(ev))));
      expect(o).toEqual({ kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: slots, summaries: null });
    }
    const o = await run(new FakeConn(listedScript(), true));
    expect(o).toMatchObject({ kind: 'listed', summaries: null });
  });

  it('login failures are unchanged by the flag', async () => {
    const conn = new FakeConn((c) => { c.emit({ type: 'connected' }); c.emit(direct(GameMessageOpcode.AccountBanned)); });
    expect(await run(conn)).toEqual({ kind: 'failed', reason: 'banned' });
    expect(conn.sent).toHaveLength(0);
  });
});
