/**
 * Part of verify-keybind-saved-binding-load.ts (webac#13 follow-up): the ac1999 keymap's sweep, in its own file so the two
 * ~9 s sweeps run on different CI shards. Moved verbatim; see that file for the full story.
 */
import { describe, it, expect } from 'vitest';
import { loadEraKeybinds, saveEraKeybinds, keybindDefaultsFor, type EraKeymap, type KeybindStore } from '../packages/renderer/src/input/EraKeymaps.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { ERA_PROFILES, eraProfile } from '../packages/renderer/src/era/EraProfiles.js';

function memoryStore(init: Record<string, string> = {}): KeybindStore & { data: Record<string, string> } {
  const data = { ...init };
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => { data[k] = v; } };
}

/** Every keymap an era profile loads (end of retail + Dark Majesty share 'eor'; AC1999 its own). */
const KEYMAPS: EraKeymap[] = [...new Set([
  eraClientRules(null).keymap,
  ...Object.keys(ERA_PROFILES).map((id) => eraClientRules(eraProfile(id)).keymap),
])];

describe('a saved binding dispatches after login (webac#13 follow-up)', () => {
  /*
   * The sweep: every command, bound in-session to every key another co-active command holds by
   * default (the case that empties that owner), plus one free key. After save + login the
   * bindings must equal the session's, and the key must resolve to the command whenever its map
   * is registered - in each era keymap.
   */
  for (const keymap of KEYMAPS.filter((k) => k === 'ac1999')) {
    it(`${keymap}: every command bound to every contested default key survives the login load`, () => {
      const defaults = keybindDefaultsFor(keymap);
      const probe = loadEraKeybinds(keymap, null);
      const failures: string[] = [];
      let cases = 0;
      for (const action of probe.actions()) {
        const contested = new Set<string>(['F13']);
        for (const [other, codes] of Object.entries(defaults)) {
          if (Number(other) === action.id || !probe.coactive(action.id, Number(other))) continue;
          for (const c of codes) if (!(defaults[action.id] ?? []).includes(c)) contested.add(c);
        }
        for (const code of contested) {
          cases++;
          const store = memoryStore();
          const session = loadEraKeybinds(keymap, store);
          session.setMapping(action.id, 0, code);
          saveEraKeybinds(session, keymap, store);
          const login = loadEraKeybinds(keymap, store);
          const map = login.inputMapOf(action.id);
          if (map !== null) { session.setActiveInputMaps([map]); login.setActiveInputMaps([map]); }
          const got = login.resolve(code);
          if (got !== action.id || JSON.stringify(login.snapshot()) !== JSON.stringify(session.snapshot())) {
            failures.push(`${action.name} (0x${action.id.toString(16)}) on ${code} -> 0x${(got ?? 0).toString(16)}`);
          }
        }
      }
      expect(cases).toBeGreaterThan(probe.actions().length);
      expect(failures).toEqual([]);
    });
  }
});
