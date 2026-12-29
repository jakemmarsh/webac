/**
 * BUG.gdl-option-toggle-corrupts-options: retail sends only the auto-save
 * options alone (0x0005; CPlayerModule::IsAutoSaveOption @ 0059a600, OnChanged
 * @ 0059a8e0). Ours sent every one, and the GDL family stores three of the
 * others in the wrong bits.
 */
import { describe, it, expect } from 'vitest';
import {
  BinaryReader, GameActionType, buildSetCharacterOptionPayload, buildSetCharacterOptionsPayload,
} from '@ac/network';
import { CHARACTER_OPTION_BIT_MAP, characterOptionIsSet } from '@ac/shared';
import { PlayerModuleState } from '../packages/renderer/src/session/PlayerModuleState.js';
import { saveCharacterOption } from '../packages/renderer/src/session/PlayerModuleSave.js';

/** The masks ClassicDereth ClientEvents.cpp uses for these on 0x0005 (options_ word; the rest are right). */
const GDLE_WRONG_MASKS: Record<number, number> = { 0x03: 0x3, 0x12: 0x12, 0x16: 0x16, 0x22: 0x80 };
const START = { options1: 0x50c4a54a, options2: 0x948700 };

/** A GDLE character's stored option words, and the page's side wired as main.ts wires it. */
function session(start = START, readWhole = true) {
  const server = { ...start };
  const sent: GameActionType[] = [];
  const module = new PlayerModuleState();
  const login = () => module.load({
    characterOptions1: server.options1, characterOptions2: server.options2, playerModuleRead: readWhole,
    shortcuts: [], spellBars: Array.from({ length: 8 }, () => []), desiredComps: new Map(), spellbookFilters: 0x3fff, optionsData: undefined,
  } as unknown as Parameters<PlayerModuleState['load']>[0]);
  login();
  const send = (type: GameActionType, payload: Uint8Array): void => {
    sent.push(type);
    module.actionSent(type, payload);
    const r = new BinaryReader(payload);
    if (type === GameActionType.SetCharacterOptions) {
      const header = r.readUInt32();
      expect(header & 0x40).toBe(0x40); // options2 rides along
      server.options1 = r.readUInt32();
      server.options2 = module.options2!;
      return;
    }
    const option = r.readUInt32(), on = r.readUInt32() !== 0;
    const bit = GDLE_WRONG_MASKS[option] !== undefined ? { field: 1, mask: GDLE_WRONG_MASKS[option]! } : CHARACTER_OPTION_BIT_MAP[option]!;
    const key = bit.field === 1 ? 'options1' : 'options2';
    server[key] = (on ? server[key] | bit.mask : server[key] & ~bit.mask) >>> 0;
  };
  let dirty = false;
  const toggle = (option: number, value: boolean): void => saveCharacterOption(option, value, {
    module,
    sendSingle: (o, v) => send(GameActionType.SetSingleCharacterOption, buildSetCharacterOptionPayload(o, v)),
    markChatOptionsDirty: () => { dirty = true; },
    flushChatOptionsSave: () => {
      if (!dirty) return;
      dirty = false;
      send(GameActionType.SetCharacterOptions, buildSetCharacterOptionsPayload(module.saveFields({ chatWindows: new Map() })!));
    },
  });
  return { server, sent, module, toggle };
}
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('one option changed on a GDL-family server', () => {
  for (const [name, option] of [['Ignore trade requests', 0x03], ['Disable house restriction effects', 0x16], ['Salvage multiple materials', 0x22]] as const) {
    for (const value of [true, false]) {
      it(`${name} ${value ? 'on' : 'off'}: stored, and nothing else moves`, async () => {
        const bit = CHARACTER_OPTION_BIT_MAP[option]!;
        const key = bit.field === 1 ? 'options1' : 'options2';
        const s = session({ ...START, [key]: ((value ? START[key] & ~bit.mask : START[key] | bit.mask)) >>> 0 });
        const want = { ...s.server, [key]: (value ? s.server[key] | bit.mask : s.server[key] & ~bit.mask) >>> 0 };
        s.toggle(option, value);
        await settled();
        expect(s.server).toEqual(want);
      });
    }
  }

  it('many at once (Defaults) go out as one save', async () => {
    const s = session();
    for (const option of [0x03, 0x04, 0x0a, 0x22, 0x30]) s.toggle(option, true);
    await settled();
    expect(s.sent).toEqual([GameActionType.SetCharacterOptions]);
    for (const option of [0x03, 0x04, 0x0a, 0x22, 0x30]) expect(characterOptionIsSet(option, s.server.options1, s.server.options2), `0x${option.toString(16)}`).toBe(true);
  });

  it("retail's auto-save options still go alone (helm, chat rooms, fellowship: the server acts on them)", async () => {
    const s = session();
    const alone = Array.from({ length: 0x34 }, (_, o) => o).filter((o) => {
      const before = s.sent.length;
      s.toggle(o, true);
      return s.sent[before] === GameActionType.SetSingleCharacterOption;
    });
    expect(alone).toEqual([0, 1, 2, 15, 16, 17, 18, 25, 27, 35, 36, 37, 38, 39, 42, 43, 46, 47, 49, 50, 51]);
    await settled();
  });

  it('a module we never read whole is not sent back: the option goes alone', async () => {
    const s = session(START, false);
    s.toggle(0x04, true);
    await settled();
    expect(s.sent).toEqual([GameActionType.SetSingleCharacterOption]);
  });

  it("a character entering the world has nothing to save until its own description: never the last character's", async () => {
    const s = session();
    s.module.clear();
    expect(s.module.savable).toBe(false);
    expect(s.module.saveFields({ chatWindows: new Map() })).toBeNull();
    s.toggle(0x04, true);
    await settled();
    expect(s.sent).toEqual([GameActionType.SetSingleCharacterOption]);
  });
});
