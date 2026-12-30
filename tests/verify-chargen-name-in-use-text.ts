/**
 * BUG.chargen-name-in-use-restore-text — ACE answers a CharacterCreate whose
 * name is taken twice; the second answer reads as a refused restore. Over
 * character creation it must not replace the creation refusal's own text.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { characterRestoreRefusalText } from '../packages/renderer/src/session/CharacterRestore.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

describe('a refused restore shows over character select only', () => {
  let H: GameUIFixture;
  beforeAll(async () => { H = await mountGameUI(); });
  afterAll(() => H?.teardown());

  it.each([['character-create', 0], ['character-select', 1]])('%s: %i dialog(s)', (screen, shown) => {
    const ui = H.ui as any;
    vi.spyOn(ui.uiManager, 'currentScreen', 'get').mockReturnValue(screen);
    const dialog = vi.spyOn(ui, 'showRefusalDialog').mockImplementation(() => {});
    ui.showRestoreRefusal(characterRestoreRefusalText(3)!);
    expect(dialog).toHaveBeenCalledTimes(shown);
    vi.restoreAllMocks();
  });
});
