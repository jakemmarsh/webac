/**
 * DreamWeave front door, round 4, rig tests: the runtime wiring of the busy Continue button and the Game files modal
 * (close paths, inert page, focus return, focus kept inside when the panel rebuilds). Drives the real DOM (happy-dom)
 * through a mounted front door; no source text is read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import type { ListOutcome } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import { createFrontDoor, instantClock, type FrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import type { FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { SELECT_COPY } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { resetReturnWiring } from '../packages/renderer/src/dreamweave/return/wiring.js';

afterEach(() => { resetReturnWiring(); resetEdition(); });

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const ticks = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };
const LISTED: ListOutcome = { kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [{ guid: 1, name: 'Aerin', deleted: false }, { guid: 2, name: 'Bram', deleted: false }] };

function neverClient() {
  return { start: vi.fn(() => new Promise(() => undefined)), cancel: vi.fn(async () => ({ ok: true })), readState: vi.fn(async () => null), onProgress: () => () => undefined };
}

async function rig(list: () => Promise<ListOutcome> = async () => LISTED) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
  const doc = win.document as Document;
  const door: FrontDoor = createFrontDoor({
    doc, clock: instantClock(),
    account: { server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, list, save: async () => undefined, getStored: async () => null },
    files: { client: () => neverClient() as unknown as FilesClientLike, pick: async () => [] },
    prefill: async () => null,
  });
  await ticks(2);
  const q = <T extends Element>(sel: string): T => doc.querySelector<T>(sel) as T;
  const type = (id: string, v: string): void => { const i = doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); };
  const submit = (): void => {
    type('dwfd-acct', 'lanternrunner'); type('dwfd-pw', 'hunter2hunter2');
    q<HTMLFormElement>('form').dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
  };
  const key = (target: Element, k: string, extra: Record<string, unknown> = {}) => target.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra }));
  return { win, doc, door, q, type, submit, key };
}
type Rig = Awaited<ReturnType<typeof rig>>;
const entry = (r: Rig) => r.q<HTMLButtonElement>('[data-role="files-entry"]');
const dialog = (r: Rig) => r.q<HTMLElement>('.dwfd-files-screen');
const inert = (r: Rig) => r.q('.dwfd-page').hasAttribute('inert');
async function signedIn(list?: () => Promise<ListOutcome>): Promise<Rig> { const r = await rig(list); r.submit(); await ticks(10); return r; }
const spinners = (r: Rig) => r.doc.querySelectorAll('.dwfd-btn-spin').length;

describe('Continue is busy while the sign-in runs', () => {
  const pending = () => { let done!: (o: ListOutcome) => void; let fail!: (e: unknown) => void; const p = new Promise<ListOutcome>((res, rej) => { done = res; fail = rej; }); return { p, done, fail }; };

  it('shows the spinner while pending, and clears it on success', async () => {
    const d = pending();
    const r = await rig(() => d.p);
    r.submit(); await ticks(2);
    expect(r.door.state().account.busy).toBe(true);
    expect(r.q('form button[type="submit"] .dwfd-btn-spin')).not.toBeNull();
    d.done(LISTED); await ticks(10);
    expect(r.door.state().account.busy).toBe(false);
    expect(spinners(r)).toBe(0);
  });

  it.each([
    ['a wrong password', { kind: 'failed', reason: 'credentials_refused' } as ListOutcome],
    ['an unreachable relay', { kind: 'unreachable' } as ListOutcome],
  ])('clears it on %s, and Continue works again', async (_n, outcome) => {
    const d = pending();
    const r = await rig(() => d.p);
    r.submit(); await ticks(2);
    expect(spinners(r)).toBe(1);
    d.done(outcome); await ticks(4);
    expect(r.door.state().account.busy).toBe(false);
    expect(spinners(r)).toBe(0);
    expect(r.q<HTMLButtonElement>('form button[type="submit"]').disabled).toBe(false);
  });

  it('a rejected list call clears busy and shows the unreachable result', async () => {
    const d = pending();
    const r = await rig(() => d.p);
    r.submit(); await ticks(2);
    d.fail(new Error('socket blew up')); await ticks(4);
    expect(r.door.state().account.busy).toBe(false);
    expect(r.door.state().account.result.kind).toBe('error');
    expect(spinners(r)).toBe(0);
  });
});

describe('the Game files modal: closing', () => {
  it('Escape, the X and a backdrop press each close it and remove inert', async () => {
    const r = await signedIn();
    for (const how of ['escape', 'x', 'backdrop'] as const) {
      entry(r).click();
      expect(dialog(r)).not.toBeNull();
      expect(inert(r)).toBe(true);
      if (how === 'escape') r.key(dialog(r), 'Escape');
      else if (how === 'x') r.q<HTMLButtonElement>('.dwfd-modal-x').click();
      else r.q('.dwfd-modal').dispatchEvent(new r.win.MouseEvent('mousedown', { bubbles: true }));
      expect(dialog(r), how).toBeNull();
      expect(inert(r), how).toBe(false);
      expect(r.door.state().filesPanel, how).toBe(false);
    }
  });

  it('a press INSIDE the dialog does not close it', async () => {
    const r = await signedIn();
    entry(r).click();
    dialog(r).dispatchEvent(new r.win.MouseEvent('mousedown', { bubbles: true }));
    expect(dialog(r)).not.toBeNull();
  });

  it('signing out while it is open removes the dialog and the inert', async () => {
    const r = await signedIn();
    entry(r).click();
    expect(inert(r)).toBe(true);
    r.q<HTMLButtonElement>('.dwfd-linkbtn').click();
    expect(r.door.state().session).toBeNull();
    expect(r.q('.dwfd-files-screen')).toBeNull();
    expect(inert(r)).toBe(false);
  });

  it('suspend (the hand-off) removes the dialog and the inert, and resume does not bring it back', async () => {
    const r = await signedIn();
    entry(r).click();
    r.door.suspend();
    expect(r.q('.dwfd-files-screen')).toBeNull();
    expect(inert(r)).toBe(false);
    r.door.resume({ notice: null, engineEnded: false } as never);
    expect(r.q('.dwfd-files-screen')).toBeNull();
  });
});

describe('the Game files modal: focus', () => {
  it('returns to the header entry it was opened from', async () => {
    const r = await signedIn();
    entry(r).focus(); entry(r).click();
    r.q<HTMLButtonElement>('.dwfd-modal-x').click();
    expect(r.doc.activeElement).toBe(entry(r));
  });

  it('returns to the select screen link it was opened from', async () => {
    const r = await signedIn();
    r.q<HTMLButtonElement>('.dwfs-play').click(); // files not ready: waiting, the link shows
    const link = [...r.doc.querySelectorAll<HTMLButtonElement>('.dwfs-wait button')].find((b) => b.textContent === SELECT_COPY.openFiles)!;
    expect(link).toBeDefined();
    link.focus(); link.click();
    expect(dialog(r)).not.toBeNull();
    r.q<HTMLButtonElement>('.dwfd-modal-x').click();
    expect(r.doc.activeElement).toBe(link);
  });

  it('stays inside the dialog when the panel rebuilds (Start download), and Escape still closes it', async () => {
    const r = await signedIn();
    entry(r).click();
    const consent = r.q<HTMLInputElement>('.dwfd-files-screen .dwfd-option[data-primary] input');
    consent.checked = true; consent.dispatchEvent(new r.win.Event('change', { bubbles: true }));
    const start = r.q<HTMLButtonElement>('.dwfd-files-screen .dwfd-option[data-primary] button');
    start.focus();
    start.click(); await ticks(4);
    expect(r.door.state().files.kind).toBe('downloading');
    expect(dialog(r).contains(r.doc.activeElement)).toBe(true);
    r.key(r.doc.activeElement as Element, 'Escape');
    expect(dialog(r)).toBeNull();
    expect(inert(r)).toBe(false);
  });

  it('Escape and Tab still work when focus has fallen to the body (the document-level keys)', async () => {
    const r = await signedIn();
    entry(r).click();
    (r.doc.activeElement as HTMLElement).blur();
    expect(r.doc.activeElement === r.doc.body || r.doc.activeElement === null).toBe(true);
    r.key(r.doc.body, 'Tab');
    expect(dialog(r).contains(r.doc.activeElement)).toBe(true);
    (r.doc.activeElement as HTMLElement).blur();
    r.key(r.doc.body, 'Escape');
    expect(dialog(r)).toBeNull();
  });

  it('the document-level key listener is removed on close and on suspend, and a later open works', async () => {
    const r = await signedIn();
    const added: unknown[] = []; const removed: unknown[] = [];
    const add = r.doc.addEventListener.bind(r.doc); const rem = r.doc.removeEventListener.bind(r.doc);
    r.doc.addEventListener = ((t: string, f: unknown, o?: unknown) => { if (t === 'keydown') added.push(f); return add(t, f as never, o as never); }) as never;
    r.doc.removeEventListener = ((t: string, f: unknown, o?: unknown) => { if (t === 'keydown') removed.push(f); return rem(t, f as never, o as never); }) as never;
    entry(r).click();
    expect(added).toHaveLength(1);
    const handler = added[0];
    removed.length = 0;
    r.q<HTMLButtonElement>('.dwfd-modal-x').click();
    expect(removed).toContain(handler); // closing removes the very function that opening added
    r.key(r.doc.body, 'Escape');
    expect(r.door.state().filesPanel).toBe(false);
    entry(r).click();
    expect(dialog(r)).not.toBeNull();
    removed.length = 0;
    r.door.suspend();
    expect(removed).toContain(added[added.length - 1]);
    r.key(r.doc.body, 'Escape');
    expect(r.door.state().filesPanel).toBe(true); // suspended: nothing closes it, and nothing throws
    r.door.resume({ notice: null, engineEnded: false } as never);
    expect(r.door.state().filesPanel).toBe(false);
    entry(r).click();
    expect(dialog(r)).not.toBeNull();
  });
});
