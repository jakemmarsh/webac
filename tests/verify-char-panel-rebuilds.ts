/**
 * PERF.char-panel-rebuilds (2026-12-21, prod telemetry): the resource beat's `textCanvasBurstAt` named the
 * character panel (`l0x2100002e:e0x1000023d`) as the top text-canvas source of ordinary play, bursts of 80-122
 * canvases at a time. GameUI.renderCharPanel rebuilds the whole panel on every refresh (each vital tick while
 * it is open, twice per kill) and every rebuild drew every text into a new canvas.
 *
 * The panel is still rebuilt whole, so nothing in it can go stale; a text the new build draws exactly as the
 * old one did now keeps the old build's canvas (CanvasBacking rebuildKeepingTextCanvases / keptTextCanvas,
 * keyed by ACFontRenderer's signature of what it drew).
 *
 * Driven through the real GameUI, the real LayoutRenderer and the real end-of-retail layouts and fonts in
 * happy-dom, with a 2D context that records every glyph blit. Counted with CanvasBacking's own counter
 * (`textCanvasCounts().tracked`, what `resource_beat.textCanvasesMade` reports). "Before" is the same refresh
 * with nothing on offer (a 2D context loss elsewhere makes every canvas of the old build one that may not be
 * kept, so the rebuild draws all of them, as it always did before this change): the numbers each test prints
 * and asserts, measured with this file:
 *
 *   refresh (canvases made; the panel shows 36 / 97)   before   after
 *   Attributes tab, a vital tick                          39       4   (the Health value + 3)
 *   Attributes tab, a kill (XP, then a stat)              78      10   (Total XP, XP for next level, unassigned XP; Stamina; + 6)
 *   Skills tab, a vital tick                             100       3   (no vital is on the page; + 3)
 *   Skills tab, a kill (XP, then a stat)                 200       9   (the three XP texts + 6)
 *
 * The "+ 3" per build are the tab labels' resting-state canvases (TAB_TRANSIENTS below), made and replaced
 * inside every build before and after this change.
 *
 * Every step also checks that what the player would see (the tree, every attribute and style, each canvas's
 * size and glyph blits, each scrolled offset) EQUALS a from-scratch rebuild of the same state.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import {
  canvasContextEvent, installTextCanvasRetirement, keptTextCanvas, keptTextCanvasCount, noteTextCanvasSig,
  rebuildKeepingTextCanvases, releaseCanvas, textCanvasCounts, trackTextCanvas,
} from '../packages/renderer/src/ui/CanvasBacking.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.js';

/**
 * Canvases every build of the panel makes and replaces before it returns, before this change and after it: the
 * layout draws each of the three tab labels in its resting state, and the open / closed state the panel puts
 * the tab in draws it again in that state's colour. The resting one is never shown and is retired with the
 * task; no build ends with it in the tree, so there is none to keep.
 */
const TAB_TRANSIENTS = 3;

const hasDats = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.local);

/** A 2D context that records what a canvas shows: every glyph blit since it was last sized, and the sheet it came from. */
class InkCtx {
  ink: string[] = [];
  /** What this canvas is when used as a source: a glyph sheet's pixels, or that sheet tinted. */
  label = '';
  fillStyle = '';
  globalCompositeOperation = '';
  private sx = 1;
  private sy = 1;
  constructor(private readonly canvas: { width: number; height: number }) {}
  cleared(): void { this.ink = []; this.sx = 1; this.sy = 1; }
  scale(x: number, y: number): void { this.sx *= x; this.sy *= y; }
  createImageData(w: number, h: number) { return { data: new Uint8ClampedArray(w * h * 4) }; }
  putImageData(d: { data: Uint8ClampedArray }): void { this.label = `sheet${this.canvas.width}x${this.canvas.height}:${d.data[0]},${d.data[1]}`; }
  fillRect(): void { if (this.globalCompositeOperation === 'source-in') this.label = `${this.label}|${this.fillStyle}`; }
  drawImage(src: object, ...a: number[]): void {
    const from = ctxs.get(src)?.label ?? '?';
    if (a.length === 2) { this.label = from; return; } // a tint's copy of its sheet
    this.ink.push(`${from}:${a.slice(0, 4).join(',')}>${a[4]},${a[5]}*${this.sx},${this.sy}`);
  }
  isContextLost(): boolean { return false; }
}
const ctxs = new WeakMap<object, InkCtx>();

describe.skipIf(!hasDats)('PERF.char-panel-rebuilds: the character panel keeps the text canvases that did not change', () => {
  let H: GameUIFixture;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let realGetContext: unknown;
  let realAddListener: unknown;
  const realSize: Partial<Record<'width' | 'height', PropertyDescriptor>> = {};
  /** addEventListener calls on canvases in the panel's lifetime: a kept canvas must not gather listeners. */
  let canvasListeners = 0;

  const flush = async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };
  const made = (): number => textCanvasCounts().tracked;
  const panel = (): HTMLElement => ui.charPanel as HTMLElement;
  const canvases = (): HTMLCanvasElement[] => [...panel().querySelectorAll('canvas')] as HTMLCanvasElement[];
  const canvasOf = (text: string): HTMLCanvasElement => {
    const c = canvases().find((x) => x.dataset.acRunText === text);
    if (!c) throw new Error(`no canvas shows "${text}"`);
    return c;
  };

  /** Everything a player could see of the panel: the tree, attributes, styles, each canvas's size and ink, scroll offsets. */
  function shown(): string {
    const out: string[] = [];
    const walk = (e: Element, depth: number): void => {
      const el = e as HTMLElement;
      const attrs = el.getAttributeNames().sort().map((n) => `${n}=${el.getAttribute(n)}`).join(' ');
      const c = el as unknown as HTMLCanvasElement;
      const ink = el.tagName === 'CANVAS' ? ` ${c.width}x${c.height} ink[${(ctxs.get(el)?.ink ?? []).join(' ')}]` : '';
      const scroll = el.scrollTop ? ` scrollTop=${el.scrollTop}` : '';
      out.push(`${' '.repeat(depth)}<${el.tagName} ${attrs}>${ink}${scroll}${el.children.length ? '' : el.textContent}`);
      for (const child of el.children) walk(child, depth + 1);
    };
    walk(panel(), 0);
    // The window comes to the front on every build (a counter): not part of what is compared.
    out[0] = out[0].replace(/z-index: \d+/, 'z-index: N');
    return out.join('\n');
  }

  /** The refresh as it was before this change: nothing of the old build may be kept, so every text is drawn anew. */
  function rebuildFromScratch(): void {
    canvasContextEvent('contextlost', {}); // a loss somewhere: every canvas drawn before it is suspect
    ui.renderCharPanel();
  }

  /**
   * One change: `change()` (which refreshes the panel the way the client does), then the checks. Returns the
   * canvases the incremental refresh made and those the from-scratch rebuild of the same state made.
   */
  async function step(change: () => void): Promise<{ after: number; before: number; view: string }> {
    const m0 = made();
    change();
    const after = made() - m0;
    await flush();
    const view = shown();
    for (const c of canvases()) expect(c.width, `a blank (released) canvas: ${c.dataset.acRunText}`).toBeGreaterThan(0);
    const m1 = made();
    rebuildFromScratch();
    const before = made() - m1;
    await flush();
    expect(view).toBe(shown());
    return { after, before, view };
  }

  const skill = (id: number, name: string, status: string, value: number, extra: Record<string, unknown> = {}) =>
    ({ id, name, status, base: value, effective: value, raises: 0, sac: status === 'Specialized' ? 3 : status === 'Trained' ? 2 : 1, pp: 0, ...extra });

  function freshCharacter(): void {
    const names = [...(ui.skillTable?.skills ?? new Map()).entries()].map(([id, s]) => [id, (s as { name: string }).name] as const)
      .filter(([, n]) => !!n).sort((a, b) => a[1].localeCompare(b[1]));
    ui.charInfo = {
      ...ui.charInfo,
      name: 'Probe', level: 12, heritage: 'Aluvian', gender: 'Male', heritageId: 1, genderId: 1, pkStatus: 'Non-Player Killer',
      totalXp: 150_000, unassignedXp: 4_321, xpToNextLevel: 9_876, skillCredits: 2,
      availableLuminance: 0n, maximumLuminance: 0n,
      attributes: Object.fromEntries(['strength', 'endurance', 'quickness', 'coordination', 'focus', 'self']
        .map((n, i) => [n, { base: 50 + i * 10, buffed: 50 + i * 10, raises: i, xp: 0 }])),
      vitals: {
        health: { current: 61, max: 80, raises: 0 }, stamina: { current: 90, max: 100, raises: 0 }, mana: { current: 70, max: 110, raises: 0 },
      },
      skills: names.map(([id, name], i) => skill(id, name, i % 3 === 0 ? 'Specialized' : i % 3 === 1 ? 'Trained' : 'Untrained', 100 + i)),
    };
    ui.levelXpTable = [0n, 0n, ...Array.from({ length: 30 }, (_, i) => BigInt((i + 1) * 20_000))];
    ui.selectedStatRow = null;
    ui.selectedSkillId = null;
    ui.statRaiseAwaiting = false;
  }
  const info = () => ui.charInfo;
  const set = (patch: Record<string, unknown>): void => { ui.charInfo = { ...ui.charInfo, ...patch }; };
  /** A vital tick as main.ts delivers it (refreshVitalsPanel = sync + refreshCharPanel; the sync is the charInfo write here). */
  const vitalTick = (): void => {
    set({ vitals: { ...info().vitals, health: { ...info().vitals.health, current: info().vitals.health.current + 1 } } });
    ui.refreshCharPanel();
  };
  /** A kill: the XP update, then a stat update (a vital), each with its own refresh, as the client gets them. */
  const kill = (): void => {
    set({ totalXp: info().totalXp + 137, unassignedXp: info().unassignedXp + 137, xpToNextLevel: info().xpToNextLevel - 137 });
    ui.refreshCharPanel();
    set({ vitals: { ...info().vitals, stamina: { ...info().vitals.stamina, current: info().vitals.stamina.current - 3 } } });
    ui.refreshCharPanel();
  };
  async function open(tab: 'attributes' | 'skills'): Promise<void> {
    if (ui.charPanelVisible) ui.toggleCharPanel();
    await flush();
    freshCharacter();
    ui.charPanelTab = tab;
    ui.toggleCharPanel();
    await flush();
  }
  const rows = (): HTMLElement[] => [...panel().querySelectorAll('[data-stat-row]')] as HTMLElement[];

  beforeAll(async () => {
    H = await mountGameUI();
    const proto = H.win.HTMLCanvasElement.prototype;
    realGetContext = proto.getContext;
    proto.getContext = function (this: { width: number; height: number }, id: string) {
      if (id !== '2d') return null;
      let c = ctxs.get(this);
      if (!c) { c = new InkCtx(this); ctxs.set(this, c); }
      return c;
    };
    // A real canvas is cleared whenever it is sized, to the same size too.
    for (const dim of ['width', 'height'] as const) {
      const d = Object.getOwnPropertyDescriptor(proto, dim)!;
      realSize[dim] = d;
      Object.defineProperty(proto, dim, { configurable: true, get: d.get, set(this: object, v: number) { d.set!.call(this, v); ctxs.get(this)?.cleared(); } });
    }
    realAddListener = proto.addEventListener;
    proto.addEventListener = function (this: object, ...a: unknown[]) {
      // Font sheets watch their own context (ACFontRenderer.watchContext); they are never in the panel.
      if (a[0] !== 'contextlost' && a[0] !== 'contextrestored') canvasListeners++;
      return (realAddListener as (...x: unknown[]) => unknown).apply(this, a);
    };
    installTextCanvasRetirement(H.win.document, H.win.MutationObserver);

    const dat = await import('@ac/dat-parser');
    const portal = openDat(DAT_PATHS.portal);
    const local = openDat(DAT_PATHS.local);
    dat.setMasterPropertyTypes(dat.parseMasterProperty(portal.getReader(0x39000001)));
    dat.registerStringTable(dat.parseStringTable(local.getReader(0x23000001)));
    const { LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.js');
    const tex = { getTextureDataURL: (id: number) => `data:tex-${id.toString(16)}`, getTextureDataURLWithAlpha: (id: number) => `data:tex-${id.toString(16)}` };
    ui = H.ui;
    ui.portalDb = portal;
    // The fonts' glyph sheets: stand-in pixels named after the surface (the recording context draws no pixels).
    ui.uiTextureOverride = new Proxy({
      getIconRGBA: (id: number) => ({ width: 256, height: 256, data: new Uint8Array(256 * 256 * 4).fill(1 + (id & 0x7f)) }),
    }, { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : () => null) });
    ui.layoutRenderer = new LayoutRenderer(local, tex as never, null);
    ui.layoutRenderer.setFontResolver((did: number) => ui.loadFontRenderer(did));
    ui.loadDatAsset('skills');
    ui.loadDatAsset('font');
    expect(ui.fontRenderer?.isReady).toBe(true);
    expect(ui.skillTable).toBeTruthy();
  }, 120_000);

  afterAll(() => {
    if (!H) return;
    if (ui?.charPanelVisible) ui.toggleCharPanel();
    const proto = H.win.HTMLCanvasElement.prototype;
    proto.getContext = realGetContext;
    proto.addEventListener = realAddListener;
    for (const dim of ['width', 'height'] as const) if (realSize[dim]) Object.defineProperty(proto, dim, realSize[dim]!);
    H.teardown();
  });

  it('the panel draws DAT-font canvases here (the list region the telemetry named), each with ink', async () => {
    await open('skills');
    const list = panel().querySelector('[data-element-id="0x1000022c"] [data-element-id="0x1000023d"]') as HTMLElement;
    expect(list.querySelectorAll('canvas').length).toBeGreaterThan(60);
    for (const c of canvases()) if ((c.dataset.acRunText ?? '').trim()) expect(ctxs.get(c)!.ink.length, c.dataset.acRunText).toBeGreaterThan(0);
  });

  it('Attributes tab, a vital tick: 39 canvases before, 4 after (the Health value + the 3 tab transients)', async () => {
    await open('attributes');
    const total = canvases().length;
    const first = await step(vitalTick);
    const second = await step(vitalTick);
    expect(first.view).not.toBe(second.view);
    expect(total).toBe(36);
    expect(second.before).toBe(total + TAB_TRANSIENTS);
    expect(second.after).toBe(1 + TAB_TRANSIENTS);
  });

  it('Attributes tab, a kill (two refreshes): 78 canvases before, 10 after', async () => {
    await open('attributes');
    const total = canvases().length;
    expect(2 * (total + TAB_TRANSIENTS)).toBe(78); // what a kill made before: two whole builds
    await step(kill);
    const m0 = made();
    kill();
    const after = made() - m0;
    await flush();
    expect(after).toBe(4 + 2 * TAB_TRANSIENTS); // Total XP, XP for next level, unassigned XP; then the Stamina value
    const view = shown();
    rebuildFromScratch();
    expect(shown()).toBe(view);
  });

  it('Skills tab: a vital tick 100 canvases before, 3 after; a kill 200 before, 9 after', async () => {
    await open('skills');
    const total = canvases().length;
    expect(total).toBe(97);
    const tick = await step(vitalTick);
    expect(tick.before).toBe(total + TAB_TRANSIENTS);
    expect(tick.after).toBe(TAB_TRANSIENTS); // no vital is on the Skills page
    const m0 = made();
    kill();
    const after = made() - m0;
    await flush();
    expect(after).toBe(3 + 2 * TAB_TRANSIENTS); // Total XP, XP for next level, unassigned XP
    expect(2 * (total + TAB_TRANSIENTS)).toBe(200); // what a kill made before
    const view = shown();
    rebuildFromScratch();
    expect(shown()).toBe(view);
  });

  it('a refresh with nothing changed draws no text again and shows the same panel', async () => {
    await open('skills');
    const view = shown();
    const kept0 = keptTextCanvasCount();
    const m0 = made();
    ui.refreshCharPanel();
    ui.refreshCharPanel();
    expect(made() - m0).toBe(2 * TAB_TRANSIENTS);
    // Every text shown, and each tab label once more (set again in its state by the panel: LayoutRenderer keeps it).
    expect(keptTextCanvasCount() - kept0).toBe(2 * (canvases().length + TAB_TRANSIENTS));
    await flush();
    expect(shown()).toBe(view);
    expect(textCanvasCounts().backed).toBeGreaterThanOrEqual(canvases().length);
  });

  describe('every kind of change shows what a from-scratch rebuild shows', () => {
    it('Attributes: XP gain, level up, an attribute raise, a buffed attribute, a vital raise', async () => {
      await open('attributes');
      const seen = new Set<string>();
      const changes: Array<() => void> = [
        () => { set({ totalXp: info().totalXp + 5000, unassignedXp: info().unassignedXp + 5000, xpToNextLevel: 4876 }); ui.refreshCharPanel(); },
        () => { set({ level: 13, skillCredits: 3, xpToNextLevel: 20_000 }); ui.refreshCharPanel(); },
        () => {
          const s = info().attributes.strength;
          set({ unassignedXp: info().unassignedXp - 110, attributes: { ...info().attributes, strength: { ...s, base: s.base + 1, buffed: s.buffed + 1, raises: s.raises + 1, xp: 110 } } });
          ui.refreshCharPanel();
        },
        () => { const s = info().attributes.focus; set({ attributes: { ...info().attributes, focus: { ...s, buffed: s.base + 35 } } }); ui.refreshCharPanel(); },
        () => { const h = info().vitals.health; set({ vitals: { ...info().vitals, health: { ...h, max: h.max + 1, raises: h.raises + 1 } } }); ui.refreshCharPanel(); },
        () => { set({ level: 275, availableLuminance: 1_000n, maximumLuminance: 1_000_000n }); ui.refreshCharPanel(); },
      ];
      for (const change of changes) {
        const { view, after, before } = await step(change);
        expect(seen.has(view), 'the change is visible').toBe(false);
        seen.add(view);
        expect(after).toBeLessThan(before / 3);
      }
    });

    it('Attributes: selecting a row, then another, and XP arriving with a row selected (the raise buttons)', async () => {
      await open('attributes');
      set({ unassignedXp: 0 });
      ui.refreshCharPanel();
      await flush();
      const none = shown();
      const first = await step(() => rows()[0].click());
      expect(ui.selectedStatRow).toBeTruthy();
      expect(first.view).not.toBe(none);
      const other = await step(() => rows()[rows().length - 1].click()); // a vital
      expect(other.view).not.toBe(first.view);
      const poor = other.view;
      // XP arrives: the raise buttons and the footer's lines change in the same refresh.
      const rich = await step(() => { set({ unassignedXp: 50_000_000 }); ui.refreshCharPanel(); });
      expect(rich.view).not.toBe(poor);
      const broke = await step(() => { set({ unassignedXp: 0 }); ui.refreshCharPanel(); });
      expect(broke.view).toBe(poor);
    });

    it('Skills: a raise, a skill trained, a buffed skill, selecting rows, and the list scroll kept', async () => {
      await open('skills');
      const list = (): HTMLElement => panel().querySelector('[data-element-id="0x1000022c"] [data-element-id="0x1000023d"]') as HTMLElement;
      list().scrollTop = 140;
      const seen = new Set<string>();
      const patchSkill = (i: number, patch: Record<string, unknown>): void => {
        set({ skills: info().skills.map((s: Record<string, unknown>, k: number) => (k === i ? { ...s, ...patch } : s)) });
      };
      const changes: Array<() => void> = [
        () => { const s = info().skills[4]; patchSkill(4, { base: s.base + 1, effective: s.effective + 1, raises: s.raises + 1, pp: 58 }); set({ unassignedXp: info().unassignedXp - 58 }); ui.refreshCharPanel(); },
        () => { patchSkill(2, { status: 'Trained', sac: 2 }); set({ skillCredits: info().skillCredits - 1 }); ui.refreshCharPanel(); },
        () => { const s = info().skills[7]; patchSkill(7, { effective: s.base + 40 }); ui.refreshCharPanel(); },
        () => { const s = info().skills[9]; patchSkill(9, { effective: s.base - 25 }); ui.refreshCharPanel(); },
        () => rows()[3].click(),
        () => rows()[20].click(),
        () => { set({ unassignedXp: 80_000_000 }); ui.refreshCharPanel(); },
      ];
      for (const change of changes) {
        const { view } = await step(change);
        expect(seen.has(view), 'the change is visible').toBe(false);
        seen.add(view);
        expect(list().scrollTop).toBe(140);
        expect(view).toContain('scrollTop=140');
      }
      expect(ui.selectedSkillId).not.toBeNull();
    });

    it('a tab switch and back: each page as a from-scratch build of it, and the page left starts at the top', async () => {
      await open('skills');
      const skills = shown();
      const attrs = await step(() => ui.toggleCharPage('attributes'));
      expect(attrs.view).not.toBe(skills);
      const back = await step(() => ui.toggleCharPage('skills'));
      expect(back.view).toBe(skills);
      // The tab buttons' own click path.
      const viaClick = await step(() => (panel().querySelector('[data-element-id="0x10000228"]') as HTMLElement).click());
      expect(viaClick.view).toBe(attrs.view);
    });

    for (const era of ['classic-dereth', 'ac1999-retail'] as const) {
      it(`${era}'s client rules: a vital tick, a kill, a selection and a raise, each as a from-scratch build`, async () => {
        ui.setClientRules(eraClientRules(eraProfile(era)));
        try {
          for (const tab of ['attributes', 'skills'] as const) {
            await open(tab);
            const total = canvases().length;
            const tick = await step(vitalTick);
            expect(tick.before).toBe(total + TAB_TRANSIENTS);
            expect(tick.after).toBeLessThanOrEqual(1 + TAB_TRANSIENTS);
            await step(kill);
            await step(() => rows()[1].click());
            await step(() => { set({ unassignedXp: 90_000_000 }); ui.refreshCharPanel(); });
          }
        } finally {
          ui.setClientRules(eraClientRules(null));
        }
      });
    }
  });

  describe('2D context loss and retirement', () => {
    it('a kept canvas that loses its context is drawn again on its restore, and is kept again after it', async () => {
      await open('attributes');
      ui.refreshCharPanel(); // every canvas here is now one a rebuild kept
      await flush();
      const view = shown();
      const kept = canvasOf('Probe');
      const ink = [...ctxs.get(kept)!.ink];
      expect(ink.length).toBeGreaterThan(0);
      canvasContextEvent('contextlost', kept);
      ctxs.get(kept)!.cleared(); // the browser hands it back blank
      expect(canvasContextEvent('contextrestored', kept)).toBe(true);
      expect(ctxs.get(kept)!.ink).toEqual(ink);
      expect(shown()).toBe(view);
      // Redrawn since the loss: the next refresh keeps it.
      ui.refreshCharPanel();
      expect(canvasOf('Probe')).toBe(kept);
    });

    it('a canvas lost and not restored yet is not kept: the refresh draws a new one in its place', async () => {
      await open('attributes');
      const view = shown();
      const lost = canvasOf('Probe');
      // Its loss makes every canvas drawn before it suspect (they may have lost their pixels unseen), so this
      // refresh draws all of them, as a rebuild always did.
      canvasContextEvent('contextlost', lost);
      ctxs.get(lost)!.cleared();
      const m0 = made();
      ui.refreshCharPanel();
      expect(made() - m0).toBe(canvases().length + TAB_TRANSIENTS);
      expect(canvasOf('Probe')).not.toBe(lost);
      expect(ctxs.get(canvasOf('Probe'))!.ink.length).toBeGreaterThan(0);
      await flush();
      expect(shown()).toBe(view);
      expect(lost.width).toBe(0); // the old one left the document: retired
      // And the build after that keeps everything again.
      const m1 = made();
      ui.refreshCharPanel();
      expect(made() - m1).toBe(TAB_TRANSIENTS);
    });

    it('closing the panel retires its canvases; reopening draws every one anew', async () => {
      await open('skills');
      const view = shown();
      const old = canvases();
      ui.toggleCharPanel();
      await flush();
      for (const c of old) expect(c.width).toBe(0);
      const m0 = made();
      ui.toggleCharPanel();
      await flush();
      expect(made() - m0).toBe(canvases().length + TAB_TRANSIENTS);
      for (const c of canvases()) { expect(old).not.toContain(c); expect(c.width).toBeGreaterThan(0); }
      expect(shown()).toBe(view);
    });

    it('a canvas the owner released, or one whose font sheets changed, is not kept', async () => {
      await open('attributes');
      const name = canvasOf('Probe');
      releaseCanvas(name);
      ui.refreshCharPanel();
      expect(canvasOf('Probe')).not.toBe(name);
      expect(canvasOf('Probe').width).toBeGreaterThan(0);
      await flush();
      // The UI font's sheet is loaded again (new pixels): everything drawn from the old one is drawn anew.
      const view = shown();
      const before = new Set(canvases());
      const r = ui.fontRenderer;
      r.initSpritesheet(256, 256, new Uint8Array(256 * 256 * 4).fill(1));
      ui.refreshCharPanel();
      const uiFontCanvases = canvases().filter((c) => !before.has(c));
      expect(uiFontCanvases.length).toBeGreaterThan(0);
      for (const c of uiFontCanvases) expect(ctxs.get(c)!.ink.length ? ctxs.get(c)!.ink[0] : 'sheet256x256:1,1').toContain('sheet256x256:1,1');
      expect(shown()).not.toBe(view);
    });
  });

  it('a label set again with the same text keeps its canvas (LayoutRenderer.setText); a changed one is replaced', async () => {
    await open('attributes');
    const handle = ui.charPanelHandle;
    const tab = (): HTMLCanvasElement => panel().querySelector('[data-element-id="0x10000229"] canvas') as HTMLCanvasElement;
    const first = tab();
    const text = first.dataset.acRunText ?? ui.charPanelHandle.elements.get(0x10000229).textContent;
    const view = shown();
    const m0 = made();
    handle.setText(0x10000229, 'Skills');
    expect(made() - m0).toBe(0);
    expect(tab()).toBe(first);
    expect(shown()).toBe(view);
    handle.setText(0x10000229, 'Skillz');
    expect(made() - m0).toBe(1);
    expect(tab()).not.toBe(first);
    await flush();
    expect(first.width).toBe(0);
    handle.setText(0x10000229, 'Skills');
    await flush();
    expect(shown()).toBe(view);
    expect(text).toBeDefined();
  });

  it('no listener is ever put on a text canvas (a kept canvas would gather them)', () => {
    expect(canvasListeners).toBe(0);
  });
});

describe('CanvasBacking.rebuildKeepingTextCanvases', () => {
  let H: GameUIFixture;
  beforeAll(async () => { H = await mountGameUI(); });
  afterAll(() => H?.teardown());

  const canvas = (sig: string | null, attrs: Record<string, string> = {}): HTMLCanvasElement => {
    const c = H.win.document.createElement('canvas') as HTMLCanvasElement;
    c.width = 10; c.height = 4;
    trackTextCanvas(c, () => { c.width = 10; c.height = 4; });
    if (sig !== null) noteTextCanvasSig(c, sig);
    for (const [k, v] of Object.entries(attrs)) c.setAttribute(k, v);
    return c;
  };
  const tree = (...kids: HTMLCanvasElement[]): HTMLElement => {
    const root = H.win.document.createElement('div') as HTMLElement;
    for (const k of kids) { const cell = H.win.document.createElement('div'); cell.appendChild(k); root.appendChild(cell); }
    H.container.appendChild(root);
    return root;
  };

  it('hands over a canvas drawn for the same signature once, as its maker left it; nothing outside a rebuild', () => {
    const a = canvas('sig-a', { style: 'position: absolute; left: 4px', 'data-ac-run-text': 'a', class: 'x', title: 't' });
    const a2 = canvas('sig-a');
    const b = canvas('sig-b');
    const unsigned = canvas(null);
    const old = tree(a, a2, b, unsigned);
    expect(keptTextCanvas('sig-a')).toBeNull();
    const got = rebuildKeepingTextCanvases(old, () => {
      old.remove();
      return [keptTextCanvas('sig-a'), keptTextCanvas('sig-a'), keptTextCanvas('sig-a'), keptTextCanvas('sig-c')];
    });
    expect(got).toEqual([a, a2, null, null]);
    expect(a.getAttributeNames().sort()).toEqual(['height', 'width']);
    expect(a.width).toBe(10);
    expect(a.parentNode).toBeNull();
    expect(b.parentNode).not.toBeNull(); // not asked for: left to retire with the old tree
    expect(keptTextCanvas('sig-b')).toBeNull();
  });

  it('never hands over a retired canvas, one drawn before a context loss, or one lost and not yet restored', () => {
    const retired = canvas('r');
    const stale = canvas('s');
    const old = tree(retired, stale);
    releaseCanvas(retired);
    canvasContextEvent('contextlost', {});
    const fresh = canvas('f');
    const lost = canvas('l');
    old.appendChild(fresh); old.appendChild(lost);
    canvasContextEvent('contextlost', lost);
    // `fresh` was drawn before `lost`'s loss too: only a redraw (its restore) makes a canvas current again.
    expect(rebuildKeepingTextCanvases(old, () => ['r', 's', 'f', 'l'].map((s) => keptTextCanvas(s)))).toEqual([null, null, null, null]);
    canvasContextEvent('contextrestored', lost);
    expect(rebuildKeepingTextCanvases(old, () => keptTextCanvas('l'))).toBe(lost);
  });

  it('scopes nest (an inner miss looks outside), take several roots, and end with the build even when it throws', () => {
    const outer = canvas('o');
    const inner = canvas('i');
    const oldOuter = tree(outer);
    const oldInner = tree(inner);
    const got = rebuildKeepingTextCanvases([oldOuter], () => rebuildKeepingTextCanvases(oldInner, () => [keptTextCanvas('i'), keptTextCanvas('o')]));
    expect(got).toEqual([inner, outer]);
    const again = canvas('t');
    const old = tree(again);
    expect(() => rebuildKeepingTextCanvases(old, () => { throw new Error('build failed'); })).toThrow('build failed');
    expect(keptTextCanvas('t')).toBeNull();
    expect(rebuildKeepingTextCanvases(null, () => keptTextCanvas('t'))).toBeNull();
  });
});
