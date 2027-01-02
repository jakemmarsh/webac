/**
 * RELEASE.launcher-screen + RELEASE.remove-test-defaults — the client side:
 * world directory loading (pinned vs multi bridge), connect URLs, the ENTER
 * gate, Custom… bridge parsing, remember-last-world storage (never the
 * password), URL-credential gating, the debug-globals gate, and the
 * LauncherScreen itself driven in happy-dom through a fake LauncherKit.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import {
  bridgeHttpOrigin, loadWorldDirectory, loginFailureText, WorldDirectoryError, connectUrlFor, worldEnterBlock, parseCustomBridge, worldFromEntry,
  localWorld, bridgeUrlWithServer, worldBoxName, LOCAL_WORLD_NAME, type World,
  eraIdFrom, probeBridgeEra, loginTimeoutText, worldRegistrationText,
} from '../packages/renderer/src/launcher/worldDirectory';
import {
  loadRememberedLogin, saveRememberedLogin, worldKeyOf, LAUNCHER_STORAGE_KEY,
  loadFavoriteWorlds, saveFavoriteWorlds, LAUNCHER_FAVORITES_KEY,
} from '../packages/renderer/src/launcher/launcherStorage';
import { resolveUrlLogin, resolveUrlWorld, matchUrlWorld, withoutUrlWorld } from '../packages/renderer/src/launcher/urlLogin';
import {
  exposeDebugGlobal, readDebugGlobal, debugBag, setDebugGlobalsEnabledForTest,
} from '../packages/renderer/src/utils/debugGlobals';
import { wrapLines, LAUNCHER_GEOMETRY, LAUNCHER_SITE_LINKS } from '../packages/renderer/src/launcher/LauncherScreen';
import { WORLD_LIST_BACKGROUND_RETRY_MS, WORLD_LIST_RETRY_DELAYS_MS } from '../packages/renderer/src/session/RetryPolicy';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { ERA_PROFILES } from '../packages/renderer/src/era/EraProfiles';

const BRIDGE = 'wss://bridge.example.org/connect';

function listed(over: Partial<World> = {}): World {
  return {
    id: 'c0ldeve', name: 'Coldeve', emu: 'ACE', type: 'PvE', description: 'A PvE server.', website: null,
    discord: 'https://discord.gg/x', online: true, population: 691, compat: 'ok', compatNote: null, compatReason: null,
    registration: null, registrationUrl: null, kind: 'listed', era: null, ...over,
  };
}

type Call = { url: string };
function fakeFetch(routes: Record<string, unknown | Error | number>, calls: Call[] = []): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push({ url });
    const r = routes[url];
    if (r instanceof Error) throw r;
    if (typeof r === 'number') return new Response('x', { status: r });
    if (r === undefined) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

describe('world directory', () => {
  it('maps the bridge URL to its HTTP origin', () => {
    expect(bridgeHttpOrigin('wss://bridge.example.org/connect?x=1')).toBe('https://bridge.example.org');
    expect(bridgeHttpOrigin('ws://localhost:9094')).toBe('http://localhost:9094');
    expect(bridgeHttpOrigin('https://nope.org')).toBeNull();
    expect(bridgeHttpOrigin('garbage')).toBeNull();
  });

  it('pinned bridge (or one without a mode) → the single Local server world, no /servers call', async () => {
    const calls: Call[] = [];
    const dir = await loadWorldDirectory('ws://localhost:9094', fakeFetch({ 'http://localhost:9094/healthz': { up: true, mode: 'pinned' } }, calls));
    expect(dir.mode).toBe('pinned');
    expect(dir.worlds).toEqual([localWorld()]);
    expect(dir.worlds[0].name).toBe(LOCAL_WORLD_NAME);
    expect(calls.map(c => c.url)).toEqual(['http://localhost:9094/healthz']);
    const old = await loadWorldDirectory('ws://localhost:9094', fakeFetch({ 'http://localhost:9094/healthz': 404 }));
    expect(old.mode).toBe('pinned');
  });

  it('multi bridge → /servers rows as worlds; malformed rows and non-http links dropped', async () => {
    const dir = await loadWorldDirectory(BRIDGE, fakeFetch({
      'https://bridge.example.org/healthz': { mode: 'multi' },
      'https://bridge.example.org/servers': {
        mode: 'multi',
        servers: [
          { id: 'c0ldeve', name: 'Coldeve', emu: 'ACE', online: true, population: 691, compat: 'ok', website: 'javascript:alert(1)', discord: 'https://discord.gg/x' },
          { name: 'no id' },
          { id: 'seed', name: 'Seedsow', online: true, population: null, compat: 'incompatible', compatNote: 'Classic data: coming later' },
        ],
      },
    }));
    expect(dir.mode).toBe('multi');
    expect(dir.worlds.map(w => w.name)).toEqual(['Coldeve', 'Seedsow']);
    expect(dir.worlds[0]).toMatchObject({ website: null, discord: 'https://discord.gg/x', kind: 'listed', population: 691 });
    expect(dir.worlds[1]).toMatchObject({ compat: 'incompatible', population: null });
    expect(worldFromEntry({ id: 'x', compat: 'weird' })?.compat).toBe('ok');
    // A bridge that predates compatReason: null; a reason on a world that is not refused is dropped.
    expect(dir.worlds[1].compatReason).toBeNull();
    expect(worldFromEntry({ id: 'x', compat: 'incompatible', compatReason: " Its VPN check refuses webAC players. We're working on a fix. " })?.compatReason)
      .toBe("Its VPN check refuses webAC players. We're working on a fix.");
    expect(worldFromEntry({ id: 'x', compat: 'beta', compatReason: 'stray' })?.compatReason).toBeNull();
    // A bridge that predates compatWarning / perIpLimits: null; a refused world drops a stray warning.
    expect(dir.worlds[0]).toMatchObject({ compatWarning: null, perIpLimits: null });
    expect(worldFromEntry({ id: 'x', compat: 'beta', compatWarning: ' W. ', perIpLimits: { accounts: 2, sessions: 2 } }))
      .toMatchObject({ compatWarning: 'W.', perIpLimits: { accounts: 2, sessions: 2 } });
    expect(worldFromEntry({ id: 'x', compat: 'incompatible', compatWarning: 'W.' })?.compatWarning).toBeNull();
  });

  it('register-first worlds: the row keeps its registration note and an http(s) registration link only', () => {
    const reef = worldFromEntry({
      id: 'a7502ac9-0cec-4caf-b81c-b3eb40a4689a', name: 'Reefcull', emu: 'GDL', compat: 'beta',
      registration: 'Register on the Reefcull website first (lower-case names only).',
      registrationUrl: 'http://reefcull.gdleac.com/',
    })!;
    expect(reef.registration).toBe('Register on the Reefcull website first (lower-case names only).');
    expect(reef.registrationUrl).toBe('http://reefcull.gdleac.com/');
    expect(worldFromEntry({ id: 'x', registrationUrl: 'javascript:alert(1)' })?.registrationUrl).toBeNull();
    // An older bridge sends no registrationUrl at all.
    expect(worldFromEntry({ id: 'x', registration: 'Ask in Discord' })).toMatchObject({ registration: 'Ask in Discord', registrationUrl: null });
    expect(localWorld().registrationUrl).toBeNull();
    // A link without text gets the launcher's own line.
    expect(worldRegistrationText({ name: 'Harvestbud', registration: null, registrationUrl: 'http://harvestbud.gdleac.com/' }))
      .toBe('Register on the Harvestbud website first.');
    expect(worldRegistrationText(listed())).toBeNull();
  });

  it('a login timeout on a register-first world says to register, with the link; other worlds keep the plain text', () => {
    const base = 'Client timed out the connection';
    const reef = listed({ name: 'Reefcull', registration: 'Register on the Reefcull website first.', registrationUrl: 'http://reefcull.gdleac.com/' });
    expect(loginTimeoutText(base, reef)).toBe(
      'Client timed out the connection\n\nNew account? Register on the Reefcull website first. http://reefcull.gdleac.com/');
    expect(loginTimeoutText(base, listed())).toBe(base);
    expect(loginTimeoutText(base, null)).toBe(base);
    expect(loginTimeoutText(base, listed({ registration: 'Register in our Discord first.' }))).toBe(`${base}\n\nNew account? Register in our Discord first.`);
  });

  it('an unreachable bridge throws (the launcher shows the error)', async () => {
    await expect(loadWorldDirectory(BRIDGE, fakeFetch({ 'https://bridge.example.org/healthz': new Error('offline') }))).rejects.toThrow();
    await expect(loadWorldDirectory('nonsense', fakeFetch({}))).rejects.toThrow(/not a bridge URL/);
  });

  it('BUG.world-list-unreachable: a failed load says which step failed and keeps the underlying error', async () => {
    const stepOf = async (f: typeof fetch) => {
      const err = await loadWorldDirectory(BRIDGE, f).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(WorldDirectoryError);
      const e = err as WorldDirectoryError;
      return [e.step, (e.cause as Error).name, (e.cause as Error).message];
    };
    // The browser's own failure for a request that never got anywhere.
    const blocked = new TypeError('Failed to fetch');
    expect(await stepOf(fakeFetch({ 'https://bridge.example.org/healthz': blocked }))).toEqual(['healthz', 'TypeError', 'Failed to fetch']);
    expect(await stepOf(fakeFetch({ 'https://bridge.example.org/healthz': { mode: 'multi' }, 'https://bridge.example.org/servers': blocked })))
      .toEqual(['servers', 'TypeError', 'Failed to fetch']);
    expect(await stepOf(fakeFetch({ 'https://bridge.example.org/healthz': { mode: 'multi' }, 'https://bridge.example.org/servers': 502 })))
      .toEqual(['servers', 'Error', 'GET /servers: HTTP 502']);
    const notJson = (async (input: RequestInfo | URL) => new Response(String(input).endsWith('/healthz') ? '{"mode":"multi"}' : '<html>', { status: 200 })) as typeof fetch;
    expect((await stepOf(notJson))[0]).toBe('json');
  });

  it('connect URLs: listed → ?server=<id>; local → the bridge as is; custom → its own bridge', () => {
    expect(connectUrlFor(BRIDGE, listed())).toBe('wss://bridge.example.org/connect?server=c0ldeve');
    expect(connectUrlFor('ws://localhost:9094', localWorld())).toBe('ws://localhost:9094');
    const c = parseCustomBridge('wss://play.example.net/bridge');
    expect('world' in c && connectUrlFor(BRIDGE, c.world)).toBe('wss://play.example.net/bridge');
    expect(bridgeUrlWithServer('ws://localhost:9095/connect?server=old', 'new id')).toBe('ws://localhost:9095/connect?server=new+id');
    expect(worldBoxName(listed())).toBe('Coldeve');
    expect(worldBoxName(localWorld())).toBeNull();
  });

  it('ENTER gate: incompatible and offline worlds explain instead of connecting', () => {
    expect(worldEnterBlock(listed())).toBeNull();
    expect(worldEnterBlock(listed({ compat: 'beta' }))).toBeNull();
    expect(worldEnterBlock(listed({ online: null }))).toBeNull();
    // A world whose VPN check refuses the bridge: the bridge's reason, never the old classic-data text.
    expect(worldEnterBlock(listed({ name: 'Conquest', compat: 'incompatible', compatNote: 'Blocks webAC', compatReason: "Its VPN check refuses webAC players. We're working on a fix." })))
      .toBe("Conquest can't be played from webAC yet: its VPN check refuses webAC players. We're working on a fix. Pick another world for now.");
    // An older bridge (no reason): its chip; nothing at all: the bare refusal.
    expect(worldEnterBlock(listed({ name: 'Oddity', compat: 'incompatible', compatNote: 'Unsupported client version' })))
      .toBe("Oddity can't be played from webAC (Unsupported client version). Pick another world.");
    expect(worldEnterBlock(listed({ name: 'Oddity', compat: 'incompatible' }))).toBe("Oddity can't be played from webAC. Pick another world.");
    expect(worldEnterBlock(listed({ name: 'Seedsow', compat: 'incompatible' }))).not.toMatch(/classic/);
    expect(worldEnterBlock(listed({ name: 'Funky', online: false }))).toMatch(/Funky is offline/);
    expect(worldEnterBlock(null)).toMatch(/Pick a world/);
    // An era this build lacks (usually a page loaded before the deploy that added it): reload, never another era's data.
    expect(worldEnterBlock(listed({ name: 'FutureWorld', era: 'classic-dereth-9-9' }))).toBe('FutureWorld needs a kind of game data (classic-dereth-9-9) this version of the client does not know. Reload the page to update, or pick another world.');
    expect(worldEnterBlock(listed({ name: 'Snowreap', era: 'classic-dereth-1-0' }))).toBeNull();
  });

  it('Custom…: wss:// (scheme optional), ws:// only for localhost', () => {
    expect(parseCustomBridge('play.example.net:8443')).toMatchObject({ world: { kind: 'custom', bridgeUrl: 'wss://play.example.net:8443/', name: 'play.example.net:8443' } });
    expect(parseCustomBridge('ws://localhost:9094')).toMatchObject({ world: { bridgeUrl: 'ws://localhost:9094/' } });
    expect(parseCustomBridge('ws://evil.example.org')).toHaveProperty('error');
    expect(parseCustomBridge('https://x.org')).toHaveProperty('error');
    expect(parseCustomBridge('::::')).toHaveProperty('error');
  });
});

describe('remember last world + account (never the password)', () => {
  class MemStorage {
    data = new Map<string, string>();
    getItem(k: string) { return this.data.get(k) ?? null; }
    setItem(k: string, v: string) { this.data.set(k, v); }
  }

  it('round-trips world key + account and drops anything else', () => {
    const s = new MemStorage();
    expect(loadRememberedLogin(s)).toEqual({ worldKey: null, account: null, era: null });
    saveRememberedLogin({ worldKey: 'c0ldeve', account: 'Aerfalle', password: 'hunter2' } as never, s);
    expect(loadRememberedLogin(s)).toEqual({ worldKey: 'c0ldeve', account: 'Aerfalle', era: null });
    expect(s.data.get(LAUNCHER_STORAGE_KEY)).not.toContain('hunter2');
  });

  it('survives missing, corrupt and throwing storage', () => {
    expect(loadRememberedLogin(null)).toEqual({ worldKey: null, account: null, era: null });
    const corrupt = new MemStorage();
    corrupt.setItem(LAUNCHER_STORAGE_KEY, '{nope');
    expect(loadRememberedLogin(corrupt)).toEqual({ worldKey: null, account: null, era: null });
    const throwing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(loadRememberedLogin(throwing)).toEqual({ worldKey: null, account: null, era: null });
    expect(() => saveRememberedLogin({ worldKey: 'x', account: 'y' }, throwing)).not.toThrow();
  });

  it('favourite worlds round-trip on their own key, deduped, with malformed entries dropped', () => {
    const s = new MemStorage();
    expect(loadFavoriteWorlds(s)).toEqual([]);
    saveFavoriteWorlds(['ac1999', 'reef', 'ac1999'], s);
    expect(loadFavoriteWorlds(s)).toEqual(['ac1999', 'reef']);
    // Separate from the remembered login: saving one never touches the other.
    saveRememberedLogin({ worldKey: 'c0ldeve', account: 'a' }, s);
    expect(loadFavoriteWorlds(s)).toEqual(['ac1999', 'reef']);
    expect(loadRememberedLogin(s).worldKey).toBe('c0ldeve');
    s.setItem(LAUNCHER_FAVORITES_KEY, JSON.stringify(['ok', 7, '', null, 'x'.repeat(600), 'ok', 'custom:wss://a.example/b']));
    expect(loadFavoriteWorlds(s)).toEqual(['ok', 'custom:wss://a.example/b']);
    saveFavoriteWorlds(Array.from({ length: 80 }, (_, i) => `w${i}`), s);
    expect(loadFavoriteWorlds(s)).toHaveLength(64);
  });

  it('favourites survive missing, corrupt and throwing storage', () => {
    expect(loadFavoriteWorlds(null)).toEqual([]);
    const corrupt = new MemStorage();
    corrupt.setItem(LAUNCHER_FAVORITES_KEY, '{nope');
    expect(loadFavoriteWorlds(corrupt)).toEqual([]);
    corrupt.setItem(LAUNCHER_FAVORITES_KEY, '{"a":1}');
    expect(loadFavoriteWorlds(corrupt)).toEqual([]);
    const throwing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(loadFavoriteWorlds(throwing)).toEqual([]);
    expect(() => saveFavoriteWorlds(['x'], throwing)).not.toThrow();
  });

  it('world keys: id / local / custom:<url>', () => {
    expect(worldKeyOf(listed())).toBe('c0ldeve');
    expect(worldKeyOf(localWorld())).toBe('local');
    const c = parseCustomBridge('wss://a.example/b');
    expect('world' in c && worldKeyOf(c.world)).toBe('custom:wss://a.example/b');
  });
});

describe('URL credential gating', () => {
  const Q = '?ace&bridge=ws://localhost:9094&account=probe1&password=pw1&autoenter=false&server=abc';

  it('dev builds keep the tooling auto-login (?account=&password=, ?server=)', () => {
    expect(resolveUrlLogin(Q, true)).toEqual({ autoLogin: { account: 'probe1', password: 'pw1' }, prefillAccount: 'probe1', server: 'abc' });
    // Dev without ?password= keeps the old tooling default; dev without ?account= shows the launcher.
    expect(resolveUrlLogin('?account=probe1', true).autoLogin).toEqual({ account: 'probe1', password: 'testacjs' });
    expect(resolveUrlLogin('?ace', true)).toEqual({ autoLogin: null, prefillAccount: null, server: null });
  });

  it('production ignores ?password= (account only pre-fills) and never defaults to testacjs', () => {
    expect(resolveUrlLogin(Q, false)).toEqual({ autoLogin: null, prefillAccount: 'probe1', server: null });
    expect(resolveUrlLogin('?ace', false)).toEqual({ autoLogin: null, prefillAccount: null, server: null });
  });

  it('production with ?debug still ignores ?password= (any link can carry ?debug)', () => {
    expect(resolveUrlLogin(`${Q}&debug`, false)).toEqual({ autoLogin: null, prefillAccount: 'probe1', server: null });
    expect(resolveUrlLogin('?debug&account=probe1', false).autoLogin).toBeNull();
  });
});

describe('?world= deep link (urlLogin.resolveUrlWorld / matchUrlWorld)', () => {
  const dir = [
    listed(),
    listed({ id: 'conq', name: 'Conquest', compat: 'incompatible' }),
    listed({ id: 'funky', name: 'Funky Town' }),
    listed({ id: 'Funky Town', name: 'Elsewhere' }),
  ];

  it('reads ?world= whether or not URL overrides are on, and carries no credential', () => {
    expect(resolveUrlWorld('?world=Coldeve')).toBe('Coldeve');
    expect(resolveUrlWorld('?world=Funky+Town&account=a&password=p')).toBe('Funky Town');
    expect(resolveUrlWorld('?world=%20%20')).toBeNull();
    expect(resolveUrlWorld('?ace')).toBeNull();
    // The credential path is untouched by it.
    expect(resolveUrlLogin('?world=Coldeve', false)).toEqual({ autoLogin: null, prefillAccount: null, server: null });
  });

  it('matches an exact id first, then a case-insensitive name', () => {
    expect(matchUrlWorld(dir, 'c0ldeve')?.name).toBe('Coldeve');
    expect(matchUrlWorld(dir, 'coldeve')?.id).toBe('c0ldeve');
    expect(matchUrlWorld(dir, 'COLDEVE')?.id).toBe('c0ldeve');
    expect(matchUrlWorld(dir, ' funky town ')?.id).toBe('funky');
    // An id that is also another world's name: the id wins.
    expect(matchUrlWorld(dir, 'Funky Town')?.name).toBe('Elsewhere');
    // Ids are exact: a case-folded id only matches as a name.
    expect(matchUrlWorld(dir, 'C0LDEVE')).toBeNull();
  });

  it('an unknown or incompatible world matches nothing', () => {
    expect(matchUrlWorld(dir, 'Nowhere')).toBeNull();
    expect(matchUrlWorld(dir, 'conq')).toBeNull();
    expect(matchUrlWorld(dir, 'Conquest')).toBeNull();
    expect(matchUrlWorld(dir, null)).toBeNull();
  });

  it('withoutUrlWorld strips only the world parameter', () => {
    expect(withoutUrlWorld('https://playwebac.com/?world=Coldeve&era=x')).toBe('https://playwebac.com/?era=x');
    expect(withoutUrlWorld('https://playwebac.com/?world=Coldeve')).toBe('https://playwebac.com/');
    expect(withoutUrlWorld('https://playwebac.com/?era=x')).toBe('https://playwebac.com/?era=x');
  });
});

describe('debug globals gate', () => {
  afterEach(() => setDebugGlobalsEnabledForTest(null));

  it('exposes window.__* hooks only when enabled', () => {
    const target: Record<string, unknown> = {};
    setDebugGlobalsEnabledForTest(false);
    expect(exposeDebugGlobal('__playerState', { hp: 5 }, target)).toBe(false);
    expect(target).toEqual({});
    expect(readDebugGlobal('__playerState', target)).toBeUndefined();
    const bag = debugBag(target);
    bag.lastPressSounds = [1];
    expect(target.__ac).toBeUndefined(); // detached when off

    setDebugGlobalsEnabledForTest(true);
    expect(exposeDebugGlobal('__playerState', { hp: 5 }, target)).toBe(true);
    expect(readDebugGlobal('__playerState', target)).toEqual({ hp: 5 });
    debugBag(target).layoutRenderer = 'lr';
    debugBag(target).lastSoulEmoteSent = 'wave';
    expect(target.__ac).toEqual({ layoutRenderer: 'lr', lastSoulEmoteSent: 'wave' });
  });
});

describe('wrapLines', () => {
  const measure = (t: string) => t.length * 5;
  it('wraps greedily and ellipsizes the last kept line', () => {
    expect(wrapLines('one two three', 100, 2, measure)).toEqual(['one two three']);
    expect(wrapLines('aaaa bbbb cccc dddd eeee', 45, 2, measure)).toEqual(['aaaa bbbb', 'cccc…']);
    expect(wrapLines('', 50, 2, measure)).toEqual([]);
  });
});

// ─── LauncherScreen in happy-dom with a fake kit ───────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent'] as const;

describe('LauncherScreen (behavioral, fake kit)', () => {
  const saved: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mod: any;
  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    mod = await import('../packages/renderer/src/launcher/LauncherScreen');
  });
  afterAll(() => restoreDomGlobals(DOM_GLOBALS, saved));

  function makeKit() {
    const messages: string[] = [];
    const entries: Array<(t: string) => void> = [];
    const mount = domWindow.document.createElement('div');
    domWindow.document.body.replaceChildren(mount);
    const kit = {
      prepareScreen: () => { mount.replaceChildren(); return mount; },
      renderLayout: () => null,
      desc: () => null,
      texUrl: () => null,
      text: (text: string) => { const s = domWindow.document.createElement('span'); s.textContent = text; return s; },
      measure: (_r: string, t: string) => t.length * 5,
      textColor: () => null,
      lineHeight: () => 12,
      bindEditField: () => null,
      onlineColor: 'green',
      attachScale: () => {},
      plate: () => domWindow.document.createElement('div'),
      message: (t: string) => { messages.push(t); },
      textEntry: (_p: string, done: (t: string) => void) => { entries.push(done); },
      openCredits: () => {},
      justifyLabel: () => {},
      tagElement: () => {},
    };
    return { kit, mount, messages, entries };
  }

  class MemStorage {
    data = new Map<string, string>();
    getItem(k: string) { return this.data.get(k) ?? null; }
    setItem(k: string, v: string) { this.data.set(k, v); }
  }

  const worlds = (): World[] => [
    listed(),
    listed({ id: 'conq', name: 'Conquest', compat: 'incompatible', compatNote: 'Blocks webAC', compatReason: "Its VPN check refuses webAC players. We're working on a fix.", population: 35 }),
    listed({ id: 'funky', name: 'Funky', online: false, population: null }),
  ];

  async function open(storage = new MemStorage(), prefill: string | null = null) {
    const k = makeKit();
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, prefillAccount: prefill, storage,
      loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }),
    });
    const done: Promise<unknown> = screen.run();
    await screen.loaded;
    const rows = () => [...k.mount.querySelectorAll('.launcher-world-row')] as HTMLElement[];
    const row = (name: string) => rows().find(r => r.textContent?.includes(name))!;
    const dbl = (el: HTMLElement) => el.dispatchEvent(new domWindow.MouseEvent('dblclick', { bubbles: true }));
    const account = k.mount.querySelector('.launcher-account') as HTMLInputElement;
    const password = k.mount.querySelector('.launcher-password') as HTMLInputElement;
    return { ...k, screen, done, rows, row, dbl, account, password, storage };
  }

  // UX.launcher-simple-select: a first-time browser is put in an A/B group; `short` opens on one world per kind of game.
  describe('the short "where to play" view', () => {
    const many = (over: Partial<World>[] = []): World[] => [
      listed({ id: 'big', name: 'Big', population: 700, ...over[0] }),
      listed({ id: 'pk', name: 'Killers', type: 'PvP', population: 90 }),
      listed({ id: 'launch', name: 'Launch', era: 'ac1999-retail', emu: 'AC1999', type: null, population: null }),
      ...Array.from({ length: 20 }, (_, i) => listed({ id: `w${i}`, name: `World${i}`, population: 20 - i, ...(i === 0 ? over[1] : {}) })),
    ];
    interface OpenOpts { storage?: MemStorage; linkedWorld?: string | null; random?: () => number; eligible?: boolean; directory?: () => World[] }
    const SHORT = () => 0;
    const FULL = () => 0.9;
    async function openMany(o: OpenOpts = {}) {
      const k = makeKit();
      const storage = o.storage ?? new MemStorage();
      const tokens: string[] = [];
      const screen = new mod.LauncherScreen(k.kit, {
        bridgeUrl: BRIDGE, storage, linkedWorld: o.linkedWorld ?? null, random: o.random ?? SHORT, viewTestEligible: o.eligible,
        onViewGroup: (t: string) => tokens.push(t),
        loadDirectory: async () => ({ mode: 'multi', worlds: (o.directory ?? many)() }),
      });
      void screen.run();
      await screen.loaded;
      const rows = () => [...k.mount.querySelectorAll('.launcher-world-row')] as HTMLElement[];
      const toggle = () => k.mount.querySelector('.launcher-view-toggle') as HTMLElement;
      return { ...k, screen, rows, toggle, storage, tokens };
    }
    const remembering = (worldKey: string): MemStorage => {
      const st = new MemStorage();
      st.setItem('acjs.launcher.v1', JSON.stringify({ account: 'me', worldKey }));
      return st;
    };

    it('the short group sees the featured worlds, the first selected, and the way to the whole list', async () => {
      const s = await openMany();
      expect(s.rows().map((r) => [r.dataset.featured, r.dataset.world])).toEqual([['eor', 'big'], ['ac1999', 'launch'], ['pvp', 'pk']]);
      expect(s.mount.querySelector('.launcher-list-header')?.textContent).toBe('Where to play');
      expect(s.screen.selectedWorld.name).toBe('Big');
      expect(s.toggle().textContent).toBe('All 23 worlds…');
      expect(s.mount.querySelector('.launcher-featured-blurb')?.textContent).toMatch(/closed in 2017/);
      expect(s.mount.querySelector('.launcher-hint')?.textContent).toMatch(/^New here\? Make up a name/);
      expect(s.screen.viewGroup).toBe('short');
      expect(s.tokens).toEqual(['short']);
    });

    it('the full group sees the whole directory as before, and reports its group', async () => {
      const s = await openMany({ random: FULL });
      expect(s.rows()).toHaveLength(23);
      expect(s.mount.querySelector('.launcher-list-header')?.textContent).toBe('Public worlds · 23');
      expect(s.mount.querySelector('.launcher-hint')?.textContent).toMatch(/^New here\? Most worlds/);
      expect(s.tokens).toEqual(['full']);
      // the control sees the launcher exactly as it was: no way into the short view
      expect(s.toggle()).toBeNull();
    });

    it('a browser keeps its group on the next visit, whatever the draw would be', async () => {
      const first = await openMany({ random: SHORT });
      const again = await openMany({ storage: first.storage, random: FULL });
      expect(again.screen.viewGroup).toBe('short');
      expect(again.rows()).toHaveLength(3);
    });

    it('opening the whole directory from the short view is reported and remembered; the toggle goes back', async () => {
      const s = await openMany();
      s.toggle().click();
      expect(s.rows()).toHaveLength(23);
      expect(s.toggle().dataset.view).toBe('simple');
      expect(s.tokens).toEqual(['short', 'short-all']);
      const again = await openMany({ storage: s.storage });
      expect(again.rows()).toHaveLength(23);
      expect(again.tokens).toEqual(['short-all']);
      again.toggle().click();
      expect(again.rows()).toHaveLength(3);
    });

    it('the arrow keys step through the featured rows only', async () => {
      const s = await openMany();
      const list = s.mount.querySelector('.launcher-world-list') as HTMLElement;
      const down = () => list.dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      down(); down(); down();
      expect(s.screen.selectedWorld.name).toBe('Killers');
    });

    it('a returning player is in no group and keeps the whole directory, their world selected', async () => {
      for (const key of ['w7', 'launch']) {
        const r = await openMany({ storage: remembering(key) });
        expect(r.screen.viewGroup).toBeNull();
        expect(r.tokens).toEqual([]);
        expect(r.rows()).toHaveLength(23);
        expect(r.toggle()).toBeNull();
        expect(r.screen.selectedWorld.id).toBe(key);
      }
    });

    it("a world of the player's own beats a stored short view: remembered outside the four, a favourite, a link", async () => {
      const remembered = remembering('w7');
      remembered.setItem('acjs.launcher.view.v1', 'simple');
      const r = await openMany({ storage: remembered });
      expect(r.rows()).toHaveLength(23);
      expect(r.screen.selectedWorld.name).toBe('World7');

      const fav = new MemStorage();
      fav.setItem('acjs.launcher.view.v1', 'simple');
      fav.setItem('acjs.launcher.favorites.v1', JSON.stringify(['w3']));
      const f = await openMany({ storage: fav });
      expect(f.rows()).toHaveLength(23);
      expect(f.rows()[0].dataset.world).toBe('w3');

      const linked = await openMany({ linkedWorld: 'World3' });
      expect(linked.rows()).toHaveLength(23);
      expect(linked.screen.selectedWorld.name).toBe('World3');
    });

    it('a returning player who chose the short view, with their world among the four, keeps it', async () => {
      const st = remembering('launch');
      st.setItem('acjs.launcher.view.v1', 'simple');
      const s = await openMany({ storage: st });
      expect(s.rows()).toHaveLength(3);
      expect(s.screen.selectedWorld.name).toBe('Launch');
    });

    it('ENTER from the short view logs in to the selected featured world', async () => {
      const k = makeKit();
      const screen = new mod.LauncherScreen(k.kit, { bridgeUrl: BRIDGE, storage: new MemStorage(), random: SHORT, loadDirectory: async () => ({ mode: 'multi', worlds: many() }) });
      const done = screen.run();
      await screen.loaded;
      const rows = [...k.mount.querySelectorAll('.launcher-world-row')] as HTMLElement[];
      rows[1].click();
      (k.mount.querySelector('.launcher-account') as HTMLInputElement).value = 'newbie';
      (k.mount.querySelector('.launcher-password') as HTMLInputElement).value = 'hunter2';
      screen.attemptEnter();
      await expect(done).resolves.toMatchObject({ account: 'newbie', password: 'hunter2', connectUrl: 'wss://bridge.example.org/connect?server=launch' });
    });

    it('an automated browser is in no group and gets the whole directory', async () => {
      const s = await openMany({ eligible: false });
      expect(s.screen.viewGroup).toBeNull();
      expect(s.rows()).toHaveLength(23);
      expect(s.storage.getItem('acjs.launcher.viewGroup.v1')).toBeNull();
    });

    it('a world that answers no login is never featured', async () => {
      const s = await openMany({ directory: () => many([{ notAnswering: true }]) });
      expect(s.rows()[0].dataset.world).toBe('w0');
    });

    it('a short directory is shown whole, with no group', async () => {
      const s = await open();
      expect(s.mount.querySelector('.launcher-view-toggle')).toBeNull();
      expect(s.rows()).toHaveLength(3);
      expect(s.screen.viewGroup).toBeNull();
    });
  });

  it('lists the worlds with the header count, selects the first enterable one, and fits above ENTER', async () => {
    const s = await open();
    expect(s.rows().map(r => r.dataset.world)).toEqual(['c0ldeve', 'conq', 'funky']);
    expect(s.mount.querySelector('.launcher-list-header')?.textContent).toBe('Public worlds · 3');
    expect(s.screen.selectedWorld.name).toBe('Coldeve');
    expect(s.row('Conquest').dataset.blocked).toBe('true');
    expect(s.mount.querySelector('.launcher-world-name')?.textContent).toBe('Coldeve');
    expect(s.mount.querySelector('.launcher-hint')?.textContent).toMatch(/^New here\?/);
    const g = LAUNCHER_GEOMETRY;
    expect(g.details.y + g.details.h).toBeLessThan(g.enterRimTop - 4); // a visible gap above the ENTER rim
    expect(g.details.y).toBeGreaterThan(140); // below the logo
    // Password managers: autocomplete attributes on the real inputs.
    expect(s.account.getAttribute('autocomplete')).toBe('username');
    expect(s.password.getAttribute('autocomplete')).toBe('current-password');
    expect(s.password.type).toBe('password');
    // BUG.login-credential-case — no phone autocorrect or spellcheck changing what is typed.
    for (const input of [s.account, s.password]) {
      expect(input.getAttribute('autocorrect')).toBe('off');
      expect(input.spellcheck).toBe(false);
    }
  });

  it('the world list stacks above the buttons whose boxes it overlaps (the last row selects, it never opens Custom…)', async () => {
    const s = await open();
    const list = s.mount.querySelector('.launcher-world-list') as HTMLElement;
    const host = list.parentElement as HTMLElement;
    const px = (v: string) => parseFloat(v) || 0;
    // The list's box in launcher space: its host's offset + the listbox's own.
    const top = px(host.style.top) + px(list.style.top);
    const bottom = top + px(list.style.height);
    const left = px(host.style.left) + px(list.style.left);
    const right = left + px(list.style.width);
    const buttons = [...s.mount.querySelectorAll('button')].filter((b) => b.style.position === 'absolute');
    const overlapping = buttons.filter((b) => {
      const bt = px(b.style.top), bl = px(b.style.left);
      return bt < bottom && bt + px(b.style.height) > top && bl < right && bl + px(b.style.width) > left;
    });
    expect(overlapping.map((b) => b.classList.contains('launcher-custom'))).toContain(true);
    for (const b of overlapping) expect(px(host.style.zIndex)).toBeGreaterThan(px(b.style.zIndex));
  });

  it('arrow keys step the selection through the worlds (not scroll the list), and focus follows the row', async () => {
    const s = await open();
    const list = s.mount.querySelector('.launcher-world-list') as HTMLElement;
    const key = (k: string) => {
      const target = (domWindow.document.activeElement && list.contains(domWindow.document.activeElement))
        ? domWindow.document.activeElement as HTMLElement : list;
      const ev = new domWindow.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
      target.dispatchEvent(ev);
      return ev.defaultPrevented as boolean;
    };
    s.row('Coldeve').focus();
    expect(key('ArrowDown')).toBe(true);
    expect(s.screen.selectedWorld.name).toBe('Conquest');
    // The rebuilt row for the new selection holds focus, so the next key lands too.
    expect(domWindow.document.activeElement).toBe(s.row('Conquest'));
    key('ArrowDown');
    expect(s.screen.selectedWorld.name).toBe('Funky');
    key('ArrowDown'); // clamps at the end
    expect(s.screen.selectedWorld.name).toBe('Funky');
    key('Home');
    expect(s.screen.selectedWorld.name).toBe('Coldeve');
    key('ArrowUp'); // clamps at the start
    expect(s.screen.selectedWorld.name).toBe('Coldeve');
    key('End');
    expect(s.screen.selectedWorld.name).toBe('Funky');
    expect(s.mount.querySelector('.launcher-world-name')?.textContent).toBe('Funky');
    // Other keys are left alone (Tab still moves focus).
    expect(key('Tab')).toBe(false);
    // A click on a row keeps focus in the list, so arrows work right after.
    s.row('Coldeve').focus();
    s.row('Coldeve').dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(s.screen.selectedWorld.name).toBe('Coldeve');
    key('ArrowDown');
    expect(s.screen.selectedWorld.name).toBe('Conquest');
    // Arrows in the account field still move its caret.
    s.account.focus();
    const ev = new domWindow.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
    s.account.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(s.screen.selectedWorld.name).toBe('Conquest');
  });

  it('favourites: a heart click stars and selects its world, the list sorts favourites first, and it persists', async () => {
    const storage = new MemStorage();
    const s = await open(storage);
    expect(s.rows().map(r => r.dataset.world)).toEqual(['c0ldeve', 'conq', 'funky']);
    expect(s.rows().every(r => r.dataset.favorite === undefined)).toBe(true);
    const heart = s.row('Funky').querySelector('.launcher-fav') as HTMLElement;
    expect(heart.getAttribute('aria-pressed')).toBe('false');
    expect(heart.getAttribute('aria-label')).toBe('Add Funky to favorites');
    // The heart sits at the row's left edge (the overlay scrollbar covers the right).
    expect(s.row('Funky').firstElementChild).toBe(heart);
    heart.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(s.rows().map(r => r.dataset.world)).toEqual(['funky', 'c0ldeve', 'conq']);
    expect(s.row('Funky').dataset.favorite).toBe('true');
    expect(s.row('Funky').querySelector('.launcher-fav')?.getAttribute('aria-pressed')).toBe('true');
    // The hearted world is selected and its rebuilt row holds focus, so the
    // list follows it to the top instead of jumping back to Coldeve.
    expect(s.screen.selectedWorld.name).toBe('Funky');
    expect(s.row('Funky').getAttribute('aria-selected')).toBe('true');
    expect(domWindow.document.activeElement).toBe(s.row('Funky'));
    expect(s.mount.querySelector('.launcher-world-name')?.textContent).toBe('Funky');
    expect(s.mount.querySelector('.launcher-fav-link')?.textContent).toBe('Unfavorite');
    expect(loadFavoriteWorlds(storage)).toEqual(['funky']);
    // A double-click on the heart neither enters nor selects the world.
    s.account.value = 'me';
    s.password.value = 'pw';
    let entered = false;
    void s.done.then(() => { entered = true; });
    s.dbl(s.row('Funky').querySelector('.launcher-fav') as HTMLElement);
    await Promise.resolve();
    expect(entered).toBe(false);
    expect(s.screen.selectedWorld.name).toBe('Funky');
    // Favourites keep the directory's order among themselves.
    (s.row('Coldeve').querySelector('.launcher-fav') as HTMLElement).dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(s.rows().map(r => r.dataset.world)).toEqual(['c0ldeve', 'funky', 'conq']);

    // A new visit reads them back and opens on the first enterable favourite
    // (Funky is offline, so Coldeve).
    const again = await open(storage);
    expect(again.rows().map(r => r.dataset.world)).toEqual(['c0ldeve', 'funky', 'conq']);
    expect(again.screen.selectedWorld.name).toBe('Coldeve');
    // Unstarring drops it back to its directory place.
    // Unhearting selects that world too, and focus follows it back down.
    again.row('Funky').dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(again.screen.selectedWorld.name).toBe('Funky');
    (again.row('Coldeve').querySelector('.launcher-fav') as HTMLElement).dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(again.rows().map(r => r.dataset.world)).toEqual(['funky', 'c0ldeve', 'conq']);
    expect(again.screen.selectedWorld.name).toBe('Coldeve');
    expect(domWindow.document.activeElement).toBe(again.row('Coldeve'));
    expect(loadFavoriteWorlds(storage)).toEqual(['funky']);
  });

  it('favourites: with no remembered world the first enterable favourite opens selected; a remembered world still wins', async () => {
    const storage = new MemStorage();
    saveFavoriteWorlds(['conq', 'funky'], storage);
    // Conquest is blocked and Funky offline: both are favourites, neither enterable.
    let s = await open(storage);
    expect(s.rows().map(r => r.dataset.world)).toEqual(['conq', 'funky', 'c0ldeve']);
    expect(s.screen.selectedWorld.name).toBe('Coldeve');
    saveFavoriteWorlds(['c0ldeve'], storage);
    saveRememberedLogin({ worldKey: 'funky', account: 'a' }, storage);
    s = await open(storage);
    expect(s.rows()[0].dataset.world).toBe('c0ldeve');
    expect(s.screen.selectedWorld.name).toBe('Funky');
  });

  it('favourites: the details panel toggles the selected world, and F in the list does too (Ctrl/Cmd+F does not)', async () => {
    const storage = new MemStorage();
    const s = await open(storage);
    const link = () => s.mount.querySelector('.launcher-fav-link') as HTMLElement;
    expect(link().textContent).toBe('Favorite');
    link().dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(loadFavoriteWorlds(storage)).toEqual(['c0ldeve']);
    expect(link().textContent).toBe('Unfavorite');
    // Shown for a world with no website or Discord links too.
    s.row('Funky').dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(link().textContent).toBe('Favorite');
    const list = s.mount.querySelector('.launcher-world-list') as HTMLElement;
    s.row('Funky').focus();
    const press = (init: KeyboardEventInit) => {
      const ev = new domWindow.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      (domWindow.document.activeElement as HTMLElement ?? list).dispatchEvent(ev);
      return ev.defaultPrevented as boolean;
    };
    expect(press({ key: 'f', metaKey: true })).toBe(false);
    expect(press({ key: 'f', ctrlKey: true })).toBe(false);
    expect(loadFavoriteWorlds(storage)).toEqual(['c0ldeve']);
    expect(press({ key: 'f' })).toBe(true);
    expect(loadFavoriteWorlds(storage)).toEqual(['c0ldeve', 'funky']);
    expect(s.rows().map(r => r.dataset.world)).toEqual(['c0ldeve', 'funky', 'conq']);
    expect(s.screen.selectedWorld.name).toBe('Funky');
    // F typed into the account field is just a letter.
    s.account.focus();
    const ev = new domWindow.KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true });
    s.account.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(loadFavoriteWorlds(storage)).toEqual(['c0ldeve', 'funky']);
  });

  it('favourites: the heart is the DAT health-ornament pair, bright when starred and depleted on hover', async () => {
    const k = makeKit();
    const kit = { ...k.kit, texUrl: (id: number) => `tex:${id.toString(16)}` };
    const storage = new MemStorage();
    saveFavoriteWorlds(['funky'], storage);
    const screen = new mod.LauncherScreen(kit, { bridgeUrl: BRIDGE, storage, loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }) });
    void screen.run();
    await screen.loaded;
    const heartOf = (id: string) => k.mount.querySelector(`.launcher-world-row[data-world="${id}"] .launcher-fav`) as HTMLElement;
    expect(heartOf('funky').style.backgroundImage).toContain('tex:6007491');
    expect(heartOf('c0ldeve').style.backgroundImage).toBe('none');
    const row = k.mount.querySelector('.launcher-world-row[data-world="c0ldeve"]') as HTMLElement;
    row.dispatchEvent(new domWindow.MouseEvent('mouseenter'));
    expect(heartOf('c0ldeve').style.backgroundImage).toContain('tex:6007490');
    row.dispatchEvent(new domWindow.MouseEvent('mouseleave'));
    expect(heartOf('c0ldeve').style.backgroundImage).toBe('none');
  });

  it('favourites: favourite custom bridges come back as rows (with their era probed) beside the remembered one', async () => {
    const k = makeKit();
    const storage = new MemStorage();
    saveFavoriteWorlds(['custom:wss://one.example/bridge', 'funky', 'custom:wss://two.example/bridge'], storage);
    saveRememberedLogin({ worldKey: 'custom:wss://two.example/bridge', account: 'a' }, storage);
    const probed: string[] = [];
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, storage, loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }),
      probeEra: async (u: string) => { probed.push(u); return null; },
    });
    void screen.run();
    await screen.loaded;
    const ids = [...k.mount.querySelectorAll('.launcher-world-row')].map(r => (r as HTMLElement).dataset.world);
    expect(ids).toEqual(['custom:wss://two.example/bridge', 'custom:wss://one.example/bridge', 'funky', 'c0ldeve', 'conq']);
    expect(probed.sort()).toEqual(['wss://one.example/bridge', 'wss://two.example/bridge']);
    expect(screen.selectedWorld.bridgeUrl).toBe('wss://two.example/bridge');
  });

  it('AGPL §13: the launcher shows a Source code link only when sourceUrl is configured', async () => {
    const k = makeKit();
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, storage: new MemStorage(), sourceUrl: 'https://github.com/example/acjs',
      loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }),
    });
    void screen.run();
    const a = k.mount.querySelector('a.launcher-source') as HTMLAnchorElement;
    expect(a.href).toBe('https://github.com/example/acjs');
    expect(a.target).toBe('_blank');
    expect(a.rel).toContain('noopener');
    const none = await open();
    expect(none.mount.querySelector('a.launcher-source')).toBeNull();
  });

  it('siteLinks: the launcher links the site\'s own pages, same tab; none without siteLinks', async () => {
    const k = makeKit();
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, storage: new MemStorage(), siteLinks: true,
      loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }),
    });
    void screen.run();
    const links = [...k.mount.querySelectorAll('a.launcher-site-link')] as HTMLAnchorElement[];
    expect(links.map(a => [a.textContent, a.getAttribute('href')])).toEqual([
      ['How to play', '/how-to-play-asherons-call/'],
      ['Servers', '/servers/'],
      ['Mac & Linux', '/mac-linux/'],
      ['Eras', '/eras/'],
      ['About', '/about/'],
    ]);
    expect(LAUNCHER_SITE_LINKS.flat().length).toBe(5);
    for (const a of links) expect(a.target).toBe('');
    // Two rows, above the source link's line (y 566).
    const rows = [...k.mount.querySelectorAll('.launcher-site-links')] as HTMLElement[];
    expect(rows.map(r => r.style.top)).toEqual(['534px', '550px']);
    const none = await open();
    expect(none.mount.querySelector('a.launcher-site-link')).toBeNull();
  });

  it('?world=: the linked world is selected and shown as a click would; credentials stay empty', async () => {
    const k = makeKit();
    const storage = new MemStorage();
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, storage, linkedWorld: 'funky',
      loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }),
    });
    void screen.run();
    await screen.loaded;
    expect(screen.selectedWorld.id).toBe('funky');
    const row = [...k.mount.querySelectorAll('.launcher-world-row')].find(r => (r as HTMLElement).dataset.world === 'funky')!;
    expect(row.getAttribute('aria-selected')).toBe('true');
    expect(k.mount.querySelector('.launcher-world-name')?.textContent).toBe('Funky');
    expect((k.mount.querySelector('.launcher-account') as HTMLInputElement).value).toBe('');
    expect((k.mount.querySelector('.launcher-password') as HTMLInputElement).value).toBe('');
    expect(k.messages).toEqual([]);
  });

  it('?world=: an unknown or incompatible world leaves the usual selection (the remembered world)', async () => {
    for (const linkedWorld of ['Nowhere', 'Conquest', 'conq']) {
      const k = makeKit();
      const storage = new MemStorage();
      storage.setItem(LAUNCHER_STORAGE_KEY, JSON.stringify({ account: null, worldKey: 'funky' }));
      const screen = new mod.LauncherScreen(k.kit, {
        bridgeUrl: BRIDGE, storage, linkedWorld,
        loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }),
      });
      void screen.run();
      await screen.loaded;
      expect(screen.selectedWorld.id).toBe('funky');
    }
  });

  it('first visit (streamed DATs): the online bullets paint once their texture streams in', async () => {
    const k = makeKit();
    let resident = false;
    const listeners = new Set<() => void>();
    const kit = {
      ...k.kit,
      texUrl: (id: number) => (resident ? `data:tex/${id.toString(16)}` : null),
      onFilesArrived: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    };
    const screen = new mod.LauncherScreen(kit, {
      bridgeUrl: BRIDGE, storage: new MemStorage(),
      loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }),
    });
    void screen.run();
    await screen.loaded;
    const dots = () => [...k.mount.querySelectorAll('.launcher-dot')] as HTMLElement[];
    expect(dots().filter((d) => d.dataset.online === 'true').every((d) => d.style.backgroundImage === '')).toBe(true);
    // The files land: the list redraws with the bullets (0x06004d17 online, 0x06004d19 offline).
    resident = true;
    for (const cb of listeners) cb();
    const painted = dots().filter((d) => d.dataset.online !== undefined);
    expect(painted.length).toBeGreaterThan(0);
    for (const d of painted) {
      expect(d.style.backgroundImage).toContain(d.dataset.online === 'true' ? '6004d17' : '6004d19');
    }
    // Nothing missed since: a later arrival leaves the list alone.
    const before = k.mount.querySelector('.launcher-world-row');
    for (const cb of listeners) cb();
    expect(k.mount.querySelector('.launcher-world-row')).toBe(before);
  });

  it('the launcher stops listening for file arrivals once a world is entered', async () => {
    const k = makeKit();
    const listeners = new Set<() => void>();
    const kit = { ...k.kit, onFilesArrived: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; } };
    const screen = new mod.LauncherScreen(kit, {
      bridgeUrl: BRIDGE, storage: new MemStorage(), prefillAccount: 'someone',
      loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }),
    });
    const done = screen.run();
    await screen.loaded;
    expect(listeners.size).toBe(1);
    (k.mount.querySelector('.launcher-password') as HTMLInputElement).value = 'pw';
    const row = ([...k.mount.querySelectorAll('.launcher-world-row')] as HTMLElement[]).find((r) => r.textContent?.includes('Coldeve'))!;
    row.dispatchEvent(new domWindow.MouseEvent('dblclick', { bubbles: true }));
    await done;
    expect(listeners.size).toBe(0);
  });

  it('RELEASE.launcher-enter-before-ready — ENTER while the list loads waits, says so, then enters', async () => {
    const k = makeKit();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, prefillAccount: 'probe', storage: new MemStorage(),
      loadDirectory: async () => { await gate; return { mode: 'multi', worlds: worlds() }; },
    });
    let choice: any = null;
    void screen.run().then((c: unknown) => { choice = c; });
    (k.mount.querySelector('.launcher-password') as HTMLInputElement).value = 'pw';
    (k.mount.querySelector('.launcher-enter') as HTMLElement).click();
    expect(k.messages).toEqual([]); // not 'Pick a world first.'
    expect(k.mount.querySelector('.launcher-desc')?.textContent).toMatch(/^Loading worlds… You will enter/);
    release();
    await screen.loaded;
    await Promise.resolve();
    expect(choice?.world.name).toBe('Coldeve');
    expect(choice?.account).toBe('probe');
  });

  it('a register-first world shows its registration line and a Register link to the page, in a new tab', async () => {
    const k = makeKit();
    const reef = listed({
      id: 'reef', name: 'Reefcull', emu: 'GDL', discord: 'https://discord.gg/3ngsm6e',
      registration: 'Register on the Reefcull website first (lower-case names only).',
      registrationUrl: 'http://reefcull.gdleac.com/',
    });
    const cold = listed();
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, storage: new MemStorage(), loadDirectory: async () => ({ mode: 'multi', worlds: [reef, cold] }),
    });
    void screen.run();
    await screen.loaded;
    expect(screen.selectedWorld.name).toBe('Reefcull');
    const reg = k.mount.querySelector('a.launcher-register') as HTMLAnchorElement;
    expect(reg).not.toBeNull();
    expect(reg.getAttribute('href')).toBe('http://reefcull.gdleac.com/');
    expect(reg.target).toBe('_blank');
    expect(reg.rel).toBe('noopener noreferrer');
    const lines = [...reg.children].map((el) => el.textContent);
    expect(lines.length).toBeLessThanOrEqual(2); // fits the details box; joined below, so never cut short
    expect(lines.join(' ')).toBe('Register on the Reefcull website first (lower-case names only).');
    const links = [...k.mount.querySelectorAll('.launcher-links a')] as HTMLAnchorElement[];
    expect(links.map((a) => [a.textContent, a.getAttribute('href'), a.target, a.rel])).toEqual([
      ['Register', 'http://reefcull.gdleac.com/', '_blank', 'noopener noreferrer'],
      ['Discord', 'https://discord.gg/3ngsm6e', '_blank', 'noopener noreferrer'],
      // The favourite toggle closes the links row; it opens nothing.
      ['Favorite', '#', '', ''],
    ]);
    // The first-login line does not show for it; a world without registration keeps it.
    expect(k.mount.querySelector('.launcher-details-body')?.textContent).not.toMatch(/Most worlds create your account/);
    screen.select(cold);
    expect(k.mount.querySelector('a.launcher-register')).toBeNull();
    expect(k.mount.querySelector('.launcher-hint')?.textContent).toMatch(/^New here\? Most worlds/);
  });

  it('ENTER on AC1999 with credentials longer than the 1999 field connects, as the retail client did (it truncated them)', async () => {
    // Player report 2026-10-12: a 10-character account and password logged in with the
    // AC1999 launcher but webAC refused them. Retail sent the first 20 characters
    // (Login1999.ts), so the launcher must not stand in the way.
    const k = makeKit();
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, prefillAccount: 'tencharact', storage: new MemStorage(),
      loadDirectory: async () => ({ mode: 'multi', worlds: [listed({ id: 'ac1999', name: 'AC1999', era: 'ac1999-retail' })] }),
    });
    let choice: any = null;
    void screen.run().then((c: unknown) => { choice = c; });
    await screen.loaded;
    (k.mount.querySelector('.launcher-password') as HTMLInputElement).value = 'tencharpwd';
    (k.mount.querySelector('.launcher-enter') as HTMLElement).click();
    await Promise.resolve();
    expect(k.messages).toEqual([]);
    expect(choice?.world.name).toBe('AC1999');
    expect(choice?.account).toBe('tencharact');
    expect(choice?.password).toBe('tencharpwd');
  });

  it('the account and password fields take the whole string: no cap cuts a typed or pasted login (retail and ACE have none)', async () => {
    const k = makeKit();
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, storage: new MemStorage(),
      loadDirectory: async () => ({ mode: 'multi', worlds: [listed()] }),
    });
    void screen.run();
    await screen.loaded;
    const account = k.mount.querySelector('.launcher-account') as HTMLInputElement;
    const password = k.mount.querySelector('.launcher-password') as HTMLInputElement;
    expect(account.hasAttribute('maxlength')).toBe(false);
    expect(password.hasAttribute('maxlength')).toBe(false);
  });

  it('ENTER before the list loads still asks for a missing password first', async () => {
    const k = makeKit();
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, prefillAccount: 'probe', storage: new MemStorage(),
      loadDirectory: () => new Promise(() => {}),
    });
    void screen.run();
    (k.mount.querySelector('.launcher-enter') as HTMLElement).click();
    expect(k.messages).toEqual(['Enter a password.']);
  });

  it('a world whose VPN check refuses webAC says so in its details before ENTER', async () => {
    const s = await open();
    s.row('Conquest').click();
    expect(s.screen.selectedWorld.name).toBe('Conquest');
    expect(s.mount.querySelector('.launcher-meta')?.textContent).toContain('Blocks webAC');
    const hint = s.mount.querySelector('.launcher-hint') as HTMLElement;
    expect(hint.classList.contains('launcher-blocked')).toBe(true);
    expect([...hint.children].map((c) => c.textContent).join(' ')).toContain("Its VPN check refuses webAC players. We're working on a fix.");
    // Whole, not cut short ("…"): the note has 2 lines, a 3rd is clipped by the box.
    expect(hint.textContent).not.toContain('…');
    expect(hint.children.length).toBeLessThanOrEqual(2);
    // No longer than the Reefcull registration note, which fits the box's 2 lines on playwebac.com.
    expect("Its VPN check refuses webAC players. We're working on a fix.".length)
      .toBeLessThanOrEqual('Register on the Reefcull website first (lower-case names only).'.length);
    expect(s.mount.textContent).not.toMatch(/New here\?/);
    // Back on an open world, the new-player hint returns.
    s.row('Coldeve').click();
    expect(s.mount.querySelector('.launcher-blocked')).toBeNull();
    expect(s.mount.querySelector('.launcher-hint')?.textContent).toMatch(/^New here\?/);
  });

  it('a world limited from webAC (AC1999\'s per-address account cap) warns in its details, and ENTER still connects', async () => {
    const k = makeKit();
    const warning = "Existing accounts only: webAC can't create new ones here yet.";
    const ac = listed({
      id: 'ac1999', name: 'AC1999', emu: 'AC1999', era: 'ac1999-retail', compat: 'beta', compatNote: '1999 launch era',
      compatWarning: warning, perIpLimits: { accounts: 2, sessions: 2 },
    });
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, prefillAccount: 'olduser', storage: new MemStorage(), loadDirectory: async () => ({ mode: 'multi', worlds: [ac, listed()] }),
    });
    let choice: any = null;
    void screen.run().then((c: unknown) => { choice = c; });
    await screen.loaded;
    expect(screen.selectedWorld.name).toBe('AC1999');
    const hint = k.mount.querySelector('.launcher-hint') as HTMLElement;
    expect(hint.classList.contains('launcher-warning')).toBe(true);
    expect([...hint.children].map((c) => c.textContent).join(' ')).toBe(warning);
    // Whole, in the 2 lines the box has (the 64-character Reefcull note fits on playwebac.com).
    expect(hint.textContent).not.toContain('…');
    expect(hint.children.length).toBeLessThanOrEqual(2);
    // It replaces the new-player line ("most worlds create your account…"), which would be wrong here.
    expect(k.mount.textContent).not.toMatch(/New here\?/);
    expect(k.mount.querySelector('.launcher-meta')?.textContent).toContain('1999 launch era');
    // Existing accounts work: not a block.
    (k.mount.querySelector('.launcher-password') as HTMLInputElement).value = 'pw';
    (k.mount.querySelector('.launcher-enter') as HTMLElement).click();
    await Promise.resolve();
    expect(k.messages).toEqual([]);
    expect(choice?.world.name).toBe('AC1999');
    // An ordinary world keeps the new-player line.
    screen.select(listed());
    expect(k.mount.querySelector('.launcher-warning')).toBeNull();
    expect(k.mount.querySelector('.launcher-hint')?.textContent).toMatch(/^New here\?/);
  });

  it('double-clicking an incompatible or offline world explains instead of connecting', async () => {
    const s = await open();
    s.account.value = 'probe';
    s.password.value = 'pw';
    s.dbl(s.row('Conquest'));
    expect(s.screen.selectedWorld.name).toBe('Conquest');
    expect(s.messages[0]).toBe("Conquest can't be played from webAC yet: its VPN check refuses webAC players. We're working on a fix. Pick another world for now.");
    s.dbl(s.row('Funky'));
    expect(s.messages[1]).toMatch(/offline/);
    (s.mount.querySelector('.launcher-enter') as HTMLElement).click();
    expect(s.messages).toHaveLength(3);
    let settled = false;
    void s.done.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
  });

  // BUG.vendor-dblclick-buy-dropped sweep — select() rebuilds the list, so a
  // real double-click's second click lands on a new row and Chrome sends no
  // dblclick: the click count on the same world enters.
  it('a double-click on an unselected world enters across the list rebuild its first click makes', async () => {
    const s = await open();
    s.account.value = 'probe';
    s.password.value = 'pw';
    const press = (el: HTMLElement, detail: number) => {
      for (const type of ['mousedown', 'mouseup', 'click']) {
        el.dispatchEvent(new domWindow.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, detail }));
      }
    };
    // Two slow clicks on Conquest select it and say nothing.
    press(s.row('Conquest'), 1);
    press(s.row('Conquest'), 1);
    expect(s.messages).toEqual([]);
    const first = s.row('Funky');
    press(first, 1);
    expect(first.isConnected).toBe(false);
    press(s.row('Funky'), 2);
    expect(s.screen.selectedWorld.name).toBe('Funky');
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]).toMatch(/offline/);
  });

  it('double-clicking a good world connects with ?server=<id> and remembers world + account only', async () => {
    const s = await open();
    s.account.value = ' Aerfalle ';
    s.password.value = 'hunter2';
    s.dbl(s.row('Coldeve'));
    await expect(s.done).resolves.toMatchObject({
      account: 'Aerfalle', password: 'hunter2', connectUrl: 'wss://bridge.example.org/connect?server=c0ldeve',
      world: { name: 'Coldeve' },
    });
    expect(loadRememberedLogin(s.storage)).toEqual({ worldKey: 'c0ldeve', account: 'Aerfalle', era: null });
    expect([...s.storage.data.values()].join()).not.toContain('hunter2');
  });

  it('Enter in a field submits the login form (RECON.login-credential-form: the only credential entry)', async () => {
    const s = await open(new MemStorage(), 'Prefilled');
    expect(s.account.value).toBe('Prefilled');
    // The credential fields sit in the DAT edit-field frame, not a bare web form.
    expect(s.account.closest('form')?.className).toBe('launcher-login');
    s.password.value = 'pw';
    const form = s.mount.querySelector('form.launcher-login') as HTMLFormElement;
    form.dispatchEvent(new domWindow.Event('submit', { bubbles: true, cancelable: true }));
    await expect(s.done).resolves.toMatchObject({ account: 'Prefilled', password: 'pw', world: { name: 'Coldeve' } });
  });

  it('ENTER needs an account name; a remembered world and account are restored', async () => {
    const storage = new MemStorage();
    saveRememberedLogin({ worldKey: 'funky', account: 'Bael' }, storage);
    const s = await open(storage);
    expect(s.screen.selectedWorld.name).toBe('Funky');
    expect(s.account.value).toBe('Bael');
    s.account.value = '';
    s.screen.select(s.screen.listedWorlds[0]);
    (s.mount.querySelector('.launcher-enter') as HTMLElement).click();
    expect(s.messages).toEqual(['Enter an account name.']);
  });

  it('ENTER needs a password (an empty one hung on the connect dialog: ACE refuses it)', async () => {
    const s = await open();
    s.account.value = 'Aerfalle';
    s.password.value = '';
    s.screen.select(s.screen.listedWorlds[0]);
    (s.mount.querySelector('.launcher-enter') as HTMLElement).click();
    s.dbl(s.row('Coldeve'));
    expect(s.messages).toEqual(['Enter a password.', 'Enter a password.']);
    let settled = false;
    void s.done.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
  });

  it('Custom… adds and selects a custom bridge world; ENTER connects to that bridge', async () => {
    const s = await open();
    (s.mount.querySelector('.launcher-custom') as HTMLElement).click();
    s.entries[0]('ws://evil.example.org');
    expect(s.messages[0]).toMatch(/wss:\/\//);
    // A game server's own address (what AC players type) is refused up front, adding no row.
    const rowsBefore = s.rows().length;
    (s.mount.querySelector('.launcher-custom') as HTMLElement).click();
    s.entries[1]('play.example.net:9000');
    expect(s.messages[1]).toMatch(/game server's address/);
    expect(s.rows().length).toBe(rowsBefore);
    (s.mount.querySelector('.launcher-custom') as HTMLElement).click();
    s.entries[2]('wss://play.example.net/bridge');
    expect(s.rows()[0].dataset.world).toBe('custom:wss://play.example.net/bridge');
    s.account.value = 'me';
    s.password.value = 'pw';
    (s.mount.querySelector('.launcher-enter') as HTMLElement).click();
    await expect(s.done).resolves.toMatchObject({ connectUrl: 'wss://play.example.net/bridge' });
  });

  it('a failed directory load shows plain wording (no raw error), Retry, and leaves Custom… usable', async () => {
    const k = makeKit();
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, storage: new MemStorage(), retryDelaysMs: [], backgroundRetryMs: 3_600_000,
      loadDirectory: async () => { throw new Error('HTTP 502'); },
    });
    void screen.run();
    await screen.loaded;
    // Each wrapped line is its own span: join them with spaces to read the sentence.
    const text = [...k.mount.querySelectorAll('.launcher-details-body span')].map((e: Element) => e.textContent).join(' ');
    expect(text).toContain(mod.worldListUnavailableText(BRIDGE));
    expect(text).not.toContain('HTTP 502');
    expect(text).toContain('Retry');
    expect(text).toMatch(/use CUSTOM/);
    expect(k.mount.querySelector('.launcher-custom')).toBeTruthy();
    screen.attemptEnter(); // leaving clears the background retry
  });

  describe('BUG.launcher-online-world-answers-no-login: a world that answers no login', () => {
    afterEach(() => { vi.useRealTimers(); });
    const WARNED = 'Only three webAC players can be on this world at a time.';
    // Rows as the bridge's /servers sends them.
    const frost = (o: Record<string, unknown> = {}): World => worldFromEntry({ id: 'frost', name: 'FrostfACE', emu: 'ACE', type: 'PvE', online: true, population: 9, compatWarning: WARNED, notAnswering: true, ...o })!;
    const lines = (m: HTMLElement, sel: string) => [...m.querySelectorAll(`${sel} span`)].map((e) => e.textContent).join(' ');
    const openWith = async (list: () => World[], storage = new MemStorage()) => {
      const k = makeKit();
      let calls = 0;
      const screen = new mod.LauncherScreen(k.kit, { bridgeUrl: BRIDGE, prefillAccount: 'me', storage, loadDirectory: async () => { calls++; return { mode: 'multi', worlds: list() }; } });
      const done: Promise<unknown> = screen.run();
      await screen.loaded;
      const row = (id: string) => [...k.mount.querySelectorAll('.launcher-world-row')].find((r) => (r as HTMLElement).dataset.world === id) as HTMLElement;
      return { ...k, screen, done, row, calls: () => calls };
    };

    it('the row and the details box say so before ENTER, in place of its other notes; a first visit starts on a world that answers', async () => {
      const s = await openWith(() => [frost(), listed()]);
      expect(s.screen.selectedWorld.name).toBe('Coldeve');
      expect(s.row('frost').textContent).toBe('FrostfACEno answer');
      expect((s.row('frost').querySelector('.launcher-dot') as HTMLElement).dataset.online).toBe('false');
      expect(s.row('frost').dataset.blocked).toBeUndefined();
      s.row('frost').click();
      expect([...s.mount.querySelector('.launcher-meta')!.children].map((c) => c.textContent)).toEqual(['ACE', 'PvE', 'Not answering']);
      expect(lines(s.mount, '.launcher-not-answering')).toBe('Not answering logins right now. Try anyway, or pick another world.');
      expect(s.mount.querySelector('.launcher-not-answering')!.children.length).toBeLessThanOrEqual(2);
      expect(s.mount.querySelectorAll('.launcher-hint')).toHaveLength(1);
      expect(s.mount.textContent).not.toMatch(/offline/i);
    });

    it('ENTER still works there', async () => {
      const s = await openWith(() => [frost()]);
      expect(s.screen.selectedWorld.name).toBe('FrostfACE');
      (s.mount.querySelector('.launcher-password') as HTMLInputElement).value = 'pw';
      (s.mount.querySelector('.launcher-enter') as HTMLElement).click();
      await expect(s.done).resolves.toMatchObject({ connectUrl: connectUrlFor(BRIDGE, frost()) });
    });

    it('the note clears by itself: the list loads again each minute while one is silent, keeps the selection, and then stops', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      let silent = true;
      let fail = false;
      const s = await openWith(() => { if (fail) throw new TypeError('Failed to fetch'); return [listed(), silent ? frost() : frost({ notAnswering: undefined })]; });
      s.row('frost').click();
      fail = true; // a failed reload leaves the list on screen
      await vi.advanceTimersByTimeAsync(60_000);
      expect([s.calls(), s.screen.loadError]).toEqual([2, null]);
      expect(s.mount.querySelector('.launcher-not-answering')).not.toBeNull();
      fail = false; silent = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(s.calls()).toBe(3);
      expect(s.mount.querySelector('.launcher-not-answering')).toBeNull();
      expect(lines(s.mount, '.launcher-hint')).toBe(WARNED);
      expect(s.row('frost').getAttribute('aria-selected')).toBe('true');
      expect(s.row('frost').textContent).toBe('FrostfACE9');
      await vi.advanceTimersByTimeAsync(600_000);
      expect(s.calls()).toBe(3);
    });

    it('a list where every world answers is loaded once', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const s = await openWith(worlds);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(s.calls()).toBe(1);
    });

    it('its login timeout blames neither the account nor a missing registration', () => {
      const timeout = { token: 'ID_ConnectionError_ClientTimedOutServer', text: 'T.' };
      const gdl = worldFromEntry({ id: 'g', name: 'G', emu: 'GDL', online: true })!;
      const reg = worldFromEntry({ id: 'r', name: 'R', emu: 'GDL', online: true, registration: 'Register first.' })!;
      const text = (w: World) => loginFailureText(timeout, w, false, 'me', null, { silentUnansweredNoTab: true });
      expect(text(gdl)).toContain('may still be logged in somewhere else');
      expect(text(reg)).toContain('Register first.');
      const plain = text(worldFromEntry({ id: 'a', name: 'A', emu: 'ACE', online: true })!);
      expect(text({ ...gdl, notAnswering: true })).toBe(plain);
      expect(text({ ...reg, notAnswering: true })).toBe(plain);
    });
  });

  describe('BUG.world-list-unreachable: quiet retries (fake timers)', () => {
    afterEach(() => { vi.useRealTimers(); });
    const blocked = () => new TypeError('Failed to fetch');
    const details = (k: { mount: HTMLElement }) => [...k.mount.querySelectorAll('.launcher-details-body span')].map((e: Element) => e.textContent).join(' ');

    function start(results: Array<'fail' | 'ok'>) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.setSystemTime(1_000_000);
      const k = makeKit();
      let calls = 0;
      const failures: Array<{ attempts: number; elapsedMs: number; error: unknown }> = [];
      const screen = new mod.LauncherScreen(k.kit, {
        bridgeUrl: 'wss://bridge.playwebac.com/', storage: new MemStorage(),
        loadDirectory: async () => {
          const r = results[Math.min(calls++, results.length - 1)];
          if (r === 'fail') throw blocked();
          return { mode: 'multi', worlds: worlds() };
        },
        onWorldListFailed: (f: { attempts: number; elapsedMs: number; error: unknown }) => { failures.push(f); },
      });
      void screen.run();
      return { k, screen, failures, calls: () => calls };
    }

    it('the defaults: 2 s and 5 s quiet retries, 30 s in the background', () => {
      expect(WORLD_LIST_RETRY_DELAYS_MS).toEqual([2_000, 5_000]);
      expect(WORLD_LIST_BACKGROUND_RETRY_MS).toBe(30_000);
    });

    it('fails twice then loads: the box stays "Loading worlds…" throughout and no error or report ever shows', async () => {
      const t = start(['fail', 'fail', 'ok']);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.calls()).toBe(1);
      expect(details(t.k)).toBe('Loading worlds…');
      await vi.advanceTimersByTimeAsync(1_999);
      expect(t.calls()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(t.calls()).toBe(2);
      expect(details(t.k)).toBe('Loading worlds…');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.calls()).toBe(3);
      expect(t.k.mount.querySelectorAll('.launcher-world-row').length).toBe(3);
      expect(t.screen.selectedWorld?.name).toBe('Coldeve');
      expect(t.failures).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('every attempt fails: the error after the third, reported once; background retries every 30 s bring the list back', async () => {
      const t = start(['fail', 'fail', 'fail', 'fail', 'ok']);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(t.calls()).toBe(3);
      const text = details(t.k);
      expect(text).toContain("Can't reach the webAC server right now. Check your connection; if it keeps happening, a browser extension, VPN or network filter may be blocking bridge.playwebac.com.");
      expect(text).not.toMatch(/Failed to fetch|unavailable \(/);
      expect(t.k.mount.querySelector('.launcher-retry-link')?.textContent).toBe('Retry');
      expect(text).toContain(mod.WORLD_LIST_CUSTOM_HINT);
      expect(t.failures.length).toBe(1);
      expect(t.failures[0].attempts).toBe(3);
      expect(t.failures[0].elapsedMs).toBe(7_000);
      expect((t.failures[0].error as Error).message).toBe('Failed to fetch');
      // Background attempt 4 fails silently: the error stays, nothing is reported again.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(t.calls()).toBe(4);
      expect(details(t.k)).toContain("Can't reach the webAC server");
      expect(t.failures.length).toBe(1);
      // Attempt 5 succeeds: the list replaces the error, and no timer is left.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(t.calls()).toBe(5);
      expect(details(t.k)).not.toContain("Can't reach");
      expect(t.k.mount.querySelectorAll('.launcher-world-row').length).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('Retry reloads at once with the loading state, and runs the quiet retries again', async () => {
      const t = start(['fail', 'fail', 'fail', 'fail', 'ok']);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(t.calls()).toBe(3);
      (t.k.mount.querySelector('.launcher-retry-link') as HTMLElement).click();
      expect(details(t.k)).toBe('Loading worlds…');
      await vi.advanceTimersByTimeAsync(0);
      expect(t.calls()).toBe(4);
      expect(details(t.k)).toBe('Loading worlds…');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(t.calls()).toBe(5);
      expect(t.k.mount.querySelectorAll('.launcher-world-row').length).toBe(3);
      expect(t.failures.length).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('ENTER pressed while the quiet retries run waits for the list and enters when it arrives', async () => {
      const t = start(['fail', 'ok']);
      const acct = t.k.mount.querySelector('.launcher-account') as HTMLInputElement;
      const pw = t.k.mount.querySelector('.launcher-password') as HTMLInputElement;
      acct.value = 'me';
      pw.value = 'pw';
      await vi.advanceTimersByTimeAsync(0);
      t.screen.attemptEnter();
      expect(t.k.messages).toEqual([]);
      expect(details(t.k)).toMatch(/You will enter as soon as the list arrives/);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(t.screen.selectedWorld?.name).toBe('Coldeve');
      expect(t.k.messages).toEqual([]);
    });
  });

  it('the Custom… plate is upper-cased like the DAT\'s DELETE / CREDITS / EXIT labels', async () => {
    const k = makeKit();
    const screen = new mod.LauncherScreen(k.kit, { bridgeUrl: BRIDGE, storage: new MemStorage(), loadDirectory: async () => ({ mode: 'multi', worlds: [] }) });
    void screen.run();
    await screen.loaded;
    expect(k.mount.querySelector('.launcher-custom')?.textContent).toBe('CUSTOM…');
  });

  it('UX.launcher-exit-looks-dead: the launcher has no EXIT (it could only reload onto itself); CREDITS and CUSTOM stay', async () => {
    const k = makeKit();
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, storage: new MemStorage(), loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }),
    });
    void screen.run();
    await screen.loaded;
    const labels = [...k.mount.querySelectorAll('button')].map((b) => b.textContent ?? '');
    expect(labels.some((t) => /EXIT/.test(t))).toBe(false);
    expect(labels.some((t) => /CREDITS/.test(t))).toBe(true);
    expect(labels.some((t) => /CUSTOM/.test(t))).toBe(true);
  });

  it('UX.password-eye: a small eye in the password box shows what was typed, and a login hides it again', async () => {
    const k = makeKit();
    const masked: boolean[] = [];
    (k.kit as Record<string, unknown>).bindEditField = () => ({ refresh() {}, destroy() {}, setMasked: (m: boolean) => { masked.push(m); } });
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, prefillAccount: 'olthoi', storage: new MemStorage(),
      loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }),
    });
    const done: Promise<{ password: string }> = screen.run();
    await screen.loaded;
    const Ev = domWindow.Event as unknown as typeof Event;
    const password = k.mount.querySelector('.launcher-password') as HTMLInputElement;
    const eyes = k.mount.querySelectorAll('.launcher-password-eye');
    expect(eyes).toHaveLength(1); // the account has none
    const eye = eyes[0] as HTMLButtonElement;
    const type = (v: string) => { password.value = v; password.dispatchEvent(new Ev('input', { bubbles: true })); };
    // Nothing to show: no eye.
    expect(eye.style.display).toBe('none');
    type('hunter2');
    expect(eye.style.display).toBe('flex');
    expect(eye.type).toBe('button'); // never submits the form
    expect(eye.getAttribute('aria-label')).toBe('Show password');
    eye.click();
    expect(masked).toEqual([false]);
    expect(eye.getAttribute('aria-pressed')).toBe('true');
    expect(eye.getAttribute('aria-label')).toBe('Hide password');
    expect(password.type).toBe('password'); // password managers still see a login form
    type('hunter22'); // typing on keeps it shown
    expect(masked).toEqual([false]);
    type('');
    expect(masked).toEqual([false, true]); // an emptied box starts masked again
    expect(eye.style.display).toBe('none');
    type('hunter3');
    eye.click();
    screen.attemptEnter();
    expect(masked).toEqual([false, true, false, true]);
    expect((await done).password).toBe('hunter3');
  });

  it('UX.password-eye: without the DAT font the input itself shows and hides', async () => {
    const k = makeKit();
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, prefillAccount: 'olthoi', storage: new MemStorage(),
      loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }),
    });
    void screen.run();
    await screen.loaded;
    const password = k.mount.querySelector('.launcher-password') as HTMLInputElement;
    const eye = k.mount.querySelector('.launcher-password-eye') as HTMLButtonElement;
    password.value = 'pw';
    password.dispatchEvent(new (domWindow.Event as unknown as typeof Event)('input', { bubbles: true }));
    eye.click();
    expect(password.type).toBe('text');
    eye.click();
    expect(password.type).toBe('password');
  });

  it('RECON.dom-chrome-sweep.d: the account field draws in the DialogFactory edit font (DatEditField); the password keeps its masked input', async () => {
    const { attachDatEditField } = await import('../packages/renderer/src/ui/DatEditField');
    const { LAUNCHER_TEXT } = mod;
    const doc = domWindow.document;
    const painted: string[] = [];
    // A 6-px-advance stand-in for the DAT font: what it is asked to rasterise is what shows.
    const font = {
      lineHeight: 12, outlinePadding: { x: 0, y: 0 },
      measureText: (t: string) => t.length * 6,
      renderTextToCanvas: (t: string) => { painted.push(t); return doc.createElement('canvas'); },
    };
    const k = makeKit();
    const bound: Array<{ input: HTMLInputElement; host: HTMLElement; ref: string; hJustify?: number; masked?: boolean }> = [];
    (k.kit as Record<string, unknown>).bindEditField = (input: HTMLInputElement, host: HTMLElement, ref: string, hJustify?: number, masked?: boolean) => {
      bound.push({ input, host, ref, hJustify, masked });
      return attachDatEditField(input, host, { font, color: 'rgb(255, 242, 204)', hJustify, masked });
    };
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, prefillAccount: 'olthoi', storage: new MemStorage(),
      loadDirectory: async () => ({ mode: 'multi', worlds: worlds() }),
    });
    const done: Promise<unknown> = screen.run();
    await screen.loaded;
    const account = k.mount.querySelector('.launcher-account') as HTMLInputElement;
    const password = k.mount.querySelector('.launcher-password') as HTMLInputElement;
    expect(bound).toHaveLength(2);
    expect(bound[0].input).toBe(account);
    expect(bound[0].masked).toBeFalsy();
    expect(bound[0].ref).toBe(LAUNCHER_TEXT.edit);
    // Left-justified over the text-entry desc's centring: the text starts at the field's left edge.
    expect(bound[0].hJustify).toBe(0);
    // The host is the edit box inside the 24-px frame art, the input filling it.
    expect(bound[0].host.className).toBe('launcher-edit');
    expect(bound[0].host.style.height).toBe('16px');
    // The DAT layer paints the prefilled account; the browser's glyphs and caret go.
    expect(account.style.color).toBe('transparent');
    expect(account.style.caretColor).toBe('transparent');
    expect(painted).toContain('olthoi');
    expect(bound[0].host.querySelector('.ac-dat-edit-layer canvas')).not.toBeNull();
    account.value = 'olthoi2';
    expect(painted.at(-1)).toBe('olthoi2');
    // RECON.dom-chrome-sweep.d.a — the password binds the same edit desc,
    // left-justified and masked: the DAT layer paints one dot per character
    // and never the value. The <input> stays type=password (password
    // managers), its own bullets transparent.
    expect(bound[1]).toMatchObject({ input: password, ref: LAUNCHER_TEXT.edit, hJustify: 0, masked: true });
    expect(password.type).toBe('password');
    expect(password.style.color).toBe('transparent');
    expect(password.style.textAlign).toBe('left');
    expect(painted.some(t => t.includes('hunter2'))).toBe(false);
    password.value = 'hunter2';
    expect(painted.at(-1)).toBe('\u25CF'.repeat(7));
    expect(painted.some(t => t.includes('hunter2'))).toBe(false);
    // ENTER tears the painted layer down with the screen.
    screen.attemptEnter();
    await expect(done).resolves.toMatchObject({ account: 'olthoi2', password: 'hunter2' });
    expect(bound[0].host.querySelector('.ac-dat-edit-layer')).toBeNull();
    expect(bound[1].host.querySelector('.ac-dat-edit-layer')).toBeNull();
    expect(account.dataset.acDatEdit).toBe('1');
  });
});

describe('ERA.dm-support: worlds carry their era (docs/dark-majesty-support.md)', () => {
  it('a /servers row and a pinned bridge /healthz name the era; end of retail is null', async () => {
    expect(worldFromEntry({ id: 'seed', name: 'Seedsow', era: 'classic-dereth' })?.era).toBe('classic-dereth');
    expect(worldFromEntry({ id: 'c0ldeve', name: 'Coldeve' })?.era).toBeNull();
    expect(eraIdFrom('eor')).toBeNull();
    expect(eraIdFrom('Bad Era!')).toBeNull();
    expect(eraIdFrom(7)).toBeNull();
    const pinned = await loadWorldDirectory('ws://localhost:9190', fakeFetch({
      'http://localhost:9190/healthz': { up: true, mode: 'pinned', era: 'classicace-customdm' },
    }));
    expect(pinned.worlds[0]).toMatchObject({ kind: 'local', era: 'classicace-customdm' });
    const plain = await loadWorldDirectory('ws://localhost:9090', fakeFetch({ 'http://localhost:9090/healthz': { mode: 'pinned' } }));
    expect(plain.worlds[0].era).toBeNull();
  });

  it('a custom bridge reports its era over its WebSocket health answer (CSP allows wss:), else /healthz', async () => {
    const noWs = async () => { throw new Error('no socket'); };
    const urls: string[] = [];
    expect(await probeBridgeEra('wss://play.example.net/bridge', fakeFetch({}), async (u) => { urls.push(u); return { bridge: 'ok', era: 'classicace-customdm' }; })).toBe('classicace-customdm');
    expect(urls).toEqual(['wss://play.example.net/bridge']);
    expect(await probeBridgeEra('wss://play.example.net/bridge', fakeFetch({}), async () => ({ bridge: 'ok' }))).toBeNull();
    expect(await probeBridgeEra('wss://play.example.net/bridge', fakeFetch({ 'https://play.example.net/healthz': { era: 'classic-dereth' } }), noWs)).toBe('classic-dereth');
    expect(await probeBridgeEra('wss://play.example.net/bridge', fakeFetch({ 'https://play.example.net/healthz': 500 }), noWs)).toBeNull();
    expect(await probeBridgeEra('wss://play.example.net/bridge', fakeFetch({ 'https://play.example.net/healthz': new Error('x') }), noWs)).toBeNull();
  });

  it('ENTER refuses a world whose era this client does not know; known classic eras pass', () => {
    expect(worldEnterBlock(listed({ name: 'Old', era: 'some-future-era' }))).toMatch(/Old needs a kind of game data \(some-future-era\)/);
    expect(worldEnterBlock(listed({ name: 'Seedsow', compat: 'beta', era: 'classic-dereth' }))).toBeNull();
    expect(worldEnterBlock(listed({ name: 'Dekarutide', compat: 'beta', era: 'classicace-customdm' }))).toBeNull();
  });

  it('remembering a classic world remembers its era (the next visit boots straight into it)', () => {
    const data = new Map<string, string>();
    const st = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
    saveRememberedLogin({ worldKey: 'seed', account: 'Bael', era: 'classic-dereth' }, st);
    expect(loadRememberedLogin(st)).toEqual({ worldKey: 'seed', account: 'Bael', era: 'classic-dereth' });
  });
});

describe('ERA.dm-support: LauncherScreen era handling (fake kit)', () => {
  const saved: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mod: any;
  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    mod = await import('../packages/renderer/src/launcher/LauncherScreen');
  });
  afterAll(() => restoreDomGlobals(DOM_GLOBALS, saved));

  function kit(entries: Array<(t: string) => void>) {
    const mount = domWindow.document.createElement('div');
    domWindow.document.body.replaceChildren(mount);
    return {
      mount,
      kit: {
        prepareScreen: () => { mount.replaceChildren(); return mount; }, renderLayout: () => null, desc: () => null, texUrl: () => null,
        text: (t: string) => { const e = domWindow.document.createElement('span'); e.textContent = t; return e; },
        measure: (_r: string, t: string) => t.length * 5, textColor: () => null, lineHeight: () => 12, bindEditField: () => null, onlineColor: 'green',
        attachScale: () => {}, plate: () => domWindow.document.createElement('div'), message: () => {},
        textEntry: (_p: string, done: (t: string) => void) => { entries.push(done); },
        openCredits: () => {}, justifyLabel: () => {}, tagElement: () => {},
      },
    };
  }

  it('ENTER on a classic world resolves with its era and stores it', async () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
    const k = kit([]);
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, storage,
      loadDirectory: async () => ({ mode: 'multi', worlds: [listed({ id: 'seed', name: 'Seedsow', compat: 'beta', era: 'classic-dereth' })] }),
    });
    const done = screen.run();
    await screen.loaded;
    (k.mount.querySelector('.launcher-account') as HTMLInputElement).value = 'bael';
    (k.mount.querySelector('.launcher-password') as HTMLInputElement).value = 'pw';
    screen.attemptEnter();
    await expect(done).resolves.toMatchObject({ world: { name: 'Seedsow', era: 'classic-dereth' }, connectUrl: `${BRIDGE}?server=seed` });
    expect(loadRememberedLogin(storage)).toEqual({ worldKey: 'seed', account: 'bael', era: 'classic-dereth' });
  });

  it('a custom bridge\'s era is probed, and ENTER waits for the answer', async () => {
    const entries: Array<(t: string) => void> = [];
    const k = kit(entries);
    let answer!: (era: string | null) => void;
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, storage: null,
      loadDirectory: async () => ({ mode: 'multi', worlds: [] }),
      probeEra: () => new Promise<string | null>((r) => { answer = r; }),
    });
    const done = screen.run();
    await screen.loaded;
    (k.mount.querySelector('.launcher-custom') as HTMLElement).click();
    entries[0]('wss://classic.example.net/bridge');
    (k.mount.querySelector('.launcher-account') as HTMLInputElement).value = 'bael';
    (k.mount.querySelector('.launcher-password') as HTMLInputElement).value = 'pw';
    screen.attemptEnter();
    let settled = false;
    void done.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    answer('classicace-customdm');
    await expect(done).resolves.toMatchObject({ world: { kind: 'custom', era: 'classicace-customdm' }, connectUrl: 'wss://classic.example.net/bridge' });
  });

  it('ERA.switch-login: a custom bridge that never answers is era-unknown, not end of retail', async () => {
    const entries: Array<(t: string) => void> = [];
    const k = kit(entries);
    const screen = new mod.LauncherScreen(k.kit, {
      bridgeUrl: BRIDGE, storage: null,
      loadDirectory: async () => ({ mode: 'multi', worlds: [] }),
      probeEra: () => Promise.reject(new Error('no answer')),
    });
    const done = screen.run();
    await screen.loaded;
    (k.mount.querySelector('.launcher-custom') as HTMLElement).click();
    entries[0]('wss://ac1999.example.net:9000');
    (k.mount.querySelector('.launcher-account') as HTMLInputElement).value = 'bael';
    (k.mount.querySelector('.launcher-password') as HTMLInputElement).value = 'pw';
    screen.attemptEnter();
    const choice = await done;
    expect(choice.world).toMatchObject({ kind: 'custom', era: null, eraUnknown: true });
    const { launcherEraTarget } = await import('../packages/renderer/src/launcher/launcherLogin');
    // ENTER from an AC1999 page stays in AC1999 (no reload into end of retail for an unknown bridge).
    expect(launcherEraTarget(choice.world, ERA_PROFILES['ac1999-retail']).id).toBe('ac1999-retail');
  });
});

describe('ERA.ac1999: a world\'s era is its compat chip, the same mechanism for every era', () => {
  const saved: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mod: any;
  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    mod = await import('../packages/renderer/src/launcher/LauncherScreen');
  });
  afterAll(() => restoreDomGlobals(DOM_GLOBALS, saved));

  it('an AC1999 /servers row becomes a 1999 world; ENTER takes it once its era profile exists', () => {
    const w = worldFromEntry({ id: 'ac1999', name: 'AC1999', emu: 'AC1999', compat: 'beta', compatNote: '1999 launch era', era: 'ac1999-retail' })!;
    expect(w).toMatchObject({ kind: 'listed', era: 'ac1999-retail', compat: 'beta', compatNote: '1999 launch era' });
    expect(worldEnterBlock(w) === null).toBe(ERA_PROFILES['ac1999-retail'] !== undefined);
  });

  it('rows carry no era tag; the details chip reads "Dark Majesty era" / "1999 launch era", and nothing for end of retail', async () => {
    const mount = domWindow.document.createElement('div');
    domWindow.document.body.replaceChildren(mount);
    const kit = {
      prepareScreen: () => { mount.replaceChildren(); return mount; }, renderLayout: () => null, desc: () => null, texUrl: () => null,
      text: (t: string) => { const e = domWindow.document.createElement('span'); e.textContent = t; return e; },
      measure: (_r: string, t: string) => t.length * 5, textColor: () => null, lineHeight: () => 12, bindEditField: () => null, onlineColor: 'green',
      attachScale: () => {}, plate: () => domWindow.document.createElement('div'), message: () => {},
      textEntry: () => {}, openCredits: () => {}, justifyLabel: () => {}, tagElement: () => {},
    };
    const worlds: World[] = [
      listed(),
      listed({ id: 'doc', name: 'Doctide', compat: 'beta', compatNote: 'Dark Majesty era', era: 'classicace-infiltration', population: 12 }),
      listed({ id: 'seed', name: 'Seedsow', compat: 'beta', compatNote: 'Dark Majesty era', era: 'classic-dereth', population: 35 }),
      listed({ id: 'dek', name: 'Dekarutide', compat: 'beta', compatNote: 'Dark Majesty era', era: 'classicace-customdm', population: 9 }),
      listed({ id: 'ac1999', name: 'AC1999', emu: 'AC1999', type: null, compat: 'beta', compatNote: '1999 launch era', era: 'ac1999-retail', online: true, population: null }),
      listed({ id: 'gone', name: 'Unknown', online: null, population: null }),
    ];
    const screen = new mod.LauncherScreen(kit, { bridgeUrl: BRIDGE, storage: null, loadDirectory: async () => ({ mode: 'multi', worlds }) });
    void screen.run();
    await screen.loaded;
    const rows = () => [...mount.querySelectorAll('.launcher-world-row')] as HTMLElement[];
    // Rows are name + population, exactly as on main: no per-era tag.
    expect(rows().map((r) => [r.dataset.world, r.textContent])).toEqual([
      ['c0ldeve', 'Coldeve691'], ['doc', 'Doctide12'], ['seed', 'Seedsow35'], ['dek', 'Dekarutide9'],
      // webac#22: a world whose count nobody reports (AC1999) shows no number (never a made-up 0); its dot carries the status.
      ['ac1999', 'AC1999'], ['gone', 'Unknown'],
    ]);
    expect(mount.querySelector('.launcher-era-tag, .launcher-era')).toBeNull();
    const dot = (id: string) => (rows().find((r) => r.dataset.world === id)!.querySelector('.launcher-dot') as HTMLElement).dataset.online;
    expect([dot('ac1999'), dot('gone')]).toEqual(['true', undefined]);
    const chips: Record<string, string[]> = {};
    for (const id of ['c0ldeve', 'doc', 'seed', 'dek', 'ac1999']) {
      rows().find((r) => r.dataset.world === id)!.click();
      chips[id] = [...mount.querySelector('.launcher-meta')!.children].map((c) => c.textContent ?? '');
      expect(mount.querySelector('.launcher-era-tag, .launcher-era')).toBeNull();
    }
    expect(chips).toEqual({
      c0ldeve: ['ACE', 'PvE', '691 online'],
      doc: ['ACE', 'PvE', '12 online', 'Dark Majesty era'],
      seed: ['ACE', 'PvE', '35 online', 'Dark Majesty era'],
      dek: ['ACE', 'PvE', '9 online', 'Dark Majesty era'],
      ac1999: ['AC1999', 'Online', '1999 launch era'],
    });
  });
});
