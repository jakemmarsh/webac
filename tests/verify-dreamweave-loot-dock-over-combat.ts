/**
 * DreamWeave: a corpse / chest opened while in combat mode must be lootable. Every transaction-dock
 * panel's host draws above the combat window in the DreamWeave edition, and still under the floating
 * panels (owner ruling 2026-12-01: all dock panels). Upstream keeps retail's order (combat window over
 * the dock).
 *
 * Behavioral: the real GameUI in happy-dom, reading the z-index the dock host actually receives.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { ZLayer } from '@ac/renderer/ui/ZIndexRegistry.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;
const IDS = [0x10000063, 0x10000064, 0x10000066, 0x10000067, 0x10000068, 0x10000069, 0x1000006a, 0x1000006b];

describe('DreamWeave: the loot dock draws over the combat window', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const mod = await import('../packages/renderer/src/ui/GameUI.js');
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new mod.GameUI(container);
    ui.layoutRenderer = {
      renderPanel: (_layoutId: number, parent: HTMLElement) => {
        const root = domWindow.document.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of IDS) { const el = domWindow.document.createElement('div'); root.appendChild(el); elements.set(id, el); }
        return { root, elements, setText: () => {}, setInteractive: () => {}, setVisible: () => {}, setTexture: () => {}, setState: () => {}, setEnabled: () => {}, onClick: () => {}, close: () => { root.remove(); }, destroy: () => { root.remove(); } };
      },
      render: (layoutId: number, parent: HTMLElement) => ui.layoutRenderer.renderPanel(layoutId, parent),
    };
    ui.soundPlayer = { playGameSound: () => {} };
    ui.audioManager = null;
  });
  afterEach(() => { ui.hideContainerPanel(); resetEdition(); });
  afterAll(() => { restoreDomGlobals(DOM_GLOBALS, saved); });

  const dockZ = (panel = 'container'): number => {
    const host = domWindow.document.querySelector(`[data-dock-panel="${panel}"]`) as HTMLElement | null;
    expect(host).not.toBeNull();
    return Number(host!.style.zIndex);
  };

  it('DreamWeave edition: the container dock is above the combat window and below the panels', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    ui.showContainerPanel(0x80001234, [{ guid: 1, name: 'Apple', iconDid: 0, stackSize: 1 }]);
    const z = dockZ();
    expect(z).toBeGreaterThan(ZLayer.HUD_COMBAT_BAR);
    expect(z).toBeLessThan(ZLayer.PANEL_BASE);
  });

  it('DreamWeave edition: a non-container dock panel (salvage) is above the combat window too', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    ui.showSalvagePanel(0x80005678);
    try {
      const z = dockZ('salvage');
      expect(z).toBeGreaterThan(ZLayer.HUD_COMBAT_BAR);
      expect(z).toBeLessThan(ZLayer.PANEL_BASE);
    } finally { ui.hideSalvagePanel(); }
  });

  it('upstream edition: the container dock keeps the retail tier, under the combat window', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    ui.showContainerPanel(0x80001234, [{ guid: 1, name: 'Apple', iconDid: 0, stackSize: 1 }]);
    expect(dockZ()).toBe(ZLayer.HUD_BOTTOM_BAR);
  });
});
