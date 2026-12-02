/**
 * DreamWeave graphics tiers in the real GameUI Options panel (happy-dom, no dats): the URL gate decides whether the
 * tier buttons or the retail layout shows, and the slow prompt's no-persist opener leaves the saved Options tab alone.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mountGameUI, stubLayoutRender, type GameUIFixture } from './_harness/gameui.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { createGfxSettings } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';

const gate = vi.hoisted(() => ({ open: true }));
vi.mock('../packages/renderer/src/dreamweave/gfx/GfxSettings.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../packages/renderer/src/dreamweave/gfx/GfxSettings.js')>();
  return { ...orig, gfxUiEnabled: (u: string | URL | null | undefined) => (gate.open ? orig.gfxUiEnabled(u) : false) };
});

const OPT_IDS = [
  0x10000208, 0x10000210, 0x10000211, 0x10000212, 0x10000213, 0x10000216, 0x10000217,
  0x10000218, 0x1000021a, 0x1000021d, 0x10000220, 0x10000221, 0x10000222, 0x1000050c,
  0x10000520, 0x10000521, 0x1000020d, 0x1000020e, 0x1000050b, 0x1000020f,
];

describe('GameUI Options: tier buttons gate and no-persist config opener', () => {
  let H: GameUIFixture;
  beforeAll(async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    H = await mountGameUI();
    const doc = H.win.document;
    H.ui.layoutRenderer = {
      renderPanel: (_id: number, parent: HTMLElement) => {
        const root = doc.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of OPT_IDS) { const el = doc.createElement('div'); root.appendChild(el); elements.set(id, el); }
        return {
          root, elements, setState: () => {}, setText: () => {}, setInteractive: () => {}, setVisible: () => {},
          setTexture: () => {}, onClick: () => {}, close: () => { root.remove(); },
        };
      },
      render: stubLayoutRender(H.win.document),
    };
    H.ui.setGfxController(createGfxSettings({ storage: null }), () => false);
  });
  afterAll(() => { H.teardown(); resetEdition(); });

  const hasTiers = (): boolean => !!H.ui.optionsPanel?.querySelector('[data-dw-gfx-tiers]');
  const savedTab = (): unknown => {
    const raw = H.win.localStorage.getItem('ac_options_settings_v1');
    return raw ? JSON.parse(raw).optionsTab : undefined;
  };

  it('gate closed: the retail Graphics layout shows, no tier buttons', () => {
    gate.open = false;
    H.ui.showOptionsConfigPage(false);
    expect(H.ui.optionsPanelPage).toBe('config');
    expect(hasTiers()).toBe(false);
    H.ui.toggleOptionsPanel();
    expect(H.ui.optionsPanelPage).toBeNull();
  });
  it('gate open: the tier buttons show', () => {
    gate.open = true;
    H.ui.showOptionsConfigPage(false);
    expect(hasTiers()).toBe(true);
    H.ui.toggleOptionsPanel();
  });
  it('showOptionsConfigPage(false) opens Config without saving the tab; the default path saves it', () => {
    H.win.localStorage.clear();
    H.ui.optionsSettings.optionsTab = 'gameplay';
    H.ui.showOptionsConfigPage(false);
    expect(H.ui.optionsPanelPage).toBe('config');
    expect(savedTab()).toBeUndefined();
    expect(H.ui.optionsSettings.optionsTab).toBe('gameplay');
    H.ui.toggleOptionsPanel();
    H.ui.showOptionsConfigPage();
    expect(savedTab()).toBe('config');
    H.ui.toggleOptionsPanel();
  });
});
