/**
 * BOOT.webgl2-diagnosis — the real boot/WebGlDiagnosis.ts + Capability.ts probe
 * with fake canvases (Node has no WebGL), the advice per cause and platform,
 * the boot report's new fields, and the bridge sanitizer that re-validates them.
 */
import { describe, it, expect } from 'vitest';
import {
  probeWebGl2, classifyWebGlFailure, cleanWebGlStatus, detectHelpPlatform, webgl2HelpText,
  WEBGL_FAILURE_CAUSES, crashBlockWaitText, crashBlockGaveUpText, type WebGlFailureCause, type HelpPlatform,
} from '../packages/renderer/src/boot/WebGlDiagnosis.js';
import { capabilityProblems, probeCapabilities } from '../packages/renderer/src/boot/Capability.js';
import { ErrorReporter } from '../packages/renderer/src/telemetry/ErrorReporter.js';
import { sanitizeClientError, WEBGL_FAILURE_CAUSES as BRIDGE_CAUSES } from '../services/ws-tcp-bridge/src/clientErrors.js';

const DEBUG_RENDERER = 0x9246;

function fakeGl(renderer: string | null) {
  let lost = false;
  return {
    get lost() { return lost; },
    getExtension(name: string) {
      if (name === 'WEBGL_debug_renderer_info') return renderer === null ? null : { UNMASKED_RENDERER_WEBGL: DEBUG_RENDERER };
      if (name === 'WEBGL_lose_context') return { loseContext: () => { lost = true; } };
      return null;
    },
    getParameter(p: number) { return p === DEBUG_RENDERER ? renderer : null; },
  };
}

interface FakeBrowser {
  webgl2?: { renderer: string | null } | null;
  webgl1?: { renderer: string | null } | null;
  canvas2d?: boolean;
  /** statusMessage fired synchronously inside getContext for each failing WebGL kind. */
  status?: string | null;
  /** getContext throws instead of returning null. */
  throws?: boolean;
}

/** A canvas factory that behaves like a browser: the creation-error event fires inside getContext. */
function fakeCanvases(b: FakeBrowser) {
  const made: Array<{ kinds: string[] }> = [];
  const factory = () => {
    const listeners: Array<(ev: Event) => void> = [];
    const rec = { kinds: [] as string[] };
    made.push(rec);
    return {
      addEventListener(type: string, l: (ev: Event) => void) { if (type === 'webglcontextcreationerror') listeners.push(l); },
      getContext(kind: string) {
        rec.kinds.push(kind);
        if (b.throws) throw new Error('boom');
        if (kind === '2d') return b.canvas2d === false ? null : {};
        const ok = kind === 'webgl2' ? b.webgl2 : b.webgl1;
        if (ok) return fakeGl(ok.renderer);
        if (b.status) for (const l of listeners) l({ type: 'webglcontextcreationerror', statusMessage: b.status } as unknown as Event);
        return null;
      },
    };
  };
  return { factory, made };
}

const CHROME_WIN = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36', userAgentData: { platform: 'Windows', brands: [{ brand: 'Google Chrome' }, { brand: 'Chromium' }] } };
const CHROME_PI = { userAgent: 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36', userAgentData: { platform: 'Linux', brands: [{ brand: 'Chromium' }] } };
const EDGE_WIN = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36 Edg/155.0.0.0', userAgentData: { platform: 'Windows', brands: [{ brand: 'Microsoft Edge' }, { brand: 'Chromium' }] } };
const FIREFOX_WIN = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:158.0) Gecko/20100101 Firefox/158.0' };
const FIREFOX_LINUX = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0' };
const SAFARI_MAC = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15' };
const CHROMEOS = { userAgent: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36' };

/** Firefox 158's statusMessage when its GfxInfo blocklist refuses FEATURE_WEBGL2 (prod, Windows, 2026-10-23 00:21Z):
 * WebGLContext::Create joins each reason as "\n* <info> (<key>)", and this reason has no key. */
const FIREFOX_WEBGL2_BLOCKED = 'WebGL creation failed: \n* AllowWebgl2:false restricts context creation on this system. ()';
/** Firefox with webgl.disabled = true or in Troubleshoot Mode (WebGLContext::Create). */
const FIREFOX_WEBGL_DISABLED = 'WebGL is currently disabled.';

const CHROME_NO_GPU = 'Could not create a WebGL2 context, VENDOR = 0xffff, DEVICE = 0xffff, GL_VENDOR = Disabled, GL_RENDERER = Disabled, GL_VERSION = Disabled, Sandboxed = no, ErrorMessage = OffscreenContext Creation failed, GpuChannelHost creation failed.';

describe('BOOT.webgl2-diagnosis — probing with fake canvases', () => {
  it('a working WebGL 2 context: no failure, renderer read, context released, nothing else probed', () => {
    const { factory, made } = fakeCanvases({ webgl2: { renderer: 'ANGLE (NVIDIA GeForce RTX 3080)' } });
    const p = probeWebGl2(factory);
    expect(p).toEqual({ webgl2: true, renderer: 'ANGLE (NVIDIA GeForce RTX 3080)', failure: null });
    expect(made.flatMap(m => m.kinds)).toEqual(['webgl2']);
  });

  const cases: Array<[string, FakeBrowser, WebGlFailureCause]> = [
    ['Chrome after a GPU crash (page blocked)', { status: 'Web page caused context loss and was blocked' }, 'context_lost_after_crash'],
    ['Firefox blocklist entry', { status: 'WebGL creation failed: * Refused to create native OpenGL context because of blocklist entry: FEATURE_FAILURE_OPENGL_1' }, 'blocklisted'],
    ['Chrome WebGL turned off by policy/switch (--disable-3d-apis, live 2026-10-17)', { status: 'disabled by enterprise policy or commandline switch' }, 'disabled_by_policy'],
    ['Firefox refusing WebGL 2 on an unknown driver, WebGL 1 on WARP (prod 2026-10-23)', { status: FIREFOX_WEBGL2_BLOCKED, webgl1: { renderer: 'Microsoft Basic Render Driver, or similar' } }, 'webgl2_blocked'],
    ['Firefox refusing WebGL 2 with WebGL 1 on the real GPU', { status: FIREFOX_WEBGL2_BLOCKED, webgl1: { renderer: 'Intel(R) HD Graphics, or similar' } }, 'webgl2_blocked'],
    ['Firefox with webgl.disabled / Troubleshoot Mode', { status: FIREFOX_WEBGL_DISABLED }, 'webgl_turned_off'],
    ['Firefox with webgl.enable-webgl2 = false (no event, WebGL 1 on the GPU)', { webgl1: { renderer: 'Intel(R) HD Graphics, or similar' } }, 'webgl1_only'],
    ['WebGL 1 on SwiftShader only (acceleration off)', { webgl1: { renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)' } }, 'acceleration_disabled'],
    ['WebGL 1 on llvmpipe only', { webgl1: { renderer: 'llvmpipe (LLVM 15.0.7, 128 bits)' } }, 'acceleration_disabled'],
    ['WebGL 1 on a real GPU but no WebGL 2', { webgl1: { renderer: 'Mali-400 MP' } }, 'webgl1_only'],
    ['Chrome with no GPU process', { status: CHROME_NO_GPU }, 'gpu_process_unavailable'],
    ['no WebGL at all and no reason given', {}, 'no_webgl'],
    ['not even a 2D canvas', { canvas2d: false }, 'unknown'],
    ['an unrecognised reason', { status: 'Something odd happened' }, 'unknown'],
  ];
  for (const [name, browser, cause] of cases) {
    it(`${name} → ${cause}`, () => {
      const { factory, made } = fakeCanvases(browser);
      const p = probeWebGl2(factory);
      expect(p.webgl2).toBe(false);
      expect(p.failure?.cause).toBe(cause);
      // Each context kind gets its own fresh canvas.
      expect(made.map(m => m.kinds)).toEqual([['webgl2'], ['webgl'], ['2d']]);
    });
  }

  it('the statusMessage is captured from the event fired inside getContext, clipped to plain characters', () => {
    const { factory } = fakeCanvases({ status: CHROME_NO_GPU });
    const status = probeWebGl2(factory).failure!.status!;
    expect(status.length).toBeLessThanOrEqual(120);
    // Chromium's reason comes last: the head, GL_VENDOR and the ErrorMessage are kept, '=' is not.
    expect(status).toBe('Could not create a WebGL2 context; GL_VENDOR Disabled; OffscreenContext Creation failed, GpuChannelHost creation failed.');
    expect(cleanWebGlStatus('Web page caused context loss and was blocked')).toBe('Web page caused context loss and was blocked');
    expect(cleanWebGlStatus('x'.repeat(300))).toBe('x'.repeat(120));
    expect(cleanWebGlStatus('  a\n<script>"x"</script>  ')).toBe('a scriptx/script');
    expect(cleanWebGlStatus('<<>>')).toBeNull();
    expect(cleanWebGlStatus(42)).toBeNull();
  });

  it('a getContext that throws is a failed context, not a crash', () => {
    const { factory } = fakeCanvases({ throws: true });
    const p = probeWebGl2(factory);
    expect(p.webgl2).toBe(false);
    expect(p.failure?.cause).toBe('unknown'); // the 2D canvas threw too
  });

  it('classifyWebGlFailure: a crash block wins over everything else', () => {
    expect(classifyWebGlFailure({ status: 'Web page caused context loss and was blocked', webgl1: true, webgl1Renderer: 'SwiftShader', canvas2d: true })).toBe('context_lost_after_crash');
  });

  it('probeCapabilities carries the failure and the platform into capabilityProblems', () => {
    const { factory } = fakeCanvases({ status: CHROME_NO_GPU });
    const win = {
      document: { createElement: factory },
      navigator: { ...CHROME_PI, webdriver: false },
      WebSocket: function WebSocket() {},
      matchMedia: () => ({ matches: true }),
      location: { search: '' },
    } as unknown as Parameters<typeof probeCapabilities>[0];
    const env = probeCapabilities(win);
    expect(env.webgl2).toBe(false);
    expect(env.webgl2Failure?.cause).toBe('gpu_process_unavailable');
    expect(env.platform).toEqual({ os: 'linux_arm', browser: 'chrome' });
    const text = capabilityProblems(env)[0].text;
    expect(text.indexOf('chrome://flags/#ignore-gpu-blocklist')).toBeGreaterThan(-1);
    expect(text.indexOf('chrome://flags/#ignore-gpu-blocklist')).toBeLessThan(text.indexOf('chrome://settings/system'));
  });
});

describe('BOOT.webgl2-diagnosis — platform detection', () => {
  it('reads OS and browser from userAgentData and the user agent', () => {
    expect(detectHelpPlatform(CHROME_WIN)).toEqual({ os: 'windows', browser: 'chrome' });
    expect(detectHelpPlatform(CHROME_PI)).toEqual({ os: 'linux_arm', browser: 'chrome' });
    expect(detectHelpPlatform(EDGE_WIN)).toEqual({ os: 'windows', browser: 'edge' });
    expect(detectHelpPlatform({ userAgent: EDGE_WIN.userAgent })).toEqual({ os: 'windows', browser: 'edge' });
    expect(detectHelpPlatform(FIREFOX_LINUX)).toEqual({ os: 'linux', browser: 'firefox' });
    expect(detectHelpPlatform(SAFARI_MAC)).toEqual({ os: 'mac', browser: 'safari' });
    expect(detectHelpPlatform(CHROMEOS)).toEqual({ os: 'chromeos', browser: 'chrome' });
    expect(detectHelpPlatform(null)).toEqual({ os: 'other', browser: 'other' });
  });
});

describe('BOOT.webgl2-diagnosis — the advice per cause and platform', () => {
  const at = (cause: WebGlFailureCause, nav: Parameters<typeof detectHelpPlatform>[0]) =>
    webgl2HelpText({ cause, status: null }, detectHelpPlatform(nav));
  const before = (text: string, a: string, b: string) => {
    expect(text).toContain(a);
    expect(text).toContain(b);
    expect(text.indexOf(a)).toBeLessThan(text.indexOf(b));
  };

  it('blocklisted Chrome on a Pi: the flags override first, then Firefox; no work-computer line off Windows', () => {
    const t = at('blocklisted', CHROME_PI);
    before(t, 'chrome://flags/#ignore-gpu-blocklist', 'Firefox');
    expect(t).toContain('"Override software rendering list" to Enabled');
    expect(t).toContain('Relaunch');
    expect(t).not.toMatch(/work computer/);
  });

  it('blocklisted Edge uses edge://flags; on Windows the IT-policy line is added', () => {
    const t = at('blocklisted', EDGE_WIN);
    expect(t).toContain('edge://flags/#ignore-gpu-blocklist');
    expect(t).not.toContain('chrome://flags');
    expect(t).toMatch(/On a work computer, graphics may be turned off by your IT policy\.$/);
  });

  it('blocklisted Firefox points at about:support and warns about webgl.force-enabled', () => {
    const t = at('blocklisted', FIREFOX_LINUX);
    expect(t).toContain('about:support');
    expect(t).toMatch(/webgl\.force-enabled.*own risk/);
  });

  it('disabled by policy or a launch switch: the same words on every OS and browser, never flag or settings advice', () => {
    const want = 'This browser could not start WebGL 2, which the game needs to draw the world. Graphics are turned off for this browser by a policy (on a work or school computer, your IT department) or by a setting it was started with. Ask your IT department, or try another browser.';
    for (const nav of [CHROME_WIN, CHROME_PI, EDGE_WIN, FIREFOX_LINUX, SAFARI_MAC, CHROMEOS]) {
      const t = at('disabled_by_policy', nav);
      expect(t).toBe(want);
      expect(t).not.toMatch(/flags|ignore-gpu-blocklist|settings\/system|about:/);
    }
  });

  it('acceleration disabled: each browser\'s own setting', () => {
    expect(at('acceleration_disabled', CHROME_WIN)).toContain('chrome://settings/system');
    expect(at('acceleration_disabled', CHROME_WIN)).toContain('"Use graphics acceleration when available"');
    expect(at('acceleration_disabled', CHROME_WIN)).toMatch(/work computer/);
    expect(at('acceleration_disabled', EDGE_WIN)).toContain('edge://settings/system');
  });

  it('Firefox software WebGL: driver advice, never Firefox\'s hardware-acceleration checkbox (it does not gate WebGL)', () => {
    const t = at('acceleration_disabled', FIREFOX_WIN);
    expect(t).toMatch(/graphics driver from your graphics card's maker/);
    expect(t).toContain('about:support');
    expect(t).not.toMatch(/Settings > General|hardware acceleration|work computer/);
  });

  it('Firefox WebGL 2 blocked (AllowWebgl2:false): install the driver, else webgl.force-enabled; no acceleration advice', () => {
    const t = webgl2HelpText({ cause: 'webgl2_blocked', status: null }, detectHelpPlatform(FIREFOX_WIN));
    expect(t).toBe('This browser could not start WebGL 2, which the game needs to draw the world. '
      + 'Firefox has turned WebGL 2 off because it doesn\'t recognise this computer\'s graphics driver (usually no graphics driver is installed, '
      + 'and Windows is using "Microsoft Basic Display Adapter", or this is a virtual machine). '
      + 'Install the latest graphics driver from your graphics card\'s maker (Intel, AMD or NVIDIA), then restart Firefox. '
      + 'Or open about:config, set webgl.force-enabled to true, and reload this page (at your own risk: it may be slow or unstable).');
    const linux = at('webgl2_blocked', FIREFOX_LINUX);
    expect(linux).toContain('Update your graphics driver, then restart Firefox.');
    expect(linux).not.toMatch(/Microsoft Basic/);
  });

  it('Firefox WebGL turned off: webgl.disabled and Troubleshoot Mode', () => {
    const t = at('webgl_turned_off', FIREFOX_WIN);
    expect(t).toContain('set webgl.disabled to false');
    expect(t).toContain('Troubleshoot Mode');
    expect(t).not.toMatch(/hardware acceleration/);
  });

  it('Firefox WebGL 1 only / no WebGL name the about:config prefs that silently turn them off', () => {
    expect(at('webgl1_only', FIREFOX_WIN)).toContain('webgl.enable-webgl2 is true');
    const none = at('no_webgl', FIREFOX_WIN);
    expect(none).toContain('webgl.disabled is false');
    expect(none).not.toMatch(/Settings > General|hardware acceleration/);
  });

  it('the prod Firefox report end to end: probe → capability text', () => {
    const { factory } = fakeCanvases({ status: FIREFOX_WEBGL2_BLOCKED, webgl1: { renderer: 'Microsoft Basic Render Driver, or similar' } });
    const win = {
      document: { createElement: factory },
      navigator: { ...FIREFOX_WIN, webdriver: false },
      WebSocket: function WebSocket() {},
      matchMedia: () => ({ matches: true }),
      location: { search: '' },
    } as unknown as Parameters<typeof probeCapabilities>[0];
    const env = probeCapabilities(win);
    expect(env.webgl2Failure).toEqual({ cause: 'webgl2_blocked', status: 'WebGL creation failed: AllowWebgl2:false restricts context creation on this system. ()' });
    const text = capabilityProblems(env)[0].text;
    expect(text).toContain('webgl.force-enabled');
    expect(text).not.toMatch(/hardware acceleration|Settings > General/);
  });

  it('after a crash: the two-minute block that lifts by itself (BUG.webgl-crash-block-wait), no restart, no IT line', () => {
    const t = at('context_lost_after_crash', CHROME_WIN);
    expect(t).toContain('After a graphics crash, Chrome turns graphics off for this site for up to two minutes.');
    expect(t).toContain('The game will continue by itself when they come back.');
    expect(t).toMatch(/update your graphics driver/);
    expect(t).not.toMatch(/quit the browser|restart|work computer|flags/);
    expect(at('context_lost_after_crash', EDGE_WIN)).toContain('After a graphics crash, Edge turns graphics off');
    // Only Chromium sends "Web page caused context loss and was blocked"; a non-Chrome / non-Edge
    // name (or a misdetected browser) gets a sentence that stays true without naming one.
    for (const nav of [FIREFOX_WIN, SAFARI_MAC]) {
      const o = at('context_lost_after_crash', nav);
      expect(o).toContain('After a graphics crash, the browser turns graphics off for this site for up to two minutes.');
      expect(o).not.toMatch(/Chrome|Edge|restart/);
    }
    // UX.webgl-crash-wait-screen — the wait plate's sentences name the same browser, send nobody to
    // Reload or a restart, and the gave-up text asks for Reload without saying the game continues by itself.
    for (const nav of [CHROME_WIN, EDGE_WIN, FIREFOX_WIN, SAFARI_MAC]) {
      const platform = detectHelpPlatform(nav);
      const name = platform.browser === 'edge' ? 'Edge' : platform.browser === 'chrome' ? 'Chrome' : 'the browser';
      const wait = crashBlockWaitText(platform);
      expect(wait).toEqual([
        `After a graphics crash, ${name} turns graphics off for this site for up to two minutes.`,
        'The game keeps trying and starts by itself when they come back. Reloading the page won\'t make it faster.',
      ]);
      expect(wait.join(' ')).not.toMatch(/press Reload|restart|quit the browser|can't run/i);
      const gaveUp = crashBlockGaveUpText(platform);
      expect(gaveUp).toContain(`After a graphics crash, ${name} turns graphics off for this site, usually for up to two minutes.`);
      expect(gaveUp).toContain('They have not come back yet. Press Reload to try again.');
      expect(gaveUp).not.toMatch(/continue by itself|keeps trying/);
    }
    // The other causes keep their wording: the unknown cause still names the restart.
    expect(at('unknown', CHROME_WIN)).toMatch(/quit the browser completely and start it again/);
  });

  it('no GPU process: Linux leads with the flags override, Windows with the acceleration setting', () => {
    before(at('gpu_process_unavailable', CHROME_PI), 'ignore-gpu-blocklist', 'chrome://settings/system');
    const win = at('gpu_process_unavailable', CHROME_WIN);
    before(win, 'chrome://settings/system', 'ignore-gpu-blocklist');
    expect(win).toMatch(/work computer/);
  });

  it('WebGL 1 only and no WebGL: update advice; Safari gets no Chrome-only paths', () => {
    expect(at('webgl1_only', CHROME_WIN)).toMatch(/Update the browser and your graphics driver/);
    const safari = at('no_webgl', SAFARI_MAC);
    expect(safari).not.toMatch(/chrome:|edge:|about:/);
  });

  it('every cause on every platform yields one short paragraph that starts with the same sentence', () => {
    for (const cause of WEBGL_FAILURE_CAUSES) {
      for (const nav of [CHROME_WIN, CHROME_PI, EDGE_WIN, FIREFOX_WIN, FIREFOX_LINUX, SAFARI_MAC, CHROMEOS]) {
        const t = at(cause, nav);
        expect(t.startsWith('This browser could not start WebGL 2')).toBe(true);
        expect(t).not.toMatch(/null|undefined/);
        expect(t.length).toBeLessThan(800);
      }
    }
    const unknown: HelpPlatform = { os: 'other', browser: 'other' };
    expect(webgl2HelpText(null, unknown)).toMatch(/worked before in this browser/);
  });
});

describe('BUG.webgl-advice-phone — phones and tablets get advice that exists on a phone', () => {
  // Prod 2026-11-21 18:46Z: this exact phone failed with gpu_process_unavailable and was sent to chrome://settings/system.
  const ANDROID_CHROME = { userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36' };
  const ANDROID_CHROME_UAD = { ...ANDROID_CHROME, userAgentData: { platform: 'Android', brands: [{ brand: 'Google Chrome' }, { brand: 'Chromium' }] } };
  const ANDROID_FIREFOX = { userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0' };
  const IPHONE_SAFARI = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1' };
  const IPHONE_CHROME = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/154.0.0.0 Mobile/15E148 Safari/604.1' };
  // iPadOS Safari's default user agent is a Mac's; only the touch points tell it apart.
  const IPAD_DESKTOP_UA = { userAgent: SAFARI_MAC.userAgent, maxTouchPoints: 5 };
  const PHONES = [ANDROID_CHROME, ANDROID_CHROME_UAD, ANDROID_FIREFOX, IPHONE_SAFARI, IPHONE_CHROME, IPAD_DESKTOP_UA];
  const at = (cause: WebGlFailureCause | null, nav: Parameters<typeof detectHelpPlatform>[0]) =>
    webgl2HelpText(cause ? { cause, status: null } : null, detectHelpPlatform(nav), 'playwebac.com');
  const RESTART = 'Close the browser completely and open it again, or restart the phone or tablet.';
  const UPDATE = 'Make sure the browser and the system software are up to date.';
  const INTRO = 'This browser could not start WebGL 2, which the game needs to draw the world.';

  it('detects Android and iOS (iPhone, and iPad behind a Mac user agent); a Mac with no touch stays a Mac', () => {
    expect(detectHelpPlatform(ANDROID_CHROME)).toEqual({ os: 'android', browser: 'chrome' });
    expect(detectHelpPlatform(ANDROID_CHROME_UAD)).toEqual({ os: 'android', browser: 'chrome' });
    expect(detectHelpPlatform(ANDROID_FIREFOX)).toEqual({ os: 'android', browser: 'firefox' });
    expect(detectHelpPlatform(IPHONE_SAFARI)).toEqual({ os: 'ios', browser: 'safari' });
    expect(detectHelpPlatform(IPHONE_CHROME)).toEqual({ os: 'ios', browser: 'other' });
    expect(detectHelpPlatform(IPAD_DESKTOP_UA)).toEqual({ os: 'ios', browser: 'safari' });
    expect(detectHelpPlatform({ ...SAFARI_MAC, maxTouchPoints: 0 })).toEqual({ os: 'mac', browser: 'safari' });
  });

  it('the prod Android phone end to end: probe → capability text, no desktop setting', () => {
    const { factory } = fakeCanvases({ status: CHROME_NO_GPU });
    const win = {
      document: { createElement: factory },
      navigator: { ...ANDROID_CHROME, webdriver: false },
      WebSocket: function WebSocket() {},
      matchMedia: () => ({ matches: true }),
      location: { search: '' },
    } as unknown as Parameters<typeof probeCapabilities>[0];
    const env = probeCapabilities(win);
    expect(env.webgl2Failure?.cause).toBe('gpu_process_unavailable');
    expect(env.platform).toEqual({ os: 'android', browser: 'chrome' });
    expect(capabilityProblems(env)[0].text).toBe(`${INTRO} The browser could not use the graphics chip. ${RESTART} ${UPDATE}`);
  });

  it('a touch-only phone hears "not supported" once: from the pointer line, not the WebGL text', () => {
    const { factory } = fakeCanvases({ status: CHROME_NO_GPU });
    const win = {
      document: { createElement: factory },
      navigator: { ...ANDROID_CHROME, webdriver: false },
      WebSocket: function WebSocket() {},
      matchMedia: () => ({ matches: false }),
      location: { search: '' },
    } as unknown as Parameters<typeof probeCapabilities>[0];
    const all = capabilityProblems(probeCapabilities(win)).map(p => p.text).join(' ');
    expect(all.match(/not supported/g)?.length).toBe(1);
    expect(all).not.toMatch(/can't run it|desktop or laptop/);
  });

  it('the exact text for each cause on the prod Android phone', () => {
    const want: Record<WebGlFailureCause, string> = {
      blocklisted: `The browser has turned graphics off for this phone or tablet's graphics chip. ${UPDATE}`,
      acceleration_disabled: `The browser is drawing without the graphics chip. ${RESTART} ${UPDATE}`,
      gpu_process_unavailable: `The browser could not use the graphics chip. ${RESTART} ${UPDATE}`,
      context_lost_after_crash: 'After a graphics crash, Chrome turns graphics off for this site for up to two minutes. '
        + 'The game will continue by itself when they come back. If it doesn\'t, press Reload. '
        + 'If it keeps happening, close the browser completely and open it again, or restart the phone or tablet.',
      webgl1_only: `It can only start the older WebGL 1, which usually means an old browser or system version. ${UPDATE}`,
      no_webgl: 'WebGL is turned off or unavailable in this browser. A privacy or anti-fingerprinting extension can cause this: '
        + `allow WebGL for this site in it. ${RESTART} ${UPDATE}`,
      unknown: `${RESTART} ${UPDATE}`,
      disabled_by_policy: 'Graphics are turned off for this browser by a policy (on a work or school phone or tablet, your IT department). '
        + 'Ask your IT department, or try another browser.',
      webgl2_blocked: `The browser has turned WebGL 2 off for this phone or tablet's graphics chip. ${UPDATE}`,
      webgl_turned_off: `WebGL is turned off in this browser. Turn it back on in the browser's settings, or try another browser.`,
      blocked_in_page: 'A browser extension is blocking WebGL on this site (privacy and anti-fingerprinting extensions do this). '
        + 'Allow WebGL for playwebac.com in that extension, or turn the extension off for this site, then press Reload.',
    };
    for (const cause of WEBGL_FAILURE_CAUSES) expect(at(cause, ANDROID_CHROME)).toBe(`${INTRO} ${want[cause]}`);
    expect(at(null, ANDROID_CHROME)).toBe(`${INTRO} ${want.unknown}`);
  });

  it('iPhone: the same advice with Safari\'s names; Firefox for Android says add-on; Brave says Shields', () => {
    expect(at('context_lost_after_crash', IPHONE_SAFARI)).toContain('After a graphics crash, the browser turns graphics off');
    expect(at('blocked_in_page', IPHONE_SAFARI)).toContain('A Safari extension is blocking WebGL on this site');
    expect(at('gpu_process_unavailable', IPHONE_SAFARI)).toBe(`${INTRO} The browser could not use the graphics chip. ${RESTART} ${UPDATE}`);
    expect(at('blocked_in_page', ANDROID_FIREFOX)).toContain('Allow WebGL for playwebac.com in that add-on, or turn the add-on off');
    const brave = webgl2HelpText({ cause: 'blocked_in_page', status: null }, { os: 'android', browser: 'chrome', chromiumBrand: 'brave' });
    expect(brave).toContain('Tap the Brave Shields button');
  });

  it('every cause on every phone: no desktop settings, flags, about: pages, drivers, IT-PC or Firefox lines', () => {
    for (const cause of [...WEBGL_FAILURE_CAUSES, null]) {
      for (const nav of PHONES) {
        const t = at(cause, nav);
        expect(t.startsWith(INTRO)).toBe(true);
        expect(t).not.toMatch(/chrome:|edge:|about:|flags|settings\/system|Relaunch|graphics card|driver|work computer|try Firefox|hardware acceleration|Incognito|InPrivate|null|undefined/);
        expect(t.length).toBeLessThan(800);
      }
    }
  });

  it('desktop advice is unchanged (pinned whole)', () => {
    expect(webgl2HelpText({ cause: 'gpu_process_unavailable', status: null }, detectHelpPlatform(CHROME_WIN))).toBe(
      'This browser could not start WebGL 2, which the game needs to draw the world. The browser could not use the graphics card. '
      + 'Open Settings > System (chrome://settings/system), turn on "Use graphics acceleration when available", and click Relaunch. '
      + 'If the game worked before in this browser, quit the browser completely and start it again: after a graphics crash the browser '
      + 'turns graphics off for the site until it restarts. If chrome://gpu still shows WebGL disabled: Open chrome://flags/#ignore-gpu-blocklist, '
      + 'set "Override software rendering list" to Enabled, and click Relaunch. On a work computer, graphics may be turned off by your IT policy.');
    expect(webgl2HelpText(null, detectHelpPlatform(CHROME_WIN))).toBe(
      'This browser could not start WebGL 2, which the game needs to draw the world. Use a current Chrome, Edge, Firefox or Safari on a '
      + 'desktop or laptop, and make sure hardware acceleration (graphics acceleration) is turned on in the browser settings. If the game '
      + 'worked before in this browser, quit the browser completely and start it again: after a graphics crash the browser turns graphics '
      + 'off for the site until it restarts (in Chrome, chrome://gpu shows it). If it keeps happening, update your graphics driver.');
  });
});

describe('BOOT.webgl2-diagnosis — the boot report and the bridge', () => {
  it('ErrorReporter sends webglCause / webglStatus only when given', () => {
    const sent: Array<Record<string, unknown>> = [];
    const r = new ErrorReporter({ endpoint: 'https://b.example/client-errors', build: 'b', screen: () => 'boot', userAgent: 'UA', send: (_u, body) => sent.push(JSON.parse(body)) });
    r.report('boot', 'unsupported browser: webgl2 (disabled_by_policy)', { webglCause: 'disabled_by_policy', webglStatus: 'disabled by enterprise policy or commandline switch' });
    r.report('boot', 'other');
    expect(sent[0]).toMatchObject({ kind: 'boot', webglCause: 'disabled_by_policy', webglStatus: 'disabled by enterprise policy or commandline switch' });
    expect(sent[1]).not.toHaveProperty('webglCause');
    expect(sent[1]).not.toHaveProperty('webglStatus');
  });

  it('the bridge keeps the same causes as the page', () => {
    expect([...BRIDGE_CAUSES]).toEqual([...WEBGL_FAILURE_CAUSES]);
  });

  it('the sanitizer accepts known causes, re-cleans and clips the status, and drops junk', () => {
    const base = { kind: 'boot', message: 'unsupported browser: webgl2' };
    for (const cause of WEBGL_FAILURE_CAUSES) {
      expect(sanitizeClientError({ ...base, webglCause: cause })?.webglCause).toBe(cause);
    }
    const long = sanitizeClientError({ ...base, webglCause: 'gpu_process_unavailable', webglStatus: `${'x'.repeat(200)}<img src=y>` })!;
    expect(long.webglStatus).toBe('x'.repeat(120));
    expect(sanitizeClientError({ ...base, webglCause: 'unknown', webglStatus: 'a <b>"c"</b> {d}' })!.webglStatus).toBe('a bc/b d');
    const junk = sanitizeClientError({ ...base, webglCause: 'rm -rf', webglStatus: 'x' })!;
    expect(junk).not.toHaveProperty('webglCause');
    expect(junk).not.toHaveProperty('webglStatus'); // no status without a known cause
    expect(sanitizeClientError({ ...base, webglCause: 'disabled_by_policy', webglStatus: 'disabled by enterprise policy or commandline switch' }))
      .toMatchObject({ webglCause: 'disabled_by_policy', webglStatus: 'disabled by enterprise policy or commandline switch' });
    expect(sanitizeClientError({ ...base, webglCause: 'blocklisted', webglStatus: 7 })).not.toHaveProperty('webglStatus');
    expect(sanitizeClientError({ ...base, webglCause: 'blocklisted', webglStatus: '<>' })).not.toHaveProperty('webglStatus');
    expect(sanitizeClientError({ ...base, webglCause: ['blocklisted'] })).not.toHaveProperty('webglCause');
    // A report without the fields is unchanged.
    expect(sanitizeClientError(base)).not.toHaveProperty('webglCause');
  });
});
