/**
 * DreamWeave Enhanced Graphics: the "Applying graphics settings" indicator (gfxSwitchIndicator.ts).
 * A fake requestAnimationFrame drives the frames, so each test says exactly when the change lands.
 */
import { describe, expect, it } from 'vitest';
import {
  createGfxSwitchScheduler, FRAMES_AFTER_APPLY, FRAMES_BEFORE_APPLY, GFX_SWITCH_INDICATOR_ID, GFX_SWITCH_INDICATOR_TEXT,
} from '../packages/renderer/src/dreamweave/gfx/gfxSwitchIndicator.js';
import { createGfxSettings } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { addTierButtons, type TierButtonsHost } from '../packages/renderer/src/dreamweave/gfx/tierButtons.js';
import { TIER_ROWS, type TierRowKey } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.js';
import { loadDomWindow } from './_harness/dom.js';

function fakeFrames() {
  let queue: Array<() => void> = [];
  return {
    raf: (cb: () => void) => { queue.push(cb); },
    /** Run one frame: every callback asked for before it started. */
    frame() { const now = queue; queue = []; for (const cb of now) cb(); },
    frames(n: number) { for (let i = 0; i < n; i++) this.frame(); },
    get waiting() { return queue.length; },
  };
}

async function newDoc(): Promise<Document> {
  const win = await loadDomWindow({ innerWidth: 800, innerHeight: 600 });
  return win.document as Document;
}
const overlay = (doc: Document) => doc.getElementById(GFX_SWITCH_INDICATOR_ID);

describe('gfx switch indicator', () => {
  it('shows before the change, applies after the overlay has painted, hides after the compiling frame', async () => {
    const doc = await newDoc();
    const f = fakeFrames();
    const order: string[] = [];
    const schedule = createGfxSwitchScheduler({ doc, raf: f.raf });
    schedule(() => order.push('change'), () => order.push('done'));
    expect(overlay(doc)).not.toBeNull();
    expect(overlay(doc)!.textContent).toBe(GFX_SWITCH_INDICATOR_TEXT);
    expect(overlay(doc)!.getAttribute('role')).toBe('status');
    expect(order).toEqual([]);
    f.frames(FRAMES_BEFORE_APPLY - 1);
    expect(order).toEqual([]);
    f.frame();
    expect(order).toEqual(['change', 'done']);
    expect(overlay(doc)).not.toBeNull();
    f.frames(FRAMES_AFTER_APPLY - 1);
    expect(overlay(doc)).not.toBeNull();
    f.frame();
    expect(overlay(doc)).toBeNull();
    expect(f.waiting).toBe(0);
  });

  it('the spinner turns by a transform animation (the compositor keeps it moving while the page is blocked)', async () => {
    const doc = await newDoc();
    createGfxSwitchScheduler({ doc, raf: fakeFrames().raf })(() => {});
    const css = [...doc.querySelectorAll('style')].map((s) => s.textContent).join('\n');
    expect(css).toMatch(/@keyframes dw-gfx-spin\s*\{\s*to\s*\{\s*transform: rotate\(360deg\)/);
    expect(overlay(doc)!.querySelector('.dw-gfx-spinner')).not.toBeNull();
    expect(overlay(doc)!.style.pointerEvents).toBe('none');
  });

  it('picks made before the change lands: the last wins, one overlay, one change', async () => {
    const doc = await newDoc();
    const f = fakeFrames();
    const applied: string[] = [];
    const schedule = createGfxSwitchScheduler({ doc, raf: f.raf });
    schedule(() => applied.push('low'));
    f.frame();
    schedule(() => applied.push('high'));
    expect(doc.querySelectorAll(`#${GFX_SWITCH_INDICATOR_ID}`)).toHaveLength(1);
    f.frames(FRAMES_BEFORE_APPLY + FRAMES_AFTER_APPLY);
    expect(applied).toEqual(['high']);
    expect(overlay(doc)).toBeNull();
  });

  it('a pick made while the previous one compiles keeps the overlay until its own change has compiled', async () => {
    const doc = await newDoc();
    const f = fakeFrames();
    const applied: string[] = [];
    const schedule = createGfxSwitchScheduler({ doc, raf: f.raf });
    schedule(() => applied.push('low'));
    f.frames(FRAMES_BEFORE_APPLY);
    expect(applied).toEqual(['low']);
    schedule(() => applied.push('high'));
    f.frames(FRAMES_AFTER_APPLY); // the first change's hide is due here, but the second owns the overlay
    expect(overlay(doc)).not.toBeNull();
    f.frames(FRAMES_BEFORE_APPLY + FRAMES_AFTER_APPLY);
    expect(applied).toEqual(['low', 'high']);
    expect(overlay(doc)).toBeNull();
  });

  it('waits two frames before applying and holds two after (the values the frame-order reasoning needs)', () => {
    expect(FRAMES_BEFORE_APPLY).toBe(2);
    expect(FRAMES_AFTER_APPLY).toBe(2);
  });

  it('a repaint that throws still hides the overlay', async () => {
    const doc = await newDoc();
    const f = fakeFrames();
    const schedule = createGfxSwitchScheduler({ doc, raf: f.raf });
    schedule(() => {}, () => { throw new Error('repaint'); });
    expect(() => f.frames(FRAMES_BEFORE_APPLY)).toThrow('repaint');
    f.frames(FRAMES_AFTER_APPLY);
    expect(overlay(doc)).toBeNull();
  });

  it('reports whether a change is pending', async () => {
    const doc = await newDoc();
    const f = fakeFrames();
    const schedule = createGfxSwitchScheduler({ doc, raf: f.raf });
    expect(schedule.pending).toBe(false);
    schedule(() => {});
    expect(schedule.pending).toBe(true);
    f.frames(FRAMES_BEFORE_APPLY);
    expect(schedule.pending).toBe(false);
  });

  it('a change that throws still repaints and still hides the overlay', async () => {
    const doc = await newDoc();
    const f = fakeFrames();
    let done = 0;
    const schedule = createGfxSwitchScheduler({ doc, raf: f.raf });
    schedule(() => { throw new Error('boom'); }, () => { done++; });
    expect(() => f.frames(FRAMES_BEFORE_APPLY)).toThrow('boom');
    expect(done).toBe(1);
    f.frames(FRAMES_AFTER_APPLY);
    expect(overlay(doc)).toBeNull();
  });

  it('with no document, the change runs at once', () => {
    let n = 0;
    createGfxSwitchScheduler({ doc: null })(() => { n++; }, () => { n += 10; });
    expect(n).toBe(11);
  });

  it('wired through the tier buttons: Classic to High shows the overlay, then the preset lands', async () => {
    const doc = await newDoc();
    const f = fakeFrames();
    let repaints = 0;
    const host: TierButtonsHost = {
      settings: { ...TIER_ROWS.classic }, visibleRows: new Set(Object.keys(TIER_ROWS.low) as TierRowKey[]),
      applyRows: (patch) => { Object.assign(host.settings, patch); }, rerender: () => { repaints++; },
    };
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } } as unknown as Storage;
    const c = createGfxSettings({ storage });
    const box = doc.createElement('div');
    doc.body.appendChild(box);
    const group = addTierButtons(host, box, c, { software: false, schedule: createGfxSwitchScheduler({ doc, raf: f.raf }) });
    (group.querySelector('button[data-tier="high"]') as HTMLButtonElement).click();
    expect(overlay(doc)).not.toBeNull();
    expect(c.get().chosen).toBe('classic');
    f.frames(FRAMES_BEFORE_APPLY);
    expect(c.get().chosen).toBe('high');
    expect(repaints).toBe(1);
    f.frames(FRAMES_AFTER_APPLY);
    expect(overlay(doc)).toBeNull();
  });

  it('through the tier buttons: High then back to Classic before High lands ends on Classic (last pick wins)', async () => {
    const doc = await newDoc();
    const f = fakeFrames();
    const host: TierButtonsHost = {
      settings: { ...TIER_ROWS.classic }, visibleRows: new Set(Object.keys(TIER_ROWS.low) as TierRowKey[]),
      applyRows: (patch) => { Object.assign(host.settings, patch); }, rerender: () => {},
    };
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } } as unknown as Storage;
    const c = createGfxSettings({ storage });
    const box = doc.createElement('div');
    const group = addTierButtons(host, box, c, { software: false, schedule: createGfxSwitchScheduler({ doc, raf: f.raf }) });
    (group.querySelector('button[data-tier="high"]') as HTMLButtonElement).click();
    (group.querySelector('button[data-tier="classic"]') as HTMLButtonElement).click();
    f.frames(FRAMES_BEFORE_APPLY + FRAMES_AFTER_APPLY);
    expect(c.get().chosen).toBe('classic');
    expect(overlay(doc)).toBeNull();
  });
});
