/**
 * PlayerModuleState — the character's PlayerModule as the server holds it,
 * apart from the window options (GameUI's live GameplayOptions): the two
 * options words, the toolbar shortcuts, the eight spell bars, the component
 * buy list, the spellbook filter and the options data we don't model.
 *
 * Retail's CM_Character::Event_CharacterOptionsEvent @ 006a10c0 packs the WHOLE
 * module into SetCharacterOptions 0x1A1 (PlayerModule::Pack @ 005d45c0), and a
 * server may replace its copy with it:
 *  - GDL / GDLE do. A section the message leaves out is emptied
 *    (reference/classic/ClassicDereth/Source/PhatSDK/PlayerModule.cpp UnPack,
 *    Player.cpp UpdateModuleFromClient).
 *  - ACE applies the options words and the window blob and reads past the rest
 *    (GameActionSetCharacterOptions.cs).
 * Ours sent the words and the blob only, so on GDL / GDLE every save (each
 * logout after moving a window, say) emptied the character's spell bars, quick
 * slots and component list and reset the spellbook filter
 * (BUG.gdle-options-save-wipes-bars, 2026-12-28).
 *
 * Seeded by each PlayerDescription, then kept current from the game actions
 * that go out, which change the server's copy the same way.
 */
import {
  BinaryReader, GameActionType, type GameplayOptionsData, serializeGameplayOptions, type SetCharacterOptionsFields,
} from '@ac/network';
import { CHARACTER_OPTION_BIT_MAP } from '@ac/shared';
import type { PlayerDescriptionResult } from '../network/PlayerDescriptionParser.js';

type LoginModule = Pick<PlayerDescriptionResult,
  'characterOptions1' | 'characterOptions2' | 'shortcuts' | 'spellBars' | 'desiredComps' | 'spellbookFilters' | 'optionsData' | 'playerModuleRead'>;

/**
 * CPlayerModule::IsAutoSaveOption @ 0059a600: the options OnChanged @ 0059a8e0
 * sends alone, as SetSingleCharacterOption 0x0005. Every other option only
 * dirties the module and is stored by the whole-module save.
 */
const AUTO_SAVE_OPTIONS: ReadonlySet<number> = new Set([
  0x00, 0x01, 0x02, 0x0f, 0x10, 0x11, 0x12, 0x19, 0x1b, 0x23, 0x24, 0x25, 0x26, 0x27, 0x2a, 0x2b, 0x2e, 0x2f, 0x31, 0x32, 0x33,
]);
export const isAutoSaveOption = (option: number): boolean => AUTO_SAVE_OPTIONS.has(option);

export class PlayerModuleState {
  /** CharacterOptions1 / 2; null until a PlayerDescription brings them (the 1999 server has no second word). */
  options1: number | null = null;
  options2: number | null = null;
  /** The last description's module was read to its end, so it is safe to send back whole. */
  private whole = false;
  /** Slot → { object, spell | layer << 16 }. */
  private shortcuts = new Map<number, { objectId: number; spell: number }>();
  private spellBars: number[][] = [];
  private desiredComps = new Map<number, number>();
  private spellbookFilters = 0;
  private optionsData: Uint8Array | undefined;

  /** A PlayerDescription arrived: it replaces everything (another character, or a resume). */
  load(desc: LoginModule): void {
    this.options1 = desc.characterOptions1 === -1 ? null : desc.characterOptions1 >>> 0;
    this.options2 = desc.characterOptions2 === -1 ? null : desc.characterOptions2 >>> 0;
    this.whole = desc.playerModuleRead;
    this.shortcuts = new Map(desc.shortcuts.map((s) => [s.index, { objectId: s.objectId, spell: ((s.layer << 16) | s.spellId) >>> 0 }]));
    this.spellBars = desc.spellBars.map((bar) => [...bar]);
    this.desiredComps = new Map(desc.desiredComps);
    this.spellbookFilters = desc.spellbookFilters >>> 0;
    this.optionsData = desc.optionsData;
  }

  /** The server's copy was read whole, so saveFields has a module to send. */
  get savable(): boolean {
    return this.whole && this.options1 !== null;
  }

  /**
   * Nothing to save until the next PlayerDescription: one that could not be read
   * at all, or a character entering the world (the module held is still the last
   * character's, and a save before the new description would store it on this one).
   */
  clear(): void {
    this.options1 = this.options2 = null;
    this.whole = false;
  }

  /** Set one CharacterOption's bit (nothing before a PlayerDescription). */
  setOption(option: number, value: boolean): void {
    const bit = CHARACTER_OPTION_BIT_MAP[option];
    if (!bit) return;
    const key = bit.field === 1 ? 'options1' : 'options2';
    const word = this[key];
    if (word !== null) this[key] = (value ? word | bit.mask : word & ~bit.mask) >>> 0;
  }

  /** A game action went out: apply what the server does to its module on receiving it. */
  actionSent(type: GameActionType, payload: Uint8Array): void {
    const r = new BinaryReader(payload);
    switch (type) {
      case GameActionType.SetSingleCharacterOption: this.setOption(r.readUInt32(), r.readUInt32() !== 0); break;
      case GameActionType.AddShortCut: {
        const index = r.readUInt32();
        this.shortcuts.set(index, { objectId: r.readUInt32(), spell: r.readUInt32() });
        break;
      }
      case GameActionType.RemoveShortCut: this.shortcuts.delete(r.readUInt32()); break;
      case GameActionType.AddSpellFavorite: {
        const spellId = r.readUInt32(), position = r.readUInt32(), bar = this.dropFavorite(spellId, r.readUInt32());
        bar?.splice(position, 0, spellId);
        break;
      }
      case GameActionType.RemoveSpellFavorite: { const spellId = r.readUInt32(); this.dropFavorite(spellId, r.readUInt32()); break; }
      case GameActionType.SetDesiredComponentLevel: {
        const wcid = r.readUInt32(), amount = r.readInt32();
        if (wcid === 0 && amount < 0) this.desiredComps.clear(); // @fillcomps clear (PlayerModule::ClearDesiredCompList @ 005d2a00)
        else if (amount > 0) this.desiredComps.set(wcid, amount);
        else this.desiredComps.delete(wcid);
        break;
      }
      case GameActionType.SpellbookFilter: this.spellbookFilters = r.readUInt32(); break;
      default: break;
    }
  }

  private dropFavorite(spellId: number, tab: number): number[] | undefined {
    const bar = this.spellBars[tab];
    const at = bar?.indexOf(spellId) ?? -1;
    if (at !== -1) bar!.splice(at, 1);
    return bar;
  }

  /** The whole module with these window options, or null when the server's copy was never read whole. */
  saveFields(windows: GameplayOptionsData): SetCharacterOptionsFields | null {
    if (this.options1 === null || !this.savable) return null;
    return {
      options1: this.options1,
      ...(this.options2 !== null ? { options2: this.options2 } : {}),
      shortcuts: [...this.shortcuts].sort((a, b) => a[0] - b[0]).map(([index, s]) => ({ index, ...s })),
      spellBars: this.spellBars,
      desiredComponents: [...this.desiredComps].map(([wcid, count]) => ({ wcid, count })),
      spellbookFilters: this.spellbookFilters,
      ...(this.optionsData ? { optionsData: this.optionsData } : {}),
      gameplayOptions: serializeGameplayOptions(windows),
    };
  }
}
