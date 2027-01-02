/**
 * UX.slow-webkitgtk-browser — GNOME Web on Linux names every graphics chip "Apple GPU", so a player
 * drawing in software got no adaptation and no hint (prod 2026-12-31: 0.8-2 s a frame, left).
 * Drives the real probeCapabilities / capabilityProblems with a fake window whose WebGL draws take a
 * chosen time. Boot code, shared by every era.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { capabilityProblems, probeCapabilities, renderAdaptFor } from '../packages/renderer/src/boot/Capability.js';
import { PROBE_QUADS, PROBE_ROUNDS, SLOW_DRAW_MS } from '../packages/renderer/src/boot/SlowGraphicsProbe.js';

// As GNOME Web 48.5 sends it (container, 2027-01-02).
const GNOME_WEB = 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15';
const GNOME_WEB_X64 = GNOME_WEB.replace('aarch64', 'x86_64');
const MAC_SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const LINUX_CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const LINUX_FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0';

let clock = 0;
let draws = 0;
let lost = 0;

function fakeWindow(userAgent: string, drawMs: number | ((round: number) => number), opts: { link?: boolean; renderer?: string } = {}) {
  clock = 0; draws = 0; lost = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const gl = new Proxy({
    LINK_STATUS: 1,
    getExtension: (name: string) => (name === 'WEBGL_lose_context' ? { loseContext: () => { lost++; } } : { UNMASKED_RENDERER_WEBGL: 0x9246 }),
    getParameter: (p: number) => (p === 0x9246 ? opts.renderer ?? 'Apple GPU' : 'WebKit WebGL'),
    getProgramParameter: () => opts.link ?? true,
    createShader: () => ({}), createProgram: () => ({}), createTexture: () => ({}),
    // The first draw warms up; then PROBE_QUADS a round.
    drawArrays: () => {
      const round = draws === 0 ? -1 : Math.floor((draws - 1) / PROBE_QUADS);
      draws++;
      clock += (typeof drawMs === 'number' ? drawMs : drawMs(round)) / PROBE_QUADS;
    },
  } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : () => undefined) });
  return {
    document: { createElement: () => ({ getContext: (kind: string) => (kind === 'webgl2' ? gl : null) }) },
    navigator: { userAgent, maxTouchPoints: 0 },
    location: { search: '', hostname: 'playwebac.com' },
    WebSocket: function WebSocket() {},
    DecompressionStream: function DecompressionStream() {},
    matchMedia: () => ({ matches: true }),
  } as unknown as Parameters<typeof probeCapabilities>[0];
}

afterEach(() => { vi.restoreAllMocks(); });

describe('UX.slow-webkitgtk-browser', () => {
  it('GNOME Web drawing in software gets the software adaptation, and no message', () => {
    for (const ua of [GNOME_WEB, GNOME_WEB_X64]) {
      const env = probeCapabilities(fakeWindow(ua, 30));
      expect(capabilityProblems(env)).toEqual([]); // never shown: some of them can play
      expect(env.softwareGpu).toBe(true);
      expect(renderAdaptFor(env).software).toBe(true);
    }
  });

  it('GNOME Web with a working graphics card keeps full detail', () => {
    const env = probeCapabilities(fakeWindow(GNOME_WEB, 1.5));
    expect(draws).toBeGreaterThan(PROBE_QUADS);
    expect(capabilityProblems(env)).toEqual([]);
    expect(env.softwareGpu).toBe(false);
    expect(probeCapabilities(fakeWindow(GNOME_WEB, SLOW_DRAW_MS - 1)).softwareGpu).toBe(false);
  });

  it('a busy moment or a card still waking up never counts as slow: one fast draw is enough, even the last', () => {
    for (let fast = 0; fast < PROBE_ROUNDS; fast++) {
      const env = probeCapabilities(fakeWindow(GNOME_WEB_X64, (round) => (round === fast ? 6 : 200)));
      expect(env.softwareGpu).toBe(false);
      expect(capabilityProblems(env)).toEqual([]);
    }
    expect(probeCapabilities(fakeWindow(GNOME_WEB_X64, 200)).softwareGpu).toBe(true);
  });

  it('a Linux Safari user agent that names its real graphics is not timed', () => {
    for (const renderer of ['Mesa Intel(R) UHD Graphics 620', 'AMD Radeon RX 580', '']) {
      expect(capabilityProblems(probeCapabilities(fakeWindow(GNOME_WEB_X64, 500, { renderer })))).toEqual([]);
      expect(draws).toBe(0);
    }
  });

  it('no other browser is timed, however slow: Safari on a Mac, Chrome and Firefox on Linux', () => {
    for (const ua of [MAC_SAFARI, LINUX_CHROME, LINUX_FIREFOX]) {
      const env = probeCapabilities(fakeWindow(ua, 500));
      expect(draws).toBe(0);
      expect(capabilityProblems(env)).toEqual([]);
    }
    // Software graphics named as such stay unprompted and adapted, as before.
    const chrome = probeCapabilities(fakeWindow(LINUX_CHROME, 500, { renderer: 'llvmpipe (LLVM 15.0.7, 256 bits)' }));
    expect(chrome.softwareGpu).toBe(true);
    expect(capabilityProblems(chrome)).toEqual([]);
  });

  it('a probe that cannot run says nothing, and the probe lets its context go', () => {
    expect(capabilityProblems(probeCapabilities(fakeWindow(GNOME_WEB, 30, { link: false })))).toEqual([]);
    probeCapabilities(fakeWindow(GNOME_WEB, 30));
    expect(lost).toBe(2); // the WebGL 2 check's and the timed draw's
  });
});
