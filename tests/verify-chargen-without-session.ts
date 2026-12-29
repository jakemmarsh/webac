/**
 * BUG.chargen-without-session — a session the player left for the launcher draws nothing over it.
 *
 * Prod, AC1999 2026-12-29: World box clicked 1.2 s after the character list; the 0xF65A news that follows the list
 * (reference/ac1999 Server/Source/Client.cpp SendCharacterList) then redrew character select over the launcher. The
 * player pressed Create there and built a character for 27 minutes with no session; FINISH went nowhere.
 *
 * Real GameUI in happy-dom; only the launcher's own run() is stubbed.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { LauncherScreen, type LauncherChoice } from '../packages/renderer/src/launcher/LauncherScreen.js';
import { isLeftSessionEvent } from '../packages/renderer/src/session/SessionLiveness.js';

const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle'] as const;

describe('isLeftSessionEvent', () => {
  const drawn = ['serverName', 'charSelectNews', 'characterList', 'characterCreateResponse', 'characterRestoreResponse', 'enterWorldReady'];
  it('drops what the left session would draw, only while the launcher is up', () => {
    for (const t of drawn) {
      expect(isLeftSessionEvent(t, true), t).toBe(true);
      expect(isLeftSessionEvent(t, false), t).toBe(false);
    }
  });
  it('keeps the connection\'s own events (a close, an error, a refusal)', () => {
    for (const t of ['connected', 'disconnected', 'error', 'message', 'timeSync']) expect(isLeftSessionEvent(t, true), t).toBe(false);
  });
});

describe('character select never redraws over the launcher (real GameUI)', () => {
  const saved: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any; let container: any; let domWindow: any;
  beforeAll(async () => {
    domWindow = await loadDomWindow();
    installDomGlobals(domWindow, DOM_GLOBALS as never, saved);
    const { GameUI } = await import('../packages/renderer/src/ui/GameUI.js');
    container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new GameUI(container);
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(() => { restoreDomGlobals(DOM_GLOBALS as never, saved); });

  for (const era of ['eor', 'classicace-customdm', 'ac1999-retail'] as const) {
    it(`${era}: late news, world name and list leave the launcher alone; the next login draws again`, async () => {
      let enter!: (c: LauncherChoice) => void;
      vi.spyOn(LauncherScreen.prototype, 'run').mockImplementation(() => {
        container.querySelector('#game-ui-screens').innerHTML = ''; // the launcher's own prepareScreen
        return new Promise<LauncherChoice>((res) => { enter = res; });
      });
      ui.setClientRules(eraClientRules(eraProfile(era)!));
      ui.showCharacterSelect([], 5);
      const createButton = () => container.querySelector('[data-element-id="0x100003a0"], #charsel-world-panel');
      expect(createButton()).not.toBeNull();

      const done = ui.showLauncher({ bridgeUrl: 'ws://x', loadDirectory: () => new Promise<never>(() => {}) } as never);
      expect(createButton()).toBeNull();
      ui.setCharSelectNews('Welcome to AC1999!');
      ui.setWorldName('AC1999');
      ui.showCharacterSelect([], 5);
      expect(createButton()).toBeNull();

      enter({ world: null, account: 'a', password: 'p', connectUrl: 'ws://x' } as unknown as LauncherChoice);
      await done;
      ui.showConnectingScreen();
      ui.showCharacterSelect([], 5);
      expect(createButton()).not.toBeNull();
      ui.setCharSelectNews('');
    });
  }
});
