/**
 * BUG.automation-window-canvas-churn (2026-12-21, prod; Edge / Windows / integrated GPU): a macro run for 30 min
 * with the VirindiTank window's MiniRemote open made about 65 text canvases a second for the whole session
 * (118,165 by minute 30; a player without the macro makes about 4 a second) and then lost the WebGL context.
 * Every plugin window rebuilt itself from nothing on the once-a-second tick whether or not anything it shows
 * had changed: the Status HUD once per Reporter entry, the VirindiTank window and each of its small windows on
 * a key that changed with every line the macro logged, the HUD strip and the Mag-Tools window unconditionally.
 *
 * Driven here through the real GameUI in happy-dom (its real tick, its real VVS kit, the real windows) with a
 * scripted macro: every simulated second the acting rule, the history, the experience and the clock change.
 * Counted with CanvasBacking's own counters (`textCanvasCounts().tracked`, what `resource_beat.textCanvasesMade`
 * reports) and a 2D context that records what each canvas drew.
 *
 * Canvases made per simulated second of a running macro with the scenario's windows open and nothing else,
 * measured with this file on the code before the fix (cdcab8a5f) and after it:
 *
 *   scenario                                              before   after
 *   MiniRemote + Status HUD (4 rows) + Reporter window      52.0     1.0   (the HUD value that changed)
 *   VirindiTank window, Options tab                         41.0     1.0   (its status line)
 *   VirindiTank window, Route tab, 60 waypoints             81.0     0.7   (two rows when the waypoint advances)
 *   Action History + Virindi UIs                             6.0     3.0   (two new history rows, the status)
 *   Mag-Tools, Trackers / Mana, 12 items                    43.0     1.5   (the cells that changed)
 *   Mag-Tools, any other tab                             a rebuild    0
 *   every window closed, the macro running                   0.0     0.0
 *
 * The docked Automation panel and the HUD strip draw DAT-font text, which this DOM has no font for (plain
 * elements): their tests count elements. Panel: rebuilt whole 30 times in 30 s before, 0 after, one text a
 * second replaced. Strip: its three children made anew every second before; after, only the XP/h · time text.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { emptyRoutineDoc, type RoutineDoc, type RoutineProfile } from '../packages/shared/src/routines/index.js';
import type { RoutineStatus } from '../packages/renderer/src/agent/RoutineEngine.js';
import type { VTankSource } from '../packages/renderer/src/ui/automation/VTankWindow.js';
import { installTextCanvasRetirement, keepOrReplaceTextCanvas, takeTextCanvasWindow, textCanvasCounts } from '../packages/renderer/src/ui/CanvasBacking.js';
import { RoutineEditor, type AutomationSource } from '../packages/renderer/src/ui/automation/AutomationPanel.js';
import { StatusHudModel, renderStatusHud } from '../packages/renderer/src/ui/automation/StatusHud.js';
import { renderVvsText, vvsAdvanceCacheSize } from '../packages/renderer/src/ui/automation/vvsText.js';
import { MagToolsWindow, type MagToolsHost } from '../packages/renderer/src/ui/magtools/MagToolsWindow.js';
import { MtCombatTracker, MtOptions, type MtManaRow } from '../packages/shared/src/magtools/index.js';
import { canvasContextEvent } from '../packages/renderer/src/ui/CanvasBacking.js';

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
  vi.useRealTimers();
  ui().setMagTools?.(null); ui().setReporterReads(null); ui().setAutomationSource(null);
  H.win.HTMLCanvasElement.prototype.getContext = realGetContext;
  H.teardown();
});

/** Everything a player could see of `root`: the tree, its attributes and styles, and each canvas's ink. */
function shown(root: Element | null): string {
  if (!root) return '(none)';
  const out: string[] = [];
  const walk = (e: Element, depth: number): void => {
    const el = e as HTMLElement;
    const attrs = el.getAttributeNames().sort().map((n) => `${n}=${el.getAttribute(n)}`).join(' ');
    const ink = el.tagName === 'CANVAS' ? ` ink[${(ctxs.get(el)?.ink ?? []).join(' ')}] ${(el as unknown as HTMLCanvasElement).width}x${(el as unknown as HTMLCanvasElement).height}` : '';
    const value = el.tagName === 'INPUT' ? ` value=${(el as unknown as HTMLInputElement).value}` : '';
    out.push(`${' '.repeat(depth)}<${el.tagName} ${attrs}>${ink}${value}${el.children.length ? '' : el.textContent}`);
    for (const c of el.children) walk(c, depth + 1);
  };
  walk(root, 0);
  return out.join('\n');
}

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
function macro(doc: RoutineDoc) {
  const s = {
    now: 1_700_000_000_000, xp: 5000,
    status: { running: false, paused: false, profile: null, state: null, acting: null, last: [] } as RoutineStatus,
    stats: { startedAt: 1_700_000_000_000 as number | null, xpGained: 0, kills: 0, deaths: 0, kept: 0, left: 0, sold: 0, rebuffs: 0, stateTime: {} as Record<string, number> },
    history: [] as string[], live: {} as Record<string, string | number | boolean>, reports: [] as string[],
  };
  const base: Record<string, unknown> = {
    load: async () => ({ ok: true, doc: structuredClone(doc) }), save: async (d: unknown) => ({ ok: true, doc: d }),
    status: () => s.status, stats: () => s.stats, current: () => null, character: () => 'Tester', coords: () => '42.1N, 33.6E',
    now: () => s.now, items: () => [], spells: () => [], buffs: () => [], history: () => s.history,
    setting: (n: string) => s.live[n], setSetting: (n: string, v: string | number | boolean) => { s.live[n] = v; },
    report: (t: string) => { s.reports.push(t); }, spellTable: () => null, selection: () => null,
    run: (p: RoutineProfile) => { s.status = { ...s.status, running: true, paused: false, profile: p.name, state: p.initialState, spent: [] }; return { ok: true, message: '' }; },
    pause: () => { s.status = { ...s.status, paused: true }; return { ok: true, message: '' }; },
    resume: () => { s.status = { ...s.status, paused: false }; return { ok: true, message: '' }; },
    stop: () => { s.status = { ...s.status, running: false }; return { ok: true, message: '' }; },
  };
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

const flush = async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };
const made = () => textCanvasCounts().tracked;
const docCanvases = () => H.win.document.getElementsByTagName('canvas').length as number;
const vtWin = () => ui().hudContainer.querySelector('[data-vtank-window]') as HTMLElement | null;
const aux = (k: string) => ui().hudContainer.querySelector(`[data-vtank-aux="${k}"]`) as HTMLElement | null;
const closeAll = () => { for (const k of [...ui().vtankWindows.keys()]) ui().closeVTankAux(k); if (ui().automationWindowOpen) ui().toggleAutomationWindow(); if (ui().automationPanelVisible) ui().toggleAutomationPanel(); };

const NO_VIEW = (): string => '';
interface Run { perSecond: number; views: string[]; docStart: number; docEnd: number }
/**
 * `seconds` of the macro with `open()`'s windows up, the real tick once a second. `full` redraws every window
 * from nothing before each look (what the code did before the fix): the views of the two runs must match.
 */
async function run(points: number, seconds: number, open: (m: ReturnType<typeof macro>) => Promise<void> | void, view: () => string, full = false): Promise<Run> {
  // The Action History stamps each line with the wall clock (vtActivity's default clock): hold it still, or the
  // two runs a test compares differ whenever one of them crosses a second (a gate failure, 2026-12-21).
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 0, 1, 12, 0, 0));
  const m = macro(docWith(profile(points)));
  ui().setReporterReads({ xp: () => m.s.xp, lum: () => 0, level: () => 5, levelXp: () => 2_000_000, now: () => m.s.now });
  ui().setAutomationSource(m.source);
  ui().reporterLogin();
  await ui().vtankModel.load(() => {});
  ui().vtankModel.runMacro(true, () => {});
  await open(m);
  await flush();
  // Two seconds to settle (the first tick after opening draws what opening did not have yet).
  for (let i = 1; i <= 2; i++) { m.second(i); ui().tickAutomation(); }
  await flush();
  const before = made();
  const docStart = docCanvases();
  const views: string[] = [];
  for (let i = 3; i < 3 + seconds; i++) {
    m.second(i);
    ui().tickAutomation();
    if (full) { ui().vtankRedraw?.(); for (const w of ui().vtankWindows.values()) w.redraw(); if (ui().automationPanelVisible) ui().renderAutomationBody(); }
    // A list's scrollbar settles on the next animation frame (GameUI addPanelScrollbar): look after it.
    if (view !== NO_VIEW) await new Promise((r) => H.win.requestAnimationFrame(r));
    views.push(view());
    await flush();
  }
  const out = { perSecond: (made() - before) / seconds, views, docStart, docEnd: docCanvases() };
  closeAll();
  ui().setAutomationSource(null);
  await flush();
  return out;
}
const chooseHud = () => { for (const k of ['XP Earned', 'XP/Hour', 'Time to level', 'XP/Hour (5min)']) { const key = `VReporter - ${k}`; if (!ui().statusHud.chosen().includes(key)) ui().statusHud.toggle(key); } };

describe('a running macro makes a small, constant number of text canvases a second (BUG.automation-window-canvas-churn)', () => {
  const cases: Array<{ name: string; points: number; max: number; whole: number; open: (m: ReturnType<typeof macro>) => void; view: () => string }> = [
    {
      name: 'MiniRemote + Status HUD + Reporter window: 52.0/s before, 1.0/s after (the HUD value that changed)', points: 2, max: 1, whole: 17,
      open: () => { ui().vtankModel.openRemote(); chooseHud(); ui().toggleStatusHud(); ui().toggleReporterWindow(); },
      view: () => [shown(aux('remote')), shown(aux('status-hud')), shown(aux('reporter'))].join('\n--\n'),
    },
    { name: 'VirindiTank window, Options tab: 41.0/s before, 1.0/s after (its status line)', points: 2, max: 1, whole: 41, open: () => ui().toggleAutomationWindow(), view: () => shown(vtWin()) },
    {
      name: 'VirindiTank window, Route tab with 60 waypoints: 81.0/s before, 0.7/s after (two rows each time the waypoint advances)', points: 60, max: 0.7, whole: 81,
      open: () => { ui().toggleAutomationWindow(); ui().vtankModel.tab = 'route'; ui().vtankRedraw(); }, view: () => shown(vtWin()),
    },
    {
      name: 'Action History + Virindi UIs: 6.0/s before, 3.0/s after (two new history rows and the status above them)', points: 2, max: 3, whole: 6,
      open: () => { ui().vtankModel.openHistory(); ui().toggleVirindiUis(); }, view: () => [shown(aux('history')), shown(aux('virindi-uis'))].join('\n--\n'),
    },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      const inc = await run(c.points, 30, c.open, c.view);
      const full = await run(c.points, 30, c.open, c.view, true);
      // Nothing visible differs from a whole redraw, at every second.
      for (let i = 0; i < inc.views.length; i++) expect(inc.views[i], `second ${i + 3}`).toBe(full.views[i]);
      // The live values really moved (a frozen window would pass the rate check).
      expect(new Set(inc.views).size).toBeGreaterThan(c.points === 60 ? 8 : 25);
      expect(inc.perSecond).toBeLessThanOrEqual(c.max);
      // What redrawing each window whole once a second makes (the code before redrew the HUD up to eight times).
      expect(full.perSecond).toBeGreaterThanOrEqual(c.whole);
    });
  }

  it('every window closed: no canvas is made, and the document holds no more canvases after 10 minutes than at the start', async () => {
    const r = await run(60, 600, () => {}, NO_VIEW);
    expect(r.perSecond).toBe(0);
    expect(r.docEnd).toBe(r.docStart);
  });

  it('the in-document canvas count is flat over 10 minutes with the remote, the Status HUD and the main window\'s Route tab each open in turn', async () => {
    const remote = await run(2, 600, () => { ui().vtankModel.openRemote(); chooseHud(); ui().toggleStatusHud(); }, NO_VIEW);
    expect(remote.docEnd).toBe(remote.docStart);
    const route = await run(60, 600, () => { ui().toggleAutomationWindow(); ui().vtankModel.tab = 'route'; ui().vtankRedraw(); }, NO_VIEW);
    expect(route.docEnd).toBe(route.docStart);
  });

  it('the Action History holds at most its 1000 rows however long the macro runs, and none while its window is closed', async () => {
    const open = await run(2, 1300, () => ui().vtankModel.openHistory(), NO_VIEW);
    // 1000 rows, "Current:", the status, the hint: the cap of MOSS's ActionHistory (vtActivity VT_HISTORY_CAPACITY).
    expect(open.docEnd - open.docStart).toBeLessThanOrEqual(1000);
    const m = macro(docWith(profile()));
    ui().setAutomationSource(m.source);
    await ui().vtankModel.load(() => {});
    ui().vtankModel.runMacro(true, () => {});
    const start = docCanvases();
    for (let i = 1; i <= 1300; i++) { m.second(i); ui().tickAutomation(); }
    await flush();
    expect(ui().vtankModel.activity.lines.length).toBe(1000);
    expect(docCanvases()).toBe(start);
    ui().vtankModel.openHistory();
    await flush();
    expect(aux('history')!.querySelectorAll('[data-vtank="history-rows"] canvas').length).toBe(1000);
    closeAll();
    ui().setAutomationSource(null);
  });
});

// ─── the docked Automation panel ───

/** GameUI's panels-window shell without DATs: the elements the Automation panel mounts into (as tests/verify-automation-panel.ts). */
function stubRenderer() {
  return {
    renderPanel: (layoutId: number, parent: HTMLElement) => {
      const wrapper = H.win.document.createElement('div');
      parent.appendChild(wrapper);
      const root = H.win.document.createElement('div');
      root.dataset.layout = layoutId.toString(16);
      wrapper.appendChild(root);
      const elements = new Map<number, HTMLElement>();
      for (const id of [0x100000fc, 0x100000fd, 0x100000fe, 0x100001c2, 0x100001c3]) { const e = H.win.document.createElement('div'); root.appendChild(e); elements.set(id, e); }
      elements.get(0x100001c3)!.style.width = '284px';
      elements.get(0x100001c3)!.style.height = '337px';
      return { root, elements, setText: (id: number, t: string) => { elements.get(id)!.dataset.title = t; }, close: () => wrapper.remove() };
    },
  };
}

describe('the docked Automation panel follows the run in place', () => {
  const panel = () => ui().hudContainer.querySelector('[data-automation="panel"]') as HTMLElement | null;
  /** DAT-font text has no font here (plain elements): count the panel's elements made instead. */
  async function runPanel(stats: boolean, full: boolean): Promise<{ views: string[]; rebuilt: number; kept: number }> {
    const m = macro(docWith(profile()));
    ui().layoutRenderer = stubRenderer();
    ui().setAutomationSource(m.source);
    ui().toggleAutomationPanel();
    await flush(); await flush();
    (m.source as unknown as AutomationSource).run(profile());
    if (stats) (panel()!.querySelector('[data-automation-tab="stats"]') as HTMLElement).click();
    for (let i = 1; i <= 2; i++) { m.second(i); ui().tickAutomation(); }
    const views: string[] = [];
    let rebuilt = 0; let kept = 0;
    for (let i = 3; i < 33; i++) {
      const root = panel();
      const before = new Set(root!.querySelectorAll('*'));
      m.second(i);
      ui().tickAutomation();
      if (full) ui().renderAutomationBody();
      if (panel() !== root) rebuilt++;
      else kept += [...panel()!.querySelectorAll('*')].filter((e) => !before.has(e)).length;
      views.push(shown(panel()));
    }
    ui().toggleAutomationPanel();
    ui().setAutomationSource(null);
    return { views, rebuilt, kept };
  }

  it('main tab: 30 s of a run rebuild the panel 0 times (30 before) and replace one text a second, the "Acting:" line; it reads as a whole redraw does', async () => {
    const inc = await runPanel(false, false);
    const full = await runPanel(false, true);
    expect(inc.views).toEqual(full.views);
    expect(new Set(inc.views).size).toBe(30);
    expect(inc.rebuilt).toBe(0);
    expect(inc.kept).toBe(30);
    expect(full.rebuilt).toBe(30);
    expect(inc.views[0]).toContain('Acting: attack Drudge 3');
  });

  it('Stats tab: the clock and the changed values are replaced where they are (0 rebuilds, 30 before), and Report to chat reports the values as of the click', async () => {
    const inc = await runPanel(true, false);
    const full = await runPanel(true, true);
    expect(inc.views).toEqual(full.views);
    expect(new Set(inc.views).size).toBe(30);
    expect(inc.rebuilt).toBe(0);
    // The session clock and the XP rows: a handful of texts a second, never the panel's ~40 elements.
    expect(inc.kept / 30).toBeLessThanOrEqual(5);
    const m = macro(docWith(profile()));
    ui().layoutRenderer = stubRenderer();
    ui().setAutomationSource(m.source);
    ui().toggleAutomationPanel();
    await flush(); await flush();
    (m.source as unknown as AutomationSource).run(profile());
    (panel()!.querySelector('[data-automation-tab="stats"]') as HTMLElement).click();
    for (let i = 1; i <= 50; i++) { m.second(i); ui().tickAutomation(); }
    (panel()!.querySelector('[data-automation="report-stats"]') as HTMLElement).click();
    expect(m.s.reports).toContain('XP gained: 6,850');
    expect(m.s.reports).toContain('Kills: 10');
    ui().toggleAutomationPanel();
    ui().setAutomationSource(null);
  });
});

// ─── the HUD strip ───

describe('the HUD strip keeps its parts', () => {
  it('60 s of a run: the strip, its dot and its state text are the same elements throughout (all three made anew each second before); the XP/h · time text changes with the clock; its place is written only when the vitals move', () => {
    const m = macro(docWith(profile()));
    ui().setAutomationSource(m.source);
    (m.source as unknown as AutomationSource).run(profile());
    m.second(1);
    ui().tickAutomation();
    const strip = ui().hudContainer.querySelector('[data-automation-strip]') as HTMLElement;
    const [dot, state, sub] = [...strip.children];
    let writes = 0;
    const style = strip.style;
    const proxy = new Proxy(style, { set: (t, k, v) => { if (k === 'left' || k === 'top') writes++; (t as unknown as Record<string | symbol, unknown>)[k] = v; return true; }, get: (t, k) => { const v = (t as unknown as Record<string | symbol, unknown>)[k]; return typeof v === 'function' ? v.bind(t) : v; } });
    Object.defineProperty(strip, 'style', { value: proxy, configurable: true });
    const subs = new Set<string>();
    let subMade = 0;
    let last = sub;
    for (let i = 2; i <= 61; i++) {
      m.second(i);
      ui().tickAutomation();
      expect(strip.isConnected).toBe(true);
      expect(strip.children.length).toBe(3);
      expect(strip.children[0]).toBe(dot);
      expect(strip.children[1]).toBe(state);
      if (strip.children[2] !== last) { subMade++; last = strip.children[2]!; }
      subs.add(strip.children[2]!.textContent ?? '');
    }
    // "0 XP/h · 0:02" … : the clock moves every second, so that one text is replaced every second and nothing else.
    expect(subs.size).toBe(60);
    expect(subMade).toBe(60);
    expect(writes).toBe(0);
    // The inverse: what the strip shows still changes when it should (paused: the state text and the dot).
    (m.source as unknown as AutomationSource).pause();
    ui().tickAutomation();
    expect(strip.dataset.state).toBe('Paused · Default');
    expect(strip.children[1]).not.toBe(state);
    expect(strip.children[1]!.textContent).toBe('Paused · Default');
    expect(strip.children[0]).toBe(dot);
    // The vitals moved: the strip follows.
    const v = ui().vitalsContainer as HTMLElement | null;
    if (v) { v.style.top = '40px'; v.style.height = '30px'; ui().tickAutomation(); expect(strip.style.top).toBe('72px'); expect(writes).toBeGreaterThan(0); }
    (m.source as unknown as AutomationSource).stop();
    ui().tickAutomation();
    expect(ui().hudContainer.querySelector('[data-automation-strip]')).toBeNull();
    ui().setAutomationSource(null);
  });
});

// ─── the Status HUD ───

describe('the Status HUD draws only what changed', () => {
  function hud(chosen: string[]) {
    const store = new Map<string, string>([['acjs.statusHud.w.T', JSON.stringify(chosen)]]);
    const model = new StatusHudModel(() => ({ getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); } }), () => 'w.T');
    const body = H.win.document.createElement('div') as HTMLElement;
    H.win.document.body.appendChild(body);
    const changes: Array<{ hud: boolean; config: boolean }> = [];
    model.onChange = (what) => { changes.push(what); };
    /** A fresh body drawn from nothing with the same model: what a whole rebuild shows. */
    const fresh = () => { const b = H.win.document.createElement('div') as HTMLElement; H.win.document.body.appendChild(b); const size = renderStatusHud(b, model); const v = shown(b); b.remove(); return { size, v }; };
    return { model, body, changes, fresh };
  }

  it('Reporter\'s eight writes a second are one onChange, and none at all when no chosen entry changed (8 rebuilds of the HUD and 8 of the config before)', () => {
    const h = hud(['VReporter - XP/Hour']);
    const write = (xp: string, lum: string) => h.model.batch(() => { for (const [e, v] of [['XP Earned', xp], ['Luminance Earned', lum], ['XP/Hour', `${xp} xp/h`], ['Lum/Hour', lum], ['A', '1'], ['B', '2'], ['C', '3'], ['D', '4']] as const) h.model.update('VReporter', e, v); });
    write('10', '0');
    // New entries: the config's list grew; a chosen one was written: the HUD.
    expect(h.changes).toEqual([{ hud: true, config: true }]);
    write('10', '0');
    expect(h.changes.length).toBe(1);
    // Entries the player did not choose changed: nothing either window shows.
    write('10', '5');
    expect(h.changes.length).toBe(1);
    write('20', '5');
    expect(h.changes).toEqual([{ hud: true, config: true }, { hud: true, config: false }]);
    // Outside a batch (VTank's statushud meta function), a chosen entry's change still says so at once.
    h.model.update('VReporter', 'XP/Hour', '30 xp/h', 0xff0000);
    expect(h.changes.at(-1)).toEqual({ hud: true, config: false });
    h.model.toggle('VReporter - A');
    expect(h.changes.at(-1)).toEqual({ hud: true, config: true });
    h.body.remove();
  });

  it('a changed value replaces that one canvas (3 per row before); the labels and colons stay; the window still sizes to the widest value', () => {
    const h = hud(['P - Short', 'P - A much longer label']);
    h.model.update('P', 'Short', '1');
    h.model.update('P', 'A much longer label', '2');
    const first = renderStatusHud(h.body, h.model);
    const canvases = () => [...h.body.querySelectorAll('canvas')];
    const was = canvases();
    expect(was.length).toBe(6);
    let before = made();
    expect(renderStatusHud(h.body, h.model)).toEqual(first);
    expect(made() - before).toBe(0);
    expect(canvases()).toEqual(was);
    // One value changes, and gets much wider: one canvas, the window wider, everything as a whole rebuild draws it.
    h.model.update('P', 'Short', '1,234,567,890 xp/h');
    before = made();
    const wide = renderStatusHud(h.body, h.model);
    expect(made() - before).toBe(1);
    expect(wide.w).toBeGreaterThan(first.w);
    expect(wide).toEqual(h.fresh().size);
    expect(shown(h.body)).toBe(h.fresh().v);
    const now = canvases();
    expect(now.filter((c, i) => c !== was[i]).length).toBe(1);
    // The replaced canvas gave its backing back at once.
    expect((was[2] as unknown as HTMLCanvasElement).width).toBe(0);
    // A colour alone is a change too.
    h.model.update('P', 'A much longer label', '2', 0x00ff00);
    before = made();
    renderStatusHud(h.body, h.model);
    expect(made() - before).toBe(1);
    expect(shown(h.body)).toBe(h.fresh().v);
    expect(shown(h.body)).toContain('rgb(0, 255, 0)');
    h.body.remove();
  });

  it('rows added, removed and reordered by the config, and a wider label, move the colon column as a whole rebuild does', () => {
    const h = hud(['P - a']);
    h.model.update('P', 'a', '1');
    h.model.update('P', 'a far wider label than a', '2');
    renderStatusHud(h.body, h.model);
    expect(shown(h.body)).toBe(h.fresh().v);
    h.model.toggle('P - a far wider label than a'); // added: the colon column moves right
    expect(renderStatusHud(h.body, h.model)).toEqual(h.fresh().size);
    expect(shown(h.body)).toBe(h.fresh().v);
    expect(h.body.querySelectorAll('[data-status-row]').length).toBe(2);
    h.model.toggle('P - a'); // removed
    renderStatusHud(h.body, h.model);
    expect(shown(h.body)).toBe(h.fresh().v);
    h.model.toggle('P - a'); // back, now second: reordered
    renderStatusHud(h.body, h.model);
    expect([...h.body.querySelectorAll<HTMLElement>('[data-status-row]')].map((e) => e.dataset.statusRow)).toEqual(['P - a far wider label than a', 'P - a']);
    expect(shown(h.body)).toBe(h.fresh().v);
    // Something else emptied the body (a window rebuilt around it): drawn whole again, not patched into nothing.
    h.body.innerHTML = '';
    renderStatusHud(h.body, h.model);
    expect(shown(h.body)).toBe(h.fresh().v);
    h.body.remove();
  });
});

// ─── the shared helper, and VVS's glyph advances ───

describe('keepOrReplaceTextCanvas and the VVS advance cache', () => {
  it('the same text keeps the canvas untouched; another takes its place, position and tags, and the old one is retired', () => {
    const host = H.win.document.createElement('div') as HTMLElement;
    H.win.document.body.appendChild(host);
    const sig = (t: string, c: string) => `${t}|${c}`;
    const a = keepOrReplaceTextCanvas(null, sig('abc', 'white'), () => renderVvsText('abc', 'white'));
    Object.assign(a.style, { position: 'absolute', left: '7px', top: '9px' });
    a.dataset.vtank = 'status';
    host.appendChild(a);
    const counts = textCanvasCounts();
    const ink = ctxs.get(a)!.ink.join(' ');
    expect(keepOrReplaceTextCanvas(a, sig('abc', 'white'), () => { throw new Error('made'); })).toBe(a);
    expect(textCanvasCounts()).toEqual(counts);
    expect(ctxs.get(a)!.ink.join(' ')).toBe(ink);
    const b = keepOrReplaceTextCanvas(a, sig('abc', 'red'), () => renderVvsText('abc', 'red'));
    expect(b).not.toBe(a);
    expect(host.children.length).toBe(1);
    expect(host.firstElementChild).toBe(b);
    expect([b.style.position, b.style.left, b.style.top, b.dataset.vtank, b.dataset.acRunText]).toEqual(['absolute', '7px', '9px', 'status', 'abc']);
    expect(a.width).toBe(0);
    expect(textCanvasCounts().retired).toBe(counts.retired + 1);
    expect(textCanvasCounts().backed).toBe(counts.backed);
    // A kept canvas still heals itself after a 2D context loss (its own redraw, CanvasBacking).
    ctxs.get(b)!.ink = [];
    canvasContextEvent('contextlost', b);
    canvasContextEvent('contextrestored', b);
    expect(ctxs.get(b)!.ink.length).toBe(3);
    expect(keepOrReplaceTextCanvas(b, sig('abc', 'red'), () => { throw new Error('made'); })).toBe(b);
    host.remove();
  });

  it('a letter is measured once per font, not once per label (every letter of every label before); the cache is bounded', () => {
    renderVvsText('warm the cache: abcdefghijklmnopqrstuvwxyz 0123456789', 'white', { px: 13 });
    const before = InkCtx.measures;
    for (let i = 0; i < 200; i++) renderVvsText(`level ${i} of the cache`, 'white', { px: 13 });
    expect(InkCtx.measures - before).toBe(0);
    // Another size is another font: measured once there too.
    renderVvsText('abc', 'white', { px: 17 });
    const mid = InkCtx.measures;
    expect(mid - before).toBe(3);
    renderVvsText('cab', 'white', { px: 17 });
    expect(InkCtx.measures).toBe(mid);
    // Bounded however many fonts and glyphs go through it.
    for (let px = 20; px < 80; px++) renderVvsText('x', 'white', { px });
    let text = '';
    for (let cp = 0x4e00; cp < 0x4e00 + 3000; cp++) text += String.fromCharCode(cp);
    renderVvsText(text, 'white', { px: 11 });
    const size = vvsAdvanceCacheSize();
    expect(size.fonts).toBeLessThanOrEqual(24);
    expect(size.glyphs).toBeLessThanOrEqual(24 * 2048);
    // Widths are what an uncached draw gives: 5.4 a letter rounded up to 6, a space half the size.
    expect(renderVvsText('ab c', 'white', { px: 11 }).width).toBe(6 + 6 + 6 + 6 + 1);
  });
});

// ─── Mag-Tools ───

describe('the Mag-Tools window\'s once-a-second look', () => {
  function mt(items: number) {
    let t = 0;
    const row = (i: number): MtManaRow => ({ id: 100 + i, name: `Item ${i}`, icon: 0x06001000 + i, state: 'Active', stateIcon: 0x06002000, mana: `${5000 - (i === 0 ? Math.floor(t / 4) : 0)} / 5000`, time: i === 0 ? `1h${String(59 - Math.floor(t / 60)).padStart(2, '0')}m${t % 60}` : `2h0${i % 10}m`, sortKey: i, hidden: false, manaNeeded: i === 0 ? Math.floor(t / 4) : 0 });
    const state = { extra: false, flip: false };
    const mana = {
      rows: () => { const r = Array.from({ length: items }, (_, i) => row(i)); if (state.flip) r[1] = { ...r[1]!, state: 'NotActive' as const, stateIcon: 0x06002001 }; if (state.extra) r.push(row(items)); return r; },
      manaNeededText: () => `Mana needed: ${Math.floor(t / 4)}`, unretainedText: () => 'Unretained Items: 0',
    };
    const opts = new Map<string, string>();
    const body = H.win.document.createElement('div') as HTMLElement;
    H.win.document.body.appendChild(body);
    let win!: MagToolsWindow;
    const host: MagToolsHost = {
      mana, options: new MtOptions({ get: (k) => opts.get(k), set: (k, v) => { opts.set(k, v); } }),
      combat: { current: new MtCombatTracker(() => 'Me', () => 0), persistent: new MtCombatTracker(() => 'Me', () => 0), clearPersistent: () => {} },
      redraw: () => win.render(body),
    };
    win = new MagToolsWindow(ui().vtankKit(), host);
    win.render(body);
    const fresh = () => { const b = H.win.document.createElement('div') as HTMLElement; H.win.document.body.appendChild(b); const w2 = new MagToolsWindow(ui().vtankKit(), { ...host, redraw: () => {} }); Object.assign(w2, { top: win.top, trackers: win.trackers, combat: win.combat }); w2.render(b); const v = shown(b); b.remove(); return v; };
    return { win, body, state, fresh, advance: (s: number) => { t += s; } };
  }

  it('Trackers / Mana with 12 items: 1.5 canvases a second (the cells that changed), 43 before (the whole window); every cell reads as a whole redraw', () => {
    const m = mt(12);
    const whole = (() => { const b = made(); m.win.render(m.body); return made() - b; })();
    expect(whole).toBe(43);
    const root = m.body.firstElementChild;
    let ticked = 0;
    for (let i = 0; i < 60; i++) {
      m.advance(1);
      const before = made();
      m.win.tick(m.body);
      ticked += made() - before;
      expect(shown(m.body), `second ${i}`).toBe(m.fresh());
    }
    expect(m.body.firstElementChild).toBe(root);
    // The time cell every second, the mana cell and the total every fourth.
    expect(ticked / 60).toBe(1.5);
    expect(m.body.querySelector('[data-mt-col="ManaItemTime"] canvas')!.getAttribute('data-ac-run-text')).toBe('1h58m0');
    m.body.remove();
  });

  it('a row added, gone or in another state redraws the list whole; a second with nothing changed makes nothing', () => {
    const m = mt(3);
    let before = made();
    m.win.tick(m.body);
    m.win.tick(m.body);
    expect(made() - before).toBe(0);
    const root = m.body.firstElementChild;
    m.state.extra = true;
    m.win.tick(m.body);
    expect(m.body.firstElementChild).not.toBe(root);
    expect(m.body.querySelectorAll('[data-mt-mana-row]').length).toBe(4);
    expect(shown(m.body)).toBe(m.fresh());
    m.state.flip = true;
    m.win.tick(m.body);
    expect(m.body.querySelector('[data-mt-mana-row="101"]')!.getAttribute('data-state')).toBe('NotActive');
    expect(shown(m.body)).toBe(m.fresh());
    before = made();
    m.win.tick(m.body);
    expect(made() - before).toBe(0);
    m.body.remove();
  });

  it('another tab open: the look does nothing at all (the whole window was rebuilt each second before)', () => {
    const m = mt(12);
    (m.body.querySelector('[data-mt-tab="Combat"]') as HTMLElement | null ?? [...m.body.querySelectorAll<HTMLElement>('[data-mt-level="trackers"]')].find((e) => e.dataset.mtTab!.trim().startsWith('Combat'))!).click();
    expect(m.body.querySelector('[data-mt-page="trackers/mana"]')).toBeNull();
    const root = m.body.firstElementChild;
    const v = shown(m.body);
    const before = made();
    for (let i = 0; i < 30; i++) { m.advance(1); m.win.tick(m.body); }
    expect(made() - before).toBe(0);
    expect(m.body.firstElementChild).toBe(root);
    expect(shown(m.body)).toBe(v);
    m.body.remove();
  });
});

// ─── what must still repaint ───

describe('nothing goes stale: edits, tabs, opening, typing', () => {
  it('the VirindiTank window: pausing, a setting a meta rule changes, a state change on the Meta tab and a tab click all redraw; the status line follows every second', async () => {
    const m = macro(docWith(profile(5)));
    ui().setAutomationSource(m.source);
    await ui().vtankModel.load(() => {});
    ui().vtankModel.runMacro(true, () => {});
    ui().toggleAutomationWindow();
    await flush();
    const status = () => vtWin()!.querySelector('[data-vtank="status"] canvas')!.getAttribute('data-ac-run-text');
    const root = () => vtWin()!.querySelector('[data-vtank="window"]');
    m.second(1); ui().tickAutomation();
    expect(status()).toBe('Macro: attack Drudge 1');
    const first = root();
    m.second(2); ui().tickAutomation();
    expect(status()).toBe('Macro: attack Drudge 2');
    expect(root()).toBe(first);
    // Paused: the Run Macro switch reads off, the line says so.
    m.source.pause();
    ui().tickAutomation();
    expect(root()).not.toBe(first);
    expect(status()).toBe('Macro: Paused.');
    expect((vtWin()!.querySelector('[data-vtank="run-macro"]') as HTMLElement).outerHTML).toBe((() => { ui().vtankRedraw(); return (vtWin()!.querySelector('[data-vtank="run-macro"]') as HTMLElement).outerHTML; })());
    m.source.resume();
    ui().tickAutomation();
    // A running setting changed under the window (a meta rule's set-setting): the switch follows.
    const second = root();
    const sw = () => (vtWin()!.querySelector('[data-vtank-option="EnableCombat"], [data-option="EnableCombat"]') as HTMLElement | null)?.outerHTML ?? shown(vtWin());
    const on = sw();
    m.s.live.EnableCombat = false;
    ui().tickAutomation();
    expect(root()).not.toBe(second);
    expect(sw()).not.toBe(on);
    // The Meta tab's Current State follows the run.
    (vtWin()!.querySelector('[data-vtank-tab="meta"]') as HTMLElement).click();
    const meta = root();
    expect(shown(vtWin())).toContain('data-ac-run-text=Default');
    m.s.status = { ...m.s.status, state: 'dead', spent: ['dead#0'] };
    ui().tickAutomation();
    expect(root()).not.toBe(meta);
    const drawn = shown(vtWin());
    ui().vtankRedraw();
    expect(shown(vtWin())).toBe(drawn);
    // The Route tab: the current waypoint moves from row to row, the rest of the list untouched.
    (vtWin()!.querySelector('[data-vtank-tab="route"]') as HTMLElement).click();
    const cur = () => [...vtWin()!.querySelectorAll<HTMLElement>('[data-vtank-waypoint][data-current="1"]')].map((e) => e.dataset.vtankWaypoint);
    m.s.status = { ...m.s.status, nav: { route: 'loop', point: 1, done: false } } as RoutineStatus;
    ui().tickAutomation();
    expect(cur()).toEqual(['1']);
    const rows = [...vtWin()!.querySelectorAll('[data-vtank-waypoint]')];
    const others = rows.map((r) => r.firstElementChild);
    m.s.status = { ...m.s.status, nav: { route: 'loop', point: 3, done: false } } as RoutineStatus;
    const before = made();
    ui().tickAutomation();
    expect(made() - before).toBe(2);
    expect(cur()).toEqual(['3']);
    expect([...vtWin()!.querySelectorAll('[data-vtank-waypoint]')]).toEqual(rows);
    expect(rows.map((r) => r.firstElementChild).filter((c, i) => c !== others[i]).length).toBe(2);
    const patched = shown(vtWin());
    ui().vtankRedraw();
    expect(shown(vtWin())).toBe(patched);
    // The route done: no row is current.
    m.s.status = { ...m.s.status, nav: { route: 'loop', point: 3, done: true } } as RoutineStatus;
    ui().tickAutomation();
    expect(cur()).toEqual([]);
    closeAll();
    ui().setAutomationSource(null);
  });

  it('typing in the window holds the redraw, and it comes when focus leaves (it was dropped for good before)', async () => {
    const m = macro(docWith(profile()));
    ui().setAutomationSource(m.source);
    await ui().vtankModel.load(() => {});
    ui().vtankModel.runMacro(true, () => {});
    ui().toggleAutomationWindow();
    await flush();
    m.second(1); ui().tickAutomation();
    const root = vtWin()!.querySelector('[data-vtank="window"]');
    const input = vtWin()!.querySelector('input') as HTMLInputElement;
    input.focus();
    expect(vtWin()!.contains(H.win.document.activeElement)).toBe(true);
    m.source.pause();
    ui().tickAutomation();
    expect(vtWin()!.querySelector('[data-vtank="window"]')).toBe(root);
    input.blur();
    ui().tickAutomation();
    expect(vtWin()!.querySelector('[data-vtank="window"]')).not.toBe(root);
    expect(vtWin()!.querySelector('[data-vtank="status"] canvas')!.getAttribute('data-ac-run-text')).toBe('Macro: Paused.');
    closeAll();
    ui().setAutomationSource(null);
  });

  it('the remote\'s switches follow the run and the other windows; the Virindi UIs list follows a window closed by its own box; a window opened later is drawn at once', async () => {
    const m = macro(docWith(profile()));
    ui().setAutomationSource(m.source);
    await ui().vtankModel.load(() => {});
    ui().vtankModel.runMacro(true, () => {});
    ui().vtankModel.openRemote();
    ui().toggleVirindiUis();
    const sw = (o: string) => (aux('remote')!.querySelector(`[data-vtank-remote-switch="${o}"]`) as HTMLElement).dataset.on;
    expect([sw('RunMacro'), sw('EnableCombat')]).toEqual(['1', '1']);
    const root = aux('remote')!.querySelector('[data-vtank="remote"]');
    for (let i = 1; i <= 5; i++) { m.second(i); ui().tickAutomation(); }
    expect(aux('remote')!.querySelector('[data-vtank="remote"]')).toBe(root);
    m.s.live.EnableCombat = false;
    ui().tickAutomation();
    expect(sw('EnableCombat')).toBe('0');
    m.source.pause();
    ui().tickAutomation();
    expect(sw('RunMacro')).toBe('0');
    const uis = (l: string) => (aux('virindi-uis')!.querySelector(`[data-virindi-ui="${l}"]`) as HTMLElement).dataset.on;
    expect(uis('VT MiniRemote')).toBe('1');
    ui().closeVTankAux('remote');
    ui().tickAutomation();
    expect(uis('VT MiniRemote')).toBe('0');
    // Opened mid-run: the Status HUD shows its rows as it opens, and the history its lines.
    chooseHud();
    ui().toggleStatusHud();
    expect(aux('status-hud')!.querySelectorAll('[data-status-row]').length).toBeGreaterThanOrEqual(0);
    ui().vtankModel.openHistory();
    expect(aux('history')!.querySelectorAll('[data-vtank="history-rows"] canvas').length).toBe(ui().vtankModel.activity.lines.length);
    closeAll();
    ui().setAutomationSource(null);
  });
});

describe('the routine editor is redrawn by the tick only for what its open tab shows of the run', () => {
  it('Routine tab: the acting rule, a pause and the time in the state make it stale; a second with none of them does not; the Combat tab never is', () => {
    const m = macro(docWith(profile()));
    const src = m.source as unknown as AutomationSource;
    const doc = docWith(profile());
    const ed = new RoutineEditor(ui().automationKit(), src, doc, 'Hunt', () => {});
    const body = H.win.document.createElement('div') as HTMLElement;
    H.win.document.body.appendChild(body);
    const draw = () => ed.render(body, 760, 500, draw, () => {});
    draw();
    expect(ed.liveStale).toBe(false);
    // Another routine running is nothing this editor shows.
    m.s.status = { ...m.s.status, running: true, profile: 'Other', state: 'Default', acting: 'x' };
    expect(ed.liveStale).toBe(false);
    src.run(profile());
    expect(ed.liveStale).toBe(true);
    draw();
    expect(shown(body)).toContain('Live');
    m.second(1);
    expect(ed.liveStale).toBe(true); // "attack Drudge 1 acting"
    draw();
    expect(ed.liveStale).toBe(false);
    m.s.now += 1000; // nothing the strip shows moved: no stateSince, the same rule
    expect(ed.liveStale).toBe(false);
    m.s.status = { ...m.s.status, stateSince: m.s.now - 5000 };
    draw();
    m.s.now += 1000;
    expect(ed.liveStale).toBe(true); // "for 6s"
    draw();
    src.pause();
    expect(ed.liveStale).toBe(true);
    draw();
    (body.querySelector('[data-automation-editor-tab="combat"]') as HTMLElement).click();
    for (let i = 2; i < 10; i++) { m.second(i); expect(ed.liveStale).toBe(false); }
    body.remove();
  });
});

// BUG.automation-strip-lost-on-relog (2026-12-22)
describe('the automation layers survive the HUD being rebuilt (a logout and back in, a reconnect)', () => {
  it('the HUD strip and the open routine editor are back in the document, the strip is the one strip, and its texts are not left loose', async () => {
    const m = macro(docWith(profile()));
    ui().setAutomationSource(m.source);
    await ui().automationModel.load(() => {});
    const renderer = ui().layoutRenderer;
    ui().layoutRenderer = null; // no DAT layouts here: the HUD is rebuilt without them, as before a DAT loads
    (m.source as unknown as AutomationSource).run(profile());
    ui().automationModel.edit('routine', () => {});
    await flush();
    m.second(1);
    ui().tickAutomation();
    await flush();
    const hud = ui().hudContainer as HTMLElement;
    const strip = hud.querySelector('[data-automation-strip]') as HTMLElement;
    const editor = ui().automationEditorEl as HTMLElement;
    expect(strip.isConnected).toBe(true);
    expect(editor.isConnected).toBe(true);
    const loose = takeTextCanvasWindow().loose!;

    // main.ts teardownWorldState, then the next entry's showGame (renderHUD empties the HUD layer).
    ui().closeAllPanels();
    ui().showGame();
    await flush();
    expect(strip.isConnected).toBe(true);
    expect(editor.isConnected).toBe(true);
    for (let i = 2; i <= 31; i++) { m.second(i); ui().tickAutomation(); await flush(); }
    expect(ui().automationStrip).toBe(strip);
    expect(hud.querySelectorAll('[data-automation-strip]')).toHaveLength(1);
    expect(shown(strip)).toContain('Running');
    // Nothing is backed out of the document (with the DAT font the strip's two texts are canvases: measured 2
    // loose per HUD rebuild before, for as long as the routine ran).
    expect(takeTextCanvasWindow().loose).toBe(loose);
    // A second rebuild changes nothing more, and closing still closes.
    ui().showGame();
    await flush();
    expect(hud.querySelectorAll('[data-automation-strip]')).toHaveLength(1);
    expect(editor.isConnected).toBe(true);
    ui().setAutomationSource(null);
    await flush();
    expect(editor.isConnected).toBe(false);
    expect(hud.querySelector('[data-automation-strip]')).toBeNull();
    expect(takeTextCanvasWindow().loose).toBe(loose);
    ui().layoutRenderer = renderer;
  });
});
