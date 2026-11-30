/**
 * DreamWeave front door, round 4: the busy button, the shared heritage display name, and the Game files modal's
 * Tab wrap. Pure logic and small DOM only (happy-dom); the layout and hover are checked on the dev pages.
 */
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { setButtonBusy, button } from '../packages/renderer/src/dreamweave/frontdoor/kit.js';
import { wrapTabFocus } from '../packages/renderer/src/dreamweave/frontdoor/filesScreen.js';
import { heritageDisplayName } from '../packages/renderer/src/dreamweave/select/summaries.js';
import { GEAR_KNIGHT_HERITAGE } from '../packages/renderer/src/dreamweave/onboarding/catalog.js';

describe('heritageDisplayName', () => {
  it('shows id 6 as "Gear Knight" whatever the catalog calls it, and leaves every other heritage alone', () => {
    expect(heritageDisplayName(GEAR_KNIGHT_HERITAGE, 'Gear')).toBe('Gear Knight');
    expect(heritageDisplayName(GEAR_KNIGHT_HERITAGE, 'anything')).toBe('Gear Knight');
    expect(heritageDisplayName(1, 'Aluvian')).toBe('Aluvian');
    expect(heritageDisplayName(5, 'Umbraen')).toBe('Umbraen');
    // identified by id, not name: a catalog row NAMED "Gear" on another id is not renamed
    expect(heritageDisplayName(99, 'Gear')).toBe('Gear');
  });
});

describe('setButtonBusy', () => {
  it('adds one spinner and aria-busy while busy, removes both after, and never duplicates', async () => {
    const win = await loadDomWindow();
    const b = button(win.document, 'Continue');
    setButtonBusy(b, true); setButtonBusy(b, true);
    expect(b.querySelectorAll('.dwfd-btn-spin').length).toBe(1);
    expect(b.getAttribute('aria-busy')).toBe('true');
    expect(b.dataset.busy).toBe('1');
    expect(b.textContent).toBe('Continue');
    setButtonBusy(b, false);
    expect(b.querySelector('.dwfd-btn-spin')).toBeNull();
    expect(b.getAttribute('aria-busy')).toBe('false');
    expect(b.dataset.busy).toBeUndefined();
  });
});

describe('wrapTabFocus', () => {
  it('wraps Tab from the last control to the first and Shift+Tab from the first to the last', async () => {
    const win = await loadDomWindow();
    const doc = win.document as Document;
    const root = doc.createElement('div'); root.tabIndex = -1;
    const a = doc.createElement('button'); const z = doc.createElement('button');
    root.append(a, z); doc.body.append(root);
    const key = (shiftKey: boolean) => new win.KeyboardEvent('keydown', { key: 'Tab', shiftKey, cancelable: true }) as KeyboardEvent;
    z.focus();
    expect(wrapTabFocus(root, key(false))).toBe(true);
    expect(doc.activeElement).toBe(a);
    expect(wrapTabFocus(root, key(true))).toBe(true);
    expect(doc.activeElement).toBe(z);
    a.focus();
    expect(wrapTabFocus(root, key(false))).toBe(false); // the middle of the ring is left to the browser
    expect(wrapTabFocus(root, new win.KeyboardEvent('keydown', { key: 'a' }) as KeyboardEvent)).toBe(false);
  });
});
