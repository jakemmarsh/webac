/**
 * MON.text-canvas-loose-macro-tab (2026-12-29, prod): a macro player's page reached 1,165 text canvases that were
 * backed and out of the document, 65 % of them `n:vvs-text`. A plugin window's redraw outlived the window: the
 * VirindiTank model keeps the last one it was drawn with (load, a stored document changed elsewhere, a late save)
 * and the hotkeys keep theirs, so a window opened once and closed (Options > Remote closes the main one) went on
 * being rebuilt out of the document. Each rebuild cut the previous build out of its named window, and nothing
 * retires a tree that never was in the document: it waits for the garbage collector.
 *
 * Driven through the real GameUI, VTankWindow and RoutineSync (its bridge scripted) in happy-dom.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { emptyRoutineDoc, type RoutineDoc, type RoutineProfile } from '../packages/shared/src/routines/index.js';
import type { RoutineStatus } from '../packages/renderer/src/agent/RoutineEngine.js';
import { RoutineSync } from '../packages/renderer/src/agent/RoutineSync.js';
import type { VTankSource } from '../packages/renderer/src/ui/automation/VTankWindow.js';
import { installTextCanvasRetirement, releaseCanvas, takeTextCanvasWindow, textCanvasCounts } from '../packages/renderer/src/ui/CanvasBacking.js';
import { renderVvsText } from '../packages/renderer/src/ui/automation/vvsText.js';
import { UbMaps } from '../packages/renderer/src/ui/maps/UbMaps.js';

let H: GameUIFixture;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ui = () => H.ui as any;

/** What a canvas drew: every fillText with its colour and font, since its last resize (a real canvas clears on resize). */
class InkCtx {
  ink: string[] = [];
  font = '';
  fillStyle = '';
  textBaseline = '';
  private size = '';
  static measures = 0;
  constructor(private readonly canvas: { width: number; height: number }) {}
  private fresh(): void { const s = `${this.canvas.width}x${this.canvas.height}`; if (s !== this.size) { this.size = s; this.ink = []; } }
  measureText(s: string) { InkCtx.measures++; return { width: s.length * 5.4 }; }
  fillText(ch: string, x: number, y: number): void { this.fresh(); this.ink.push(`${ch}@${x},${y}:${this.fillStyle}:${this.font}`); }
  isContextLost(): boolean { return false; }
  // What the HUD's own canvases (the radar, the compass) call when showGame draws them.
  clearRect(): void {}
  fillRect(): void {}
  strokeRect(): void {}
  beginPath(): void {}
  closePath(): void {}
  arc(): void {}
  moveTo(): void {}
  lineTo(): void {}
  fill(): void {}
  stroke(): void {}
  save(): void {}
  restore(): void {}
  translate(): void {}
  rotate(): void {}
  scale(): void {}
  setTransform(): void {}
  drawImage(): void {}
  createImageData(w: number, h: number) { return { data: new Uint8ClampedArray(w * h * 4) }; }
  putImageData(): void {}
}
const ctxs = new WeakMap<object, InkCtx>();
let realGetContext: unknown;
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
  installTextCanvasRetirement(H.win.document, H.win.MutationObserver);
});
afterAll(() => {
  ui().setAutomationSource(null);
  H.win.HTMLCanvasElement.prototype.getContext = realGetContext;
  H.teardown();
});

const profile = (points = 2): RoutineProfile => ({
  name: 'Hunt', modules: { buffs: true, vitals: true, combat: true, looting: true, navigation: true, inventory: true, service: false },
  initialState: 'Default', macro: true, ruleFiring: 'once', loot: [], buffSets: [], navRoute: 'loop',
  routes: [{ name: 'loop', mode: 'circular', points: Array.from({ length: points }, (_, i) => `${(40 + i / 10).toFixed(1)}N, ${(30 + i / 10).toFixed(1)}E`), stops: [] }],
  states: [
    { name: 'Default', rules: [{ label: 'Rule 1', when: [{ kind: 'died' }], do: [{ kind: 'set-state', state: 'dead' }] }] },
    { name: 'dead', rules: [{ label: 'Rule 2', when: [{ kind: 'always' }], do: [{ kind: 'set-state', state: 'Default' }] }] },
  ],
  settings: { EnableCombat: true, EnableNav: true },
});
const docWith = (p: RoutineProfile): RoutineDoc => ({ ...emptyRoutineDoc('local-eor', 'tester'), profiles: [p] });

/** A scripted macro: `second(i)` is what the world looks like i seconds into the run. */
function macro(doc: RoutineDoc, sync?: RoutineSync) {
  const s = {
    now: 1_700_000_000_000, xp: 5000,
    status: { running: false, paused: false, profile: null, state: null, acting: null, last: [] } as RoutineStatus,
    stats: { startedAt: 1_700_000_000_000 as number | null, xpGained: 0, kills: 0, deaths: 0, kept: 0, left: 0, sold: 0, rebuffs: 0, stateTime: {} as Record<string, number> },
    history: [] as string[], live: {} as Record<string, string | number | boolean>, reports: [] as string[],
  };
  const base: Record<string, unknown> = {
    load: async () => ({ ok: true, doc: structuredClone(doc) }), save: async (d: unknown) => ({ ok: true, doc: d }),
    status: () => s.status, stats: () => s.stats, current: () => null, character: () => 'Tester', coords: () => '42.1N, 33.6E',
    now: () => s.now, pluginHotkeys: () => [], items: () => [], spells: () => [], buffs: () => [], history: () => s.history,
    setting: (n: string) => s.live[n], setSetting: (n: string, v: string | number | boolean) => { s.live[n] = v; },
    report: (t: string) => { s.reports.push(t); }, spellTable: () => null, selection: () => null,
    run: (p: RoutineProfile) => { s.status = { ...s.status, running: true, paused: false, profile: p.name, state: p.initialState, spent: [] }; return { ok: true, message: '' }; },
    pause: () => { s.status = { ...s.status, paused: true }; return { ok: true, message: '' }; },
    resume: () => { s.status = { ...s.status, paused: false }; return { ok: true, message: '' }; },
    stop: () => { s.status = { ...s.status, running: false }; return { ok: true, message: '' }; },
  };
  if (sync) Object.assign(base, { load: () => sync.load(), save: (d: unknown, b?: RoutineDoc | null) => sync.save(d, b), check: (since: string) => sync.check(since) });
  const source = new Proxy(base, { get: (t, k) => (k in t ? t[k as string] : () => ({ ok: true, message: '' })) }) as unknown as VTankSource;
  /** One second of the run: a new acting rule and history line, experience, a kill every 5 s, the waypoint every 3 s. */
  const second = (i: number): void => {
    s.now += 1000;
    s.xp += 137;
    s.stats = { ...s.stats, xpGained: s.stats.xpGained + 137, kills: s.stats.kills + (i % 5 === 0 ? 1 : 0) };
    const p = String(i % 60).padStart(2, '0');
    s.history = [...s.history, `00:00:${p} combat: attack Drudge ${i}`].slice(-60);
    s.status = { ...s.status, acting: `attack Drudge ${i}`, nav: { route: 'loop', point: Math.floor(i / 3) % 60, done: false } } as RoutineStatus;
  };
  return { s, source, second };
}

const flush = async (ms = 0) => { await new Promise((r) => setTimeout(r, ms)); await new Promise((r) => setTimeout(r, 0)); };

/** The bridge's /routines store behind the real RoutineSync; each request takes a few ms. */
function bridge(doc: RoutineDoc) {
  const state = { doc: structuredClone(doc), stamp: Date.parse('2026-12-29T00:00:00Z'), down: false };
  state.doc.updatedAt = new Date(state.stamp).toISOString();
  const reply = (json: unknown) => ({ ok: true, status: 200, json: async () => structuredClone(json) });
  const sync: RoutineSync = new RoutineSync(
    () => ({ bridgeUrl: 'wss://bridge.example/', requestRoutinesGrant: () => queueMicrotask(() => sync.onGrant({ token: 't', server: doc.server, account: doc.account })) }) as never,
    (async (url: string, init: { method: string; body?: string }) => {
      const body = init.body;
      if (state.down) throw new Error('no route');
      await new Promise((r) => setTimeout(r, 2));
      if (init.method === 'PUT') { state.stamp += 1000; state.doc = { ...JSON.parse(body!), updatedAt: new Date(state.stamp).toISOString() }; return reply(state.doc); }
      const since = /since=([^&]+)/.exec(url)?.[1];
      return reply(since && decodeURIComponent(since) === state.doc.updatedAt ? { unchanged: true } : state.doc);
    }) as unknown as typeof fetch,
    () => null,
  );
  sync.onStored((d) => ui().automationStoredElsewhere(d)); // main.ts
  /** Another tab or device stores a profile named `name` (the last one it stored goes). */
  const elsewhere = (name: string): void => {
    state.stamp += 1000;
    state.doc = { ...state.doc, updatedAt: new Date(state.stamp).toISOString(), profiles: [state.doc.profiles[0], { ...profile(), name }] };
  };
  return { sync, state, elsewhere };
}

const vtWin = () => ui().hudContainer.querySelector('[data-vtank-window]') as HTMLElement | null;
/** What the canvases under `root` show (a space draws nothing). */
const ink = (root: Element) => [...root.querySelectorAll('canvas')].map((c) => (ctxs.get(c)?.ink ?? []).map((g) => g[0]).join('')).join('|');
/** Loose canvases made since the last take are held here, so a collection mid-run can't change the count (prod's come and go with the GC). */
const held: unknown[] = [];

async function start(open: 'closed' | 'open' | 'never') {
  const d = docWith(profile());
  const b = bridge(d);
  const m = macro(d, b.sync);
  const proto = H.win.HTMLCanvasElement.prototype;
  const get = proto.getContext;
  proto.getContext = function (this: object, id: string) { held.push(this); return get.call(this, id); };
  ui().setAutomationSource(m.source);
  if (open === 'never') await ui().vtankModel.load(() => {});
  else { ui().toggleAutomationWindow(); await flush(20); expect(vtWin()).not.toBeNull(); if (open === 'closed') { ui().toggleAutomationWindow(); expect(vtWin()).toBeNull(); } }
  ui().vtankModel.runMacro(true, () => {});
  await flush(20);
  takeTextCanvasWindow();
  const made0 = textCanvasCounts().tracked;
  const done = async () => {
    await flush(20);
    const w = takeTextCanvasWindow();
    if (vtWin()) ui().toggleAutomationWindow();
    for (const k of [...ui().vtankWindows.keys()]) ui().closeVTankAux(k);
    ui().setAutomationSource(null);
    proto.getContext = get;
    held.length = 0;
    await flush();
    return { made: textCanvasCounts().tracked - made0, loose: w.loose, at: w.looseAt, pct: w.looseAtPct };
  };
  return { b, m, done };
}

/** 15 minutes of a macro (one beat), another tab of the account storing a change every 30 s. */
async function otherTabRun(open: 'closed' | 'open' | 'never') {
  const { b, m, done } = await start(open);
  let taken = 0;
  for (let i = 1; i <= 900; i++) {
    m.second(i);
    if (i % 30 === 15) b.elsewhere(`Other ${i}`);
    ui().tickAutomation();
    if (i % 30 === 0 || i % 30 === 1) { await flush(8); if (ui().vtankModel.document.profiles.some((p: RoutineProfile) => p.name.startsWith('Other'))) taken++; }
  }
  expect(taken).toBeGreaterThan(25); // the re-check really took the other tab's changes in
  return done();
}

describe('a closed plugin window is not drawn (MON.text-canvas-loose-macro-tab)', () => {
  it('VirindiTank window opened once and closed, another tab storing changes for 15 min: no canvas is made (before: about 1,200 loose, "n:vvs-text")', async () => {
    const r = await otherTabRun('closed');
    expect(r).toMatchObject({ made: 0, loose: 0, at: null });
  }, 60_000);

  it('the same with the window open: it still redraws, and nothing is left loose', async () => {
    const r = await otherTabRun('open');
    expect(r.made).toBeGreaterThan(900);
    expect(r.loose).toBe(0);
  }, 60_000);

  it('closed with the store unreachable: a meta\'s /vt lines, each trying the load again, make no canvas', async () => {
    const { b, m, done } = await start('closed');
    b.state.down = true;
    for (let i = 1; i <= 20; i++) { m.second(i); ui().automationCommand('/vt refresh'); await flush(4); }
    expect(m.s.reports.at(-1)).toMatch(/unreachable/);
    expect(await done()).toMatchObject({ made: 0, loose: 0 });
  });

  it('closed inside the 400 ms an edit waits to be saved: the save lands and draws nothing', async () => {
    const { b, done } = await start('open');
    (vtWin()!.querySelector('[data-vtank-tab="options"]') as HTMLElement | null)?.click();
    ui().vtankModel.setValue('EnableNav', false, ui().vtankRedraw);
    ui().toggleAutomationWindow();
    await flush();
    takeTextCanvasWindow();
    const before = textCanvasCounts().tracked;
    await flush(480);
    expect(b.state.doc.profiles[0].settings?.EnableNav).toBe(false);
    expect(textCanvasCounts().tracked - before).toBe(0);
    expect((await done()).loose).toBe(0);
  });

  it('the Hotkeys window closed: a hotkey pressed in the world still runs and draws nothing; reopened, it shows the hotkeys as they are', async () => {
    const { done } = await start('never');
    ui().vtankModel.openHotkeys();
    const hk = ui().vtankModel.hotkeys;
    const h = hk.rows()[0].hotkey;
    expect(hk.assign(h, 'F13')).toBe(true);
    await flush();
    expect(ui().vtankWindows.has('hotkeys')).toBe(true);
    ui().closeVTankAux('hotkeys');
    await flush();
    const before = textCanvasCounts().tracked;
    for (let i = 0; i < 10; i++) { hk.selected = h.id; hk.unset(); hk.assign(h, 'F13'); }
    await flush();
    expect(textCanvasCounts().tracked - before).toBe(0);
    ui().vtankModel.openHotkeys();
    expect(ink(ui().vtankWindows.get('hotkeys').el)).toContain('F13');
    expect((await done()).loose).toBe(0);
  });

  for (const [what, open] of [['a VVS dialog', 'openVTankDialog'], ['the desktop dialog', 'openDesktopDialog']] as const) {
    it(`${what}: a redraw held past its close draws nothing, and one replaced by another dialog doesn't draw either`, () => {
      let draws = 0;
      let redraw = () => {};
      const show = (): void => ui()[open]('Test', 100, 100, (_b: HTMLElement, r: () => void) => { draws++; redraw = r; });
      show();
      redraw();
      expect(draws).toBe(2);
      const old = redraw;
      show();
      expect(draws).toBe(3);
      old();
      expect(draws).toBe(3);
      ui().closeVTankDialog();
      redraw();
      expect(draws).toBe(3);
    });
  }

  it('the routine editor: a redraw held past its close draws nothing', () => {
    let draws = 0;
    let redraw = () => {};
    ui().openAutomationEditor({ render: (_a: HTMLElement, _w: number, _h: number, r: () => void) => { draws++; redraw = r; }, doc: { account: 'a' } });
    redraw();
    expect(draws).toBe(2);
    ui().closeAutomationEditor();
    redraw();
    expect(draws).toBe(2);
  });
});

describe('a window that is still open keeps redrawing (the opposite failure)', () => {
  it('closed, the document changed elsewhere, reopened: it shows the document as it is now', async () => {
    const { b, m, done } = await start('closed');
    b.elsewhere('Fresh');
    m.s.now += 31_000;
    ui().tickAutomation();
    await flush(20);
    ui().vtankModel.tab = 'profiles';
    ui().vtankModel.profileName = 'Fresh';
    ui().toggleAutomationWindow();
    await flush(20);
    expect(ink(vtWin()!)).toContain('Fresh');
    await done();
  });

  it('out of the document while the HUD is rebuilt, then put back: a redraw in between is not lost', async () => {
    const { done } = await start('open');
    const win = vtWin()!;
    win.remove();
    ui().vtankModel.message = 'Drawn while out';
    ui().vtankRedraw();
    ui().reattachPluginLayers();
    await flush();
    expect(vtWin()).toBe(win);
    expect(ink(win)).toContain('Drawnwhileout');
    await done();
  });
});

describe('a meta\'s button label', () => {
  it('set again to the text it shows, it keeps its canvas; a new text is drawn', () => {
    ui().setAutomationSource(macro(docWith(profile())).source);
    ui().openMetaView('v', { title: 'V', width: 100, height: 60, buttons: [{ name: 'go', left: 0, top: 0, width: 60, height: 20, text: 'Go' }] }, () => {});
    const button = ui().metaViews.get('v').querySelector('[data-meta-view-button]') as HTMLElement;
    expect(ui().setMetaViewLabel('v', 'go', 'Kills 1')).toBe(true);
    const c = button.querySelector('canvas');
    expect(ui().setMetaViewLabel('v', 'go', 'Kills 1')).toBe(true);
    expect(button.querySelector('canvas')).toBe(c);
    expect(ui().setMetaViewLabel('v', 'go', 'Kills 2')).toBe(true);
    expect(button.querySelector('canvas')).not.toBe(c);
    expect(ink(button)).toBe('Kills2');
    ui().closeAllMetaViews();
    ui().setAutomationSource(null);
  });
});

describe('the loose label names a tree no window names', () => {
  /** 80 labels under what `build` returns, all out of the document: the label of the group. */
  const labelOf = (build: (label: HTMLElement) => unknown): string | null => {
    takeTextCanvasWindow();
    const keep = Array.from({ length: 80 }, (_, i) => build(renderVvsText(`x${i}`)));
    const at = takeTextCanvasWindow().looseAt;
    for (const k of keep) { const el = k as HTMLElement; for (const c of el.tagName === 'CANVAS' ? [el] : el.querySelectorAll('canvas')) releaseCanvas(c as HTMLCanvasElement); }
    return at;
  };
  const box = (data: Record<string, string>, child: HTMLElement) => { const d = H.win.document.createElement('div') as unknown as HTMLElement; Object.assign(d.dataset, data); d.appendChild(child); return d; };

  it('an old build of the VirindiTank window reads by its root, not only as "n:vvs-text"', () => {
    expect(labelOf((c) => box({ vtank: 'window' }, box({}, c)))).toBe('n:top-vtank-window:vvs-text');
    expect(labelOf((c) => box({ mtTab: 'A player wrote this' }, c))).toBe('n:top-mt-tab:vvs-text');
    expect(labelOf((c) => box({}, c))).toBe('n:vvs-text');
  });
  it('dialogs, meta views and the map windows are roots; a meta view\'s own name is never sent', () => {
    expect(labelOf((c) => box({ vtankDialog: '1' }, c))).toBe('n:vtank-dialog:vvs-text');
    expect(labelOf((c) => box({ metaView: 'Secret' }, box({ metaViewButton: 'Name' }, c)))).toBe('n:meta-view:vvs-text');
    expect(labelOf((c) => box({ ubMapWindow: 'dungeon' }, c))).toBe('n:ub-map-window:vvs-text');
  });
  it('UB\'s map label cache reads as the cache, apart from any other parentless canvas, and holds at most about 600', () => {
    const maps = new UbMaps({} as never, { textCanvas: (t: string, color: string) => renderVvsText(t, color, { px: 10 }) } as never, { num: () => 0, bool: () => false } as never);
    takeTextCanvasWindow();
    for (let i = 0; i < 2000; i++) maps.text(`${i}`, 'white');
    const w = takeTextCanvasWindow();
    expect(w.looseAt).toBe('n:bare:cache-ub-maps:vvs-text');
    expect(w.loosePeak).toBeLessThanOrEqual(601);
    expect(labelOf((c) => c)).toMatch(/^n:bare:/);
  });
});
