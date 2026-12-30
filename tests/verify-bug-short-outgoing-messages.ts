/**
 * BUG.short-outgoing-messages: every client message carries all the fields the
 * end-of-retail client sends (and, on an AC1999 world, the 1999 client).
 *
 * Retail layouts: Proto_UI::LogOffCharacter @ 00546a20, Proto_UI::SendAdminRestoreCharacter
 * @ 00546cf0, CM_Vendor::Event_Buy @ 006aa0f0, ItemProfile::Pack @ 005d1890,
 * Trade::Pack @ 005b9ff0, ContentProfile::Pack @ 005a87e0, ACCharGenResult::CG_Pack @ 005c7200.
 * 1999: logoff @ 0x4655d0, chargen result @ 0x5f1530, and the real client's captured session.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BinaryReader, BinaryWriter, ClientConnection, FRAGMENT_HEADER_SIZE, GameActionType, GameEventType, GameMessageOpcode,
  PACKET_HEADER_SIZE, PacketHeaderFlags, buildAcceptTradePayload, buildBuyPayload, buildCharacterCreate,
  buildCharacterEnterWorld, buildCharacterLogOff, buildSellPayload, readPacketHeader, serializeGameAction,
  writePacketHeader, type CharacterCreateParams,
} from '@ac/network';
import { Adapter1999, emptyCodecs } from '../packages/network/src/era1999/Adapter1999.js';
import { registerCharSelect1999 } from '../packages/network/src/era1999/codecs/CharSelect1999.js';
import { registerPlayer1999 } from '../packages/network/src/era1999/codecs/Player1999.js';
import { F1999, readFragments1999, readHeader1999 } from '../packages/network/src/era1999/Packet1999.js';
import { acceptTradeFields, TRADE_STATUS_OPEN } from '../packages/renderer/src/ui/acceptTrade.js';
import { ServerMessageHandler } from '../packages/renderer/src/network/ServerMessageHandler.js';

const u32s = (b: Uint8Array) => Array.from({ length: b.length >> 2 }, (_, i) => new DataView(b.buffer, b.byteOffset).getUint32(i * 4, true));
const lastU32 = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset).getUint32(b.length - 4, true);
const ME = 0x50000001;
const PARTNER = 0x50000002;

describe('CharacterCreate ends with the checksum', () => {
  const params = (): CharacterCreateParams => ({
    accountName: 'acct', heritage: 1, gender: 2,
    appearance: {
      eyes: 3, nose: 4, mouth: 5, hairColor: 6, eyeColor: 7, hairStyle: 8,
      headgearStyle: 9, headgearColor: 1000, shirtStyle: 10, shirtColor: 2000,
      pantsStyle: 11, pantsColor: 3000, footwearStyle: 12, footwearColor: 4000,
      skinHue: 0.1, hairHue: 0.2, headgearHue: 0.3, shirtHue: 0.4, pantsHue: 0.5, footwearHue: 0.6,
    },
    templateOption: 13, strength: 60, endurance: 50, coordination: 40, quickness: 70, focus: 80, self: 30,
    characterSlot: 500, classId: 600, skills: [1, 2, 3], name: 'Someone', startArea: 700,
  });

  it('is the last field and sums only the fields retail sums', () => {
    const msg = buildCharacterCreate(params());
    // Heritage to hair style, the four clothing styles, the template, the attributes.
    expect(lastU32(msg)).toBe(1 + 2 + 3 + 4 + 5 + 6 + 7 + 8 + 9 + 10 + 11 + 12 + 13 + 330);
    expect(u32s(msg).slice(-4)).toEqual([700, 0, 0, lastU32(msg)]); // start area, isAdmin, isEnvoy, checksum
    // GetPackSize @ 005c74e0: 0xac + 4 per skill + the packed name.
    const account = 8, name = 12;
    expect(msg.length).toBe(4 + account + 0xac + 3 * 4 + name);
  });

  it('wraps to 32 bits: headgear 0xFFFFFFFF (none) counts as -1', () => {
    const p = params();
    const base = lastU32(buildCharacterCreate(p));
    p.appearance.headgearStyle = 0xffffffff;
    expect(lastU32(buildCharacterCreate(p))).toBe(base - 9 - 1);
  });
});

describe('Buy names the vendor\'s currency', () => {
  it('after the list, 0 for pyreals', () => {
    expect(u32s(buildBuyPayload(9, [{ amount: 3, objectId: 11 }], 0))).toEqual([9, 1, 3, 11, 0]);
    expect(u32s(buildBuyPayload(9, [{ amount: 3, objectId: 11 }, { amount: 1, objectId: 12 }], 20630))).toEqual([9, 2, 3, 11, 1, 12, 20630]);
    expect(u32s(buildSellPayload(9, [{ amount: 3, objectGuid: 11 }]))).toEqual([9, 1, 3, 11]); // Sell has none
  });

  it('an amount never reaches the kind byte above its 24 bits', () => {
    expect(u32s(buildBuyPayload(9, [{ amount: 0x01000005, objectId: 11 }], 0))[2]).toBe(5);
    expect(u32s(buildSellPayload(9, [{ amount: -1, objectGuid: 11 }]))[2]).toBe(0x00ffffff);
  });
});

describe('AcceptTrade sends the whole trade', () => {
  const trade = (over: Partial<Parameters<typeof acceptTradeFields>[0]> = {}) => ({
    partnerGuid: PARTNER, initiatorGuid: ME, tradeStamp: 1234.5, tradeStatus: TRADE_STATUS_OPEN, theirReady: false,
    yourItems: [{ guid: 0x80000001 }, { guid: 0x80000002 }], theirItems: [{ guid: 0x80000003 }], ...over,
  });

  it('both item lists follow the flags', () => {
    const r = new BinaryReader(buildAcceptTradePayload(acceptTradeFields(trade(), ME)));
    expect(r.readUInt32()).toBe(PARTNER);
    expect(r.readFloat64()).toBe(1234.5);
    const rest: number[] = [];
    while (r.remaining > 0) rest.push(r.readUInt32());
    expect(rest).toEqual([2, 1, 1, 0, 2, 0x80000001, 0, 0x80000002, 0, 1, 0x80000003, 0]);
  });

  it('the initiator is a flag, the partner\'s acceptance is theirs, and empty lists are still two counts', () => {
    const words = u32s(buildAcceptTradePayload(acceptTradeFields(trade({ initiatorGuid: PARTNER, theirReady: true, yourItems: [], theirItems: [] }), ME)));
    expect(words.slice(3)).toEqual([2, 0, 1, 1, 0, 0]);
  });

  it('the stamp is the one the server\'s RegisterTrade carried', () => {
    const h = new ServerMessageHandler();
    const got: Array<{ stamp: number }> = [];
    h.setHandlers({ onRegisterTrade: (d) => { got.push(d); } });
    const register = (stamp?: number) => {
      const w = new BinaryWriter(16);
      w.writeUInt32(ME); w.writeUInt32(PARTNER);
      if (stamp !== undefined) w.writeFloat64(stamp);
      h.handleMessage({ type: 'event', opcode: GameMessageOpcode.GameEvent, objectGuid: 0, sequence: 1, eventType: GameEventType.RegisterTrade, payload: w.toBuffer() } as Parameters<ServerMessageHandler['handleMessage']>[0]);
    };
    register(987.25);
    register();
    expect(got.map((d) => d.stamp)).toEqual([987.25, 0]);
  });
});

// ── The logoff request ──────────────────────────────────────────────────────

class FakeSocket {
  static readonly OPEN = 1;
  static last: FakeSocket;
  readyState = 0;
  binaryType = '';
  sent: Uint8Array[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer | string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) { FakeSocket.last = this; }
  send(d: Uint8Array | ArrayBuffer | string): void {
    if (typeof d !== 'string') this.sent.push(d instanceof Uint8Array ? d.slice() : new Uint8Array(d.slice(0)));
  }
  close(): void { this.readyState = 3; }
}

function login(conn: ClientConnection): FakeSocket {
  conn.connect('acct', 'pw');
  const s = FakeSocket.last;
  s.readyState = 1;
  s.onopen?.({});
  const payload = new Uint8Array(32);
  payload.fill(0x11, 8, 32);
  const packet = new Uint8Array(PACKET_HEADER_SIZE + payload.length);
  writePacketHeader({ sequence: 0, flags: PacketHeaderFlags.ConnectRequest, checksum: 0, id: 0xb, time: 0, size: payload.length, iteration: 1 }, packet, 0);
  packet.set(payload, PACKET_HEADER_SIZE);
  s.onmessage?.({ data: packet.slice().buffer });
  return s;
}
const logoffs = (s: FakeSocket) => s.sent
  .filter((b) => readPacketHeader(b).flags & PacketHeaderFlags.BlobFragments)
  .map((b) => u32s(b.slice(PACKET_HEADER_SIZE + FRAGMENT_HEADER_SIZE)))
  .filter((w) => w[0] === GameMessageOpcode.CharacterLogOff);

describe('the logoff request names the character leaving', () => {
  const g = globalThis as { WebSocket?: unknown };
  let saved: unknown;
  beforeEach(() => {
    saved = g.WebSocket;
    g.WebSocket = FakeSocket;
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { vi.useRealTimers(); g.WebSocket = saved; vi.restoreAllMocks(); });

  it('the last one entered, on a logout and on a disconnect; none after a new login', () => {
    const conn = new ClientConnection('ws://bridge/');
    const first = login(conn);
    conn.sendMessage(buildCharacterEnterWorld(ME, 'acct'));
    conn.sendCharacterLogOff();
    conn.sendMessage(buildCharacterEnterWorld(PARTNER, 'acct'));
    conn.disconnect();
    expect(logoffs(first)).toEqual([[0xf653, ME], [0xf653, PARTNER]]);

    const second = login(conn);
    conn.sendCharacterLogOff();
    expect(logoffs(second)).toEqual([[0xf653, 0]]);
    conn.disconnect();
  });
});

// ── AC1999, against the real client's capture ───────────────────────────────

describe('AC1999: the same messages match the real 1999 client\'s', () => {
  const captured = (opcode: number): Uint8Array => {
    const lines = gunzipSync(readFileSync(resolve(__dirname, 'fixtures', 'ac1999-session-001.jsonl.gz'))).toString().trim().split('\n');
    for (const line of lines) {
      const j = JSON.parse(line) as { d: string; b: string };
      const b = new Uint8Array(Buffer.from(j.b, 'base64'));
      if (j.d !== 'c2s' || readHeader1999(b).flags !== (F1999.Referral | F1999.Checksum)) continue;
      const hit = readFragments1999(b.subarray(24)).find((f) => u32s(f.data.slice(0, 4))[0] === opcode);
      if (hit) return hit.data.slice();
    }
    throw new Error(`no 0x${opcode.toString(16)} in the capture`);
  };
  const adapter = () => {
    const c = emptyCodecs();
    registerCharSelect1999(c);
    registerPlayer1999(c);
    return new Adapter1999(c, { account: 'acjsdbja', log: () => {} });
  };

  it('logoff: opcode and the character that entered', () => {
    const real = captured(0xf653);
    const guid = u32s(real)[1];
    const a = adapter();
    a.outbound(buildCharacterEnterWorld(guid, 'acjsdbja'));
    expect(Array.from(a.outbound(buildCharacterLogOff(0))![0].message)).toEqual(Array.from(real));
  });

  it('create: the checksum is the captured one, over the 1999 indices', () => {
    const real = captured(0xf656);
    const r = new BinaryReader(real.slice(32)); // after the opcode and the fixed account field
    r.readUInt32(); // version
    const heritage = r.readUInt32() + 1;
    const gender = r.readUInt32() === 0 ? 2 : 1;
    const [eyes, nose, mouth, hairColor, eyeColor, hairStyle, headgearStyle, headgearColor, shirtStyle, shirtColor, pantsStyle, pantsColor, footwearStyle, footwearColor] = Array.from({ length: 14 }, () => r.readUInt32());
    const [skinHue, hairHue, headgearHue, shirtHue, pantsHue, footwearHue] = Array.from({ length: 6 }, () => r.readFloat64());
    const [templateOption, strength, endurance, coordination, quickness, focus, self] = Array.from({ length: 7 }, () => r.readInt32());
    r.readUInt32(); r.readUInt32(); // playerID, requestedAccess
    const skills = Array.from({ length: r.readUInt32() }, () => r.readUInt32());
    const tail = u32s(real.slice(-16));
    const out = adapter().outbound(buildCharacterCreate({
      accountName: 'acjsdbja', heritage, gender,
      appearance: { eyes, nose, mouth, hairColor, eyeColor, hairStyle, headgearStyle, headgearColor, shirtStyle, shirtColor, pantsStyle, pantsColor, footwearStyle, footwearColor, skinHue, hairHue, headgearHue, shirtHue, pantsHue, footwearHue },
      templateOption, strength, endurance, coordination, quickness, focus, self,
      characterSlot: 0, classId: 1, skills, name: 'Acjsdbja', startArea: tail[2],
    }))![0].message;
    expect(out.length).toBe(real.length);
    expect(Array.from(out.slice(32, -16))).toEqual(Array.from(real.slice(32, -16)));
    expect(lastU32(out)).toBe(379);
    expect(lastU32(out)).toBe(tail[3]);
  });

  it('trade is not a 1999 feature: AcceptTrade goes nowhere there', () => {
    const payload = buildAcceptTradePayload({ partnerGuid: PARTNER, tradeStamp: 0, tradeStatus: 2, selfInitiated: true, partnerAccepted: false, selfItems: [], partnerItems: [] });
    expect(adapter().outbound(serializeGameAction(1, GameActionType.AcceptTrade, payload))).toBeNull();
  });
});
