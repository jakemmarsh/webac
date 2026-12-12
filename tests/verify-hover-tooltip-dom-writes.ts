/**
 * PERF.hover-tooltip-dom-writes — the world's mouse-over find runs every
 * frame (WorldHoverFind) and re-tags the 3D view with the found object's
 * name through GameUI.tagHudTooltip. The tag wrote both data attributes on
 * every call; it now writes only what changed, and the tooltip machine still
 * hears every real change.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

describe('PERF.hover-tooltip-dom-writes — tagHudTooltip writes the DOM only on a change', () => {
  let H: GameUIFixture;
  beforeAll(async () => { H = await mountGameUI(); });
  afterAll(() => H?.teardown());

  /** An element whose attribute writes and removals are counted. */
  function watched() {
    const el = H.win.document.createElement('canvas');
    H.container.appendChild(el);
    const writes: string[] = [];
    const set = el.setAttribute.bind(el);
    const remove = el.removeAttribute.bind(el);
    el.setAttribute = (name: string, value: string) => { writes.push(`set ${name}=${value}`); set(name, value); };
    el.removeAttribute = (name: string) => { writes.push(`remove ${name}`); remove(name); };
    return { el, writes };
  }
  /** The tooltip machine's tooltipChanged calls for `el`. */
  function machineChanges(el: unknown): { count: number } {
    H.ui.tagHudTooltip(H.win.document.createElement('div'), 'warm'); // builds the machine
    const hover = H.ui.hudTooltipHover;
    const counter = { count: 0 };
    const real = hover.tooltipChanged.bind(hover);
    hover.tooltipChanged = (e: unknown) => { if (e === el) counter.count++; real(e); };
    return counter;
  }

  it('the counting element sees a dataset write (the double works)', () => {
    const { el, writes } = watched();
    el.dataset.probe = '1';
    expect(writes).toEqual(['set data-probe=1']);
  });

  it('the same name frame after frame writes once', () => {
    const { el, writes } = watched();
    const changes = machineChanges(el);
    for (let frame = 0; frame < 120; frame++) H.ui.tagHudTooltip(el, 'Drudge Skulker');
    expect(writes).toHaveLength(2); // the text and the root, once each
    expect(el.dataset.acTooltipText).toBe('Drudge Skulker');
    expect(el.dataset.acTooltipRoot).toBeTruthy();
    expect(changes.count).toBe(1);
  });

  it('another object under the mouse writes the text alone and tells the machine', () => {
    const { el, writes } = watched();
    const changes = machineChanges(el);
    H.ui.tagHudTooltip(el, 'Drudge Skulker');
    writes.length = 0;
    H.ui.tagHudTooltip(el, 'Door');
    H.ui.tagHudTooltip(el, 'Door');
    expect(writes).toEqual(['set data-ac-tooltip-text=Door']);
    expect(changes.count).toBe(2);
  });

  it('a different tooltip root for the same text is still written (nothing stale)', () => {
    const { el, writes } = watched();
    H.ui.tagHudTooltip(el, 'Door');
    const first = el.dataset.acTooltipRoot;
    writes.length = 0;
    H.ui.tagHudTooltip(el, 'Door', 0x10000123);
    expect(el.dataset.acTooltipRoot).toBe('10000123');
    expect(el.dataset.acTooltipRoot).not.toBe(first);
    expect(writes).toEqual(['set data-ac-tooltip-root=10000123']);
  });

  it('nothing under the mouse clears the tag once, and frames of nothing write nothing', () => {
    const { el, writes } = watched();
    const changes = machineChanges(el);
    H.ui.tagHudTooltip(el, 'Door');
    writes.length = 0;
    for (let frame = 0; frame < 60; frame++) H.ui.tagHudTooltip(el, null);
    expect(el.dataset.acTooltipText).toBeUndefined();
    expect(el.dataset.acTooltipRoot).toBeUndefined();
    expect(writes).toEqual(['remove data-ac-tooltip-text', 'remove data-ac-tooltip-root']);
    expect(changes.count).toBe(2); // tagged, cleared
    // Found again: written again.
    H.ui.tagHudTooltip(el, 'Door');
    expect(el.dataset.acTooltipText).toBe('Door');
    expect(changes.count).toBe(3);
  });
});
