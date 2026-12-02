/**
 * DreamWeave graphics tiers: the four Options buttons (jsdom, no dats, no GameUI). A fake host stands in for
 * GameUI's applyOptionsBulk; the controller is the real settings store with an in-memory storage.
 */
import { describe, expect, it } from 'vitest';
import type { GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { createGfxSettings, GFX_SOFTWARE_REASON, presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { TIER_ROWS, tierRowValues, type TierRowKey } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.js';
import { createGfxSwitchScheduler, FRAMES_AFTER_APPLY, FRAMES_BEFORE_APPLY, GFX_SWITCH_INDICATOR_ID } from '../packages/renderer/src/dreamweave/gfx/gfxSwitchIndicator.js';
import { addTierButtons, chooseTier, gfxDefaultsStep, gfxResetStep, runTierChange, updateTierButtons, type TierButtonsHost } from '../packages/renderer/src/dreamweave/gfx/tierButtons.js';
import { loadDomWindow } from './_harness/dom.js';

class MemStorage implements Storage {
  m = new Map<string, string>();
  get length() { return this.m.size; }
  clear() { this.m.clear(); }
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  removeItem(k: string) { this.m.delete(k); }
  setItem(k: string, v: string) { this.m.set(k, v); }
}

const ALL_ROWS: ReadonlySet<TierRowKey> = new Set<TierRowKey>(Object.keys(TIER_ROWS.low) as TierRowKey[]);
const NO_DETAIL_ROWS: ReadonlySet<TierRowKey> = new Set<TierRowKey>([...ALL_ROWS].filter((k) => k !== 'landscapeDetailTextures'));

async function fixture(opts: { settings?: Record<string, boolean | number | string>; software?: boolean; recommend?: GfxPreset | null; rows?: ReadonlySet<TierRowKey>; chosen?: GfxPreset } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 800, innerHeight: 600 });
  const doc = win.document as Document;
  const controller = createGfxSettings({ storage: new MemStorage(), isSoftware: () => !!opts.software });
  if (opts.chosen) controller.setPreset(opts.chosen);
  const log = { applied: [] as Array<Record<string, number | boolean>>, rerenders: 0, renders: 0 };
  // A fake frame queue drives the switch scheduler, so each test says exactly when the change lands.
  let queue: Array<() => void> = [];
  const frame = (): void => { const now = queue; queue = []; for (const cb of now) cb(); };
  const frames = (n: number): void => { for (let i = 0; i < n; i++) frame(); };
  const schedule = createGfxSwitchScheduler({ doc, raf: (cb) => { queue.push(cb); } });
  const overlay = (): HTMLElement | null => doc.getElementById(GFX_SWITCH_INDICATOR_ID);
  const host: TierButtonsHost = {
    settings: { ...(opts.settings ?? {}) },
    visibleRows: opts.rows ?? ALL_ROWS,
    // GameUI's applyOptionsBulk (repaint off) merges; the one repaint is rerender, after the change.
    applyRows: (patch) => { log.applied.push(patch); Object.assign(host.settings, patch); },
    rerender: () => { log.rerenders++; log.renders++; },
  };
  const box = doc.createElement('div');
  doc.body.appendChild(box);
  const group = addTierButtons(host, box, controller, { software: !!opts.software, recommend: opts.recommend, schedule });
  const btn = (t: string) => group.querySelector(`button[data-tier="${t}"]`) as HTMLButtonElement;
  /** Click a tier and let every frame run, so the change has landed. */
  const click = (t: string): void => { btn(t).click(); frames(FRAMES_BEFORE_APPLY + FRAMES_AFTER_APPLY); };
  return { box, group, controller, host, log, btn, schedule, frames, overlay, click };
}

describe('tier buttons', () => {
  it('shows four buttons in order Classic, Low, Medium, High inside [data-dw-gfx-tiers]', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.classic } });
    expect(f.group.hasAttribute('data-dw-gfx-tiers')).toBe(true);
    const btns = [...f.group.querySelectorAll('button')];
    expect(btns.map((b) => b.textContent)).toEqual(['Classic', 'Low', 'Medium', 'High']);
    expect(btns.map((b) => b.getAttribute('data-tier'))).toEqual(['classic', 'low', 'medium', 'high']);
  });

  it('lights Medium when the rows match Medium and the controller chose it, with no Custom caption', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.medium }, chosen: 'medium' });
    expect(f.btn('medium').getAttribute('aria-pressed')).toBe('true');
    expect(f.btn('low').getAttribute('aria-pressed')).toBe('false');
    expect(f.box.querySelector('.dw-gfx-custom-caption')).toBeNull();
  });

  it('lights nothing and shows Custom when a covered row was moved', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.medium, landscapeDrawDistance: 25 }, chosen: 'medium' });
    expect([...f.group.querySelectorAll('button')].some((b) => b.getAttribute('aria-pressed') === 'true')).toBe(false);
    expect(f.box.querySelector('.dw-gfx-custom-caption')!.textContent).toBe('Custom');
  });

  it('a click sets the preset, applies only the visible rows, clears overrides, and renders the panel once', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.low }, chosen: 'low', rows: NO_DETAIL_ROWS });
    f.controller.setEffects({ shadows: false });
    f.click('high');
    expect(f.controller.get().chosen).toBe('high');
    expect(f.log.applied).toHaveLength(1);
    expect(f.log.applied[0]).toEqual(tierRowValues('high', NO_DETAIL_ROWS));
    expect('landscapeDetailTextures' in f.log.applied[0]).toBe(false);
    expect(f.log.rerenders).toBe(1);
    // Overrides cleared: the effects are exactly the clicked tier's again (shadows was forced off over High).
    expect({ ...f.controller.get().chosenEffects }).toEqual({ ...presetEffects('high') });
  });

  it('a click with no visible rows repaints via rerender, once', async () => {
    const f = await fixture({ rows: new Set<TierRowKey>() });
    f.click('low');
    expect(f.controller.get().chosen).toBe('low');
    expect(f.log.applied).toHaveLength(0);
    expect(f.log.rerenders).toBe(1);
  });

  it('software: all four disabled, the reason shows, and a click does nothing', async () => {
    const f = await fixture({ software: true });
    for (const b of f.group.querySelectorAll('button')) expect((b as HTMLButtonElement).disabled).toBe(true);
    expect(f.box.querySelector('.dw-gfx-disabled-reason')!.textContent).toBe(GFX_SOFTWARE_REASON);
    f.click('high');
    expect(f.log.applied).toHaveLength(0);
  });

  it('recommend marks one button', async () => {
    const f = await fixture({ recommend: 'low' });
    expect(f.btn('low').classList.contains('dw-gfx-tier-recommended')).toBe(true);
    expect(f.btn('high').classList.contains('dw-gfx-tier-recommended')).toBe(false);
  });
});

describe('tier buttons: in-place update, Reset and Defaults', () => {
  it('updateTierButtons shows Custom and unlights the tier after a covered slider moves', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.high }, chosen: 'high' });
    expect(f.btn('high').getAttribute('aria-pressed')).toBe('true');
    expect(f.box.querySelector('.dw-gfx-custom-caption')).toBeNull();
    f.host.settings.adaptiveDegradeBias = 0.123;
    updateTierButtons(f.group, f.host, f.controller);
    expect(f.btn('high').getAttribute('aria-pressed')).toBe('false');
    expect(f.box.querySelector('.dw-gfx-custom-caption')!.textContent).toBe('Custom');
    f.host.settings.adaptiveDegradeBias = TIER_ROWS.high.adaptiveDegradeBias;
    updateTierButtons(f.group, f.host, f.controller);
    expect(f.btn('high').getAttribute('aria-pressed')).toBe('true');
    expect(f.box.querySelector('.dw-gfx-custom-caption')).toBeNull();
  });

  it('Reset to a Low snapshot after clicking High leaves exactly the Low effects', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.low }, chosen: 'low' });
    f.click('high');
    gfxResetStep(f.controller, 'low');
    expect(f.controller.get().chosen).toBe('low');
    expect({ ...f.controller.get().chosenEffects }).toEqual({ ...presetEffects('low') });
  });

  it('Defaults give the Low rows and the Low effects', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.low }, chosen: 'low' });
    f.click('high');
    const rows = gfxDefaultsStep(f.controller, ALL_ROWS);
    expect(rows).toEqual(tierRowValues('low', ALL_ROWS));
    expect(f.controller.get().chosen).toBe('low');
    expect({ ...f.controller.get().chosenEffects }).toEqual({ ...presetEffects('low') });
  });
});

describe('a tier action leaves no pinned overrides, so the frame-time shed still lowers effects', () => {
  const storedOverrides = (f: { store: MemStorage }) => JSON.parse(f.store.m.get('dw.gfx.v1')!).overrides;
  async function withStore(chosen: GfxPreset) {
    const store = new MemStorage();
    const f = await fixture({ settings: { ...TIER_ROWS[chosen] }, chosen });
    // fixture() builds its own controller; rebuild one over a store we can read.
    const controller = createGfxSettings({ storage: store });
    controller.setPreset(chosen);
    return { ...f, controller, store };
  }
  it('chooseTier then two sheds lands on exactly the Low effects, and stores no overrides', async () => {
    const f = await withStore('low');
    chooseTier(f.controller, 'high');
    f.controller.shed();
    f.controller.shed();
    expect(f.controller.get().active).toBe('low');
    expect({ ...f.controller.get().effects }).toEqual({ ...presetEffects('low') });
    expect(storedOverrides(f)).toEqual({});
  });
  it('a button click does the same', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.low }, chosen: 'low' });
    f.controller.setEffects({ ao: true });
    f.click('high');
    f.controller.shed();
    f.controller.shed();
    expect({ ...f.controller.get().effects }).toEqual({ ...presetEffects('low') });
  });
  it('gfxResetStep and gfxDefaultsStep drop earlier overrides too', async () => {
    const f = await withStore('medium');
    f.controller.setEffects({ shadows: true, ao: true });
    gfxResetStep(f.controller, 'medium');
    expect(storedOverrides(f)).toEqual({});
    f.controller.setEffects({ shadows: true });
    gfxDefaultsStep(f.controller, ALL_ROWS);
    expect(storedOverrides(f)).toEqual({});
    f.controller.setPreset('high');
    f.controller.shed();
    f.controller.shed();
    expect({ ...f.controller.get().effects }).toEqual({ ...presetEffects('low') });
  });
});

describe('tier buttons: the switch indicator', () => {
  it('a tier click shows the overlay first, then the preset and rows land together, then one repaint', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.classic }, chosen: 'classic' });
    f.btn('high').click();
    expect(f.overlay()).not.toBeNull();
    expect(f.controller.get().chosen).toBe('classic');
    expect(f.log.applied).toHaveLength(0);
    f.frames(FRAMES_BEFORE_APPLY - 1);
    expect(f.controller.get().chosen).toBe('classic');
    f.frames(1);
    expect(f.controller.get().chosen).toBe('high');
    expect(f.log.applied).toEqual([tierRowValues('high', ALL_ROWS)]);
    expect(f.log.rerenders).toBe(1);
    expect(f.overlay()).not.toBeNull();
    f.frames(FRAMES_AFTER_APPLY);
    expect(f.overlay()).toBeNull();
  });

  it('clicking the lit tier with its rows in place does nothing and shows nothing', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.medium }, chosen: 'medium' });
    f.btn('medium').click();
    expect(f.overlay()).toBeNull();
    expect(f.schedule.pending).toBe(false);
    f.frames(FRAMES_BEFORE_APPLY + FRAMES_AFTER_APPLY);
    expect(f.log.applied).toHaveLength(0);
    expect(f.log.rerenders).toBe(0);
  });

  it('the chosen tier with a moved row (Custom) re-applies its rows at once, no overlay (nothing recompiles)', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.medium, landscapeDrawDistance: 25 }, chosen: 'medium' });
    f.btn('medium').click();
    expect(f.overlay()).toBeNull();
    expect(f.log.applied).toEqual([tierRowValues('medium', ALL_ROWS)]);
    expect(f.log.rerenders).toBe(1);
  });

  it('two clicks before the change lands: the last wins, one overlay, one repaint', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.classic }, chosen: 'classic' });
    f.btn('high').click();
    f.btn('low').click();
    expect(f.box.ownerDocument.querySelectorAll(`#${GFX_SWITCH_INDICATOR_ID}`)).toHaveLength(1);
    f.frames(FRAMES_BEFORE_APPLY + FRAMES_AFTER_APPLY);
    expect(f.controller.get().chosen).toBe('low');
    expect(f.log.applied).toEqual([tierRowValues('low', ALL_ROWS)]);
    expect(f.log.rerenders).toBe(1);
  });

  it('a click on the current preset while another pick waits still goes through (last pick wins)', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.classic }, chosen: 'classic' });
    f.btn('high').click();
    f.btn('classic').click();
    f.frames(FRAMES_BEFORE_APPLY + FRAMES_AFTER_APPLY);
    expect(f.controller.get().chosen).toBe('classic');
  });

  it('runTierChange (Reset / Defaults): a recompiling change waits behind the overlay; a no-op change runs at once', async () => {
    const f = await fixture({ settings: { ...TIER_ROWS.high }, chosen: 'high' });
    const order: string[] = [];
    runTierChange(f.controller, 'low', f.schedule, () => { gfxResetStep(f.controller, 'low'); order.push('change'); }, () => order.push('done'));
    expect(f.overlay()).not.toBeNull();
    expect(order).toEqual([]);
    f.frames(FRAMES_BEFORE_APPLY);
    expect(order).toEqual(['change', 'done']);
    expect(f.controller.get().chosen).toBe('low');
    f.frames(FRAMES_AFTER_APPLY);
    runTierChange(f.controller, 'low', f.schedule, () => order.push('change2'), () => order.push('done2'));
    expect(order.slice(2)).toEqual(['change2', 'done2']);
    expect(f.overlay()).toBeNull();
  });
});
