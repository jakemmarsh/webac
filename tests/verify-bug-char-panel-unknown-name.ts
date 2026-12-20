/**
 * BUG.char-panel-unknown-name — a new character's Character panel read
 * "Unknown" above its heritage line (prod, 2026-12-20).
 *
 * The page's data (GameUI.charInfo) started as a made-up character
 * ("Unknown", Male Aluvian, Non-Player Killer) and was filled only by
 * syncFromPlayerState, which main.ts called from the frame loop once the game
 * had started and from the PlayerDescription handler only when the description
 * carried an enchantment. restoreUIState (the saved panel layout) runs when the
 * gameplay UI comes up, before the first frame: a Character panel saved open
 * was drawn for a character with no enchantment (every new one) from the
 * placeholder, and nothing redrew it until a stat changed.
 *
 * Retail: gmStatManagementUI::RecvNotice_PlayerDescReceived @ 004efcf0 →
 * Update @ 004f0020 redraws the whole page from each description;
 * UpdateCharacterInfo @ 004f0770 takes the name from the player's weenie
 * (ACCWeenieObject::GetObjectName @ 0058ea10, empty while it is unknown) and
 * AppraisalSystem::InqGenderHeritageDisplay @ 005b5ae0 leaves out a gender /
 * heritage of 0; UpdatePKStatus @ 004f00a0 words the player's own PK state.
 *
 * main.ts is a bootstrap module that cannot be imported, so these drive the
 * GameUI half the handlers call (playerDescriptionReceived, clearCharacterInfo,
 * setPKStatus, syncFromPlayerState) with a real PlayerState in happy-dom.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { Gender, PlayerKillerStatus } from '@ac/shared';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });

const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;

const VIAMONTIAN = 4; // ACE HeritageGroup.Viamontian
const ALUVIAN = 1;

describe('BUG.char-panel-unknown-name — the character page is the server\'s description, never a placeholder', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let PlayerState: any;

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const gameUiMod = await import('../packages/renderer/src/ui/GameUI.js');
    const playerStateMod = await import('../packages/renderer/src/player/PlayerState.js');
    PlayerState = playerStateMod.PlayerState;

    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new gameUiMod.GameUI(container);

    // The stub layout handle of verify-bug-char-panel-vitals-stale-on-tick.ts:
    // layout 0x2100002e's tab container, tab buttons and panes, with the
    // inherited chrome ids the stat-pane renderer binds into.
    const IDS = [0x10000227, 0x10000228, 0x10000229, 0x10000538, 0x1000022a, 0x10000539, 0x1000022b, 0x1000022c];
    ui.layoutRenderer = {
      renderPanel: (_layoutId: number, parent: HTMLElement) => {
        const root = domWindow.document.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        const chrome = (parentEl: HTMLElement, id: number, ...kids: HTMLElement[]): HTMLElement => {
          const el = domWindow.document.createElement('div');
          el.setAttribute('data-element-id', `0x${id.toString(16)}`);
          for (const k of kids) el.appendChild(k);
          parentEl.appendChild(el);
          return el;
        };
        for (const id of IDS) {
          const el = domWindow.document.createElement('div');
          root.appendChild(el);
          elements.set(id, el);
        }
        for (const paneId of [0x1000022b, 0x1000022c]) {
          const pane = elements.get(paneId)!;
          const page = chrome(pane, 0x10000226);
          for (const id of [0x10000231, 0x10000232, 0x10000233, 0x100005c5, 0x100005c6, 0x10000234, 0x10000235]) chrome(page, id);
          const mk = (id: number): HTMLElement => { const d = domWindow.document.createElement('div'); d.setAttribute('data-element-id', `0x${id.toString(16)}`); return d; };
          chrome(page, 0x10000236, mk(0x2), mk(0x10000237), mk(0x10000238));
          for (const id of [0x1000023a, 0x1000023b, 0x1000023d, 0x1000023e, 0x10000247, 0x10000240, 0x10000241]) chrome(page, id);
        }
        const titlesPane = elements.get(0x10000539)!;
        for (const id of [0x1000052e, 0x1000052f, 0x10000531, 0x10000532, 0x10000533, 0x10000535]) chrome(titlesPane, id);
        return {
          root, elements,
          setState: () => {}, setText: () => {}, setInteractive: () => {}, setVisible: () => {},
          setTexture: () => {}, onClick: () => {}, close: () => { root.remove(); },
        };
      },
      render: (_layoutId: number, parent: HTMLElement) => (ui.layoutRenderer.renderPanel(_layoutId, parent)),
    };
  });

  afterAll(() => {
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  beforeEach(() => {
    if (ui.charPanelVisible) ui.toggleCharPanel();
    ui.charPanelVisible = false;
    ui.charPanel = null;
    ui.charPanelHandle = null;
    ui.charPanelTab = 'attributes';
    ui.clearCharacterInfo();
  });

  /** The text the open panel shows in header element `id` (0x10000231 name / 232 heritage line / 233 PK line). */
  function header(id: number): string {
    const els = [...(ui.charPanel as HTMLElement).querySelectorAll(`[data-element-id="0x${id.toString(16)}"]`)] as HTMLElement[];
    return els.map((e) => e.textContent ?? '').join('').trim();
  }
  const NAME = 0x10000231, HERITAGE = 0x10000232, PK = 0x10000233;

  /** A character as its PlayerDescription leaves PlayerState (main.ts onPlayerDescription). */
  function described(name: string, heritage: number, gender: number): unknown {
    const state = new PlayerState();
    state.name = name;
    state.heritage = heritage;
    state.gender = gender;
    state.vitals.initToMax(state.attributes);
    return state;
  }

  it('the reported path: a panel restored open before any description shows no made-up character', () => {
    // restoreUIState → setUIState when the gameplay UI comes up (the panel was left open last session).
    ui.setUIState({ charPanelVisible: true });
    expect(ui.charPanelVisible).toBe(true);
    expect(header(NAME)).toBe('');
    expect(header(HERITAGE)).toBe('');
    expect(header(PK)).toBe('');
    const all = (ui.charPanel as HTMLElement).textContent ?? '';
    expect(all).not.toContain('Unknown');
    expect(all).not.toContain('Aluvian');
  });

  it('a description with no enchantment fills the open panel at once (RecvNotice_PlayerDescReceived)', () => {
    ui.setUIState({ charPanelVisible: true });
    // A brand-new character: no vitae, no buffs. The handler's only sync used to sit in the enchantments branch.
    const state = described('Tester', VIAMONTIAN, Gender.Female);
    ui.setPKStatus(PlayerKillerStatus.NPK);
    ui.playerDescriptionReceived(state);
    ui.setTitlesData([{ id: 7, name: 'War Mage' }], 7);
    expect(header(NAME)).toBe('Tester');
    expect(header(HERITAGE)).toBe('Female Viamontian War Mage');
    expect(header(PK)).toBe('Non-Player Killer');
  });

  it('the description reaches the data even with the panel closed, so opening it later is right (pin)', () => {
    ui.setPKStatus(PlayerKillerStatus.NPK);
    ui.playerDescriptionReceived(described('Tester', ALUVIAN, Gender.Male));
    ui.toggleCharPanel();
    expect(header(NAME)).toBe('Tester');
    expect(header(HERITAGE)).toBe('Male Aluvian');
  });

  it('the opposite failure: the next character\'s panel never opens on the last character', () => {
    ui.setPKStatus(PlayerKillerStatus.PK);
    ui.playerDescriptionReceived(described('First', ALUVIAN, Gender.Male));
    ui.setTitlesData([{ id: 7, name: 'War Mage' }], 7);
    ui.toggleCharPanel();
    expect(header(NAME)).toBe('First');
    ui.toggleCharPanel(); // teardownWorldState: closeAllPanels, then clearCharacterInfo
    ui.clearCharacterInfo();

    ui.setUIState({ charPanelVisible: true }); // the next session's HUD, before its description
    const all = (ui.charPanel as HTMLElement).textContent ?? '';
    expect(all).not.toContain('First');
    expect(all).not.toContain('War Mage');
    expect(all).not.toContain('Player Killer');

    ui.setPKStatus(PlayerKillerStatus.NPK);
    ui.playerDescriptionReceived(described('Second', VIAMONTIAN, Gender.Female));
    expect(header(NAME)).toBe('Second');
    expect(header(HERITAGE)).toBe('Female Viamontian');
    expect(header(PK)).toBe('Non-Player Killer');
  });

  it('the PK line survives the frame loop\'s sync (it was put back to Non-Player Killer every frame)', () => {
    const state = described('Tester', ALUVIAN, Gender.Male);
    ui.setPKStatus(PlayerKillerStatus.PK);
    ui.playerDescriptionReceived(state);
    ui.syncFromPlayerState(state); // main.ts frameStep
    ui.toggleCharPanel();
    expect(header(PK)).toBe('Player Killer');
    // A later PrivateUpdatePropertyInt(PlayerKillerStatus): setPKStatus + refreshCharPanel.
    ui.setPKStatus(PlayerKillerStatus.PKLite);
    ui.syncFromPlayerState(state);
    ui.refreshCharPanel();
    expect(header(PK)).toBe('Player Killer Lite');
  });

  it('a gender / heritage the server did not send is left out, not "Unknown" (InqGenderHeritageDisplay)', () => {
    ui.playerDescriptionReceived(described('Tester', 0, 0));
    expect(ui.charHeritageLine()).toBe('');
    ui.playerDescriptionReceived(described('Tester', VIAMONTIAN, 0));
    expect(ui.charHeritageLine()).toBe('Viamontian');
    ui.playerDescriptionReceived(described('Tester', 0, Gender.Female));
    expect(ui.charHeritageLine()).toBe('Female');
  });

  it('the player\'s name is the description\'s, in every per-character reader of the page data', () => {
    ui.playerDescriptionReceived(described('Tester', ALUVIAN, Gender.Male));
    expect(ui.charInfo.name).toBe('Tester');
    ui.clearCharacterInfo();
    expect(ui.charInfo.name).toBe('');
  });
});
