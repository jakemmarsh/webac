/**
 * DreamWeave fork, step F1: the DreamWeave edition.
 *
 * - deploy/web/env/dreamweave(-stage).json name no external game-data host, resolve to datSet null,
 *   point sourceUrl at the fork and switch automation off.
 * - The DreamWeave CSP connect-src is exactly 'self', the relay's wss origin, the two mega hosts and (step F4)
 *   the character catalog's origin, from BOTH implementations (the Caddy image's entrypoint.sh and the static
 *   release's buildCsp).
 * - The launcher lists DreamWeave only, without probing a bridge, and has no Custom... entry.
 * - With features.automation off, the agent API, the plugin commands (/ub, /vt, /mt, /goarrow,
 *   /automation) and the plugin windows are unavailable; with it on, upstream's behaviour holds.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error -- a plain .mjs tool without type declarations
import { buildConfig, buildCsp, DREAMWEAVE_CONNECT_EXTRA, CHARGEN_CATALOG_HTTPS as RELEASE_HTTPS, CHARGEN_CATALOG_PATH as RELEASE_PATH } from '../tools/lib/web-release.mjs';
import { resolveRuntimeConfig, datSetForEra, DEV_RUNTIME_CONFIG, CHARGEN_CATALOG_HTTPS, CHARGEN_CATALOG_PATH } from '../packages/renderer/src/config/RuntimeConfig.js';
import { automationAllowed, brandText, bridgeEventAllowed, isDreamWeave, resetEdition, resolveEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { brandKit } from '../packages/renderer/src/dreamweave/brandKit.js';
import { DREAMWEAVE_WORLD_NAME, dreamweaveDirectory, loadDirectoryFor } from '../packages/renderer/src/dreamweave/world.js';
import { agentApiEnabled, automationUiEnabled } from '../packages/renderer/src/agent/AgentApi.js';
import { connectUrlFor, worldBoxName, worldEnterBlock } from '../packages/renderer/src/launcher/worldDirectory.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

const ROOT = resolve(__dirname, '..');
const readJson = (rel: string) => JSON.parse(readFileSync(resolve(ROOT, rel), 'utf8'));
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8');

// Step F4: the catalog URL matrix every validator (entrypoint.sh, web-release.mjs, RuntimeConfig.ts) must agree on.
const CATALOG_REFUSED = [
  'http://www.acdreamweave.com/api/web/chargen', '//evil.example/x', 'javascript:alert(1)',
  'https://*.x.example/p', 'https://a.example;script-src/x', 'https://a.example/p;q', 'https://user@a.example/p',
  'https://a.example/p q', 'https://a.example/p"', 'https://a.example/p\\q', '/a b', '/a;b', '//', 'https://', 'https://a.example\n/p',
];
const CATALOG_ACCEPTED = ['https://www.acdreamweave.com/api/web/chargen', 'https://a.example:8443/c', 'https://a.example', '/api/web/chargen', '/'];

const ENVS = [
  { file: 'deploy/web/env/dreamweave.json', relay: 'wss://web.acdreamweave.com/relay', catalog: 'https://www.acdreamweave.com/api/web/chargen' },
  { file: 'deploy/web/env/dreamweave-stage.json', relay: 'wss://web-stage.acdreamweave.com/relay', catalog: 'https://www-stage.acdreamweave.com/api/web/chargen' },
] as const;
const FORK = 'https://github.com/Awful-Waffle-Rofl/dreamweave-web';
const CONNECT_ALLOWLIST = (relay: string, catalog: string) => ["'self'", new URL(relay).origin, 'https://g.api.mega.co.nz', 'https://*.userstorage.mega.co.nz', new URL(catalog).origin];
const connectOf = (csp: string) => /connect-src ([^;]+);/.exec(csp)![1].split(' ');
const frameOf = (csp: string) => /frame-src ([^;]+)/.exec(csp)?.[1] ?? null;

afterEach(() => resetEdition());

describe('deploy/web/env/dreamweave*.json', () => {
  for (const { file, relay, catalog } of ENVS) {
    describe(file, () => {
      const env = readJson(file);

      it('names no external game-data host, no asset base, no DAT set and no era host', () => {
        for (const key of ['assetBase', 'datSetUrl', 'eraAssetBases', 'eraDatSets']) expect(env).not.toHaveProperty(key);
        const text = read(file);
        expect(text).not.toMatch(/playwebac|dats\.|r2\.dev|cloudflarestorage|\/v1\/(raw|sets)\//);
        // The only hosts anywhere in the file: the relay, the character catalog (the market site) and the fork.
        const hosts = [...text.matchAll(/(?:wss?|https?):\/\/([^/"]+)/g)].map((m) => m[1]).sort();
        expect(hosts).toEqual([new URL(relay).host, new URL(catalog).host, 'github.com'].sort());
      });

      it('resolves to datSet null, the fork as source, the relay as bridge, automation off', () => {
        const cfg = resolveRuntimeConfig(buildConfig(env), '', false);
        expect(cfg.edition).toBe('dreamweave');
        expect(cfg.features).toEqual({ automation: false });
        expect(cfg.datSet).toBeNull();
        expect(datSetForEra(cfg, 'eor')).toBeNull();
        expect(cfg.assetBase).toBe('');
        expect(cfg.eraAssetBases).toEqual({});
        expect(cfg.eraDatSets).toEqual({});
        expect(cfg.sourceUrl).toBe(`${FORK}`);
        expect(cfg.bridgeUrl).toBe(relay);
        expect(cfg.siteLinks).toBe(false); // webAC's own site pages are not part of this edition
        expect(cfg.chargenCatalogUrl).toBe(catalog); // step F4: the creator's catalog, config.json only
      });
    });
  }

  it('the upstream production.json still yields no edition keys (upstream behaviour, byte for byte)', () => {
    const c = buildConfig(readJson('deploy/web/env/production.json'));
    expect(Object.keys(c)).toEqual(['assetBase', 'bridgeUrl', 'datSet', 'sourceUrl', 'siteLinks', 'eraAssetBases', 'eraDatSets']);
    const cfg = resolveRuntimeConfig(c, '', false);
    expect(cfg.edition).toBe('webac');
    expect(cfg.features.automation).toBe(true);
  });

  it('a query string never switches the edition or automation (config.json only)', () => {
    const cfg = resolveRuntimeConfig(buildConfig(readJson(ENVS[0].file)), '?agent&edition=webac&features.automation=true&relay', true);
    expect(cfg.edition).toBe('dreamweave');
    expect(cfg.features.automation).toBe(false);
  });

  it('automation is ALWAYS off in the DreamWeave edition: no config value turns it on (owner ruling)', () => {
    for (const features of [undefined, {}, { automation: true }, { automation: 'true' }, { automation: 1 }]) {
      expect(resolveEdition({ edition: 'dreamweave', features }, null).features.automation, JSON.stringify(features)).toBe(false);
    }
    // ... nor setEdition (the boot hook) when handed a DreamWeave config that says true.
    setEdition({ edition: 'dreamweave', features: { automation: true } });
    expect(automationAllowed()).toBe(false);
    // Upstream: on unless the file says false.
    expect(resolveEdition(null, null)).toEqual({ edition: 'webac', features: { automation: true } });
    expect(resolveEdition({ features: { automation: false } }, null).features.automation).toBe(false);
    expect(DEV_RUNTIME_CONFIG.edition).toBe('webac');
  });
});

describe('the DreamWeave CSP', () => {
  for (const { file, relay, catalog } of ENVS) {
    it(`buildCsp (static release) for ${file}: connect-src is exactly the allowlist`, () => {
      const csp: string = buildCsp(buildConfig(readJson(file)));
      expect(connectOf(csp)).toEqual(CONNECT_ALLOWLIST(relay, catalog));
      expect(frameOf(csp)).toBe(new URL(catalog).origin); // Abilities / Market pages are framed from the catalog's origin only
      expect(csp).not.toMatch(/connect-src[^;]*\bwss:(?!\/\/)/); // no bare wss: wildcard (no Custom... bridges)
      for (const d of ["script-src 'self'", "frame-ancestors 'none'", "worker-src 'self' blob:"]) expect(csp).toContain(d);
    });
  }

  it('the mega hosts are the constants the config module exports', () => {
    expect(DREAMWEAVE_CONNECT_EXTRA).toEqual(['https://g.api.mega.co.nz', 'https://*.userstorage.mega.co.nz']);
  });

  it('upstream\'s CSP is unchanged (still lists the DAT host and wss:)', () => {
    const csp: string = buildCsp(buildConfig(readJson('deploy/web/env/production.json')));
    expect(connectOf(csp)).toEqual(["'self'", 'wss:', 'wss://bridge.playwebac.com', 'https://bridge.playwebac.com', 'https://dats.playwebac.com']);
    expect(csp).not.toContain('frame-src');
  });

  describe('entrypoint.sh (the Caddy image)', () => {
    let dir: string;
    beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'dw-entry-')); });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const run = (extra: Record<string, string>) => {
      const srv = mkdtempSync(join(dir, 'srv-'));
      // As verify-bridge-hosting.ts: the real script with /srv/ pointed at a scratch dir and caddy replaced by a CSP dump.
      const script = readFileSync(resolve(ROOT, 'deploy/web/entrypoint.sh'), 'utf8')
        .replaceAll('/srv/', `${srv}/`)
        .replace(/^exec caddy.*$/m, `printf "%s" "$ACJS_CSP" > "${srv}/csp.txt"`);
      const ep = join(srv, 'ep.sh');
      writeFileSync(ep, script);
      execFileSync('sh', [ep], { env: { PATH: process.env.PATH ?? '', ACJS_ENV_DIR: resolve(ROOT, 'deploy/web/env'), ...extra }, stdio: 'pipe' });
      return { csp: readFileSync(join(srv, 'csp.txt'), 'utf8'), config: JSON.parse(readFileSync(join(srv, 'config.json'), 'utf8')), raw: readFileSync(join(srv, 'config.json'), 'utf8') };
    };

    for (const { file, relay, catalog } of ENVS) {
      const name = file.replace(/^.*\/|\.json$/g, '');
      it(`ACJS_ENV=${name}: connect-src is exactly the allowlist and config.json matches the static release's`, () => {
        const { csp, config } = run({ ACJS_ENV: name });
        expect(connectOf(csp)).toEqual(CONNECT_ALLOWLIST(relay, catalog));
        expect(frameOf(csp)).toBe(new URL(catalog).origin);
        expect(config.chargenCatalogUrl).toBe(catalog);
        expect(config).toEqual(buildConfig(readJson(file)));
        expect(csp).toBe(buildCsp(buildConfig(readJson(file)))); // both implementations, one policy
      });
    }

    it('game-data hosts set in the environment cannot reach the DreamWeave edition\'s config or CSP', () => {
      const { csp, config } = run({
        ACJS_ENV: 'dreamweave', ACJS_ASSET_BASE: 'https://dats.playwebac.com/v1/raw/x',
        ACJS_DAT_SET_URL: 'https://dats.playwebac.com/v1/sets/x.json',
        ACJS_ERA_ASSET_BASES: '{"classic-dereth":"https://dats.playwebac.com/v1/raw/y"}',
        ACJS_ERA_DAT_SETS: '{"classic-dereth":"https://dats.playwebac.com/v1/sets/y.json"}',
      });
      expect(csp).not.toContain('playwebac');
      expect(config).toMatchObject({ assetBase: '', datSet: null, eraAssetBases: {}, eraDatSets: {}, edition: 'dreamweave', features: { automation: false } });
    });

    it('step F4: a same-origin catalog path adds no origin; a non-https or protocol-relative catalog URL is refused', () => {
      const same = run({ ACJS_ENV: 'dreamweave', ACJS_CHARGEN_CATALOG_URL: '/api/web/chargen' });
      expect(connectOf(same.csp)).toEqual(["'self'", 'wss://web.acdreamweave.com', 'https://g.api.mega.co.nz', 'https://*.userstorage.mega.co.nz']);
      expect(frameOf(same.csp)).toBeNull(); // a same-origin catalog needs no frame-src
      expect(same.config.chargenCatalogUrl).toBe('/api/web/chargen');
      for (const bad of CATALOG_REFUSED) {
        expect(() => run({ ACJS_ENV: 'dreamweave', ACJS_CHARGEN_CATALOG_URL: bad }), bad).toThrow();
        expect(() => buildConfig({ edition: 'dreamweave', bridgeUrl: 'wss://x.example/relay', chargenCatalogUrl: bad }), bad).toThrow();
        expect(resolveRuntimeConfig({ edition: 'dreamweave', chargenCatalogUrl: bad }, '', false).chargenCatalogUrl, bad).toBeUndefined();
      }
      for (const good of CATALOG_ACCEPTED) {
        expect(run({ ACJS_ENV: 'dreamweave', ACJS_CHARGEN_CATALOG_URL: good }).config.chargenCatalogUrl, good).toBe(good);
        expect(buildConfig({ edition: 'dreamweave', bridgeUrl: 'wss://x.example/relay', chargenCatalogUrl: good }).chargenCatalogUrl, good).toBe(good);
        expect(resolveRuntimeConfig({ edition: 'dreamweave', chargenCatalogUrl: good }, '', false).chargenCatalogUrl, good).toBe(good);
      }
      // One pattern pair, two JS copies: the release tool's and the runtime's sources are the same text.
      expect(RELEASE_HTTPS.source).toBe(CHARGEN_CATALOG_HTTPS.source);
      expect(RELEASE_PATH.source).toBe(CHARGEN_CATALOG_PATH.source);
      expect(buildConfig({ edition: 'dreamweave', bridgeUrl: 'wss://x.example/relay' }).chargenCatalogUrl).toBeNull();
      expect(buildCsp(buildConfig({ edition: 'dreamweave', bridgeUrl: 'wss://x.example/relay', chargenCatalogUrl: '/api/web/chargen' }))).not.toContain('acdreamweave');
      expect(buildCsp(buildConfig({ edition: 'dreamweave', bridgeUrl: 'wss://x.example/relay', chargenCatalogUrl: '/api/web/chargen' }))).not.toContain('frame-src');
    });

    it('step F4: the upstream edition carries no catalog URL, whatever config.json says', () => {
      expect(resolveRuntimeConfig({ chargenCatalogUrl: 'https://www.acdreamweave.com/api/web/chargen' }, '', false).chargenCatalogUrl).toBeUndefined();
      expect(resolveRuntimeConfig({ edition: 'dreamweave', chargenCatalogUrl: 'http://x.example/c' }, '', false).chargenCatalogUrl).toBeUndefined();
      expect(resolveRuntimeConfig({ edition: 'dreamweave', chargenCatalogUrl: '//x.example/c' }, '', false).chargenCatalogUrl).toBeUndefined();
    });

    it('the front door flag: absent by default, written when ACJS_FRONT_DOOR=1, identical to the static release; never for the upstream edition', () => {
      expect(run({ ACJS_ENV: 'dreamweave' }).config).not.toHaveProperty('frontDoor');
      const on = run({ ACJS_ENV: 'dreamweave', ACJS_FRONT_DOOR: '1' }).config;
      expect(on.frontDoor).toBe(true);
      expect(on).toEqual(buildConfig({ ...readJson('deploy/web/env/dreamweave.json'), frontDoor: true }));
      expect(run({ ACJS_ENV: 'dreamweave', ACJS_FRONT_DOOR: '0' }).config).not.toHaveProperty('frontDoor');
      expect(run({ ACJS_BRIDGE_URL: 'wss://bridge.example.org', ACJS_FRONT_DOOR: '1' }).config).not.toHaveProperty('frontDoor');
    });

    it('GOLDEN: the default and the front-door config.json strings, byte for byte', () => {
      expect(run({ ACJS_ENV: 'dreamweave' }).raw).toBe('{"assetBase":"","bridgeUrl":"wss://web.acdreamweave.com/relay","datSet":null,"sourceUrl":"https://github.com/Awful-Waffle-Rofl/dreamweave-web","siteLinks":false,"eraAssetBases":{},"eraDatSets":{},"edition":"dreamweave","features":{"automation":false},"chargenCatalogUrl":"https://www.acdreamweave.com/api/web/chargen"}\n');
      expect(run({ ACJS_ENV: 'dreamweave', ACJS_FRONT_DOOR: '1', ACJS_CHARGEN_SET_URL: '/assets/chargen/v1/' }).raw).toBe('{"assetBase":"","bridgeUrl":"wss://web.acdreamweave.com/relay","datSet":null,"sourceUrl":"https://github.com/Awful-Waffle-Rofl/dreamweave-web","siteLinks":false,"eraAssetBases":{},"eraDatSets":{},"edition":"dreamweave","features":{"automation":false},"chargenCatalogUrl":"https://www.acdreamweave.com/api/web/chargen","frontDoor":true,"chargenSetUrl":"/assets/chargen/v1/"}\n');
    });

    it('the chargen set path: absent by default; written from ACJS_CHARGEN_SET_URL, identical to the static release; a bad path is refused', () => {
      expect(run({ ACJS_ENV: 'dreamweave' }).config).not.toHaveProperty('chargenSetUrl');
      const on = run({ ACJS_ENV: 'dreamweave', ACJS_CHARGEN_SET_URL: '/assets/chargen/v1/' }).config;
      expect(on.chargenSetUrl).toBe('/assets/chargen/v1/');
      expect(on).toEqual(buildConfig({ ...readJson('deploy/web/env/dreamweave.json'), chargenSetUrl: '/assets/chargen/v1/' }));
      expect(resolveRuntimeConfig(on, '', false).chargenSetUrl).toBe('/assets/chargen/v1/');
      for (const bad of ['https://x.example/chargen/v1/', '//x.example/chargen/v1/', '/chargen/v1', '/a b/chargen/v1/', '/x;/chargen/v1/']) {
        expect(() => run({ ACJS_ENV: 'dreamweave', ACJS_CHARGEN_SET_URL: bad }), bad).toThrow();
        expect(() => buildConfig({ edition: 'dreamweave', bridgeUrl: 'wss://x.example/relay', chargenSetUrl: bad }), bad).toThrow();
      }
    });

    it('an unknown ACJS_ENV is refused', () => {
      expect(() => run({ ACJS_ENV: 'nope' })).toThrow();
    });

    it('without ACJS_ENV the image behaves as upstream (wss: kept, no edition keys)', () => {
      const { csp, config } = run({ ACJS_BRIDGE_URL: 'wss://bridge.example.org' });
      expect(connectOf(csp)).toContain('wss:');
      expect(config).not.toHaveProperty('edition');
    });
  });
});

describe('the launcher lists DreamWeave only', () => {
  const noFetch = (() => { throw new Error('the DreamWeave edition must not probe a bridge'); }) as unknown as typeof fetch;

  it('one world, named DreamWeave, with no network request; connecting is the relay URL as is', async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const dir = await loadDirectoryFor('wss://web.acdreamweave.com/relay', noFetch);
    expect(dir).toEqual(dreamweaveDirectory());
    expect(dir.worlds.map((w) => w.name)).toEqual([DREAMWEAVE_WORLD_NAME]);
    const [w] = dir.worlds;
    expect(connectUrlFor('wss://web.acdreamweave.com/relay', w)).toBe('wss://web.acdreamweave.com/relay'); // no ?server=
    expect(w.emu).toBe('ACE'); // UTF-8 strings on the wire
    expect(w.era).toBeNull();
    expect(worldEnterBlock(w)).toBeNull();
    expect(worldBoxName(w)).toBeNull(); // the server's own ServerName names it in the World box
  });

  it('upstream edition still asks the bridge', async () => {
    const calls: string[] = [];
    const f = (async (u: string) => { calls.push(u); return { ok: true, json: async () => ({ mode: 'pinned' }) }; }) as unknown as typeof fetch;
    const dir = await loadDirectoryFor('wss://bridge.example.org', f);
    expect(calls).toEqual(['https://bridge.example.org/healthz']);
    expect(dir.worlds[0].name).toBe('Local server');
  });

  it('brandText and brandKit swap "webAC" for "DreamWeave" in this edition only', () => {
    const said: string[] = [];
    const kit = brandKit({ text: (t: string) => said.push(t), measure: (_r: string, t: string) => t.length, other: (t: string) => t });
    expect(brandText('Reload the page to get the latest webAC.')).toBe('Reload the page to get the latest webAC.');
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    expect(brandText('Reload the page to get the latest webAC.')).toBe('Reload the page to get the latest DreamWeave.');
    expect(brandText('webACs and awebAC stay')).toBe('webACs and awebAC stay'); // whole word only
    kit.text('every webAC player');
    expect(said).toEqual(['every DreamWeave player']);
    expect(kit.measure('ref', 'webAC')).toBe('DreamWeave'.length);
    expect(kit.other('webAC')).toBe('webAC'); // only the text sinks are branded
  });

  it('LauncherScreen: no Custom... plate, and a remembered custom bridge is not listed', async () => {
    const { loadDomWindow, installDomGlobals, restoreDomGlobals } = await import('./_harness/dom.js');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
    const globals = ['window', 'document', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent'] as const;
    const saved: Record<string, unknown> = {};
    installDomGlobals(win, globals, saved);
    try {
      const { LauncherScreen } = await import('../packages/renderer/src/launcher/LauncherScreen.js');
      const open = async () => {
        const mount = win.document.createElement('div');
        win.document.body.replaceChildren(mount);
        const texts: string[] = [];
        const kit = {
          prepareScreen: () => { mount.replaceChildren(); return mount; }, renderLayout: () => null, desc: () => null, texUrl: () => null,
          text: (t: string) => { texts.push(t); const s = win.document.createElement('span'); s.textContent = t; return s; },
          measure: (_r: string, t: string) => t.length * 5, textColor: () => null, lineHeight: () => 12, bindEditField: () => null,
          onlineColor: 'green', attachScale: () => {}, plate: () => win.document.createElement('div'), message: () => {}, textEntry: () => {},
          confirmExit: () => {}, openCredits: () => {}, justifyLabel: () => {}, tagElement: () => {},
        };
        const store = new Map<string, string>([['acjs.launcher.worldKey', 'custom:wss://evil.example/bridge']]);
        const screen = new LauncherScreen(kit as never, {
          bridgeUrl: 'wss://web.acdreamweave.com/relay', storage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } },
          loadDirectory: () => loadDirectoryFor('wss://web.acdreamweave.com/relay', noFetch),
        } as never);
        void screen.run();
        await screen.loaded;
        return { mount, texts, screen };
      };
      setEdition({ edition: 'dreamweave', features: { automation: false } });
      const dw = await open();
      expect([...dw.mount.querySelectorAll('.launcher-world-row')].map((r) => (r as HTMLElement).textContent)).toEqual([expect.stringContaining('DreamWeave')]);
      expect(dw.mount.querySelector('.launcher-custom')).toBeNull();
      expect(dw.screen.selectedWorld?.name).toBe('DreamWeave');
      expect(dw.texts.join('\n')).not.toMatch(/webAC/);
      // Upstream edition: the Custom... plate is drawn.
      resetEdition();
      const up = await open();
      expect(up.mount.querySelector('.launcher-custom')).not.toBeNull();
    } finally {
      restoreDomGlobals(globals, saved);
    }
  });
});

describe('the automation switch (features.automation)', () => {
  it('?agent exposes nothing and the automation UI stays off when the switch is off; upstream behaviour when on', () => {
    expect(agentApiEnabled('?agent')).toBe(true);
    expect(automationUiEnabled(true)).toBe(true);
    expect(automationAllowed()).toBe(true);
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    expect(automationAllowed()).toBe(false);
    expect(agentApiEnabled('?agent')).toBe(false);
    expect(agentApiEnabled('?x=1&agent=1')).toBe(false);
    expect(automationUiEnabled(true)).toBe(false); // even where URL overrides are honoured
    setEdition({ edition: 'webac', features: { automation: false } }); // the switch alone, without the edition
    expect(agentApiEnabled('?agent')).toBe(false);
    setEdition({ edition: 'dreamweave', features: { automation: true } }); // a DreamWeave config cannot switch it on
    expect(isDreamWeave()).toBe(true);
    expect(agentApiEnabled('?agent')).toBe(false);
    expect(automationUiEnabled(true)).toBe(false);
    setEdition({ edition: 'webac', features: { automation: true } }); // upstream behaviour when on
    expect(agentApiEnabled('?agent')).toBe(true);
    expect(automationUiEnabled(true)).toBe(true);
  });

  describe('GameUI (the predicate every /ub, /vt, /mt, /goarrow and /automation branch tests)', () => {
    let H: GameUIFixture;
    beforeAll(async () => { H = await mountGameUI(); });
    afterAll(() => H.teardown());

    // A source whose every method answers ok: enough to build the plugin windows' models.
    const stubSource = () => new Proxy({ now: () => 1_700_000_000_000, character: () => 'T', coords: () => null, status: () => ({ running: false, paused: false, profile: null, state: null, acting: null, last: [] }), stats: () => ({ startedAt: 0, xpGained: 0, kills: 0, deaths: 0, kept: 0, left: 0, sold: 0, rebuffs: 0, stateTime: {} }) } as Record<string, unknown>, {
      get: (t, k) => (k in t ? t[k as string] : () => ({ ok: true, message: '' })),
    });

    it('with the switch on, an automation source makes the plugin commands available (upstream behaviour)', () => {
      H.ui.setDecalPluginsEra?.('eor');
      H.ui.setAutomationSource(stubSource());
      try {
        expect(automationAllowed()).toBe(true);
        expect(H.ui.decalPluginsOn).toBe(true);
        expect(H.ui.automationAvailable).toBe(true);
      } finally { H.ui.setAutomationSource(null); }
    });

    it('with the switch off, the same source leaves /ub, /vt, /mt, /goarrow and /automation unavailable, and plugin windows cannot open', () => {
      setEdition({ edition: 'dreamweave', features: { automation: false } });
      H.ui.setAutomationSource(stubSource());
      try {
        expect(H.ui.decalPluginsOn).toBe(false);
        expect(H.ui.automationAvailable).toBe(false);
        expect(H.ui.automationHotkey('KeyA')).toBe(false);
        H.ui.toggleAutomationWindow();
        expect(H.container.querySelector('[data-vtank-window]')).toBeNull(); // the window does not open
        expect(H.ui.automationWindowOpen).toBe(false);
      } finally { H.ui.setAutomationSource(null); }
    });
  });

  it('the automation bridge messages (Claude relay, pairing, routine storage, access grants) are dropped when off, others pass', () => {
    const automation = ['agentCall', 'agentPairing', 'relayLink', 'routinesGrant', 'automationAccess', 'previewAccess'];
    for (const t of [...automation, 'characterList', 'disconnected', 'handover']) expect(bridgeEventAllowed(t)).toBe(true); // on: all pass
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    for (const t of automation) expect(bridgeEventAllowed(t), t).toBe(false);
    for (const t of ['characterList', 'disconnected', 'handover']) expect(bridgeEventAllowed(t), t).toBe(true);
  });
});
