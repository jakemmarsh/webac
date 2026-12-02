/** DreamWeave Abilities / Market framed pages: the @weblogin code request, the URLs and the panel (happy-dom). */
import { describe, expect, it, vi } from 'vitest';
import { ChatMessageType } from '@ac/shared';
import { loadDomWindow } from './_harness/dom.js';
import { LAUNCH_TIMEOUT_MS, WebLaunchCode, launchUrl, pageUrl } from '../packages/renderer/src/dreamweave/webpages/launchCode.js';
import { createAutoPlayHud, AUTO_HUD_ROOT_ID } from '../packages/renderer/src/dreamweave/autoplay/AutoPlayHud.js';
import { WEB_PANEL_ROOT_ID, WEB_PANEL_SANDBOX, closeWebPagePanel, createWebPageIcon, openWebPagePanel } from '../packages/renderer/src/dreamweave/webpages/WebPagePanel.js';

// Copied byte-exact from ACE WebLaunchCommands.cs (WebLaunchCommandText).
const DISABLED = '[WEB] Signing in to the website from the game is turned off on this server.';
const UNAVAILABLE = '[WEB] The website sign-in service is not available right now.';
const TOO_QUICK = '[WEB] You are requesting website sign-in codes too quickly. Wait a minute and try again.';

function make(sendOk = true) {
  const sent: string[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const w = new WebLaunchCode({ send: (l) => { sent.push(l); return sendOk; }, now: () => 0, schedule: (fn, ms) => { timers.push({ fn, ms }); } });
  return { w, sent, timers };
}

describe('WebLaunchCode', () => {
  it('sends exactly @weblogin (never /weblogin, which ACE says aloud) and resolves the issued code, swallowing the line', async () => {
    const { w, sent } = make();
    const p = w.request();
    expect(sent).toEqual(['@weblogin']);
    expect(w.onServerLine('[WEB] Launch code: AB12cd34 (single use, expires in 60 seconds)', ChatMessageType.System)).toBe(true);
    expect(await p).toEqual({ ok: true, code: 'AB12cd34' });
  });

  it.each([[DISABLED, 'off'], [UNAVAILABLE, 'unavailable'], [TOO_QUICK, 'too-quick']] as const)('maps %s', async (text, why) => {
    const { w } = make();
    const p = w.request();
    expect(w.onServerLine(text, ChatMessageType.System)).toBe(true);
    expect(await p).toEqual({ ok: false, why });
  });

  it('times out after LAUNCH_TIMEOUT_MS with no reply', async () => {
    const { w, timers } = make();
    const p = w.request();
    expect(LAUNCH_TIMEOUT_MS).toBe(5000);
    expect(timers.map((t) => t.ms)).toEqual([5000]);
    timers[0]!.fn();
    expect(await p).toEqual({ ok: false, why: 'timeout' });
    expect(w.onServerLine('[WEB] Launch code: late (single use, expires in 60 seconds)', ChatMessageType.System)).toBe(false);
  });

  it('reports send-failed when the line cannot be sent', async () => {
    const { w } = make(false);
    expect(await w.request()).toEqual({ ok: false, why: 'send-failed' });
  });

  it('does not swallow a [WEB] line with nothing pending, nor other chat', async () => {
    const { w } = make();
    expect(w.onServerLine(DISABLED, ChatMessageType.System)).toBe(false);
    const p = w.request();
    expect(w.onServerLine('hello', ChatMessageType.System)).toBe(false);
    expect(w.onServerLine('[WEB] something else', ChatMessageType.System)).toBe(false);
    w.onServerLine(DISABLED, ChatMessageType.System);
    await p;
  });

  it('a second request while one is pending is busy and never shares the code', async () => {
    const { w, sent } = make();
    const first = w.request();
    expect(await w.request()).toEqual({ ok: false, why: 'busy' });
    expect(sent).toEqual(['@weblogin']);
    w.onServerLine('[WEB] Launch code: ONLY1 (single use, expires in 60 seconds)', ChatMessageType.System);
    expect(await first).toEqual({ ok: true, code: 'ONLY1' });
  });

  it('a [WEB] line of another chat type (Tell) is neither accepted nor swallowed', async () => {
    const { w, timers } = make();
    const p = w.request();
    expect(w.onServerLine('[WEB] Launch code: EVIL (single use, expires in 60 seconds)', ChatMessageType.Tell)).toBe(false);
    expect(w.onServerLine(DISABLED, ChatMessageType.Tell)).toBe(false);
    timers[0]!.fn();
    expect(await p).toEqual({ ok: false, why: 'timeout' });
  });

  it('a late timer after a reply does nothing', async () => {
    const { w, timers } = make();
    const p = w.request();
    w.onServerLine(UNAVAILABLE, ChatMessageType.System);
    timers[0]!.fn();
    expect(await p).toEqual({ ok: false, why: 'unavailable' });
  });
});

describe('launchUrl', () => {
  it('builds the exact sign-in URLs', () => {
    expect(launchUrl('https://www.acdreamweave.com', 'a b&c', 'abilities')).toBe('https://www.acdreamweave.com/launch?code=a%20b%26c&to=%2Fplay%2Fabilities');
    expect(launchUrl('https://www.acdreamweave.com', 'x1', 'market')).toBe('https://www.acdreamweave.com/launch?code=x1&to=%2FBrowse');
    expect(pageUrl('https://www.acdreamweave.com', 'abilities')).toBe('https://www.acdreamweave.com/play/abilities');
    expect(pageUrl('https://www.acdreamweave.com', 'market')).toBe('https://www.acdreamweave.com/Browse');
  });
});

describe('openWebPagePanel', () => {
  async function dom() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
    return { win, doc: win.document as Document };
  }
  it('frames the url with the exact sandbox; Esc and the close button remove it', async () => {
    const { win, doc } = await dom();
    openWebPagePanel(doc, doc.body, { url: 'https://m.example/launch?code=x', fallbackUrl: 'https://m.example/Browse' });
    const f = doc.querySelector(`#${WEB_PANEL_ROOT_ID} iframe`) as HTMLIFrameElement;
    expect(f.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms allow-popups');
    expect(WEB_PANEL_SANDBOX).toBe('allow-scripts allow-same-origin allow-forms allow-popups');
    expect(f.getAttribute('src')).toBe('https://m.example/launch?code=x');
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(doc.getElementById(WEB_PANEL_ROOT_ID)).toBeNull();
    const h = openWebPagePanel(doc, doc.body, { url: 'https://m.example/x', fallbackUrl: 'https://m.example/Browse' });
    (doc.querySelector('.dwwp-close') as HTMLElement).click();
    expect(doc.getElementById(WEB_PANEL_ROOT_ID)).toBeNull();
    h.close();
  });
  it('opens one panel at a time, focuses it, and Esc stops propagating', async () => {
    const { win, doc } = await dom();
    const o = { url: 'https://m.example/x', fallbackUrl: 'https://m.example/Browse' };
    const removed: string[] = [];
    const realRemove = doc.removeEventListener.bind(doc);
    doc.removeEventListener = ((t: string, ...r: unknown[]) => { removed.push(t); return (realRemove as (...a: unknown[]) => void)(t, ...r); }) as typeof doc.removeEventListener;
    openWebPagePanel(doc, doc.body, o);
    openWebPagePanel(doc, doc.body, { ...o, url: 'https://m.example/y' });
    expect(removed).toEqual(['keydown']); // the first panel's key listener was released on re-open
    expect(doc.querySelectorAll(`#${WEB_PANEL_ROOT_ID}`).length).toBe(1);
    expect((doc.querySelector(`#${WEB_PANEL_ROOT_ID} iframe`) as HTMLElement).getAttribute('src')).toBe('https://m.example/y');
    expect(doc.activeElement).toBe(doc.getElementById(WEB_PANEL_ROOT_ID));
    const seen = vi.fn();
    doc.body.addEventListener('keydown', seen);
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(doc.getElementById(WEB_PANEL_ROOT_ID)).toBeNull();
    expect(seen).not.toHaveBeenCalled();
    // The first panel's listener is gone: a later Esc closes only the panel open then.
    openWebPagePanel(doc, doc.body, o);
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(doc.getElementById(WEB_PANEL_ROOT_ID)).toBeNull();
  });
  it('swallows every keydown while open (a focused button does not stop game keys) but never a keyup', async () => {
    const { win, doc } = await dom();
    const keys: string[] = [];
    doc.addEventListener('keydown', (e) => keys.push(`down:${(e as KeyboardEvent).code}`));
    doc.addEventListener('keyup', (e) => keys.push(`up:${(e as KeyboardEvent).code}`));
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'w', code: 'KeyW', bubbles: true }));
    openWebPagePanel(doc, doc.body, { url: 'https://m.example/x', fallbackUrl: 'https://m.example/Browse' });
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'w', code: 'KeyW', bubbles: true }));
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
    doc.body.dispatchEvent(new win.KeyboardEvent('keyup', { key: 'w', code: 'KeyW', bubbles: true }));
    expect(keys).toEqual(['down:KeyW', 'up:KeyW']); // only the pre-open keydown and the keyup reach the game
    expect(doc.getElementById(WEB_PANEL_ROOT_ID)).not.toBeNull();
  });
  it('a keydown aimed at a text field still reaches the page (Enter/Esc in chat); Esc there does not close the panel; Space does not click Close', async () => {
    const { win, doc } = await dom();
    const input = doc.createElement('input');
    doc.body.appendChild(input);
    const seen: string[] = [];
    doc.addEventListener('keydown', (e) => seen.push(`${(e.target as HTMLElement).tagName}:${(e as KeyboardEvent).key}`));
    openWebPagePanel(doc, doc.body, { url: 'https://m.example/x', fallbackUrl: 'https://m.example/Browse' });
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(doc.getElementById(WEB_PANEL_ROOT_ID)).not.toBeNull();
    (doc.querySelector('.dwwp-close') as HTMLElement).dispatchEvent(new win.KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'w', code: 'KeyW', bubbles: true }));
    expect(seen).toEqual(['INPUT:Enter', 'INPUT:Escape']); // KeyW and Space on the button never reach the game
  });
  it('closeWebPagePanel (a logout or character switch) removes the open panel and its key listener; with none open it does nothing', async () => {
    const { win, doc } = await dom();
    const removed: string[] = [];
    const realRemove = doc.removeEventListener.bind(doc);
    doc.removeEventListener = ((t: string, ...r: unknown[]) => { removed.push(t); return (realRemove as (...a: unknown[]) => void)(t, ...r); }) as typeof doc.removeEventListener;
    openWebPagePanel(doc, doc.body, { url: 'https://m.example/x', fallbackUrl: 'https://m.example/Browse' });
    closeWebPagePanel();
    expect(doc.getElementById(WEB_PANEL_ROOT_ID)).toBeNull();
    expect(removed).toEqual(['keydown']);
    // The listener is gone: game keys reach the page again.
    const keys: string[] = [];
    doc.addEventListener('keydown', (e) => keys.push((e as KeyboardEvent).code));
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'w', code: 'KeyW', bubbles: true }));
    expect(keys).toEqual(['KeyW']);
    closeWebPagePanel();
    expect(removed).toEqual(['keydown']);
  });
  it('the failure variant shows the message and a button opening the plain URL', async () => {
    const { win, doc } = await dom();
    const open = vi.fn();
    win.open = open;
    openWebPagePanel(doc, doc.body, { url: null, fallbackUrl: 'https://m.example/Browse', message: 'Sign-in is off.' });
    expect(doc.querySelector(`#${WEB_PANEL_ROOT_ID} iframe`)).toBeNull();
    expect(doc.querySelector('.dwwp-msg')!.textContent).toContain('Sign-in is off.');
    (doc.querySelector('.dwwp-open') as HTMLElement).click();
    expect(open).toHaveBeenCalledWith('https://m.example/Browse', '_blank', 'noopener');
  });
});

describe('HUD icons', () => {
  it('Abilities and Market follow Automations in the HUD row and click through', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
    const doc = win.document as Document;
    const clicks: string[] = [];
    const extraIcons = [createWebPageIcon(doc, 'abilities', () => clicks.push('abilities')), createWebPageIcon(doc, 'market', () => clicks.push('market'))];
    createAutoPlayHud(doc, doc.body, { setFight: () => {}, extraIcons });
    const labels = [...doc.querySelectorAll(`#${AUTO_HUD_ROOT_ID} .dwap-slot > .dwap-icon`)].map((e) => e.getAttribute('aria-label'));
    expect(labels).toEqual(['Automations', 'Abilities', 'Market']);
    (doc.querySelector('.dwap-abilities') as HTMLElement).click();
    (doc.querySelector('.dwap-market') as HTMLElement).click();
    expect(clicks).toEqual(['abilities', 'market']);
  });

  it('keep the game cursor (no cursor rule in the HUD or panel styles) and Abilities is not the old two-page book', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
    const doc = win.document as Document;
    const abilities = createWebPageIcon(doc, 'abilities', () => {});
    createAutoPlayHud(doc, doc.body, { setFight: () => {}, extraIcons: [abilities] });
    openWebPagePanel(doc, doc.body, { url: null, fallbackUrl: 'https://example.test/x' });
    const css = [...doc.querySelectorAll('style')].filter((s) => s.id !== 'ac-global-cursor').map((s) => s.textContent ?? '').join('\n');
    expect(css).not.toMatch(/cursor\s*:/);
    // The old book (two filled pages side by side) read as a pause icon; the spark has two four-point paths.
    expect(abilities.innerHTML).not.toContain('M5 5h10');
    expect(abilities.querySelectorAll('svg path').length).toBe(2);
    closeWebPagePanel();
  });
});
