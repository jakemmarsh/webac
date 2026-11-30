/**
 * DreamWeave fork, F1 review fixes: the edition cannot fail open, automation is always off in the DreamWeave
 * edition, the config builders force empties, every main.ts guard is a function a test can break, the
 * entrypoint refuses a bad or conflicting edition, the image ships no webAC site, index.html carries no
 * webAC identity, notices say DreamWeave, and no telemetry is sent.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error -- plain .mjs tools without type declarations
import { buildConfig, buildCsp, buildHeadersFile } from '../tools/lib/web-release.mjs';
// @ts-expect-error -- a plain .mjs tool without type declarations
import { applyEdition } from '../tools/lib/edition-html.mjs';
import { resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig.js';
import { automationAllowed, brandText, buildEdition, resetEdition, setEdition, telemetryAllowed } from '../packages/renderer/src/dreamweave/edition.js';
import { connectScreenOrigin, guardBridgeListener, guardPairingChat, guardStartAgent } from '../packages/renderer/src/dreamweave/automationEntry.js';
import { updateNoticeText } from '../packages/renderer/src/update/UpdateWatcher.js';
import { RELOAD_FOR_LATEST_TEXT, PROXY_REFUSED_HINT, ADDRESS_LIMIT_HINT, DAT_MISMATCH_HINT } from '../packages/renderer/src/session/AccountBoot.js';
import { BRIDGE_IP_CAP_TEXT, BRIDGE_WORLD_FULL_TEXT, BRIDGE_NEW_ACCOUNT_UNAVAILABLE_TEXT, bridgeServerIpCapText, RELOAD_FOR_LATEST_HINT } from '../packages/renderer/src/ui/ConnectionNotices.js';
import { TelemetryOutbox, defaultTelemetrySend } from '../packages/renderer/src/telemetry/TelemetryOutbox.js';
import { reportFromPage, sendWebReport, type WebReport } from '../packages/renderer/src/telemetry/WebReport.js';
import { ErrorReporter } from '../packages/renderer/src/telemetry/ErrorReporter.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

const ROOT = resolve(__dirname, '..');
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8');
const readJson = (rel: string) => JSON.parse(read(rel));
const DW = { edition: 'dreamweave' as const, features: { automation: false } };

afterEach(() => { resetEdition(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('1. the edition cannot fail open', () => {
  it('with the build define set to dreamweave, a missing config.json and a mistyped edition are both DreamWeave with automation off', () => {
    vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave');
    expect(buildEdition()).toBe('dreamweave');
    for (const file of [null, undefined, 'not an object', {}, { edition: 'DreamWeave' }, { edition: 'webac' }, { edition: 'dreamweave', features: { automation: true } }]) {
      const cfg = resolveRuntimeConfig(file, '', false);
      setEdition(cfg);
      expect(cfg.edition, JSON.stringify(file)).toBe('dreamweave');
      expect(automationAllowed(), JSON.stringify(file)).toBe(false);
    }
  });

  it('with the define unset: no file is upstream with automation on; a present but unknown edition is automation off', () => {
    expect(buildEdition()).toBeNull();
    setEdition(resolveRuntimeConfig(null, '', false));
    expect(automationAllowed()).toBe(true);
    for (const edition of ['DreamWeave', 'dreamweave ', 'WEBAC', '', null, 5]) {
      setEdition(resolveRuntimeConfig({ edition }, '', false));
      expect(automationAllowed(), String(edition)).toBe(false);
    }
    setEdition(resolveRuntimeConfig({ edition: 'webac' }, '', false));
    expect(automationAllowed()).toBe(true);
  });

  it('before main.ts calls setEdition, the build define alone decides (a DreamWeave bundle starts closed)', () => {
    vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave');
    expect(automationAllowed()).toBe(false);
    expect(telemetryAllowed()).toBe(false);
  });

  it('the define webac keeps upstream, a typo in the define fails closed', () => {
    vi.stubEnv('VITE_ACJS_EDITION', 'webac');
    expect(automationAllowed()).toBe(true);
    vi.stubEnv('VITE_ACJS_EDITION', 'Dreamweave');
    expect(buildEdition()).toBe('dreamweave');
  });
});

describe('3. the config builders force empties in the DreamWeave edition', () => {
  const hostile = {
    edition: 'dreamweave', bridgeUrl: 'wss://web-stage.acdreamweave.com/relay', sourceUrl: 'https://github.com/Awful-Waffle-Rofl/dreamweave-web',
    assetBase: 'https://dats.playwebac.com/v1/raw/x', datSetUrl: 'https://dats.playwebac.com/v1/sets/x.json',
    eraAssetBases: { 'classic-dereth': 'https://dats.playwebac.com/v1/raw/y' }, eraDatSets: { 'classic-dereth': 'https://dats.playwebac.com/v1/sets/y.json' },
    features: { automation: true }, siteLinks: true,
  };

  it('buildConfig: hostile env gives empty values and automation false', () => {
    expect(buildConfig(hostile)).toEqual({
      assetBase: '', bridgeUrl: hostile.bridgeUrl, datSet: null, sourceUrl: hostile.sourceUrl, siteLinks: false,
      eraAssetBases: {}, eraDatSets: {}, edition: 'dreamweave', features: { automation: false }, chargenCatalogUrl: null,
    });
    expect(() => buildConfig({ ...hostile, edition: 'DreamWeave' })).toThrow(/edition must be/);
  });

  it('resolveRuntimeConfig skips those branches (config file and query string) in the DreamWeave edition', () => {
    const file = { ...hostile, datSet: { manifestUrl: hostile.datSetUrl }, assetBase: hostile.assetBase };
    const cfg = resolveRuntimeConfig(file, '?datSet=https://x.example/v1/sets/a.json&eraDatSet=classic-dereth:https://x.example/v1/sets/b.json', true);
    expect(cfg).toMatchObject({ assetBase: '', datSet: null, eraAssetBases: {}, eraDatSets: {}, siteLinks: false, edition: 'dreamweave', bridgeUrl: hostile.bridgeUrl });
    expect(cfg.features.automation).toBe(false);
  });

  it('upstream still resolves those branches (unchanged)', () => {
    const cfg = resolveRuntimeConfig({ assetBase: 'https://dats.example.org/eol', datSet: { manifestUrl: 'https://dats.example.org/v1/sets/a.json' } }, '', false);
    expect(cfg.assetBase).toBe('https://dats.example.org/eol');
    expect(cfg.datSet).not.toBeNull();
  });
});

describe('4. every main.ts automation guard is a function a test can break', () => {
  const calls: string[] = [];
  it('guardStartAgent: startAgent runs only with automation on', () => {
    const start = guardStartAgent((expose: boolean) => { calls.push(`start ${expose}`); });
    start(true);
    setEdition(DW);
    start(false);
    expect(calls).toEqual(['start true']);
  });

  it('guardBridgeListener: automation messages reach the listener only with automation on', () => {
    const seen: string[] = [];
    const listener = guardBridgeListener((e: { type: string }) => { seen.push(e.type); });
    for (const type of ['agentCall', 'agentPairing', 'relayLink', 'routinesGrant', 'automationAccess', 'previewAccess', 'characterList']) listener({ type });
    expect(seen).toEqual(['agentCall', 'agentPairing', 'relayLink', 'routinesGrant', 'automationAccess', 'previewAccess', 'characterList']);
    seen.length = 0;
    setEdition(DW);
    for (const type of ['agentCall', 'agentPairing', 'relayLink', 'routinesGrant', 'automationAccess', 'previewAccess', 'characterList', 'disconnected']) listener({ type });
    expect(seen).toEqual(['characterList', 'disconnected']);
  });

  it('connectScreenOrigin: ?connect= has no pairing screen without automation', () => {
    expect(connectScreenOrigin('https://relay.example')).toBe('https://relay.example');
    expect(connectScreenOrigin(null)).toBeNull();
    setEdition(DW);
    expect(connectScreenOrigin('https://relay.example')).toBeNull();
  });

  it('guardPairingChat: /automation pair|unpair|claude is not handled, and the handler never asked, without automation', () => {
    const asked: string[] = [];
    const handler = (line: string) => { asked.push(line); return true; };
    expect(guardPairingChat(handler)('/automation pair ABC')).toBe(true);
    expect(guardPairingChat(null)('/automation pair ABC')).toBe(false);
    asked.length = 0;
    setEdition(DW);
    expect(guardPairingChat(handler)('/automation pair ABC')).toBe(false);
    expect(asked).toEqual([]);
  });
});

describe('5. entrypoint.sh refuses a mistyped or conflicting edition', () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'dw-ep-')); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const attempt = (extra: Record<string, string>, baked?: string) => {
    const srv = mkdtempSync(join(dir, 'srv-'));
    const script = read('deploy/web/entrypoint.sh').replaceAll('/srv/', `${srv}/`).replace(/^exec caddy.*$/m, `printf "%s" "$ACJS_CSP" > "${srv}/csp.txt"`);
    const ep = join(srv, 'ep.sh');
    writeFileSync(ep, script);
    const editionFile = join(srv, 'edition');
    if (baked !== undefined) writeFileSync(editionFile, baked);
    const r = spawnSync('sh', [ep], {
      env: { PATH: process.env.PATH ?? '', ACJS_ENV_DIR: resolve(ROOT, 'deploy/web/env'), ACJS_EDITION_FILE: editionFile, ...extra }, encoding: 'utf8',
    });
    return { status: r.status, stderr: r.stderr, config: existsSync(join(srv, 'config.json')) ? JSON.parse(readFileSync(join(srv, 'config.json'), 'utf8')) : null,
      csp: existsSync(join(srv, 'csp.txt')) ? readFileSync(join(srv, 'csp.txt'), 'utf8') : null };
  };
  const connect = (csp: string | null) => /connect-src ([^;]+);/.exec(csp ?? '')![1];

  it.each(['DreamWeave', 'dream', 'WEBAC', 'dreamweave '])('ACJS_EDITION=%j is refused (exit 2), nothing written', (v) => {
    const r = attempt({ ACJS_EDITION: v });
    expect(r.status).toBe(2);
    expect(r.config).toBeNull();
  });

  it('a conflict between ACJS_EDITION and ACJS_ENV is refused, in both directions; ACJS_EDITION never overrides', () => {
    expect(attempt({ ACJS_ENV: 'dreamweave', ACJS_EDITION: 'webac' }).status).toBe(2);
    expect(attempt({ ACJS_ENV: 'production', ACJS_EDITION: 'dreamweave' }).status).toBe(2);
  });

  it('a baked dreamweave image refuses an upstream env file, an upstream assertion and a garbage bake', () => {
    expect(attempt({ ACJS_ENV: 'production' }, 'dreamweave').status).toBe(2);
    expect(attempt({ ACJS_EDITION: 'webac' }, 'dreamweave').status).toBe(2);
    expect(attempt({}, 'webCA').status).toBe(2);
  });

  it('agreeing sources build the DreamWeave edition: exact connect-src, forced-empty config', () => {
    for (const r of [attempt({ ACJS_EDITION: 'dreamweave', ACJS_BRIDGE_URL: 'wss://web.acdreamweave.com/relay' }),
      attempt({ ACJS_ENV: 'dreamweave', ACJS_EDITION: 'dreamweave' }, 'dreamweave'), attempt({ ACJS_ENV: 'dreamweave' }, 'dreamweave'), attempt({ ACJS_BRIDGE_URL: 'wss://web.acdreamweave.com/relay' }, 'dreamweave')]) {
      expect(r.status).toBe(0);
      expect(r.config).toMatchObject({ edition: 'dreamweave', features: { automation: false }, assetBase: '', datSet: null, eraAssetBases: {}, eraDatSets: {} });
      expect(connect(r.csp)).not.toMatch(/wss: |playwebac/);
      // Step F4: plus the character catalog's origin when the env file names one (the market site).
      expect(connect(r.csp)).toMatch(/^'self' (wss:\/\/[^ ]+ )?https:\/\/g\.api\.mega\.co\.nz https:\/\/\*\.userstorage\.mega\.co\.nz( https:\/\/www\.acdreamweave\.com)?$/);
    }
  });

  it('upstream is untouched: no edition source at all, or an agreeing webac, builds the wss: wildcard policy', () => {
    for (const r of [attempt({ ACJS_BRIDGE_URL: 'wss://bridge.example.org' }), attempt({ ACJS_EDITION: 'webac', ACJS_BRIDGE_URL: 'wss://bridge.example.org' }, 'webac'), attempt({ ACJS_ENV: 'production' })]) {
      expect(r.status).toBe(0);
      expect(connect(r.csp)).toContain('wss:');
      expect(r.config).not.toHaveProperty('edition');
    }
  });

  it('the DreamWeave edition without a wss:// bridge (no default ws://localhost) is refused', () => {
    expect(attempt({}, 'dreamweave').status).toBe(2);
    expect(attempt({ ACJS_EDITION: 'dreamweave', ACJS_BRIDGE_URL: 'ws://localhost:9090' }).status).toBe(2);
  });

  it('hostile environment: the entrypoint and buildConfig produce the identical config', () => {
    const file = readJson('deploy/web/env/dreamweave-stage.json');
    const r = attempt({
      ACJS_ENV: 'dreamweave-stage', ACJS_ASSET_BASE: 'https://dats.playwebac.com/v1/raw/x', ACJS_DAT_SET_URL: 'https://dats.playwebac.com/v1/sets/x.json',
      ACJS_ERA_ASSET_BASES: '{"classic-dereth":"https://dats.playwebac.com/v1/raw/y"}', ACJS_ERA_DAT_SETS: '{"classic-dereth":"https://dats.playwebac.com/v1/sets/y.json"}',
    });
    expect(r.status).toBe(0);
    const hostileEnv = { ...file, assetBase: 'https://dats.playwebac.com/v1/raw/x', datSetUrl: 'https://dats.playwebac.com/v1/sets/x.json',
      eraAssetBases: { 'classic-dereth': 'https://dats.playwebac.com/v1/raw/y' }, eraDatSets: { 'classic-dereth': 'https://dats.playwebac.com/v1/sets/y.json' }, features: { automation: true } };
    expect(r.config).toEqual(buildConfig(hostileEnv));
    expect(r.csp).toBe(buildCsp(buildConfig(hostileEnv)));
  });
});

describe('6. the DreamWeave image ships no webAC site', () => {
  it('site-dreamweave holds only robots.txt, disallowing everything; upstream\'s site is untouched in the repo', () => {
    expect(readdirSync(resolve(ROOT, 'deploy/web/site-dreamweave'))).toEqual(['robots.txt']);
    expect(read('deploy/web/site-dreamweave/robots.txt')).toBe('User-agent: *\nDisallow: /\n');
    expect(existsSync(resolve(ROOT, 'deploy/web/site/og-image.jpg'))).toBe(true);
  });

  it('the Dockerfile selects the site by ARG SITE, bakes the edition, and refuses a mismatch', () => {
    const d = read('deploy/web/Dockerfile');
    expect(d).toMatch(/^ARG SITE=webac$/m);
    expect(d).toMatch(/^FROM scratch AS site-webac\nCOPY deploy\/web\/site\/ \/$/m);
    expect(d).toMatch(/^FROM scratch AS site-dreamweave\nCOPY deploy\/web\/site-dreamweave\/ \/$/m);
    expect(d).toMatch(/^FROM site-\$\{SITE\} AS site$/m);
    expect(d).toContain('COPY --from=site / /srv/');
    expect(d).toContain('VITE_ACJS_EDITION="$EDITION" npx vite build');
    expect(d).toContain('/etc/acjs/edition');
    expect(d).not.toMatch(/^COPY deploy\/web\/site\/ \/srv\/$/m);
  });

  it('the static release tolerates a site with no llms.txt, and refuses a bundle built for the other edition', () => {
    expect(buildHeadersFile('CSP', [], ['robots.txt'])).not.toContain('llms');
    const tmp = mkdtempSync(join(tmpdir(), 'dw-rel-'));
    try {
      const run = (stamp: string | null, envFile: string) => {
        const dist = join(tmp, `dist-${Math.random().toString(36).slice(2)}`);
        mkdirSync(join(dist, 'assets'), { recursive: true });
        writeFileSync(join(dist, 'assets', 'a.js'), '//');
        writeFileSync(join(dist, 'index.html'), `<html><head>${stamp ? `<meta name="acjs-edition" content="${stamp}" />` : ''}</head></html>`);
        const out = join(tmp, `out-${Math.random().toString(36).slice(2)}`);
        const r = spawnSync('node', [resolve(ROOT, 'tools/build-web-release.mjs'), '--dist', dist, '--site', resolve(ROOT, 'deploy/web/site-dreamweave'), '--out', out, '--build', 'x1', '--env', resolve(ROOT, envFile)],
          { env: { PATH: process.env.PATH ?? '', HOME: tmp }, encoding: 'utf8' });
        return { status: r.status, out };
      };
      const bad = run('webac', 'deploy/web/env/dreamweave.json');
      expect(bad.status).toBe(2);
      expect(run(null, 'deploy/web/env/dreamweave.json').status).toBe(2);
      const good = run('dreamweave', 'deploy/web/env/dreamweave.json');
      expect(good.status).toBe(0);
      const cfg = JSON.parse(readFileSync(join(good.out, 'config.json'), 'utf8'));
      expect(cfg).toMatchObject({ edition: 'dreamweave', features: { automation: false }, assetBase: '', datSet: null });
      const headers = readFileSync(join(good.out, '_headers'), 'utf8');
      expect(/connect-src ([^;]+);/.exec(headers)![1]).toBe("'self' wss://web.acdreamweave.com https://g.api.mega.co.nz https://*.userstorage.mega.co.nz https://www.acdreamweave.com");
      expect(headers).not.toContain('llms');
      expect(run('dreamweave', 'deploy/web/env/production.json').status).toBe(2); // the reverse mismatch
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('6b. the release builder defaults to DreamWeave\'s own site and cache', () => {
  const stamped = (tmp: string) => {
    const dist = join(tmp, 'dist');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'assets', 'dw.js'), '//');
    writeFileSync(join(dist, 'index.html'), '<html><head><meta name="acjs-edition" content="dreamweave" /></head></html>');
    return dist;
  };
  const list = (d: string, base = d): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(join(d, e.name), base) : [join(d, e.name).slice(base.length + 1)]));

  it('a DreamWeave env with NO --site ships no webAC page, .webp, og-image, sitemap or llms.txt; --site deploy/web/site is refused', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dw-site-'));
    try {
      const dist = stamped(tmp);
      const out = join(tmp, 'out');
      const run = (extra: string[], o = out) => spawnSync('node', [resolve(ROOT, 'tools/build-web-release.mjs'), '--dist', dist, '--out', o, '--build', 'b1', '--env', resolve(ROOT, 'deploy/web/env/dreamweave.json'), ...extra],
        { env: { PATH: process.env.PATH ?? '', HOME: tmp }, encoding: 'utf8' });
      const r = run([]);
      expect(r.status, r.stderr).toBe(0);
      const files = list(out);
      expect(files.filter((f) => /\.webp$|og-image|sitemap|llms|^(about|eras|servers|mac-linux|how-to-play)/.test(f))).toEqual([]);
      expect(files).toContain('robots.txt');
      expect(readFileSync(join(out, 'robots.txt'), 'utf8')).toBe('User-agent: *\nDisallow: /\n');
      const refused = run(['--site', resolve(ROOT, 'deploy/web/site')], join(tmp, 'out2'));
      expect(refused.status).toBe(2);
      expect(refused.stderr).toMatch(/must not be deploy\/web\/site/);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  it('the carried-over asset cache is per edition: a DreamWeave release never merges upstream chunks', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dw-cache-'));
    try {
      const seed = (cacheDir: string, name: string) => {
        mkdirSync(join(tmp, '.cache/webac', cacheDir, 'old1/assets'), { recursive: true });
        writeFileSync(join(tmp, '.cache/webac', cacheDir, 'old1/assets', name), '//');
      };
      seed('web-assets', 'upstream-chunk.js');
      seed('web-assets-dreamweave', 'dreamweave-chunk.js');
      const dist = stamped(tmp);
      const out = join(tmp, 'out');
      const r = spawnSync('node', [resolve(ROOT, 'tools/build-web-release.mjs'), '--dist', dist, '--out', out, '--build', 'b2', '--env', resolve(ROOT, 'deploy/web/env/dreamweave.json')],
        { env: { PATH: process.env.PATH ?? '', HOME: tmp }, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      const assets = readdirSync(join(out, 'assets'));
      expect(assets).toContain('dreamweave-chunk.js');
      expect(assets).not.toContain('upstream-chunk.js');
      expect(existsSync(join(tmp, '.cache/webac/web-assets-dreamweave/b2/assets/dw.js'))).toBe(true);
      expect(existsSync(join(tmp, '.cache/webac/web-assets/b2'))).toBe(false); // upstream's cache untouched
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('7. index.html carries no webAC identity in the DreamWeave build', () => {
  const html = read('packages/renderer/index.html');
  it('the DreamWeave page has the owner copy and no playwebac, jakemmarsh, og, canonical or JSON-LD', () => {
    const out: string = applyEdition(html, 'dreamweave');
    expect(out).not.toMatch(/playwebac|jakemmarsh|webac/i);
    expect(out).not.toMatch(/og:|twitter:|canonical|ld\+json|og-image/);
    expect(out).toContain('<title>DreamWeave</title>');
    expect(out).toContain('<meta name="description" content="Play DreamWeave, an Asheron\'s Call server, in your web browser." />');
    expect(out).toContain('DreamWeave needs JavaScript. On your first visit it can download the original game files (about 500 MB) with your permission, or use your own copy.');
    expect(out).toContain('<meta name="acjs-edition" content="dreamweave" />');
    expect(out).toContain('<script type="module" src="./src/main.ts"></script>');
  });
  it('upstream: unset is the page unchanged; webac adds only the edition marker', () => {
    expect(applyEdition(html, null)).toBe(html);
    expect(applyEdition(html, 'webac').replace(/\n  <meta name="acjs-edition" content="webac" \/>/, '')).toBe(html);
  });
});

describe('8. notices say DreamWeave under the edition', () => {
  const upstreamTexts = () => [
    RELOAD_FOR_LATEST_TEXT, PROXY_REFUSED_HINT, ADDRESS_LIMIT_HINT, DAT_MISMATCH_HINT, RELOAD_FOR_LATEST_HINT,
    BRIDGE_IP_CAP_TEXT, BRIDGE_WORLD_FULL_TEXT, BRIDGE_NEW_ACCOUNT_UNAVAILABLE_TEXT,
    bridgeServerIpCapText(null), bridgeServerIpCapText(1), bridgeServerIpCapText(3), updateNoticeText(true), updateNoticeText(false),
  ];

  it('the update notice (chat and dialog) is branded at its source', () => {
    expect(updateNoticeText(false)).toContain('webAC');
    setEdition(DW);
    expect(updateNoticeText(true)).toBe('An important update to DreamWeave is ready. Please log out to load it.');
    expect(updateNoticeText(false)).toBe('A new version of DreamWeave is ready. It will load the next time you return to the world list.');
  });

  describe('the shared dialog exits (GameUI.showMessageDialog / showRefusalDialog / showDisconnectedScreen)', () => {
    let H: GameUIFixture;
    beforeAll(async () => { H = await mountGameUI(); });
    afterAll(() => H.teardown());

    const shown = (): string[] & { restore: () => void } => {
      const seen: string[] = [];
      const orig = H.ui.buildMessageDialog.bind(H.ui);
      H.ui.buildMessageDialog = (t: string, cb: () => void) => { seen.push(t); return orig(t, cb); };
      return Object.assign(seen, { restore: () => { H.ui.buildMessageDialog = orig; } });
    };

    it('every upstream notice constant and function the review named reads DreamWeave in the dialog; upstream is unchanged', () => {
      const spy = shown();
      try {
        for (const text of upstreamTexts()) { H.ui.hideMessageDialog(); H.ui.showMessageDialog(text); }
        H.ui.hideMessageDialog();
        H.ui.showRefusalDialog(RELOAD_FOR_LATEST_TEXT);
        expect(spy.every((t) => /webAC/.test(t))).toBe(true); // upstream edition: untouched
        spy.length = 0;
        setEdition(DW);
        for (const text of upstreamTexts()) { H.ui.hideMessageDialog(); H.ui.showMessageDialog(text); }
        H.ui.hideMessageDialog();
        H.ui.showRefusalDialog(RELOAD_FOR_LATEST_TEXT);
        expect(spy.length).toBeGreaterThan(12);
        for (const t of spy) { expect(t).not.toMatch(/webAC/); }
        expect(spy.some((t) => /DreamWeave/.test(t))).toBe(true);
        H.ui.hideMessageDialog();
      } finally { spy.restore(); }
    });

    it('the disconnected screen says DreamWeave', () => {
      setEdition(DW);
      H.ui.showDisconnectedScreen('Reload the page to get the latest webAC.', () => {});
      const page = H.container.innerHTML as string;
      expect(page).not.toContain('latest webAC');
      expect(page).toContain('DreamWeave');
    });
  });

  it('brandText leaves other words alone', () => {
    setEdition(DW);
    expect(brandText('webAC, webACs and awebAC')).toBe('DreamWeave, webACs and awebAC');
  });
});

describe('9. no telemetry is sent in the DreamWeave edition', () => {
  const stubTransport = () => {
    const fetchSpy = vi.fn(async () => ({ ok: true }));
    const beaconSpy = vi.fn(() => true);
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('navigator', { sendBeacon: beaconSpy });
    return { fetchSpy, beaconSpy };
  };

  it('the shared outbox transport (every reporter\'s default) sends nothing, and the outbox drops rather than holds', async () => {
    const t = stubTransport();
    setEdition(DW);
    expect(await defaultTelemetrySend('https://web.acdreamweave.com/client-errors', '{}')).toBeUndefined();
    expect(t.fetchSpy).not.toHaveBeenCalled();
    expect(t.beaconSpy).not.toHaveBeenCalled();
    resetEdition();
    await defaultTelemetrySend('https://example.org/x', '{}');
    expect(t.fetchSpy).toHaveBeenCalledTimes(1); // upstream still sends
  });

  it('a real ErrorReporter with the default transport sends nothing under DreamWeave, and sends upstream', () => {
    const t = stubTransport();
    const r = new ErrorReporter({ endpoint: 'https://web.acdreamweave.com/client-errors', build: 'b', screen: () => 'launcher', browserId: null, userAgent: 'test' });
    setEdition(DW);
    r.report('error', 'boom');
    expect(t.fetchSpy).not.toHaveBeenCalled();
    expect(t.beaconSpy).not.toHaveBeenCalled();
    resetEdition();
    r.report('error', 'boom again');
    expect(t.fetchSpy.mock.calls.length + t.beaconSpy.mock.calls.length).toBeGreaterThan(0);
  });

  it('the web-origin report sends nothing under DreamWeave, even from a reporting host', () => {
    const sent: string[] = [];
    const outbox = new TelemetryOutbox((u) => { sent.push(u); }, () => Date.now(), true);
    const report = { kind: 'world_list_failed', build: 'b' } as unknown as WebReport;
    setEdition(DW);
    expect(sendWebReport(report, 'https://playwebac.com/', outbox)).toBe(false);
    expect(sent).toEqual([]);
    resetEdition();
    expect(sendWebReport(report, 'https://playwebac.com/', outbox)).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('reportFromPage (the page-level web-report path, outbox included) sends nothing under DreamWeave on a reporting host, online or offline', async () => {
    const t = stubTransport();
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const listeners: Record<string, unknown[]> = {};
    const win = { location: { href: 'https://playwebac.com/' }, addEventListener: (n: string, f: unknown) => { (listeners[n] ??= []).push(f); } };
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', { addEventListener: () => {}, visibilityState: 'visible' });
    vi.stubGlobal('navigator', { sendBeacon: t.beaconSpy, onLine: false, userAgent: 'test' });
    setEdition(DW);
    reportFromPage({ kind: 'world_list_failed', build: 'b', attempts: 1, elapsedMs: 1, failedStep: null, error: 'x', bridgeUrl: 'wss://web.acdreamweave.com/relay' });
    await tick(); // a refused send is recorded as held only after the transport's rejection lands
    vi.stubGlobal('navigator', { sendBeacon: t.beaconSpy, onLine: true, userAgent: 'test' });
    for (const f of listeners.online ?? []) (f as () => void)(); // the browser coming back online retries whatever is held
    await tick();
    expect(t.fetchSpy).not.toHaveBeenCalled();
    expect(t.beaconSpy).not.toHaveBeenCalled();
    // positive control: the same call goes out once the edition is upstream and the browser is online
    resetEdition();
    reportFromPage({ kind: 'world_list_failed', build: 'b', attempts: 1, elapsedMs: 1, failedStep: null, error: 'x', bridgeUrl: 'wss://playwebac.com/relay' });
    expect(t.fetchSpy.mock.calls.length + t.beaconSpy.mock.calls.length).toBeGreaterThan(0);
  });

  it('an event held while the edition was still upstream is dropped, not resent, once the edition is DreamWeave', async () => {
    const t = stubTransport();
    const tick = () => new Promise((r) => setTimeout(r, 0));
    vi.stubGlobal('navigator', { sendBeacon: t.beaconSpy, onLine: false });
    const box = new TelemetryOutbox(defaultTelemetrySend, () => Date.now(), true);
    box.post('https://web.acdreamweave.com/client-world', JSON.stringify({ outcome: 'first_minute' }));
    await tick();
    expect(box.pending).toBe(1); // upstream edition, offline: held
    setEdition(DW);
    vi.stubGlobal('navigator', { sendBeacon: t.beaconSpy, onLine: true });
    box.retry(true);
    await tick();
    expect(t.fetchSpy).not.toHaveBeenCalled();
    expect(t.beaconSpy).not.toHaveBeenCalled();
    expect(box.pending).toBe(0);
  });

  it('a reporter built with a custom send cannot bypass the kill switch: the outbox never calls it under DreamWeave', async () => {
    const calls: string[] = [];
    const box = new TelemetryOutbox((u) => { calls.push(u); }, () => Date.now(), true);
    setEdition(DW);
    box.post('https://web.acdreamweave.com/client-world', '{}');
    box.retry(true);
    expect(calls).toEqual([]);
    resetEdition();
    box.post('https://example.org/x', '{}');
    expect(calls).toEqual(['https://example.org/x']); // positive control
  });

  it('an offline DreamWeave page does not HOLD telemetry for a later resend (the outbox drops it), then nothing goes out when it comes back', async () => {
    const t = stubTransport();
    vi.stubGlobal('navigator', { sendBeacon: t.beaconSpy, onLine: false });
    const box = new TelemetryOutbox(defaultTelemetrySend, () => Date.now(), true);
    setEdition(DW);
    box.post('https://web.acdreamweave.com/client-world', JSON.stringify({ outcome: 'first_minute' }));
    await new Promise((r) => setTimeout(r, 0)); // a held event is only recorded once the transport's rejection lands
    expect(box.pending).toBe(0);
    vi.stubGlobal('navigator', { sendBeacon: t.beaconSpy, onLine: true });
    box.retry(true);
    expect(t.fetchSpy).not.toHaveBeenCalled();
    expect(t.beaconSpy).not.toHaveBeenCalled();
  });
});
