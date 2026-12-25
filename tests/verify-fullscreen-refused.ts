/**
 * A browser that refuses fullscreen (no recent user gesture, or not allowed) rejects the promise of requestFullscreen /
 * exitFullscreen ("TypeError: Permissions check failed" in Chrome); the Config "Full Screen" toggle and the options
 * page's Reset / Defaults must handle that rejection.
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GameUI } from '../packages/renderer/src/ui/GameUI.js';

const apply = (on: boolean): void => (GameUI.prototype as unknown as { applyFullScreen(on: boolean): void }).applyFullScreen.call({}, on);
const seen: unknown[] = [];
const onRejection = (e: unknown): void => { seen.push(e); };
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));
const set = (o: object, k: string, value: unknown): void => { Object.defineProperty(o, k, { value, configurable: true, writable: true }); };

describe('Full Screen refused by the browser', () => {
  beforeEach(() => { seen.length = 0; process.on('unhandledRejection', onRejection); });
  afterEach(() => {
    process.off('unhandledRejection', onRejection);
    for (const k of ['requestFullscreen']) delete (document.documentElement as unknown as Record<string, unknown>)[k];
    for (const k of ['exitFullscreen', 'fullscreenElement']) delete (document as unknown as Record<string, unknown>)[k];
  });

  it('entering: the refusal is handled', async () => {
    let asked = 0;
    set(document, 'fullscreenElement', null);
    set(document.documentElement, 'requestFullscreen', () => { asked++; return Promise.reject(new TypeError('not granted')); });
    apply(true); await settle();
    expect(asked).toBe(1);
    expect(seen).toEqual([]);
  });

  it('leaving: the refusal is handled', async () => {
    let asked = 0;
    set(document, 'fullscreenElement', document.documentElement);
    set(document, 'exitFullscreen', () => { asked++; return Promise.reject(new TypeError('Document not active')); });
    apply(false); await settle();
    expect(asked).toBe(1);
    expect(seen).toEqual([]);
  });

  it('an older browser that throws or returns nothing is fine too', () => {
    set(document, 'fullscreenElement', null);
    set(document.documentElement, 'requestFullscreen', () => { throw new Error('denied'); });
    expect(() => apply(true)).not.toThrow();
    set(document.documentElement, 'requestFullscreen', () => undefined);
    expect(() => apply(true)).not.toThrow();
  });
});
