// @vitest-environment happy-dom
/**
 * SITE.seo-pages — tools/site/build-site.mjs, the generator of playwebac.com's static pages, run on
 * a fixture server feed into a temp directory: every page is complete for search engines and answer
 * engines, the servers page says honestly which worlds work in webAC, internal links resolve, and a
 * page's lastmod moves only when its meaning changes (not when a player count does).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
// @ts-expect-error -- a plain .mjs tool without type declarations
import { buildSite, aboutCount, htmlToText, homeIntro, patchHome, prepareServers, worldPath } from '../tools/site/build-site.mjs';
// @ts-expect-error -- a plain .mjs tool without type declarations
import { PAGES, worksLabel } from '../tools/site/facts.mjs';

const ROOT = resolve(__dirname, '..');
const PAGE_PATHS: string[] = (PAGES as Array<{ path: string }>).map((p) => p.path);
const world = (o: Record<string, unknown>): Record<string, any> => ({
  id: String(o.name), emu: 'ACE', type: 'PvE', description: `${o.name} in its own words`, website: null, discord: 'https://discord.gg/x',
  online: true, lastSeen: '2026-10-17T20:00:00Z', population: null, compat: 'ok', compatNote: null, compatReason: null,
  registration: null, registrationUrl: null, era: null, compatWarning: null, perIpLimits: null, ...o,
});
const FEED = {
  mode: 'multi', updatedAt: '2026-10-17T20:00:00Z',
  servers: [
    world({ name: 'Coldeve', population: 698 }),
    world({ name: 'Conquest', population: 230, compat: 'incompatible', compatNote: 'Blocks webAC', compatReason: "Its VPN check refuses webAC players." }),
    world({ name: 'Reefcull', emu: 'GDL', population: 217, compat: 'beta', registration: 'Register on the Reefcull website first.', registrationUrl: 'http://reefcull.example/' }),
    world({ name: 'Levistras', population: 24 }),
    world({ name: 'Seedsow', emu: 'GDL', population: 33, compat: 'beta', era: 'classic-dereth-1-0' }),
    world({ name: 'Snowreap', emu: 'GDL', type: 'PvP', population: 19, compat: 'beta', era: 'classic-dereth-1-0' }),
    world({ name: 'AC1999', emu: 'AC1999', type: null, online: null, compat: 'beta', era: 'ac1999-retail' }),
    world({ name: 'Nexus', type: 'PvP', online: false }),
    world({ name: 'GDLE Test', emu: 'GDL', online: false }),
  ],
};

let out: string;
let lastmodFile: string;
let built: { assets: any };
const page = (p: string) => new DOMParser().parseFromString(readFileSync(join(out, p, 'index.html'), 'utf8'), 'text/html');
const ldGraph = (d: Document) => JSON.parse(d.querySelector('script[type="application/ld+json"]')!.textContent!)['@graph'] as Array<Record<string, any>>;

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), 'site-pages-'));
  // The pages reference the screenshots and the link-preview image that already ship in deploy/web/site/.
  cpSync(join(ROOT, 'deploy/web/site/about'), join(out, 'about'), { recursive: true });
  cpSync(join(ROOT, 'deploy/web/site/og-image.jpg'), join(out, 'og-image.jpg'));
  lastmodFile = join(out, 'lastmod.json');
  built = await buildSite({ outDir: out, feed: FEED, today: '2026-10-17', lastmodFile });
});
afterAll(() => rmSync(out, { recursive: true, force: true }));

describe('every static page', () => {
  it.each(PAGE_PATHS)('%s has one h1, its own canonical URL, a title and description that fit a results page, and preview tags', (path: string) => {
    const d = page(path);
    expect(d.querySelectorAll('h1')).toHaveLength(1);
    expect(d.documentElement.lang).toBe('en');
    expect(d.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe(`https://playwebac.com${path}`);
    expect(d.title.length).toBeGreaterThan(20);
    expect(d.title.length).toBeLessThanOrEqual(65);
    const desc = d.querySelector('meta[name="description"]')!.getAttribute('content')!;
    expect(desc.length).toBeGreaterThan(70);
    expect(desc.length).toBeLessThanOrEqual(160);
    expect(d.querySelector('meta[property="og:url"]')?.getAttribute('content')).toBe(`https://playwebac.com${path}`);
    expect(d.querySelector('meta[property="og:image"]')?.getAttribute('content')).toBe('https://playwebac.com/og-image.jpg');
    // The unofficial-fan-project line sits under the headline, not only in the footer.
    expect(d.querySelector('.hero .fan')?.textContent).toMatch(/unofficial/i);
  });

  it("every other page's own text links the how-to-play guide with words that say what it is, beyond the nav's \"How to play\"", () => {
    const guide = '/how-to-play-asherons-call/';
    for (const path of PAGE_PATHS.filter((p) => p !== guide)) {
      // The page's own content: past the hero, outside the header and footer navs.
      const links = [...page(path).querySelectorAll(`main > .wrap a[href="${guide}"]`)];
      expect(links.length, path).toBeGreaterThanOrEqual(1);
      if (path !== '/about/') expect(links.some((a) => /play Asheron's Call/.test(a.textContent ?? '')), path).toBe(true);
    }
  });

  it('the guide answers "easiest way to play Asheron\'s Call" in a heading, not only in body text (SITE.guide-easiest-heading)', () => {
    const heads = [...page('/how-to-play-asherons-call/').querySelectorAll('h2')].map((h) => h.textContent ?? '');
    expect(heads.filter((h) => /easiest way to play Asheron's Call/i.test(h))).toHaveLength(1);
  });

  it("the home page's text is what this build writes, with the pages' own hero lines and footer (SITE.home-text)", () => {
    const index = readFileSync(join(ROOT, 'packages/renderer/index.html'), 'utf8');
    // In step: a rebuild changes nothing, so the hashed art and fonts it names are the ones the pages use.
    expect(patchHome(index, homeIntro(built.assets))).toBe(index);
    const home = new DOMParser().parseFromString(index, 'text/html').querySelector('#site-intro')!;
    const guide = page('/how-to-play-asherons-call/');
    for (const sel of ['.eyebrow', '.fan', '.facts', 'footer']) {
      expect(home.querySelector(sel)!.textContent!.replace(/\s+/g, ' ').trim(), sel).toBe(guide.querySelector(sel)!.textContent!.replace(/\s+/g, ' ').trim());
    }
    // Every rule of its stylesheet is scoped to the block or to the two states that show it: none can reach the game's UI.
    const css = index.slice(index.indexOf('/* site-intro:css'), index.indexOf('/* /site-intro:css */'));
    const selectors = [...css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@media[^{]*\{/g, '').matchAll(/(?:^|\})\s*([^{}@]+)\{/g)].flatMap((m) => m[1].split(',')).map((x) => x.trim()).filter(Boolean);
    expect(selectors.length).toBeGreaterThan(20);
    for (const sel of selectors) {
      expect(sel.startsWith('#site-intro') || sel.startsWith('html:not(:has(#game-ui-screens))') || sel.startsWith('html:has(#launcher-inner[data-mode="launcher"])') || sel === '.launcher-world-list', sel).toBe(true);
    }
  });

  it.each(PAGE_PATHS)('%s loads the tag-forwarding script (OBS.visit-tag)', (path: string) => {
    const srcs = [...page(path).querySelectorAll('script[src]')].map((e) => e.getAttribute('src')!);
    expect(srcs.filter((u) => /^\/s\/tag\.[0-9a-f]+\.js$/.test(u))).toHaveLength(1);
  });

  it('titles and descriptions are unique across pages', () => {
    const titles = PAGES.map((p: { path: string }) => page(p.path).title);
    const descs = PAGES.map((p: { path: string }) => page(p.path).querySelector('meta[name="description"]')!.getAttribute('content'));
    expect(new Set(titles).size).toBe(PAGES.length);
    expect(new Set(descs).size).toBe(PAGES.length);
  });

  it.each(PAGE_PATHS)('%s carries a WebPage + breadcrumb graph whose FAQ questions are all visible on the page', (path: string) => {
    const d = page(path);
    const graph = ldGraph(d);
    const webPage = graph.find((n) => n['@type'] === 'WebPage')!;
    expect(webPage.url).toBe(`https://playwebac.com${path}`);
    expect(webPage.dateModified).toBe('2026-10-17');
    expect(graph.find((n) => n['@type'] === 'BreadcrumbList')!.itemListElement.at(-1).item).toBe(`https://playwebac.com${path}`);
    const faq = graph.find((n) => n['@type'] === 'FAQPage')!;
    const visible = [...d.querySelectorAll('h3')].map((h) => h.textContent);
    expect(faq.mainEntity.length).toBeGreaterThanOrEqual(3);
    for (const q of faq.mainEntity) {
      expect(visible).toContain(q.name);
      expect(q.acceptedAnswer.text).not.toMatch(/<[a-z]/i);
    }
    // The visible "last updated" date matches the structured one.
    expect(d.querySelector('time')?.getAttribute('datetime')?.slice(0, 10)).toBe(path === '/servers/' ? '2026-10-17' : webPage.dateModified);
  });

  it('the Decal / VTank answer names the Enable Decal Plugins switch and its AC1999 default (webac#18)', () => {
    const answers = PAGES.flatMap((p: { path: string }) => {
      const faq = ldGraph(page(p.path)).find((n) => n['@type'] === 'FAQPage');
      return (faq?.mainEntity ?? []).filter((q: { name: string }) => q.name === 'Can I use Decal or VTank?').map((q: { acceptedAnswer: { text: string } }) => q.acceptedAnswer.text);
    });
    expect(answers.length).toBeGreaterThan(0);
    for (const a of answers) {
      expect(a).toContain('on by default, except on AC1999');
      expect(a).toContain('Options → Config → UI Options → Enable Decal Plugins');
      expect(a).toContain("Follow each server's rules on automation");
    }
  });

  it('every root-relative link and image resolves to a file the site ships (or the game at /)', () => {
    for (const p of PAGES) {
      const d = page(p.path);
      const refs = [...d.querySelectorAll('a[href^="/"], img[src^="/"], link[href^="/"]')].map((e) => e.getAttribute('href') ?? e.getAttribute('src')!);
      const srcsets = [...d.querySelectorAll('source[srcset], link[imagesrcset]')].flatMap((e) =>
        (e.getAttribute('srcset') ?? e.getAttribute('imagesrcset')!).split(',').map((c) => c.trim().split(' ')[0]));
      for (const ref of [...refs, ...srcsets]) {
        const path = ref.split(/[?#]/)[0];
        if (path === '/') continue;
        const file = join(out, path.endsWith('/') ? `${path}index.html` : path);
        expect(existsSync(file), `${p.path} → ${ref}`).toBe(true);
      }
    }
  });

  it('the inlined stylesheet only names hashed assets that exist', () => {
    const css = page('/eras/').querySelector('style')!.textContent!;
    const urls = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(8);
    for (const u of urls) {
      expect(u).toMatch(/^\/s\/[\w-]+\.[0-9a-f]{8}\.(webp|woff2|png)$/);
      expect(existsSync(join(out, u))).toBe(true);
    }
  });
});

/** width × height of a PNG, from its decoded pixels. */
const png = (buf: Buffer) => PNG.sync.read(buf);
/** The images inside a .ico: the size its directory states, and the PNG it holds. */
function icoImages(buf: Buffer) {
  expect([buf.readUInt16LE(0), buf.readUInt16LE(2)]).toEqual([0, 1]);
  return Array.from({ length: buf.readUInt16LE(4) }, (_, i) => {
    const at = 6 + 16 * i;
    const offset = buf.readUInt32LE(at + 12);
    return { stated: buf.readUInt8(at), image: png(buf.subarray(offset, offset + buf.readUInt32LE(at + 8))) };
  });
}

describe('icons at the site root', () => {
  const ICONS: Array<[string, number]> = [['favicon.png', 96], ['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]];

  it.each(ICONS)('/%s is really %i px square', (name, size) => {
    const img = png(readFileSync(join(out, name)));
    expect([img.width, img.height]).toEqual([size, size]);
  });

  it('/favicon.ico holds 16, 32 and 48 px images, the 32 being the game icon itself', () => {
    const images = icoImages(readFileSync(join(out, 'favicon.ico')));
    expect(images.map((i) => i.stated)).toEqual([16, 32, 48]);
    for (const { stated, image } of images) expect([image.width, image.height]).toEqual([stated, stated]);
    const source = png(readFileSync(join(ROOT, 'deploy/web/site-src/art/favicon.png')));
    expect(images[1].image.data.equals(source.data)).toBe(true);
  });

  it('the large icons repeat the game icon\'s pixels exactly (no blur), and the Apple one has no transparency', () => {
    const source = png(readFileSync(join(ROOT, 'deploy/web/site-src/art/favicon.png')));
    for (const [name, size] of ICONS.slice(0, 3)) {
      const img = png(readFileSync(join(out, name)));
      const n = size / 32;
      let wrong = 0;
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        if (img.data.readUInt32LE((y * size + x) * 4) !== source.data.readUInt32LE((Math.floor(y / n) * 32 + Math.floor(x / n)) * 4)) wrong++;
      }
      expect(wrong, name).toBe(0);
    }
    const apple = png(readFileSync(join(out, 'apple-touch-icon.png')));
    expect(apple.data.every((v, i) => i % 4 !== 3 || v === 255)).toBe(true);
  });

  it('the home page and every static page link them with their true sizes, and robots.txt blocks nothing', () => {
    const index = new DOMParser().parseFromString(readFileSync(join(ROOT, 'packages/renderer/index.html'), 'utf8'), 'text/html');
    const iconLinks = (d: Document) => [...d.querySelectorAll('link[rel~="icon"], link[rel="apple-touch-icon"]')]
      .map((l) => `${l.getAttribute('rel')} ${l.getAttribute('href')} ${l.getAttribute('sizes')}`);
    expect(iconLinks(index)).toEqual([
      'icon /favicon.ico 16x16 32x32 48x48', 'icon /favicon.png 96x96', 'icon /icon-192.png 192x192',
      'icon /icon-512.png 512x512', 'apple-touch-icon /apple-touch-icon.png 180x180',
    ]);
    for (const path of PAGE_PATHS) expect(iconLinks(page(path)), path).toEqual(iconLinks(index));
    expect(readFileSync(join(out, 'robots.txt'), 'utf8')).not.toMatch(/Disallow/i);
  });

  it('the dev server answers every icon index.html links, and passes everything else on', async () => {
    // Run, not read. The name is in parts: outside the tests' TypeScript project, so not a static import.
    const config = (await import(/* @vite-ignore */ join(ROOT, ['vite', 'config', 'ts'].join('.')))).default({ command: 'serve', mode: 'development' });
    let handler!: (req: { url: string }, res: { setHeader(k: string, v: string): void; end(b: Buffer): void }, next: () => void) => void;
    config.plugins.find((p: { name?: string } | null) => p?.name === 'acjs-site-icons').configureServer({ middlewares: { use: (h: typeof handler) => { handler = h; } } });
    const get = (url: string) => {
      let body: Buffer | null = null;
      handler({ url }, { setHeader: () => {}, end: (b) => { body = b; } }, () => {});
      return body as Buffer | null;
    };
    for (const name of ['favicon.ico', ...ICONS.map(([n]) => n)]) expect(get(`/${name}`)?.equals(readFileSync(join(ROOT, 'deploy/web/site', name))), name).toBe(true);
    expect(get('/client_portal.dat')).toBeNull();
    expect(get('/')).toBeNull();
  });

  it('the committed site ships the icons this build writes', () => {
    for (const name of ['favicon.ico', ...ICONS.map(([n]) => n)]) {
      const shipped = readFileSync(join(ROOT, 'deploy/web/site', name));
      const images = (b: Buffer) => (name.endsWith('.ico') ? icoImages(b).map((i) => i.image) : [png(b)]);
      expect(images(shipped).map((i) => i.data.toString('base64')), name).toEqual(images(readFileSync(join(out, name))).map((i) => i.data.toString('base64')));
    }
  });
});

describe('/play-with-ai/', () => {
  const MCP = 'https://bridge.playwebac.com/mcp';

  it('gives the connector URL and each app\'s command as text that copies intact', () => {
    const blocks = [...page('/play-with-ai/').querySelectorAll('pre.copy code')].map((c) => c.textContent!);
    expect(blocks[0]).toBe(MCP);
    expect(blocks).toContain(`claude mcp add --transport http webac ${MCP}`);
    expect(blocks).toContain(`codex mcp add webac --url ${MCP}`);
    expect(blocks).toContain('codex mcp login webac');
    const vscode = blocks.find((b) => b.startsWith('code --add-mcp '))!;
    expect(JSON.parse(vscode.match(/'(.*)'$/)![1])).toEqual({ name: 'webac', type: 'http', url: MCP });
    expect(JSON.parse(blocks.find((b) => b.startsWith('{'))!)).toEqual({ mcpServers: { webac: { url: MCP } } });
  });

  it('links Claude\'s connector form with the name and URL filled in', () => {
    const link = new URL(page('/play-with-ai/').querySelector('a[href^="https://claude.ai/"]')!.getAttribute('href')!);
    expect(link.pathname).toBe('/customize/connectors');
    expect(Object.fromEntries(link.searchParams)).toEqual({ modal: 'add-custom-connector', connectorName: 'webAC', connectorUrl: MCP });
  });

  it('says how to stop the AI, whose rules apply and what the AI app sees', () => {
    const d = page('/play-with-ai/');
    const commands = [...d.querySelectorAll('#control code')].map((c) => c.textContent);
    expect(commands).toEqual(['/automation pause', '/automation resume', '/automation ai off', '/automation ai on', '/automation unpair', '/automation ai ask off']);
    expect(d.querySelector('#rules')!.textContent).toMatch(/Some servers forbid automation.*You are responsible for your character/);
    const text = d.body.textContent!;
    expect(text).toContain('No game password is asked for');
    expect(text).toContain("including nearby players' names and chat");
    expect(text).toContain('not affiliated with the AI companies');
  });

  it('is in every page\'s nav and footer, its in-page links land, and llms-full.txt keeps the commands', () => {
    for (const path of PAGE_PATHS) {
      expect(page(path).querySelectorAll('.sitenav a[href="/play-with-ai/"], footer a[href="/play-with-ai/"]'), path).toHaveLength(2);
      for (const a of page(path).querySelectorAll('a[href^="#"]')) expect(page(path).querySelector(a.getAttribute('href')!), `${path} ${a.getAttribute('href')}`).not.toBeNull();
    }
    expect(readFileSync(join(out, 'llms-full.txt'), 'utf8')).toContain(`\nclaude mcp add --transport http webac ${MCP}\n`);
  });

  it('Caddy revalidates every static page', () => {
    const paths = readFileSync(join(ROOT, 'deploy/web/Caddyfile'), 'utf8').match(/@html path (.*)/)![1].split(' ');
    for (const p of PAGE_PATHS) expect(paths).toEqual(expect.arrayContaining([p, `${p}index.html`]));
  });
});

describe('/servers/', () => {
  it("a refused world's cell names the bridge's chip: a VPN block, or custom game files (COMPAT.dark-destiny-custom-dats)", () => {
    expect(worksLabel(world({ compat: 'incompatible', compatNote: 'Blocks webAC', compatReason: 'Its VPN check refuses webAC players.' })))
      .toEqual({ key: 'blocked', text: 'Blocks webAC', detail: 'Its VPN check refuses webAC players.' });
    expect(worksLabel(world({ compat: 'incompatible', compatNote: 'Custom game files', compatReason: "It uses its own custom game files, which webAC doesn't have." })))
      .toEqual({ key: 'blocked', text: 'Custom game files', detail: "It uses its own custom game files, which webAC doesn't have." });
    // A row with no chip keeps the old wording.
    expect(worksLabel(world({ compat: 'incompatible' })).text).toBe('Blocks webAC');
  });

  it('says which worlds work in webAC instead of claiming they all do', () => {
    const d = page('/servers/');
    const row = (name: string) => d.querySelector(`tr#${name.toLowerCase()}`)!;
    expect(row('Conquest').querySelector('.works')!.textContent).toBe('Blocks webAC');
    expect(row('Conquest').querySelector('.play a')).toBeNull();
    expect(row('Reefcull').querySelector('.works')!.textContent).toBe('Register first (beta)');
    expect(row('Nexus').querySelector('.works')!.textContent).toBe('Offline now');
    expect(row('Coldeve').querySelector('.works')!.textContent).toBe('Yes');
    expect(row('Seedsow').querySelector('.works')!.textContent).toBe('Yes (beta)');
    expect(row('Coldeve').querySelector('.play a')!.getAttribute('href')).toBe('/?world=Coldeve');
    const answer = d.querySelector('.answer')!.textContent!;
    expect(answer).toContain('There are 8 public');
    expect(answer).toContain('works with 7 of them');
    expect(answer).toContain('works with 7 of them in your browser; Conquest blocks its relay.');
    expect(answer).not.toMatch(/play any of them/i);
  });

  it('labels each world with its era and software from the bridge feed, and leaves test worlds out', () => {
    const d = page('/servers/');
    expect(d.querySelector('tr#seedsow .chip')!.textContent).toBe('Dark Majesty (classic)');
    expect(d.querySelector('tr#ac1999 .chip')!.textContent).toBe('1999 launch');
    expect(d.querySelector('tr#coldeve .chip')!.textContent).toBe('End of retail');
    expect(d.querySelector('tr#reefcull')!.textContent).toContain('GDLE');
    expect(d.querySelector('tr#gdle-test')).toBeNull();
  });

  it('states rounded counts and lists every world as a GameServer for machines', () => {
    expect(aboutCount(698)).toBe(700);
    expect(aboutCount(24)).toBe(24);
    expect(aboutCount(null)).toBeNull();
    const d = page('/servers/');
    expect(d.querySelector('tr#coldeve [data-live="pop"]')!.textContent).toBe('700');
    const list = ldGraph(d).find((n) => n['@type'] === 'ItemList')!;
    expect(list.numberOfItems).toBe(8);
    const coldeve = list.itemListElement.find((i: any) => i.item.name === 'Coldeve').item;
    expect(coldeve).toMatchObject({ '@type': 'GameServer', serverStatus: 'https://schema.org/Online', playersOnline: 698 });
    expect(list.itemListElement.find((i: any) => i.item.name === 'Nexus').item.serverStatus).toBe('https://schema.org/OfflineTemporarily');
  });
});

describe('page facts', () => {
  it('the eras page describes the 1999 logout as it was (no bubbles), not as a trip to the sanctuary', () => {
    const text = page('/eras/').body.textContent!;
    expect(text).toContain('no purple bubbles when you log out');
    expect(text).not.toMatch(/returns you to your sanctuary/i);
    expect(text).toContain("end-of-retail interface");
  });

  it('llms.txt names every page, the blocked and register-first worlds, and the developer pointer', () => {
    const llms = readFileSync(join(out, 'llms.txt'), 'utf8');
    for (const p of PAGES) expect(llms).toContain(`https://playwebac.com${p.path}`);
    expect(llms).toContain('webAC can enter all but 1 (Conquest blocks its relay).');
    expect(llms).toContain('Reefcull need registration');
    expect(llms).toContain('## For developers and AI coding agents');
    const full = readFileSync(join(out, 'llms-full.txt'), 'utf8');
    expect(full).toContain("# How to play Asheron's Call today");
    expect(full).not.toMatch(/<[a-z][^>]*>/);
  });

  it('htmlToText keeps headings, list items and table rows readable', () => {
    expect(htmlToText('<h2>A</h2><ul><li>one</li></ul><table><tr><th>x</th><td>y</td></tr></table>'))
      .toBe('## A\n\n- one\n\n| x | y |');
  });

  it('the sitemap lists the home page and every static page with its lastmod', () => {
    const xml = readFileSync(join(out, 'sitemap.xml'), 'utf8');
    for (const p of PAGES) expect(xml).toContain(`<loc>https://playwebac.com${p.path}</loc>\n    <lastmod>2026-10-17</lastmod>`);
    expect(xml).toContain('<loc>https://playwebac.com/</loc>');
  });
});

describe('lastmod', () => {
  it('a rebuild where only player counts moved keeps every date; a world changing what it accepts moves only that page', async () => {
    const moved = { ...FEED, updatedAt: '2026-10-19T20:00:00Z', servers: FEED.servers.map((s): Record<string, any> => ({ ...s, population: s.population == null ? null : s.population + 7 })) };
    await buildSite({ outDir: out, feed: moved, today: '2026-10-19', lastmodFile });
    const dates = JSON.parse(readFileSync(lastmodFile, 'utf8'));
    for (const p of PAGES) expect(dates[p.path].date, p.path).toBe('2026-10-17');

    const reopened = { ...moved, servers: moved.servers.map((s) => (s.name === 'Conquest' ? { ...s, compat: 'ok', compatNote: null, compatReason: null } : s)) };
    await buildSite({ outDir: out, feed: reopened, today: '2026-10-20', lastmodFile });
    const after = JSON.parse(readFileSync(lastmodFile, 'utf8'));
    expect(after['/servers/'].date).toBe('2026-10-20');
    expect(after['/mac-linux/'].date).toBe('2026-10-17');
    writeFileSync(lastmodFile, JSON.stringify(dates));
  });
});

describe('no world blocks webAC (COMPAT.conquest-achard-open, 2026-12-18)', () => {
  // Conquest and AChard reopened; the feed then has no refused world. The sentences that named the
  // blocked worlds must not be left with an empty list ("all but 0 … ( refuse its relay)").
  let dir: string;
  const open = { ...FEED, servers: FEED.servers.map((s) => (s.name === 'Conquest' ? { ...s, compat: 'ok', compatNote: null, compatReason: null } : s)) };
  const doc = (p: string) => new DOMParser().parseFromString(readFileSync(join(dir, p, 'index.html'), 'utf8'), 'text/html');
  const LEFTOVER = /block its relay|blocks its relay|refuses? its relay|all but 0|Blocks webAC|\(\s*(?:refuse|block)|;\s*block/;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'site-pages-open-'));
    cpSync(join(ROOT, 'deploy/web/site/about'), join(dir, 'about'), { recursive: true });
    cpSync(join(ROOT, 'deploy/web/site/og-image.jpg'), join(dir, 'og-image.jpg'));
    await buildSite({ outDir: dir, feed: open, today: '2026-12-18', lastmodFile: join(dir, 'lastmod.json') });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('the servers page offers Conquest and says all the listed worlds work', () => {
    const d = doc('/servers/');
    const row = d.querySelector('tr#conquest')!;
    expect(row.querySelector('.works')!.textContent).toBe('Yes');
    expect(row.querySelector('.play a')!.getAttribute('href')).toBe('/?world=Conquest');
    expect(d.querySelector('.answer')!.textContent).toContain('webAC works with all 8 of them in your browser.');
    const text = d.body.textContent!;
    expect(text).toContain('webAC can enter all of the listed worlds.');
    for (const t of [text, JSON.stringify(ldGraph(d))]) expect(t).not.toMatch(LEFTOVER);
    // The other labels are untouched.
    expect(d.querySelector('tr#reefcull .works')!.textContent).toBe('Register first (beta)');
    expect(d.querySelector('tr#nexus .works')!.textContent).toBe('Offline now');
  });

  it('llms.txt and the about page say the same, and still name the register-first world', () => {
    const llms = readFileSync(join(dir, 'llms.txt'), 'utf8');
    expect(llms).toContain('webAC can enter all of them. Reefcull need registration');
    const full = readFileSync(join(dir, 'llms-full.txt'), 'utf8');
    for (const t of [llms, full]) expect(t).not.toMatch(LEFTOVER);
    const about = doc('/about/');
    expect(about.body.textContent).toContain('all 8 worlds on the community list');
    expect(about.body.textContent).not.toMatch(LEFTOVER);
  });
});

/** Runs a script the site ships (from the build's /s/) against the current document. */
const runShipped = (name: string) => new Function(readFileSync(join(out, built.assets.map[name]), 'utf8'))();

describe('the how-to video (SITE.howto-video)', () => {
  const GUIDE = '/how-to-play-asherons-call/';
  it('ships as our own thumbnail linking to YouTube: the page itself asks YouTube for nothing', () => {
    const d = page(GUIDE);
    const a = d.querySelector('figure.video a.yt')!;
    expect(a.getAttribute('href')).toBe('https://www.youtube.com/watch?v=c1QrzfZ2vUc');
    expect(a.getAttribute('data-yt')).toBe('c1QrzfZ2vUc');
    expect(a.getAttribute('aria-label')).toMatch(/^Play the video: How to Play Asheron's Call/);
    const img = a.querySelector('img')!;
    expect(img.getAttribute('src')).toMatch(/^\/s\/video-1280\.[0-9a-f]{8}\.webp$/);
    expect(existsSync(join(out, img.getAttribute('src')!))).toBe(true);
    expect(d.querySelectorAll('iframe')).toHaveLength(0);
    // Nothing the browser loads by itself (images, scripts, styles, frames) is on another host.
    const loaded = [...d.querySelectorAll('[src], link[href], source[srcset]')].map((e) => e.getAttribute('src') ?? e.getAttribute('href') ?? e.getAttribute('srcset')!);
    for (const u of loaded) expect(u, u).toMatch(/^(\/|https:\/\/playwebac\.com\/)/);
    expect([...d.querySelectorAll('script[src]')].filter((s) => /^\/s\/video\.[0-9a-f]{8}\.js$/.test(s.getAttribute('src')!))).toHaveLength(1);
    // Only the guide carries it.
    expect(page('/about/').querySelector('figure.video')).toBeNull();
  });

  it('is described for search engines as a VideoObject with the fields a video result needs', () => {
    const v = ldGraph(page(GUIDE)).find((n) => n['@type'] === 'VideoObject')!;
    expect(v.name).toBe("How to Play Asheron's Call in 2027 (In Your Browser, No Install)");
    expect(v.description.length).toBeGreaterThan(60);
    expect(v.uploadDate).toBe('2026-12-29T22:08:08+00:00');
    expect(v.duration).toBe('PT2M28S');
    expect(v.embedUrl).toBe('https://www.youtube-nocookie.com/embed/c1QrzfZ2vUc');
    expect(v.thumbnailUrl[0]).toMatch(/^https:\/\/playwebac\.com\/s\/video-1280\.[0-9a-f]{8}\.webp$/);
  });

  it('pressing play swaps the thumbnail for the no-cookie player in place; a modified click is left to the browser', () => {
    document.body.innerHTML = page(GUIDE).querySelector('figure.video')!.outerHTML;
    runShipped('video.js');
    const seen: boolean[] = [];
    // Records whether the script took the click, and stops happy-dom from following the link.
    document.addEventListener('click', (e) => { seen.push(e.defaultPrevented); e.preventDefault(); });
    const a = document.querySelector('a.yt') as HTMLAnchorElement;
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    expect(seen).toEqual([false]);
    expect(document.querySelector('iframe')).toBeNull();
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(seen).toEqual([false, true]);
    const f = document.querySelector('figure.video .shot iframe') as HTMLIFrameElement;
    expect(f.getAttribute('src')).toBe('https://www.youtube-nocookie.com/embed/c1QrzfZ2vUc?autoplay=1&rel=0');
    expect(f.title).toBe("How to Play Asheron's Call in 2027 (In Your Browser, No Install)");
    expect(document.querySelector('a.yt')).toBeNull();
    document.body.innerHTML = '';
  });
});

describe('a page per world (SITE.world-pages)', () => {
  const WORLDS = ['coldeve', 'conquest', 'reefcull', 'levistras', 'seedsow', 'snowreap', 'ac1999', 'nexus'];
  // Its own build of the fixture feed: the lastmod tests above rebuild the shared one with other feeds.
  let out: string;
  let built: { assets: any; worldPages: Array<{ path: string }> };
  const page = (p: string) => new DOMParser().parseFromString(readFileSync(join(out, p, 'index.html'), 'utf8'), 'text/html');
  const wp = (slug: string) => page(`/servers/${slug}/`);
  const runShipped = (name: string) => new Function(readFileSync(join(out, built.assets.map[name]), 'utf8'))();
  beforeAll(async () => {
    out = mkdtempSync(join(tmpdir(), 'site-pages-world-'));
    cpSync(join(ROOT, 'deploy/web/site/about'), join(out, 'about'), { recursive: true });
    cpSync(join(ROOT, 'deploy/web/site/og-image.jpg'), join(out, 'og-image.jpg'));
    built = await buildSite({ outDir: out, feed: FEED, today: '2026-10-17', lastmodFile: join(out, 'lastmod.json') });
  });
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it('every listed world has a page with its own canonical URL, title and description, and test worlds have none', () => {
    const titles = new Set<string>(), descs = new Set<string>();
    for (const slug of WORLDS) {
      const d = wp(slug);
      expect(d.querySelectorAll('h1'), slug).toHaveLength(1);
      expect(d.querySelector('link[rel="canonical"]')!.getAttribute('href')).toBe(`https://playwebac.com/servers/${slug}/`);
      expect(d.title.length, d.title).toBeGreaterThan(20);
      expect(d.title.length, d.title).toBeLessThanOrEqual(65);
      const desc = d.querySelector('meta[name="description"]')!.getAttribute('content')!;
      expect(desc.length, desc).toBeGreaterThan(70);
      expect(desc.length, desc).toBeLessThanOrEqual(160);
      titles.add(d.title); descs.add(desc);
      expect(d.querySelector('.hero .fan')?.textContent).toMatch(/unofficial/i);
      expect([...d.querySelectorAll('script[src]')].filter((s) => /^\/s\/tag\.[0-9a-f]+\.js$/.test(s.getAttribute('src')!))).toHaveLength(1);
    }
    expect(titles.size).toBe(WORLDS.length);
    expect(descs.size).toBe(WORLDS.length);
    expect(existsSync(join(out, 'servers/gdle-test'))).toBe(false);
    expect(built.worldPages.map((p: { path: string }) => p.path).sort()).toEqual(WORLDS.map((s) => `/servers/${s}/`).sort());
    // The longest names on the real list still fit a results page.
    for (const name of ['InfiniteLeaftide', 'Unfamiliar Shores', 'Asheron4Fun.com']) {
      expect(`${name} Asheron's Call Server: Play in Your Browser`.length, name).toBeLessThanOrEqual(65);
    }
  });

  it('says what the world is from the feed: era, rules, software, its own description and links', () => {
    const d = wp('seedsow');
    expect(d.querySelector('h1')!.textContent).toBe("Seedsow: Asheron's Call server");
    expect(d.querySelector('.answer')!.textContent).toBe("Seedsow is a PvE Asheron's Call server running the classic Dark Majesty era on GDLE. You can play it in your browser with webAC, in beta: there's no client to install and no game files to download.");
    expect(d.querySelector('table.world .chip')!.textContent).toBe('Dark Majesty (classic)');
    expect(d.querySelector('blockquote.own p')!.textContent).toBe('Seedsow in its own words');
    expect(d.querySelector('table.world a[href="https://discord.gg/x"]')!.getAttribute('rel')).toBe('nofollow noopener');
    expect(d.querySelector('#play')!.textContent).toContain('webAC loads the classic game data for you');
    // A world with no rules type (AC1999) has no empty row or stray space.
    const ac = wp('ac1999');
    expect(ac.querySelector('.answer')!.textContent).toMatch(/^AC1999 is an Asheron's Call server running the game as it launched in 1999 on AC1999\./);
    expect(ac.querySelector('meta[name="description"]')!.getAttribute('content')).toMatch(/^AC1999 is an Asheron's Call server running/);
    expect([...ac.querySelectorAll('table.world th')].map((t) => t.textContent)).not.toContain('Rules');
    expect(ac.querySelector('#play')!.textContent).toContain('Expect 1999 rules');
  });

  it('the Play button opens the launcher on that world, a register-first world says so, and a refused world offers no way in', () => {
    const cold = wp('coldeve');
    expect(cold.querySelector('.hero a.cta')!.getAttribute('href')).toBe('/?world=Coldeve');
    expect(cold.querySelector('ol.steps a')!.getAttribute('href')).toBe('/?world=Coldeve');
    expect(cold.querySelector('table.world [data-live="pop"]')!.textContent).toBe('700');
    expect(cold.querySelector('table.world [data-live="works"]')!.textContent).toBe('Yes');
    const reef = wp('reefcull');
    expect(reef.querySelector('.answer')!.textContent).toContain('once you have an account there. Register on the Reefcull website first.');
    expect(reef.querySelector('ol.steps a[href="http://reefcull.example/"]')).not.toBeNull();
    expect(reef.querySelector('table.world [data-live="works"]')!.textContent).toBe('Register first (beta)');
    const conq = wp('conquest');
    expect(conq.querySelector('.answer')!.textContent).toContain("webAC can't enter it: Its VPN check refuses webAC players.");
    expect(conq.querySelector('#play')).toBeNull();
    expect(conq.querySelector('.hero a.cta')!.getAttribute('href')).toBe('/');
    expect(conq.querySelectorAll('a[href^="/?world="]')).toHaveLength(0);
    expect(conq.title).toBe("Conquest Asheron's Call Server: Era, Rules and Status");
    // An offline world keeps its way in (it may be back); the table says it is down.
    expect(wp('nexus').querySelector('table.world [data-live="works"]')!.textContent).toBe('Offline now');
    expect(wp('nexus').querySelector('#play')).not.toBeNull();
  });

  it('carries a three-step breadcrumb, a GameServer and a FAQ whose questions are all visible', () => {
    for (const slug of WORLDS) {
      const d = wp(slug);
      const graph = ldGraph(d);
      const crumbs = graph.find((n) => n['@type'] === 'BreadcrumbList')!.itemListElement;
      expect(crumbs.map((c: any) => c.item)).toEqual(['https://playwebac.com/', 'https://playwebac.com/servers/', `https://playwebac.com/servers/${slug}/`]);
      expect(crumbs.map((c: any) => c.position)).toEqual([1, 2, 3]);
      expect(graph.find((n) => n['@type'] === 'GameServer')!.url).toBe(`https://playwebac.com/servers/${slug}/`);
      const visible = [...d.querySelectorAll('h3')].map((h) => h.textContent);
      const faq = graph.find((n) => n['@type'] === 'FAQPage')!;
      expect(faq.mainEntity.length).toBeGreaterThanOrEqual(2);
      for (const q of faq.mainEntity) { expect(visible, slug).toContain(q.name); expect(q.acceptedAnswer.text).not.toMatch(/<[a-z]/i); }
    }
    expect(ldGraph(wp('coldeve')).find((n) => n['@type'] === 'GameServer')).toMatchObject({ playersOnline: 698, serverStatus: 'https://schema.org/Online' });
  });

  it('every link on a world page resolves, in-page links land, and it links the guide and its era siblings', () => {
    for (const slug of WORLDS) {
      const d = wp(slug);
      const refs = [...d.querySelectorAll('a[href^="/"], img[src^="/"], link[href^="/"], script[src^="/"]')].map((e) => e.getAttribute('href') ?? e.getAttribute('src')!);
      for (const ref of refs) {
        const path = ref.split(/[?#]/)[0];
        if (path === '/') continue;
        expect(existsSync(join(out, path.endsWith('/') ? `${path}index.html` : path)), `${slug} → ${ref}`).toBe(true);
      }
      for (const a of d.querySelectorAll('a[href^="#"]')) expect(d.querySelector(a.getAttribute('href')!), `${slug} ${a.getAttribute('href')}`).not.toBeNull();
      if (slug !== 'conquest') expect([...d.querySelectorAll('main > .wrap a[href="/how-to-play-asherons-call/"]')].some((a) => /play Asheron's Call/.test(a.textContent ?? '')), slug).toBe(true);
    }
    // Seedsow's siblings are the other classic world; a refused world is never offered as one.
    expect(wp('seedsow').querySelector('main > .wrap a[href="/servers/snowreap/"]')).not.toBeNull();
    expect(wp('levistras').querySelector('main > .wrap a[href="/servers/coldeve/"]')).not.toBeNull();
    expect(wp('levistras').querySelector('main > .wrap a[href="/servers/conquest/"]')).toBeNull();
  });

  it('the servers table, the eras page, the sitemap and llms.txt lead to the world pages', () => {
    const d = page('/servers/');
    expect(d.querySelector('tr#coldeve .name a')!.getAttribute('href')).toBe('/servers/coldeve/');
    expect(d.querySelector('tr#conquest .name a')!.getAttribute('href')).toBe('/servers/conquest/');
    expect(ldGraph(d).find((n) => n['@type'] === 'ItemList')!.itemListElement[0].item.url).toBe('https://playwebac.com/servers/coldeve/');
    expect(page('/eras/').querySelector('a[href="/servers/seedsow/"]')).not.toBeNull();
    const xml = readFileSync(join(out, 'sitemap.xml'), 'utf8');
    for (const slug of WORLDS) expect(xml).toContain(`<loc>https://playwebac.com/servers/${slug}/</loc>\n    <lastmod>2026-10-17</lastmod>`);
    expect(readFileSync(join(out, 'llms.txt'), 'utf8')).toContain('https://playwebac.com/servers/coldeve/');
    expect(readFileSync(join(out, 'llms-full.txt'), 'utf8')).toContain('URL: https://playwebac.com/servers/seedsow/');
  });

  it('the committed site has a page and a sitemap entry for every world in the committed snapshot', () => {
    const S = prepareServers(JSON.parse(readFileSync(join(ROOT, 'tools/site/servers-snapshot.json'), 'utf8')));
    const xml = readFileSync(join(ROOT, 'deploy/web/site/sitemap.xml'), 'utf8');
    expect(S.rows.length).toBeGreaterThan(20);
    for (const r of S.rows) {
      expect(existsSync(join(ROOT, 'deploy/web/site', worldPath(r), 'index.html')), r.name).toBe(true);
      expect(xml, r.name).toContain(`<loc>https://playwebac.com${worldPath(r)}</loc>`);
    }
    expect(xml.match(/\/servers\/[a-z0-9-]+\/<\/loc>/g)).toHaveLength(S.rows.length);
  });

  it("the live refresh updates a world page's count and status from the bridge's list", async () => {
    const d = wp('coldeve');
    document.body.innerHTML = d.querySelector('main')!.innerHTML;
    const realFetch = globalThis.fetch;
    let asked = '';
    globalThis.fetch = (async (url: string) => { asked = url; return { ok: true, json: async () => ({ updatedAt: '2026-10-18T09:30:00Z', servers: [world({ name: 'Coldeve', population: 512, online: false })] }) }; }) as any;
    try {
      runShipped('site.js');
      await new Promise((r) => setTimeout(r, 0));
      expect(asked).toBe('https://bridge.playwebac.com/servers');
      expect(document.querySelector('table.world [data-live="pop"]')!.textContent).toBe('510');
      const works = document.querySelector('table.world [data-live="works"]')!;
      expect(works.textContent).toBe('Offline now');
      expect(works.className).toBe('works warn');
      expect(document.querySelector('.updated time')!.textContent).toBe('09:30 UTC (live)');
    } finally { globalThis.fetch = realFetch; document.body.innerHTML = ''; }
  });

  it('BUG.launcher-online-world-answers-no-login — a world listed online that answers no login is not called playable, live or built', async () => {
    const silent = world({ name: 'Coldeve', population: 512, notAnswering: true });
    expect(worksLabel(silent)).toMatchObject({ key: 'offline', text: 'Not answering logins' });
    expect(worksLabel({ ...silent, online: false }).text).toBe('Offline now');
    document.body.innerHTML = wp('coldeve').querySelector('main')!.innerHTML;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, json: async () => ({ updatedAt: '2026-10-18T09:30:00Z', servers: [silent] }) })) as any;
    try {
      runShipped('site.js');
      await new Promise((r) => setTimeout(r, 0));
      const works = document.querySelector('table.world [data-live="works"]')!;
      expect([works.textContent, works.className]).toEqual(['Not answering logins', 'works warn']);
    } finally { globalThis.fetch = realFetch; document.body.innerHTML = ''; }
    const dir = mkdtempSync(join(tmpdir(), 'site-pages-silent-'));
    try {
      cpSync(join(ROOT, 'deploy/web/site/about'), join(dir, 'about'), { recursive: true });
      cpSync(join(ROOT, 'deploy/web/site/og-image.jpg'), join(dir, 'og-image.jpg'));
      const lm = join(dir, 'lastmod.json');
      await buildSite({ outDir: dir, feed: FEED, today: '2026-10-17', lastmodFile: lm });
      await buildSite({ outDir: dir, feed: { ...FEED, servers: FEED.servers.map((s) => (s.name === 'Coldeve' ? silent : s)) }, today: '2026-10-19', lastmodFile: lm });
      const html = readFileSync(join(dir, 'servers/coldeve/index.html'), 'utf8');
      expect(html).toContain('Not answering logins');
      expect(html).not.toContain('"serverStatus"');
      // A passing silence is not a change of the page's meaning.
      expect(JSON.parse(readFileSync(lm, 'utf8'))['/servers/coldeve/'].date).toBe('2026-10-17');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('counts moving keeps every world page\'s date; a world that leaves the list leaves the site and the sitemap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-pages-worlds-'));
    try {
      cpSync(join(ROOT, 'deploy/web/site/about'), join(dir, 'about'), { recursive: true });
      cpSync(join(ROOT, 'deploy/web/site/og-image.jpg'), join(dir, 'og-image.jpg'));
      const lm = join(dir, 'lastmod.json');
      await buildSite({ outDir: dir, feed: FEED, today: '2026-10-17', lastmodFile: lm });
      const moved = { ...FEED, updatedAt: '2026-10-19T20:00:00Z', servers: FEED.servers.filter((s) => s.name !== 'Nexus').map((s): Record<string, any> => ({ ...s, population: s.population == null ? null : s.population + 7, online: s.name === 'Levistras' ? false : s.online })) };
      await buildSite({ outDir: dir, feed: moved, today: '2026-10-19', lastmodFile: lm });
      const dates = JSON.parse(readFileSync(lm, 'utf8'));
      // No world's own page says anything that changed: a count, an online flag and which sibling worlds are listed are not its meaning.
      for (const slug of ['seedsow', 'reefcull', 'levistras', 'coldeve']) expect(dates[`/servers/${slug}/`].date, slug).toBe('2026-10-17');
      // Pages that state how many worlds there are moved (one left); the others did not.
      for (const path of ['/mac-linux/', '/play-with-ai/']) expect(dates[path].date, path).toBe('2026-10-17');
      expect(dates['/servers/nexus/']).toBeUndefined();
      expect(existsSync(join(dir, 'servers/nexus'))).toBe(false);
      expect(existsSync(join(dir, 'servers/index.html'))).toBe(true);
      expect(readFileSync(join(dir, 'sitemap.xml'), 'utf8')).not.toContain('/servers/nexus/');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
