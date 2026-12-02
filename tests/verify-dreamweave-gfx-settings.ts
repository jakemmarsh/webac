/**
 * DreamWeave Enhanced Graphics: the settings store (GfxController) and the Options row model.
 * No dats, no GameUI: the store takes an injected storage and software flag, and the row builder takes a fake host.
 */
import { describe, expect, it } from 'vitest';
import { GFX_PRESET_ORDER, NO_EFFECTS, type GfxEffects, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { createGfxSettings, GFX_SOFTWARE_REASON, GFX_STORAGE_KEY, gfxUiEnabled, presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { addGfxOptionsRow, gfxRowModel, type GfxRowHost } from '../packages/renderer/src/dreamweave/gfx/gfxOptionsRow.js';
import { loadDomWindow } from './_harness/dom.js';

const GFX_URL = 'https://dw.example/play?gfx';

class MemStorage implements Storage {
  m = new Map<string, string>();
  writes = 0;
  get length() { return this.m.size; }
  clear() { this.m.clear(); }
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  removeItem(k: string) { this.m.delete(k); }
  setItem(k: string, v: string) { this.writes++; this.m.set(k, v); }
}
class ThrowingStorage extends MemStorage {
  getItem(): string | null { throw new Error('blocked'); }
  setItem(): void { throw new Error('quota'); }
}

const on = (e: Readonly<GfxEffects>) => Object.entries(e).filter(([, v]) => v).map(([k]) => k).sort();
const stored = (s: MemStorage) => JSON.parse(s.getItem(GFX_STORAGE_KEY)!);

describe('presets', () => {
  it('default to classic with no effects', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    expect(c.get()).toEqual({ chosen: 'classic', active: 'classic', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS });
  });
  it('turn on the documented effect sets', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    const want: Record<GfxPreset, string[]> = {
      classic: [],
      low: ['aniso', 'clouds', 'foliage', 'grade', 'hemi', 'sky'],
      medium: ['aniso', 'ao', 'bloom', 'clouds', 'foliage', 'grade', 'hemi', 'lights', 'sky'],
      high: ['aniso', 'ao', 'bloom', 'clouds', 'foliage', 'grade', 'hemi', 'lights', 'shadows', 'sky', 'smoothing'],
    };
    for (const p of GFX_PRESET_ORDER) {
      c.setPreset(p, { persist: false });
      expect(c.get().chosen).toBe(p);
      expect(c.get().active).toBe(p);
      expect(on(c.get().effects)).toEqual(want[p]);
      expect(on(presetEffects(p))).toEqual(want[p]);
    }
  });
});

describe('overrides', () => {
  it('sit on top of the active preset and survive a preset change', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    c.setPreset('low');
    c.setEffects({ hemi: false, shadows: true });
    expect(on(c.get().effects)).toEqual(['aniso', 'clouds', 'foliage', 'grade', 'shadows', 'sky']);
    c.setPreset('high');
    expect(c.get().effects.hemi).toBe(false);
    expect(c.get().effects.ao).toBe(true);
  });
  it('are all off while active is classic, overrides included', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    c.setEffects({ bloom: true });
    expect(on(c.get().effects)).toEqual([]);
    c.setPreset('low');
    expect(c.get().effects.bloom).toBe(true);
    expect(c.shed()).toBe(false);     // shed floor is low: a shed never reaches classic
    expect(c.get().effects.bloom).toBe(true);
    c.setPreset('classic');
    expect(on(c.get().effects)).toEqual([]);
    c.setPreset('low');
    expect(c.get().effects.bloom).toBe(true);
  });
  it('persist unless persist is false', () => {
    const s = new MemStorage();
    const c = createGfxSettings({ storage: s, url: GFX_URL });
    c.setEffects({ ao: true }, { persist: false });
    expect(s.writes).toBe(0);
    c.setEffects({ ao: true });
    expect(stored(s)).toEqual({ chosen: 'classic', overrides: { ao: true } });
  });
});

describe('shed and restore', () => {
  it('step along the order within [low, chosen] and report whether they moved', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    c.setPreset('high', { persist: false });
    expect(c.restore()).toBe(false);
    const seen: GfxPreset[] = [];
    while (c.shed()) seen.push(c.get().active);
    expect(seen).toEqual(['medium', 'low']);
    expect(c.shed()).toBe(false);
    expect(c.get().chosen).toBe('high');
    const back: GfxPreset[] = [];
    while (c.restore()) back.push(c.get().active);
    expect(back).toEqual(['medium', 'high']);
    expect(c.restore()).toBe(false);
  });
  it('never persist, and setPreset resets active to the new choice', () => {
    const s = new MemStorage();
    const c = createGfxSettings({ storage: s, url: GFX_URL });
    c.setPreset('medium');
    const writes = s.writes;
    c.shed(); c.shed(); c.restore();
    expect(s.writes).toBe(writes);
    expect(stored(s).chosen).toBe('medium');
    c.shed();
    c.setPreset('low');
    expect(c.get().active).toBe('low');
    // A fresh controller reads chosen, never the shed level.
    c.setPreset('high'); c.shed();
    expect(createGfxSettings({ storage: s, url: GFX_URL }).get().active).toBe('high');
  });
});

describe('persistence', () => {
  it('does not leak a persist:false effects override into a later persisted setEffects', () => {
    const st = new MemStorage();
    const c = createGfxSettings({ storage: st, url: GFX_URL });
    c.setEffects({ bloom: true }, { persist: false });
    c.setEffects({ ao: false });
    expect(stored(st).overrides).toEqual({ ao: false });
  });
  it('keeps stored overrides when a closed-gate page persists another effect', () => {
    const st = new MemStorage();
    createGfxSettings({ storage: st, url: GFX_URL }).setEffects({ bloom: false });
    createGfxSettings({ storage: st, url: 'http://x/' }).setEffects({ ao: false });
    expect(stored(st).overrides).toEqual({ bloom: false, ao: false });
  });
  it('round-trips chosen and overrides', () => {
    const s = new MemStorage();
    const a = createGfxSettings({ storage: s, url: GFX_URL });
    a.setPreset('medium');
    a.setEffects({ bloom: false });
    const b = createGfxSettings({ storage: s, url: GFX_URL });
    expect(b.get().chosen).toBe('medium');
    expect(b.get().effects.bloom).toBe(false);
    expect(b.get().effects.ao).toBe(true);
  });
  it('skips the write with persist: false', () => {
    const s = new MemStorage();
    const c = createGfxSettings({ storage: s, url: GFX_URL });
    c.setPreset('high', { persist: false });
    expect(s.writes).toBe(0);
    expect(c.get().chosen).toBe('high');
  });
  it('does not leak a persist:false preset into a later persisted setEffects (F6)', () => {
    const s = new MemStorage();
    const c = createGfxSettings({ storage: s, url: GFX_URL });
    c.setPreset('medium');
    c.setPreset('high', { persist: false });
    c.setEffects({ ao: false });
    expect(stored(s)).toEqual({ chosen: 'medium', overrides: { ao: false } });
    expect(c.get().chosen).toBe('high');
  });
  it('does not leak persist:false overrides into a later persisted setPreset (F6)', () => {
    const s = new MemStorage();
    const c = createGfxSettings({ storage: s, url: GFX_URL });
    c.setEffects({ ao: true });
    c.setEffects({ bloom: true }, { persist: false });
    c.setPreset('high');
    expect(stored(s)).toEqual({ chosen: 'high', overrides: { ao: true } });
    expect(c.get().effects.bloom).toBe(true);
  });
  it.each([
    ['not json', '{nope'], ['null', 'null'], ['array', '[]'], ['unknown preset', '{"chosen":"ultra","overrides":{}}'],
    ['numeric preset', '{"chosen":2}'], ['bad overrides', '{"chosen":"high","overrides":[]}'],
    ['unknown effect', '{"chosen":"high","overrides":{"fog":true}}'], ['non-boolean effect', '{"chosen":"high","overrides":{"ao":1}}'],
  ])('falls back to classic on garbage: %s', (_n, raw) => {
    const s = new MemStorage();
    s.m.set(GFX_STORAGE_KEY, raw);
    expect(createGfxSettings({ storage: s, url: GFX_URL }).get()).toEqual({ chosen: 'classic', active: 'classic', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS });
  });
  it('works with storage that throws on read and write, and with none', () => {
    for (const storage of [new ThrowingStorage(), null]) {
      const c = createGfxSettings({ storage });
      expect(c.get().chosen).toBe('classic');
      expect(() => c.setPreset('low')).not.toThrow();
      expect(() => c.setEffects({ ao: true })).not.toThrow();
      expect(c.get().chosen).toBe('low');
      expect(c.get().effects.ao).toBe(true);
    }
  });
});

describe('URL gate lifted (owner sign-off 2026-12-01)', () => {
  it('applies a stored preset with or without a gfx parameter', () => {
    for (const url of ['https://dw.example/play', GFX_URL, null]) {
      const s = new MemStorage();
      s.m.set(GFX_STORAGE_KEY, JSON.stringify({ chosen: 'high', overrides: { ao: false } }));
      const c = createGfxSettings({ storage: s, url });
      expect(c.get().chosen).toBe('high');
      expect(c.get().effects.ao).toBe(false);
    }
  });
});

describe('software renderer pin', () => {
  it('reads classic whatever was stored, ignores setters and never writes', () => {
    const s = new MemStorage();
    s.m.set(GFX_STORAGE_KEY, JSON.stringify({ chosen: 'high', overrides: {} }));
    const c = createGfxSettings({ storage: s, url: GFX_URL, isSoftware: () => true });
    expect(c.get()).toEqual({ chosen: 'classic', active: 'classic', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS });
    const seen: GfxState[] = [];
    c.subscribe((x) => seen.push(x));
    c.setPreset('high'); c.setEffects({ ao: true });
    expect(c.shed()).toBe(false);
    expect(c.restore()).toBe(false);
    expect(c.get().chosen).toBe('classic');
    expect(s.writes).toBe(0);
    expect(seen).toEqual([]);
  });
  it('is read on every call, so a late probe result takes effect', () => {
    let soft = false;
    const c = createGfxSettings({ storage: new MemStorage(), isSoftware: () => soft });
    c.setPreset('low');
    soft = true;
    expect(c.get().active).toBe('classic');
    soft = false;
    expect(c.get().active).toBe('low');
  });
});

describe('subscribe', () => {
  it('notifies on real changes only, and stops after unsubscribe', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    let n = 0;
    const off = c.subscribe(() => { n++; });
    c.setPreset('classic');           // no-op
    c.setEffects({});                 // no-op
    c.setEffects({ ao: false });      // override on a classic state: nothing visible changes
    expect(n).toBe(0);
    c.setPreset('low'); expect(n).toBe(1);
    c.setPreset('low'); expect(n).toBe(1);
    c.setEffects({ hemi: true }); expect(n).toBe(1); // already on in Low
    c.setEffects({ hemi: false }); expect(n).toBe(2);
    c.shed(); expect(n).toBe(2);      // shed floor is low: nothing to shed from low
    c.setPreset('medium'); expect(n).toBe(3);
    c.shed(); expect(n).toBe(4);
    c.shed(); expect(n).toBe(4);      // already at the floor
    c.restore(); expect(n).toBe(5);
    off();
    c.setPreset('high'); expect(n).toBe(5);
  });
  it('hands the new state to the listener', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    let last: GfxState | null = null;
    c.subscribe((s) => { last = s; });
    c.setPreset('medium');
    expect(last!.chosen).toBe('medium');
    expect(last!.effects.ao).toBe(true);
  });
});

describe('gfxUiEnabled (gate lifted)', () => {
  it('is open for every page', () => {
    for (const u of ['https://dw.example/play?gfx', 'https://dw.example/play', null, undefined, '']) expect(gfxUiEnabled(u)).toBe(true);
  });
});

describe('Options row', () => {
  const URL_ON = 'https://dw.example/play?gfx';
  it('shows without the URL parameter now the gate is lifted', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    expect(gfxRowModel(c, { url: 'https://dw.example/play', software: false })!.label).toBe('Enhanced Graphics');
  });
  it('shows the chosen preset and writes only through the controller', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    const m = gfxRowModel(c, { url: URL_ON, software: false })!;
    expect(m.label).toBe('Enhanced Graphics');
    expect(m.current).toBe('Classic');
    expect(m.options).toEqual(['Classic', 'Low', 'Medium', 'High']);
    m.select('Medium');
    expect(c.get().chosen).toBe('medium');
    m.select('Ultra');
    expect(c.get().chosen).toBe('medium');
    expect(gfxRowModel(c, { url: URL_ON, software: false })!.current).toBe('Medium');
  });
  it('is disabled with a reason on a software renderer', () => {
    const c = createGfxSettings({ storage: new MemStorage(), isSoftware: () => true });
    const m = gfxRowModel(c, { url: URL_ON, software: true })!;
    expect(m.options).toBeUndefined();
    expect(m.disabledReason).toBe(GFX_SOFTWARE_REASON);
    expect(m.current).toBe('Classic');
  });
  it('builds into the host: one row, a pick repaints', async () => {
    const win = await loadDomWindow({ innerWidth: 800, innerHeight: 600 });
    const doc = win.document as Document;
    const calls: Array<{ label: string; current: string; options?: string[]; pick?: (v: string) => void }> = [];
    let repaints = 0;
    const host: GfxRowHost = {
      addDropdownRow: (_c, label, current, options, pick) => { calls.push({ label, current, options, pick: pick as (v: string) => void }); },
      rerender: () => { repaints++; },
    };
    const c = createGfxSettings({ storage: new MemStorage() });
    const box = doc.createElement('div');
    const scheduled: Array<() => void> = [];
    const schedule = Object.assign((change: () => void, done?: () => void) => { scheduled.push(() => { change(); done?.(); }); }, { pending: false });
    expect(addGfxOptionsRow(host, box, c, { url: URL_ON, software: false, schedule })).toBe(true);
    expect(calls).toHaveLength(1);
    calls[0].pick!('High');
    expect(c.get().chosen).toBe('classic'); // waits behind the indicator
    expect(scheduled).toHaveLength(1);
    scheduled[0]();
    expect(c.get().chosen).toBe('high');
    expect(repaints).toBe(1);
    calls[0].pick!('High'); // the current preset: nothing scheduled, a plain repaint
    expect(scheduled).toHaveLength(1);
    expect(repaints).toBe(2);
    expect(box.querySelector('.dw-gfx-disabled-reason')).toBeNull();
    addGfxOptionsRow(host, box, c, { url: URL_ON, software: true });
    expect(calls[1].options).toBeUndefined();
    expect(calls[1].pick).toBeUndefined();
    expect(box.querySelector('.dw-gfx-disabled-reason')!.textContent).toBe(GFX_SOFTWARE_REASON);
  });
});

describe('chosenEffects (Wave C: what compiles)', () => {
  it('is the chosen preset plus overrides; NO_EFFECTS at Classic; a shed leaves it while effects drop', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    expect(c.get().chosenEffects).toEqual(NO_EFFECTS);
    c.setEffects({ shadows: true }, { persist: false });
    expect(c.get().chosenEffects).toEqual(NO_EFFECTS); // Classic compiles nothing, overrides or not
    c.setPreset('high', { persist: false });
    expect(on(c.get().chosenEffects)).toEqual(on(presetEffects('high')));
    c.setEffects({ smoothing: false }, { persist: false });
    expect(on(c.get().chosenEffects)).toEqual(['aniso', 'ao', 'bloom', 'clouds', 'foliage', 'grade', 'hemi', 'lights', 'shadows', 'sky']);
    expect(c.shed()).toBe(true);
    expect(c.get().active).toBe('medium');
    expect(on(c.get().effects)).toEqual(['aniso', 'ao', 'bloom', 'clouds', 'foliage', 'grade', 'hemi', 'lights', 'shadows', 'sky']); // override still applies on top
    c.shed();
    expect(on(c.get().effects)).toEqual(['aniso', 'clouds', 'foliage', 'grade', 'hemi', 'shadows', 'sky']);
    expect(on(c.get().chosenEffects)).toEqual(['aniso', 'ao', 'bloom', 'clouds', 'foliage', 'grade', 'hemi', 'lights', 'shadows', 'sky']);
    expect(Object.isFrozen(c.get().chosenEffects)).toBe(true);
  });

  it('is part of the change key: an override that changes only chosenEffects (while shed) still notifies', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    c.setPreset('high', { persist: false });
    c.setEffects({ shadows: false }, { persist: false });
    c.shed(); // medium: effects lack shadows either way
    const seen: GfxState[] = [];
    c.subscribe((x) => seen.push(x));
    c.setEffects({ smoothing: false }, { persist: false });
    // effects do not change (medium has no smoothing), chosenEffects does
    expect(seen).toHaveLength(1);
    expect(seen[0].effects.smoothing).toBe(false);
    expect(seen[0].chosenEffects.smoothing).toBe(false);
    c.setEffects({ smoothing: false }, { persist: false }); // nothing changed
    expect(seen).toHaveLength(1);
  });

  it('pinned to software: NO_EFFECTS', () => {
    const c = createGfxSettings({ storage: new MemStorage(), isSoftware: () => true });
    c.setPreset('high');
    expect(c.get().chosenEffects).toEqual(NO_EFFECTS);
  });
});
