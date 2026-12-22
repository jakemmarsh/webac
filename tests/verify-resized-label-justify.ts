/**
 * BUG.resized-label-stale-justify — a label keeps one place whether it was
 * placed by the panel's build or by the repaint a font heal runs after a 2D
 * context restore (LayoutRenderer.repaintAllLabels).
 *
 * Live, AC1999 (a GPU-process crash with the character panel open): the
 * "Attributes" / "Skills" tab labels jumped ~23 px right. The 1999 panel has
 * no Titles tab, so its two tabs are resized from the DAT's 92 px to 138 px
 * (ui/TabStripShare.ts) AFTER their labels were set; the label kept the
 * 92 px tab's CalcJustification offset until the heal's repaint justified it
 * in the 138 px tab. Retail justifies from the element's current rect at
 * every draw (UIElement_Text::DrawSelf @ 00467aa0 → CalcJustification @
 * 00467260; ResizeTo @ 00467a30 marks the text dirty), so the centred place
 * is the right one, and a resize now places the label again.
 *
 * The real GameUI and the real LayoutRenderer over the local DAT in
 * happy-dom, per era, with a stand-in font (fixed glyph size) whose heal the
 * test fires.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { unsupportedFeatures, eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';

const hasDats = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.local);
const GLYPH_W = 7;
const LINE_H = 15;

interface Placed { left: number; width: number; x: number; y: number; textW: number; state: string | undefined }

for (const era of ['ac1999-retail', 'eor', 'classic-dereth'] as const) {
  describe.skipIf(!hasDats)(`labels of resized elements, era ${era} (happy-dom + real LayoutRenderer)`, () => {
    let fx: GameUIFixture;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let ui: any;
    const heals: Array<() => void> = [];
    let canvasesMade = 0;
    const is1999 = era === 'ac1999-retail';

    beforeAll(async () => {
      fx = await mountGameUI();
      const dat = await import('@ac/dat-parser');
      const portal = openDat(DAT_PATHS.portal);
      const local = openDat(DAT_PATHS.local);
      dat.setMasterPropertyTypes(dat.parseMasterProperty(portal.getReader(0x39000001)));
      dat.registerStringTable(dat.parseStringTable(local.getReader(0x23000001)));
      const { LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.js');
      const tex = { getTextureDataURL: (id: number) => `data:tex-${id.toString(16)}`, getTextureDataURLWithAlpha: (id: number) => `data:tex-${id.toString(16)}` };
      const font = {
        isReady: true, needsRebuild: false, lineHeight: LINE_H, outlinePadding: { x: 1, y: 1 },
        measureText: (t: string) => t.length * GLYPH_W,
        renderTextToCanvas: (t: string, _c?: string, _s?: number, outline?: string) => {
          canvasesMade++;
          const c = document.createElement('canvas');
          c.width = t.length * GLYPH_W + (outline ? 2 : 0); c.height = LINE_H + (outline ? 2 : 0);
          return c;
        },
        renderWrappedTextToCanvas: () => document.createElement('canvas'),
        onHeal: (cb: () => void) => { heals.push(cb); return () => {}; },
      };
      ui = fx.ui;
      ui.layoutRenderer = new LayoutRenderer(local, tex as never, font as never);
      ui.setUnsupportedFeatures(unsupportedFeatures(eraProfile(era)));
      ui.setClientRules(eraClientRules(eraProfile(era)));
      ui.charInfo = { ...ui.charInfo, name: 'Probe', gender: 'Male', heritage: 'Aluvian' };
    }, 60_000);
    afterAll(() => fx?.teardown());

    const tab = (id: number): Placed | null => {
      const el = (ui.charPanel as HTMLElement).querySelector(`[data-element-id="0x${id.toString(16)}"]`) as HTMLElement | null;
      if (!el || el.style.display === 'none') return null;
      const canvas = el.querySelector(':scope > .layout-text canvas') as HTMLCanvasElement;
      const [x, y] = (canvas.dataset.acJustify ?? '').split(',').map(Number);
      const outline = canvas.dataset.acOutline ? 2 : 0;
      return {
        left: parseFloat(el.style.left), width: parseFloat(el.style.width), x, y, textW: canvas.width - outline,
        state: (el.querySelector(':scope > .layout-text') as HTMLElement).dataset.acState,
      };
    };
    const tabs = (): Array<Placed | null> => [0x10000228, 0x10000229, 0x10000538].map(tab);
    function openSkills(): void {
      ui.charPanelTab = 'skills';
      if (!ui.charPanelVisible) ui.toggleCharPanel(); else ui.renderCharPanel();
    }

    it(is1999 ? 'the two 138 px tabs: each label centred in its resized tab' : 'the three 92 px DAT tabs: each label centred in its tab', () => {
      openSkills();
      const built = tabs();
      expect(built.map((t) => t && [t.left, t.width])).toEqual(is1999 ? [[0, 138], [138, 138], null] : [[0, 92], [92, 92], [184, 92]]);
      for (const t of built) {
        if (!t) continue;
        // CalcJustification centred, no margins on the tab template: (W >> 1) - (textW >> 1).
        expect(t.x).toBe((t.width >> 1) - (t.textW >> 1));
      }
      // The open tab is in 0xc, the rest in 0xb (UIElement_Panel::Update @ 0046bd00): the resize kept the state's label.
      expect(built.map((t) => t?.state)).toEqual(is1999 ? ['b', 'c', undefined] : ['b', 'c', 'b']);
    });

    it('the repaint a font heal runs (after a 2D context restore) leaves every tab label where the build put it', () => {
      openSkills();
      const built = tabs();
      expect(heals.length).toBeGreaterThan(0);
      for (const heal of heals) heal();
      expect(tabs()).toEqual(built);
      // And a rebuild after the heal is the same again.
      ui.renderCharPanel();
      expect(tabs()).toEqual(built);
    });

    it('placing a resized label again draws no new text canvas', async () => {
      openSkills();
      const handle = ui.charPanelHandle;
      const el = handle.elements.get(0x10000228) as HTMLElement;
      const canvas = el.querySelector(':scope > .layout-text canvas') as HTMLCanvasElement;
      const before = canvasesMade;
      const w = parseFloat(el.style.width);
      handle.resizeElement(0x10000228, w + 40, 25);
      expect(canvasesMade).toBe(before);
      expect(el.querySelector(':scope > .layout-text canvas')).toBe(canvas);
      expect(canvas.dataset.acJustify!.split(',')[0]).toBe(String(((w + 40) >> 1) - (((canvas.width - (canvas.dataset.acOutline ? 2 : 0))) >> 1)));
      handle.resizeElement(0x10000228, w, 25);
      expect(tab(0x10000228)!.x).toBe((w >> 1) - (tab(0x10000228)!.textW >> 1));
    });

    it('sweep: every panel page built in this era keeps every label where it is through the heal repaint (and gains or loses none)', () => {
      const doc = fx.win.document;
      const snapshot = (): string[] => ([...doc.querySelectorAll('.layout-text')] as HTMLElement[]).map((w) => {
        const host = w.parentElement as HTMLElement;
        const c = w.querySelector('canvas') as HTMLCanvasElement | null;
        return `${host.dataset.elementId ?? '?'} ${host.style.width}x${host.style.height} @${c?.dataset.acJustify ?? 'flex'} ${c ? `${c.width}x${c.height}` : 'span'} s=${w.dataset.acState ?? ''}`;
      });
      const pages: Array<[string, () => void]> = [
        ['hud', () => { ui.uiManager.setScreen('game'); ui.renderHUD(); }],
        ['char attributes', () => ui.toggleCharPage('attributes')],
        ['char skills', () => ui.toggleCharPage('skills')],
        ['char titles', () => ui.toggleCharPage('titles')],
        ['magic spells', () => ui.toggleMagicPage('spells')],
        ['magic components', () => ui.toggleMagicPage('components')],
        ['magic research', () => ui.toggleMagicPage('research')],
        ['social allegiance', () => ui.toggleSocialPage('allegiance')],
        ['social fellowship', () => ui.toggleSocialPage('fellowship')],
        ['social friends', () => ui.toggleSocialPage('friends')],
        ['social squelch', () => ui.toggleSocialPage('squelch')],
        ['world map', () => ui.toggleWorldPage('map')],
        ['world house', () => ui.toggleWorldPage('house')],
        ['options gameplay', () => ui.toggleOptionsPage('gameplay')],
        ['options character', () => ui.toggleOptionsPage('character')],
        ['options chat', () => ui.toggleOptionsPage('chat')],
        ['options config', () => ui.toggleOptionsPage('config')],
        ['inventory', () => ui.toggleInventory()],
        ['contracts', () => ui.toggleContractPage('contracts')],
      ];
      const moved: string[] = [];
      let labels = 0;
      for (const [name, open] of pages) {
        try { open(); } catch { continue; }
        const built = snapshot();
        labels += built.length;
        for (const heal of heals) heal();
        const healed = snapshot();
        if (healed.length !== built.length) moved.push(`${name}: ${built.length} labels -> ${healed.length}`);
        built.forEach((b, i) => { if (healed[i] !== undefined && healed[i] !== b) moved.push(`${name}: ${b}  ->  ${healed[i]}`); });
      }
      expect(labels).toBeGreaterThan(50);
      expect(moved).toEqual([]);
    });
  });
}
