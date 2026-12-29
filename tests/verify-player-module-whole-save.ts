/**
 * BUG.gdle-options-save-wipes-bars: SetCharacterOptions 0x1A1 carries the whole
 * PlayerModule (PlayerModule::Pack @ 005d45c0). GDL / GDLE replace their copy
 * with the message, so a save that leaves out the spell bars, shortcuts and
 * component list empties them (reference/classic/ClassicDereth/Source/PhatSDK/
 * PlayerModule.cpp UnPack; Player.cpp UpdateModuleFromClient).
 */
import { describe, it, expect } from 'vitest';
import {
  BinaryReader, BinaryWriter, GameActionType, buildAddShortcutPayload, buildAddSpellFavoritePayload,
  buildRemoveSpellFavoritePayload, buildSetCharacterOptionsPayload, buildSetDesiredComponentLevelPayload,
  parseGameplayOptions, serializeGameplayOptions,
} from '@ac/network';
import { parsePlayerDescription } from '../packages/renderer/src/network/PlayerDescriptionParser.js';
import { PlayerModuleState } from '../packages/renderer/src/session/PlayerModuleState.js';

interface Module {
  options1: number; options2: number; filters: number;
  shortcuts: number[][]; bars: number[][]; comps: Array<[number, number]>;
  timestampFormat: string | null; windows: Uint8Array | null;
}

/** GDLE's PlayerModule::UnPack: a section whose header bit is clear is emptied or set to its default. */
function gdleUnpack(b: Uint8Array): Module {
  const r = new BinaryReader(b);
  const header = r.readUInt32();
  const u = () => r.readUInt32();
  const m: Module = { options1: u(), options2: 0x948700, filters: 0x3fff, shortcuts: [], bars: Array.from({ length: 8 }, () => []), comps: [], timestampFormat: null, windows: null };
  if (header & 1) for (let n = u(); n > 0; n--) m.shortcuts.push([u(), u(), u()]);
  const list = () => Array.from({ length: u() }, u);
  m.bars[0] = list();
  const lists = header & 4 ? 5 : header & 0x10 ? 7 : header & 0x400 ? 8 : 1;
  for (let i = 1; i < lists; i++) m.bars[i] = list();
  if (header & 8) { const n = r.readUInt16(); r.readUInt16(); for (let i = 0; i < n; i++) m.comps.push([u(), r.readInt32()]); }
  if (header & 0x20) m.filters = u();
  if (header & 0x40) m.options2 = u();
  if (header & 0x100) {
    expect(u()).toBe(8); // strings only
    const n = r.readUInt16(); r.readUInt16();
    for (let i = 0; i < n; i++) { u(); m.timestampFormat = r.readString16(); }
  }
  if (header & 0x200) m.windows = r.readBytes(r.remaining);
  return m;
}

const WINDOWS = { chatWindows: new Map([[8, { x: 10, y: 1100, w: 900, h: 300 }], [14, { x: 2440, y: 700 }]]) };
const STORED: Module = {
  options1: 0x50c4a54a, options2: 0x948705, filters: 0x1234,
  shortcuts: [[0, 0x80000001, 0], [4, 0x80000002, 0], [12, 0, 0x20011]],
  bars: [[2, 27, 9001], [], [58], [], [], [], [], [6, 7]],
  comps: [[691, 40], [8897, 12]],
  timestampFormat: '%H:%M', windows: serializeGameplayOptions(WINDOWS),
};
const ITEM = 0x90000001;

/** The PlayerDescription GDLE sends for a stored module (PlayerModule::Pack, then the inventory). */
function description(m: Module, opts: { strings?: boolean; badWindows?: boolean } = {}): Uint8Array {
  const w = new BinaryWriter(1024);
  const u = (...v: number[]) => v.forEach((x) => w.writeUInt32(x));
  u(0, 0, 0, 0); // no properties, weenie type, no vectors, no health
  u(1 | 0x400 | 8 | 0x60 | (opts.strings ? 0x100 : 0) | 0x200, m.options1);
  u(m.shortcuts.length); m.shortcuts.forEach((s) => u(...s));
  m.bars.forEach((bar) => u(bar.length, ...bar));
  w.writeUInt16(m.comps.length); w.writeUInt16(256); m.comps.forEach((c) => u(...c));
  u(m.filters, m.options2);
  if (opts.strings) { u(8); w.writeUInt16(1); w.writeUInt16(16); u(1); w.writeString16(m.timestampFormat!); }
  if (opts.badWindows) { u(2); w.writeUInt8(0); w.writeUInt8(1); u(0x1000ffff, 0x1000ffff, 0); } else w.writeBytes(m.windows!);
  while (w.position % 4) w.writeUInt8(0);
  u(1, ITEM, 0, 0);
  return w.toBuffer();
}

function loggedIn(desc: Uint8Array): PlayerModuleState {
  const state = new PlayerModuleState();
  state.load(parsePlayerDescription(desc)!);
  return state;
}
const saved = (state: PlayerModuleState, windows = WINDOWS): Module => gdleUnpack(buildSetCharacterOptionsPayload(state.saveFields(windows)!));
const trimmed = (m: Module) => ({ ...m, windows: [...parseGameplayOptions(new BinaryReader(m.windows!))!.chatWindows] });

describe('an options save on a server that replaces its module with it (GDL / GDLE)', () => {
  it('what the client sent before: bars, quick slots, components and filter gone (the reported shape)', () => {
    const m = gdleUnpack(buildSetCharacterOptionsPayload({ options1: STORED.options1, options2: STORED.options2, gameplayOptions: STORED.windows! }));
    expect([m.shortcuts, m.bars.flat(), m.comps, m.filters]).toEqual([[], [], [], 0x3fff]);
  });

  for (const strings of [false, true]) {
    it(`everything stored comes back${strings ? ', the options data (timestamp format) included' : ''}`, () => {
      const desc = description(STORED, { strings });
      expect(parsePlayerDescription(desc)!.inventoryPlacement).toEqual([{ guid: ITEM, containerType: 0 }]);
      expect(trimmed(saved(loggedIn(desc)))).toEqual(trimmed({ ...STORED, timestampFormat: strings ? '%H:%M' : null }));
    });
  }

  it('changes made this session are in it, as the server applied them', () => {
    const s = loggedIn(description(STORED));
    s.actionSent(GameActionType.AddShortCut, buildAddShortcutPayload(4, 0x80000009, 0, 0));
    s.actionSent(GameActionType.RemoveShortCut, new Uint8Array([0, 0, 0, 0]));
    s.actionSent(GameActionType.AddSpellFavorite, buildAddSpellFavoritePayload(9001, 0, 0)); // moved to the front
    s.actionSent(GameActionType.AddSpellFavorite, buildAddSpellFavoritePayload(77, 99, 1)); // past the end: appended
    s.actionSent(GameActionType.RemoveSpellFavorite, buildRemoveSpellFavoritePayload(6, 7));
    s.actionSent(GameActionType.SetDesiredComponentLevel, buildSetDesiredComponentLevelPayload(691, 0));
    s.actionSent(GameActionType.SetDesiredComponentLevel, buildSetDesiredComponentLevelPayload(692, 5));
    s.actionSent(GameActionType.SpellbookFilter, new Uint8Array([0xff, 0, 0, 0]));
    s.setOption(0x02, false); // IgnoreFellowshipRequests
    const m = saved(s);
    expect(m.shortcuts).toEqual([[4, 0x80000009, 0], [12, 0, 0x20011]]);
    expect(m.bars).toEqual([[9001, 2, 27], [77], [58], [], [], [], [], [7]]);
    expect(m.comps).toEqual([[8897, 12], [692, 5]]);
    expect(m.filters).toBe(0xff);
    expect(m.options1).toBe((STORED.options1 & ~0x8) >>> 0);
  });

  it('@fillcomps clear empties the component list', () => {
    const s = loggedIn(description(STORED));
    s.actionSent(GameActionType.SetDesiredComponentLevel, buildSetDesiredComponentLevelPayload(0, -1));
    expect(saved(s).comps).toEqual([]);
  });

  it('another character replaces all of it', () => {
    const s = loggedIn(description(STORED));
    s.load(parsePlayerDescription(description({ ...STORED, shortcuts: [], bars: STORED.bars.map(() => []), comps: [], filters: 1 }))!);
    const m = saved(s);
    expect([m.shortcuts, m.bars.flat(), m.comps, m.filters]).toEqual([[], [], [], 1]);
  });

  it('a stored module we could not read is never overwritten', () => {
    expect(loggedIn(description(STORED, { badWindows: true })).saveFields(WINDOWS)).toBeNull();
    expect(new PlayerModuleState().saveFields(WINDOWS)).toBeNull();
  });
});

describe('ACE reads the same message (GameActionSetCharacterOptions.cs)', () => {
  it('takes the words and the window blob from their usual places', () => {
    const m = saved(loggedIn(description(STORED)));
    expect([m.options1, m.options2]).toEqual([STORED.options1, STORED.options2]);
    expect(Buffer.from(m.windows!).subarray(0, STORED.windows!.length)).toEqual(Buffer.from(STORED.windows!));
    expect(m.windows!.length - STORED.windows!.length).toBeLessThan(4); // retail's zero pad
  });
});
